import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  generateAnimatedPreview,
  generateHLS,
  generateThumbnail,
  lastPacketEndSeconds,
  parseFfmpegProgress,
  playbackOptions,
  probeMedia,
  selectPlayback,
  shouldPackageHls,
  transcodeToMP4,
} from "./media.js";

const video = { codec_name: "h264", pix_fmt: "yuv420p" };
const aac = { codec_name: "aac" };

test("only compatible MP4 can skip playback generation", () => {
  assert.equal(selectPlayback(video, [], "mov,mp4", "isom"), "source");
  assert.equal(selectPlayback(video, [aac], "mov,mp4", "mp42"), "source");
  assert.equal(selectPlayback(video, [aac], "mov,mp4", "qt  "), "remux");
  assert.equal(selectPlayback(video, [], "matroska", undefined), "remux");
  assert.equal(selectPlayback(video, [{ codec_name: "opus" }], "mp4", "isom"), "remux");
  assert.equal(selectPlayback({ ...video, pix_fmt: "yuv444p" }, [], "mp4", "isom"), "encode");
  assert.equal(selectPlayback({ codec_name: "vp9" }, [], "webm", undefined), "encode");
});

test("mixing audio copies compatible video and encodes a single AAC track", () => {
  const audio = [aac, aac];
  const playback = selectPlayback(video, audio, "mp4", "isom");
  const args = playbackOptions({ video, audio, playback, durationSeconds: 10 });
  assert.equal(args[args.indexOf("-c:v") + 1], "copy");
  assert.equal(args[args.indexOf("-c:a") + 1], "aac");
  assert.match(args.join(" "), /amix=inputs=2/);
  assert.ok(!args.includes("-crf"));
});

test("HLS requires an explicit positive threshold", () => {
  assert.equal(shouldPackageHls(86400, 0), false);
  assert.equal(shouldPackageHls(1199, 1200), false);
  assert.equal(shouldPackageHls(1200, 1200), true);
});

test("lease loss cancels probing before starting a child", async () => {
  await assert.rejects(probeMedia("missing", {
    signal: AbortSignal.abort(new Error("lease lost")), timeoutSeconds: 5, threads: 1,
  }), /lease lost/);
});

test("real ffmpeg: H.264 copy, durationless WebM encode, previews and HLS", {
  skip: spawnSync("ffmpeg", ["-version"]).error?.message,
}, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "screenly-media-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const limits = { threads: 1, timeoutSeconds: 15, signal: new AbortController().signal };
  const source = path.join(dir, "source.mp4");
  const mixed = path.join(dir, "mixed.mp4");
  const webm = path.join(dir, "live.webm");
  const encoded = path.join(dir, "encoded.mp4");
  const input = ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=1"];
  execFileSync("ffmpeg", [
    ...input, "-f", "lavfi", "-i", "sine=f=440:d=1", "-f", "lavfi", "-i", "sine=f=880:d=1",
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-threads", "1", "-c:v", "libx264", source,
  ]);
  const probe = await probeMedia(source, limits);
  assert.equal(probe.playback, "remux");
  await transcodeToMP4(source, mixed, probe, limits, 1_000_000);
  const result = await probeMedia(mixed, limits);
  assert.equal(result.playback, "source");
  assert.equal(result.audio.length, 1);
  const videoHash = (file: string) => execFileSync("ffmpeg", [
    "-v", "error", "-i", file, "-map", "0:v", "-c", "copy", "-f", "hash", "-",
  ], { encoding: "utf8" });
  assert.equal(videoHash(mixed), videoHash(source));
  await assert.rejects(transcodeToMP4(source, mixed, probe, limits, 512), /scratch space/);
  execFileSync("ffmpeg", [...input, "-threads", "1", "-c:v", "libvpx", "-live", "1", webm]);
  const webmProbe = await probeMedia(webm, limits);
  assert.equal(webmProbe.playback, "encode");
  assert.ok(Math.abs(webmProbe.durationSeconds - 1) < 0.01);
  await transcodeToMP4(webm, encoded, webmProbe, limits, 1_000_000);
  assert.equal((await probeMedia(encoded, limits)).playback, "source");
  await generateThumbnail(encoded, path.join(dir, "thumbnail.jpg"), 1, limits);
  await generateAnimatedPreview(encoded, path.join(dir, "preview.webp"), 1, limits);
  await generateHLS(encoded, dir, 1, limits);
  for (const name of ["thumbnail.jpg", "preview.webp", "index.m3u8", "segment-00000.m4s"]) {
    assert.ok((await stat(path.join(dir, name))).size > 0);
  }
  await assert.rejects(probeMedia(encoded, { ...limits, timeoutSeconds: 0.001 }), /timed out/);
});

test("durations fall back to the last packet when the container has none", () => {
  assert.equal(
    lastPacketEndSeconds("0.000000,0.033000\n2.967000,0.033000\n3.001000,0.020000\n1.500000,N/A\n"),
    3.021,
  );
  assert.equal(lastPacketEndSeconds("4.500000,N/A\n"), 4.5);
  assert.ok(Number.isNaN(lastPacketEndSeconds("")));
  assert.ok(Number.isNaN(lastPacketEndSeconds("N/A,N/A\n")));
});

test("ffmpeg progress uses output media time and processing speed", () => {
  const progress = parseFfmpegProgress(
    {
      out_time_us: "5000000",
      speed: "2.0x",
      progress: "continue",
    },
    10,
  );

  assert.deepEqual(progress, {
    fraction: 0.5,
    speed: 2,
    etaSeconds: 2.5,
  });
});

test("ffmpeg progress supports timestamp fallback and terminal records", () => {
  const progress = parseFfmpegProgress(
    {
      out_time: "00:00:03.500000",
      speed: "0.5x",
      progress: "end",
    },
    8,
  );

  assert.deepEqual(progress, {
    fraction: 1,
    speed: 0.5,
    etaSeconds: 0,
  });
  assert.equal(parseFfmpegProgress({}, 8), null);
});
