import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import { getConfig, type WorkerConfig } from "./config.js";
import { VideoRepository, type VideoJob } from "./database.js";
import {
  generateAnimatedPreview,
  generateHLS,
  generateThumbnail,
  probeMedia,
  shouldPackageHls,
  transcodeToMP4,
} from "./media.js";
import {
  createStagePlan,
  ProcessingProgressReporter,
  TransferRateEstimator,
} from "./progress.js";
import { assertScratchSpace } from "./scratch-space.js";
import { SlackNotifier } from "./slack.js";
import { ObjectStorage } from "./storage.js";
import {
  isFinalProcessingAttempt,
  runWorkerLoop,
  type WorkerLoopEvent,
} from "./worker-loop.js";

async function main() {
  const config = getConfig();
  if (config.VIDEO_ID) {
    await runSingleVideo(config, config.VIDEO_ID);
    return;
  }

  await runWorkerPool(config);
}

type ProcessorContext = ReturnType<typeof createProcessorContext>;

type ClaimedVideo = {
  video: VideoJob;
  leaseID: string;
};

function createProcessorContext(config: WorkerConfig) {
  const repository = new VideoRepository(config);
  const storage = new ObjectStorage(config);
  const slackNotifier =
    config.APP_URL && config.SLACK_BOT_TOKEN
      ? new SlackNotifier(
          repository,
          config.APP_URL,
          config.SLACK_BOT_TOKEN,
        )
      : null;

  return { config, repository, storage, slackNotifier };
}

async function runSingleVideo(config: WorkerConfig, videoID: string) {
  const context = createProcessorContext(config);
  const { repository, slackNotifier } = context;
  try {
    const leaseID = randomUUID();
    let video = await repository.claim(
      videoID,
      leaseID,
      config.PROCESSING_MAX_ATTEMPTS,
    );

    for (let attempt = 0; !video && attempt < 7; attempt += 1) {
      const exhaustedVideoIDs = await repository.failExhausted(
        config.PROCESSING_MAX_ATTEMPTS,
      );
      await Promise.all(
        exhaustedVideoIDs.map((exhaustedVideoID) =>
          slackNotifier?.refreshVideo(exhaustedVideoID).catch((error) => {
            logSlackRefreshError(exhaustedVideoID, error);
          }),
        ),
      );
      if ((await repository.getVideoStatus(videoID)) !== "processing") {
        break;
      }
      await sleep(5_000);
      video = await repository.claim(
        videoID,
        leaseID,
        config.PROCESSING_MAX_ATTEMPTS,
      );
    }

    if (!video) {
      await slackNotifier?.refreshVideo(videoID);
      console.log(
        JSON.stringify({
          level: "info",
          message: "Video is already being processed or no longer needs work.",
          videoID,
        }),
      );
      return;
    }

    await processClaimedVideo(context, video, leaseID);
  } finally {
    await repository.close();
  }
}

async function runWorkerPool(config: WorkerConfig) {
  const context = createProcessorContext(config);
  const { repository, slackNotifier } = context;
  const shutdown = new AbortController();
  let nextSlackRetryAt = 0;
  const requestShutdown = () => shutdown.abort();
  process.once("SIGINT", requestShutdown);
  process.once("SIGTERM", requestShutdown);

  console.log(
    JSON.stringify({
      level: "info",
      message: "Warm processing worker pool started.",
      pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
      maxAttempts: config.PROCESSING_MAX_ATTEMPTS,
    }),
  );

  try {
    await runWorkerLoop<ClaimedVideo>({
      claim: async () => {
        const exhaustedVideoIDs = await repository.failExhausted(
          config.PROCESSING_MAX_ATTEMPTS,
        );
        await Promise.all(
          exhaustedVideoIDs.map((videoID) =>
            slackNotifier?.refreshVideo(videoID).catch((error) => {
              logSlackRefreshError(videoID, error);
            }),
          ),
        );
        const leaseID = randomUUID();
        const video = await repository.claimNext(
          leaseID,
          config.PROCESSING_MAX_ATTEMPTS,
        );
        if (!video) {
          if (slackNotifier && Date.now() >= nextSlackRetryAt) {
            nextSlackRetryAt = Date.now() + 30_000;
            await slackNotifier.retryOneFailedUnfurl().catch((error) => {
              logSlackRefreshError(null, error);
            });
          }
          return null;
        }
        logClaim(video);
        return { video, leaseID };
      },
      process: async (work) => {
        await processClaimedVideo(
          context,
          work.video,
          work.leaseID,
        );
      },
      reclaim: async (work) => {
        const leaseID = randomUUID();
        const video = await repository.claim(
          work.video.id,
          leaseID,
          config.PROCESSING_MAX_ATTEMPTS,
        );
        if (!video) {
          return null;
        }
        logClaim(video, true);
        return { video, leaseID };
      },
      pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
      maxAttempts: config.PROCESSING_MAX_ATTEMPTS,
      signal: shutdown.signal,
      log: logWorkerLoopEvent,
    });
  } finally {
    process.off("SIGINT", requestShutdown);
    process.off("SIGTERM", requestShutdown);
    await repository.close();
  }
}

