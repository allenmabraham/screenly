import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "@/db";
import { videos } from "@/db/schema";
import {
  apiErrorResponse,
  authenticateUploadRequest,
  unauthorizedResponse,
} from "@/lib/api";
import {
  completeMultipartUpload,
  deleteObjects,
  objectSize,
} from "@/lib/storage";
import { dispatchAndMarkProcessing } from "@/features/videos/processing-service";
import { completePartList } from "@/lib/upload-parts";

export const runtime = "nodejs";
// Completing a large multipart upload plus dispatching the processing job can
// exceed serverless defaults; allow up to a minute on platforms like Vercel.
export const maxDuration = 60;

const completeUploadSchema = z.object({
  parts: z
    .array(
      z.object({
        partNumber: z.number().int().min(1).max(10_000),
        etag: z.string().trim().min(1).max(256),
      }),
    )
    .min(1)
    .max(10_000)
    .refine(
      (parts) =>
        new Set(parts.map((part) => part.partNumber)).size === parts.length,
      "Part numbers must be unique.",
    ),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  const authentication = await authenticateUploadRequest(request);
  if (!authentication) {
    return unauthorizedResponse();
  }

  try {
    const { videoId } = await params;
    const input = completeUploadSchema.parse(await request.json());
    const [video] = await getDb()
      .select()
      .from(videos)
      .where(
        and(
          eq(videos.id, videoId),
          eq(videos.workspaceId, authentication.workspaceId),
        ),
      )
      .limit(1);

    if (!video || video.ownerUserId !== authentication.ownerUserId) {
      return Response.json(
        {
          error: {
            code: "video_not_found",
            message: "The upload does not exist.",
          },
        },
        { status: 404 },
      );
    }

    if (video.status !== "uploading" || !video.multipartUploadId) {
      if (video.status === "processing") {
        if (!video.processingDispatchedAt) {
          await dispatchAndMarkProcessing(video.id);
        }
        return Response.json({
          videoId: video.id,
          slug: video.slug,
          status: video.status,
        });
      }

      if (video.status === "ready") {
        return Response.json({
          videoId: video.id,
          slug: video.slug,
          status: video.status,
        });
      }

      return Response.json(
        {
          error: {
            code: "upload_not_active",
            message: "The multipart upload is no longer active.",
          },
        },
        { status: 409 },
      );
    }

    const sorted = input.parts.sort(
      (left, right) => left.partNumber - right.partNumber,
    );
    if (!completePartList(video.sizeBytes, sorted)) {
      return Response.json(
        {
          error: {
            code: "incomplete_upload",
            message: "The recording is missing parts.",
          },
        },
        { status: 400 },
      );
    }
    const parts = sorted.map((part) => ({
      PartNumber: part.partNumber,
      ETag: part.etag,
    }));

    let completionError: unknown;
    try {
      await completeMultipartUpload({
        key: video.sourceObjectKey,
        uploadId: video.multipartUploadId,
        parts,
      });
    } catch (error) {
      // Completion may have succeeded even if its response was lost.
      completionError = error;
    }
    const size = await objectSize(video.sourceObjectKey);
    if (size === null)
      throw completionError ?? new Error("Completed upload unavailable");
    if (size !== video.sizeBytes) {
      await deleteObjects([video.sourceObjectKey]);
      await getDb()
        .delete(videos)
        .where(and(eq(videos.id, video.id), eq(videos.status, "uploading")));
      return Response.json(
        {
          error: {
            code: "size_mismatch",
            message:
              "Uploaded size differs from the recording. Restart the upload.",
          },
        },
        { status: 422 },
      );
    }

    const now = new Date();
    const [queued] = await getDb()
      .update(videos)
      .set({
        status: "processing",
        multipartUploadId: null,
        processingStage: "queued",
        processingProgress: 0,
        processingEtaSeconds: null,
        processingStartedAt: null,
        processingHeartbeatAt: null,
        uploadedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(videos.id, video.id),
          eq(videos.workspaceId, authentication.workspaceId),
          eq(videos.status, "uploading"),
        ),
      )
      .returning({ id: videos.id });

    if (queued) await dispatchAndMarkProcessing(video.id);

    return Response.json(
      {
        videoId: video.id,
        slug: video.slug,
        status: "processing",
      },
      { status: 202 },
    );
  } catch (error) {
    return apiErrorResponse(error);
  }
}
