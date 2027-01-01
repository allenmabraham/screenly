import { and, eq, isNull } from "drizzle-orm";

import { getDb } from "@/db";
import { videoProcessingAttempts, videos } from "@/db/schema";
import { dispatchProcessingJob } from "@/lib/processing";

export async function dispatchAndMarkProcessing(videoId: string) {
  if (await dispatchProcessingJob(videoId)) {
    await getDb()
      .update(videos)
      .set({ processingDispatchedAt: new Date(), updatedAt: new Date() })
      .where(eq(videos.id, videoId));
  }
}

export async function retryProcessing(workspaceId: string, videoId: string) {
  // The pool must never see a queued row with its old exhausted attempt count.
  const queued = await getDb().transaction(async (tx) => {
    const [video] = await tx
      .update(videos)
      .set({
        status: "processing",
        processingStage: "queued",
        processingError: null,
        processingProgress: 0,
        processingEtaSeconds: null,
        processingDispatchedAt: null,
        processingStartedAt: null,
        processingHeartbeatAt: null,
        processingLeaseId: null,
        processingLeaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(videos.id, videoId),
          eq(videos.workspaceId, workspaceId),
          eq(videos.status, "failed"),
        ),
      )
      .returning({ id: videos.id });
    if (!video) return false;
    await tx
      .delete(videoProcessingAttempts)
      .where(eq(videoProcessingAttempts.videoId, videoId));
    return true;
  });
  if (!queued) return false;

  try {
    await dispatchAndMarkProcessing(videoId);
  } catch (error) {
    // A job that already claimed the row owns it, even if dispatch timed out.
    await getDb()
      .update(videos)
      .set({
        status: "failed",
        processingStage: "failed",
        processingError: "Could not dispatch processing. Try again.",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(videos.id, videoId),
          eq(videos.status, "processing"),
          isNull(videos.processingStartedAt),
        ),
      );
    throw error;
  }
  return true;
}