async function processClaimedVideo(
  context: ProcessorContext,
  video: VideoJob,
  leaseID: string,
) {
  const { config, repository, storage, slackNotifier } = context;
  const progress = new ProcessingProgressReporter((update) =>
    repository.updateProgress({
      videoID: video.id,
      leaseID,
      ...update,
    }),
  );
    const mediaLimits = {
      threads: config.FFMPEG_THREADS,
      timeoutSeconds: config.FFMPEG_TIMEOUT_SECONDS,
      signal: progress.abortSignal,
    };
    const workDirectory = path.resolve(
      config.PROCESSING_TEMP_DIR,
      `${video.id}-${leaseID}`,
    );
    const sourceExtension = path.extname(video.sourceObjectKey) || ".mp4";
    const sourcePath = path.join(workDirectory, `source${sourceExtension}`);
    const playbackPath = path.join(workDirectory, "playback.mp4");
    const thumbnailPath = path.join(workDirectory, "thumbnail.jpg");
    const previewPath = path.join(workDirectory, "preview.webp");
    const hlsDirectory = path.join(workDirectory, "hls");
    const attemptsPrefix = `processed/${video.id}/attempts`;
    // Attempt-scoped keys fence object storage as well as the database lease:
    // a stale worker can never overwrite assets produced by the winning lease.
    const objectPrefix = `${attemptsPrefix}/${leaseID}`;
    let processingCompleted = false;

    try {
      // Only the committed winner can sweep other leases' objects. An expired
      // worker may resume here after a newer lease already published its files.
      if (
        !Number.isSafeInteger(video.sizeBytes) ||
        video.sizeBytes < 1 ||
        video.sizeBytes > config.MAX_RECORDING_BYTES
      ) {
        throw new Error(
          `Invalid recording size; MAX_RECORDING_BYTES is ${config.MAX_RECORDING_BYTES}.`,
        );
      }
      await mkdir(workDirectory, { recursive: true, mode: 0o700 });
      await assertScratchSpace(workDirectory, video.sizeBytes);
      await progress.beginStage("downloading");
      console.log(
        JSON.stringify({
          level: "info",
          message: "Downloading source recording.",
          videoID: video.id,
        }),
      );
      const downloadRate = new TransferRateEstimator();
      await storage.download(
        video.sourceObjectKey,
        sourcePath,
        video.sizeBytes,
        (transferredBytes, totalBytes) => {
          const measurement = downloadRate.sample(
            transferredBytes,
            totalBytes || video.sizeBytes,
          );
          // The media duration is not known yet, so a download-only ETA would
          // understate the full processing time.
          progress.report(measurement.fraction, null);
        },
        progress.abortSignal,
      );
      await progress.completeStage();

      await progress.beginStage("inspecting");
      const sourceProbe = await probeMedia(sourcePath, mediaLimits);
      const needsHls = shouldPackageHls(
        sourceProbe.durationSeconds,
        config.HLS_THRESHOLD_SECONDS,
      );
      await repository.setDuration(
        video.id,
        leaseID,
        sourceProbe.durationSeconds,
      );
      progress.configurePlan(
        createStagePlan({
          durationSeconds: sourceProbe.durationSeconds,
          sizeBytes: video.sizeBytes,
          playback: sourceProbe.playback,
          needsHls,
        }),
      );
      progress.report(1, null, true);
      await progress.completeStage();
      let finalPlaybackPath = sourcePath;
      let playbackObjectKey = video.sourceObjectKey;
      let playbackProbe = sourceProbe;

      if (sourceProbe.playback !== "source") {
        await progress.beginStage("transcoding");
        const remainingBytes = await assertScratchSpace(workDirectory, video.sizeBytes);
        console.log(
          JSON.stringify({
            level: "info",
            message: "Preparing recording for browser playback.",
            playback: sourceProbe.playback,
            videoID: video.id,
            audioTracks: sourceProbe.audio.length,
          }),
        );
        await transcodeToMP4(
          sourcePath,
          playbackPath,
          sourceProbe,
          mediaLimits,
          Math.min(remainingBytes, 2 * config.MAX_RECORDING_BYTES),
          (measurement) => {
            progress.report(
              measurement.fraction,
              measurement.etaSeconds,
            );
          },
        );
        playbackProbe = await probeMedia(playbackPath, mediaLimits);
        if (playbackProbe.playback !== "source") {
          throw new Error("Generated playback is not a compatible MP4.");
        }
        await rm(sourcePath);
        await progress.completeStage();
        finalPlaybackPath = playbackPath;
        playbackObjectKey = `${objectPrefix}/video.mp4`;
        await progress.beginStage("uploading_playback");
        const playbackUploadRate = new TransferRateEstimator();
        await storage.uploadFile(
          playbackPath,
          playbackObjectKey,
          (transferredBytes, totalBytes) => {
            const measurement = playbackUploadRate.sample(
              transferredBytes,
              totalBytes,
            );
            progress.report(
              measurement.fraction,
              measurement.etaSeconds,
            );
          },
          progress.abortSignal,
        );
        await progress.completeStage();
      }

      await progress.beginStage("generating_preview");
      // Keep a single decoder resident, even for high-resolution recordings.
      await generateThumbnail(
        finalPlaybackPath,
        thumbnailPath,
        playbackProbe.durationSeconds,
        mediaLimits,
      );
      await generateAnimatedPreview(
        finalPlaybackPath,
        previewPath,
        playbackProbe.durationSeconds,
        mediaLimits,
        (measurement) => {
          progress.report(measurement.fraction, measurement.etaSeconds);
        },
      );
      await progress.completeStage();

      const thumbnailObjectKey = `${objectPrefix}/thumbnail.jpg`;
      const previewObjectKey = `${objectPrefix}/preview.webp`;
      const [thumbnailFile, previewFile] = await Promise.all([
        stat(thumbnailPath),
        stat(previewPath),
      ]);
      const assetTotalBytes = thumbnailFile.size + previewFile.size;
      const assetUploadRate = new TransferRateEstimator();
      await progress.beginStage("uploading_assets");
      // Complete each upload before starting another so cleanup cannot race
      // a still-running PUT on failure.
      for (const [file, key, offset] of [
        [thumbnailPath, thumbnailObjectKey, 0],
        [previewPath, previewObjectKey, thumbnailFile.size],
      ] as const) {
        await storage.uploadFile(
          file,
          key,
          (transferredBytes) => {
            const measurement = assetUploadRate.sample(
              offset + transferredBytes,
              assetTotalBytes,
            );
            progress.report(measurement.fraction, measurement.etaSeconds);
          },
          progress.abortSignal,
        );
      }
      await progress.completeStage();

      let hlsManifestObjectKey: string | null = null;
      if (needsHls) {
        await progress.beginStage("packaging_hls");
        await assertScratchSpace(workDirectory, (await stat(finalPlaybackPath)).size);
        await generateHLS(
          finalPlaybackPath,
          hlsDirectory,
          playbackProbe.durationSeconds,
          mediaLimits,
          (measurement) => {
            progress.report(
              measurement.fraction * 0.8,
              measurement.etaSeconds,
            );
          },
        );
        const hlsUploadRate = new TransferRateEstimator();
        await storage.uploadDirectory(
          hlsDirectory,
          `${objectPrefix}/hls`,
          (transferredBytes, totalBytes) => {
            const measurement = hlsUploadRate.sample(
              transferredBytes,
              totalBytes,
            );
            progress.report(
              0.8 + measurement.fraction * 0.2,
              measurement.etaSeconds,
            );
          },
          progress.abortSignal,
        );
        await progress.completeStage();
        hlsManifestObjectKey = `${objectPrefix}/hls/index.m3u8`;
      }

      await progress.beginStage("finalizing");
      progress.report(1, 0, true);
      await progress.close();
      await repository.complete({
        videoID: video.id,
        leaseID,
        playbackObjectKey,
        thumbnailObjectKey,
        previewObjectKey,
        hlsManifestObjectKey,
        durationSeconds: playbackProbe.durationSeconds,
      });
      processingCompleted = true;
      await storage
        .deletePrefix(`${attemptsPrefix}/`, `${objectPrefix}/`)
        .catch((storageError) => {
          logAttemptCleanupError(video.id, storageError);
        });
      await slackNotifier?.refreshVideo(video.id).catch((error) => {
        logSlackRefreshError(video.id, error);
      });

      console.log(
        JSON.stringify({
          level: "info",
          message: "Video processing completed.",
          videoID: video.id,
          durationSeconds: playbackProbe.durationSeconds,
          transcoded: sourceProbe.playback === "encode",
          playback: sourceProbe.playback,
          generatedHLS: Boolean(hlsManifestObjectKey),
        }),
      );
    } catch (error) {
      progress.stop();
      let processingError = error;
      try {
        await progress.flush();
      } catch (progressError) {
        processingError = progressError;
      }
      if (!processingCompleted) {
        const isFinalAttempt = isFinalProcessingAttempt(
          video.processingAttempts,
          config.PROCESSING_MAX_ATTEMPTS,
        );
        try {
          if (isFinalAttempt) {
            await repository.fail(video.id, leaseID, processingError);
          } else {
            await repository.releaseForRetry(
              video.id,
              leaseID,
              processingError,
            );
          }
        } catch (transitionError) {
          processingError = transitionError;
        }
        let attemptCommitted = true;
        try {
          attemptCommitted = await repository.isAttemptCommitted(
            video.id,
            objectPrefix,
          );
        } catch (commitCheckError) {
          logAttemptCleanupError(video.id, commitCheckError);
        }
        if (!attemptCommitted) {
          await storage
            .deletePrefix(`${objectPrefix}/`)
            .catch((storageError) => {
              logAttemptCleanupError(video.id, storageError);
            });
        }
        if (isFinalAttempt) {
          await slackNotifier?.refreshVideo(video.id).catch((slackError) => {
            logSlackRefreshError(video.id, slackError);
          });
        }
      }
      throw processingError;
    } finally {
      await rm(workDirectory, { recursive: true, force: true });
    }
}

