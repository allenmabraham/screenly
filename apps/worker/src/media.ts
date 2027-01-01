import { spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";

type ProbeStream = {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
};

export type MediaProbe = {
  durationSeconds: number;
  video: ProbeStream;
  audio: ProbeStream[];
  playback: "source" | "remux" | "encode";
};

export type MediaLimits = {
  threads: number;
  timeoutSeconds: number;
  signal: AbortSignal;
};

export function shouldPackageHls(durationSeconds: number, thresholdSeconds: number) {
  return thresholdSeconds > 0 && durationSeconds >= thresholdSeconds;
}

export function selectPlayback(
  video: ProbeStream,
  audio: ProbeStream[],
  formatName: string | undefined,
  majorBrand: string | undefined,
): MediaProbe["playback"] {
  if (video.codec_name !== "h264" || video.pix_fmt !== "yuv420p") {
    return "encode";
  }
  // FFprobe reports the same list of format names for MP4 and QuickTime.
  const mp4 = formatName?.split(",").includes("mp4") &&
    /^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(majorBrand ?? "");
  return mp4 && (audio.length === 0 || (audio.length === 1 && audio[0]?.codec_name === "aac"))
    ? "source"
    : "remux";
}

export type MediaProgress = {
  fraction: number;
  speed: number | null;
  etaSeconds: number | null;
};

type MediaProgressCallback = (progress: MediaProgress) => void;

function inputOptions(limits: MediaLimits) {
  return [
    "-protocol_whitelist", "file",
    "-threads", String(limits.threads),
    "-max_streams", "16",
    "-max_pixels", String(16 * 1024 * 1024),
  ];
}

function shortTask(limits: MediaLimits) {
  return { ...limits, timeoutSeconds: Math.min(60, limits.timeoutSeconds) };
}

export async function probeMedia(inputPath: string, limits: MediaLimits): Promise<MediaProbe> {
  let output = "";
  const options = [
    "-v",
    "error",
    ...inputOptions(limits),
  ];
  await run("ffprobe", [
    ...options,
    "-show_entries",
    "stream=codec_type,codec_name,pix_fmt:format=duration,format_name:format_tags=major_brand",
    "-of",
    "json",
    inputPath,
  ], shortTask(limits), (line) => {
    output += line;
    if (output.length > 64 * 1024) {
      throw new Error("Media metadata exceeds the probe limit.");
    }
  });

  const result = JSON.parse(output) as {
    streams?: ProbeStream[];
    format?: { duration?: string; format_name?: string; tags?: { major_brand?: string } };
  };
  const streams = result.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.filter((stream) => stream.codec_type === "audio");

  if (!video) {
    throw new Error("The uploaded file does not contain a video stream.");
  }

  let durationSeconds = Number(result.format?.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    // Durationless MediaRecorder WebM: reduce packets as they arrive, not
    // into an in-memory CSV proportional to the recording's frame count.
    durationSeconds = 0;
    await run("ffprobe", [
      ...options,
      "-show_entries",
      "packet=pts_time,duration_time",
      "-of",
      "csv=p=0",
      inputPath,
    ], shortTask(limits), (line) => {
      const end = lastPacketEndSeconds(line);
      if (end > durationSeconds) durationSeconds = end;
    });
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("The uploaded video has an invalid duration.");
  }

  return {
    durationSeconds,
    video,
    audio,
    playback: selectPlayback(video, audio, result.format?.format_name, result.format?.tags?.major_brand),
  };
}

export function playbackOptions(probe: MediaProbe) {
  const argumentsList = [
    "-map",
    "0:v:0",
    "-c:v",
    ...(probe.playback === "encode"
      ? ["libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p"]
      : ["copy"]),
    "-movflags",
    "+faststart",
  ];

  if (probe.audio.length === 0) {
    argumentsList.push("-an");
  } else if (probe.audio.length === 1) {
    argumentsList.push(
      "-map",
      "0:a:0",
      "-c:a",
      ...(probe.audio[0]?.codec_name === "aac" ? ["copy"] : ["aac", "-b:a", "160k"]),
    );
  } else {
    const inputs = probe.audio
      .map((_, index) => `[0:a:${index}]`)
      .join("");
    argumentsList.push(
      "-filter_complex",
      `${inputs}amix=inputs=${probe.audio.length}:duration=longest:dropout_transition=2:normalize=0[aout]`,
      "-map",
      "[aout]",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
    );
  }

  return argumentsList;
}

export async function transcodeToMP4(
  inputPath: string,
  outputPath: string,
  probe: MediaProbe,
  limits: MediaLimits,
  maxOutputBytes: number,
  onProgress?: MediaProgressCallback,
) {
  await runFfmpeg([
    "-i", inputPath, ...playbackOptions(probe), "-fs", String(maxOutputBytes), outputPath,
  ], probe.durationSeconds, limits, onProgress);
  // FFmpeg may return success even when -fs stopped the muxer early.
  if ((await stat(outputPath)).size >= maxOutputBytes) {
    throw new Error("Playback exceeded the scratch space budget.");
  }
}

export async function generateThumbnail(
  inputPath: string,
  outputPath: string,
  durationSeconds: number,
  limits: MediaLimits,
) {
  const seekTime = Math.min(1, Math.max(0, durationSeconds * 0.1));
  await runFfmpeg([
    "-ss",
    seekTime.toFixed(3),
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-frames:v",
    "1",
    "-vf",
    "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    "-q:v",
    "3",
    outputPath,
  ], durationSeconds, shortTask(limits));
}

export async function generateAnimatedPreview(
  inputPath: string,
  outputPath: string,
  durationSeconds: number,
  limits: MediaLimits,
  onProgress?: MediaProgressCallback,
) {
  const previewDuration = Math.min(6, durationSeconds);
  await runFfmpeg([
    "-ss",
    Math.min(1, durationSeconds * 0.1).toFixed(3),
    "-t",
    previewDuration.toFixed(3),
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-an",
    "-vf",
    "fps=8,scale=480:480:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos",
    "-c:v",
    "libwebp",
    "-quality",
    "72",
    "-loop",
    "0",
    outputPath,
  ], previewDuration, shortTask(limits), onProgress);
}

export async function generateHLS(
  inputPath: string,
  outputDirectory: string,
  durationSeconds: number,
  limits: MediaLimits,
  onProgress?: MediaProgressCallback,
) {
  await mkdir(outputDirectory, { recursive: true });
  await runFfmpeg([
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c",
    "copy",
    "-hls_time",
    "6",
    "-hls_playlist_type",
    "vod",
    "-hls_segment_type",
    "fmp4",
    "-hls_fmp4_init_filename",
    "init.mp4",
    "-hls_segment_filename",
    path.join(outputDirectory, "segment-%05d.m4s"),
    path.join(outputDirectory, "index.m3u8"),
  ], durationSeconds, limits, onProgress);
}

async function run(
  command: "ffprobe" | "ffmpeg",
  args: string[],
  limits: MediaLimits,
  onLine: (line: string) => void,
) {
  limits.signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const child = command === "ffprobe"
      ? spawn("ffprobe", args, { stdio: ["ignore", "pipe", "pipe"], shell: false })
      : spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"], shell: false });
    let pending = "";
    let stderr = "";
    let failure: unknown;
    const stop = (error: unknown) => {
      failure ??= error;
      child.kill("SIGKILL");
    };
    const abort = () => stop(limits.signal.reason);
    limits.signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => {
      stop(new Error(`${command} timed out after ${limits.timeoutSeconds}s.`));
    }, limits.timeoutSeconds * 1000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (failure) return;
      try {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        if (pending.length > 64 * 1024) {
          throw new Error(`${command} emitted an oversized line.`);
        }
        for (const line of lines) onLine(line);
      } catch (error) {
        stop(error);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-64 * 1_024);
    });
    child.once("error", (error) => { failure ??= error; });
    // Await close, including after cancellation: stdout must be drained and
    // the child gone before deleting this attempt's scratch directory.
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      limits.signal.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      if (code !== 0) {
        return reject(new Error(`${command} failed (${signal ?? code}): ${stderr.trim()}`));
      }
      try {
        if (pending) onLine(pending);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function runFfmpeg(
  argumentsList: string[],
  durationSeconds: number,
  limits: MediaLimits,
  onProgress?: MediaProgressCallback,
) {
  const outputPath = argumentsList.at(-1);
  if (!outputPath) {
    throw new Error("ffmpeg requires an output path.");
  }

  const threads = String(limits.threads);
  let record: Record<string, string> = {};
  await run("ffmpeg", [
    "-y", "-nostdin", "-v", "error",
    "-filter_threads", threads,
    "-filter_complex_threads", threads,
    ...inputOptions(limits),
    ...argumentsList.slice(0, -1),
    "-threads", threads,
    "-progress",
    "pipe:1",
    "-nostats",
    outputPath,
  ], limits, (line) => {
    const separator = line.indexOf("=");
    if (separator < 1) return;
    const key = line.slice(0, separator);
    record[key] = line.slice(separator + 1).trim();
    if (key === "progress") {
      const progress = parseFfmpegProgress(record, durationSeconds);
      if (progress) onProgress?.(progress);
      record = {};
    }
  });
  onProgress?.({ fraction: 1, speed: null, etaSeconds: 0 });
}

/** Parses `ffprobe -show_entries packet=pts_time,duration_time -of csv=p=0`. */
export function lastPacketEndSeconds(csv: string) {
  let end = Number.NaN;
  for (const line of csv.split("\n")) {
    const [ptsValue, durationValue] = line.trim().split(",");
    const pts = Number(ptsValue);
    if (!ptsValue || !Number.isFinite(pts)) {
      continue;
    }
    const duration = Number(durationValue);
    const packetEnd = pts + (Number.isFinite(duration) ? duration : 0);
    end = Number.isNaN(end) ? packetEnd : Math.max(end, packetEnd);
  }
  return end;
}

export function parseFfmpegProgress(
  record: Record<string, string>,
  durationSeconds: number,
): MediaProgress | null {
  const outputMicroseconds = Number(record.out_time_us ?? record.out_time_ms);
  const outputSeconds = Number.isFinite(outputMicroseconds)
    ? outputMicroseconds / 1_000_000
    : parseFfmpegTime(record.out_time);
  if (!Number.isFinite(outputSeconds) || durationSeconds <= 0) {
    return null;
  }

  const speedValue = Number(record.speed?.replace(/x$/, ""));
  const speed = Number.isFinite(speedValue) && speedValue > 0 ? speedValue : null;
  const fraction =
    record.progress === "end"
      ? 1
      : Math.min(1, Math.max(0, outputSeconds / durationSeconds));
  const remainingMediaSeconds = Math.max(0, durationSeconds - outputSeconds);

  return {
    fraction,
    speed,
    etaSeconds:
      fraction === 1 ? 0 : speed === null ? null : remainingMediaSeconds / speed,
  };
}

function parseFfmpegTime(value: string | undefined) {
  if (!value) {
    return Number.NaN;
  }
  const match = value.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (!match) {
    return Number.NaN;
  }
  return (
    Number(match[1]) * 3_600 +
    Number(match[2]) * 60 +
    Number(match[3])
  );
}