function logClaim(video: VideoJob, retry = false) {
  console.log(
    JSON.stringify({
      level: "info",
      message: retry
        ? "Retrying video in warm processing worker."
        : "Claimed video in warm processing worker.",
      videoID: video.id,
      processingAttempt: video.processingAttempts,
      queueLatencyMs: video.queuedAt
        ? Math.max(0, Date.now() - video.queuedAt.getTime())
        : null,
    }),
  );
}

function logWorkerLoopEvent(
  event: WorkerLoopEvent<ClaimedVideo>,
) {
  const error = "error" in event ? event.error : null;
  const videoID =
    event.type === "claim_failed" ? null : event.work.video.id;
  console.error(
    JSON.stringify({
      level: "error",
      message:
        event.type === "claim_failed"
          ? "Warm processing worker could not poll the queue."
          : event.type === "reclaim_failed"
            ? "Warm processing worker could not reclaim a video after failure."
            : event.type === "retry_unavailable"
              ? "Warm processing worker could not reclaim a failed video."
              : "Warm processing worker attempt failed.",
      videoID,
      attempt: "attempt" in event ? event.attempt : undefined,
      maxAttempts:
        "maxAttempts" in event ? event.maxAttempts : undefined,
      error:
        error instanceof Error
          ? error.message
          : error === null
            ? undefined
            : String(error),
    }),
  );
}

function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function logSlackRefreshError(videoID: string | null, error: unknown) {
  console.error(
    JSON.stringify({
      level: "error",
      message: "Could not update failed Slack video unfurls.",
      videoID,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

function logAttemptCleanupError(videoID: string, error: unknown) {
  console.error(
    JSON.stringify({
      level: "error",
      message: "Could not clean up stale processing attempt assets.",
      videoID,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      level: "error",
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    }),
  );
  process.exitCode = 1;
});
