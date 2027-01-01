import { randomBytes, randomUUID } from "node:crypto";

import { z } from "zod";

import { getDb } from "@/db";
import { videos } from "@/db/schema";
import {
  apiErrorResponse,
  authenticateUploadRequest,
  unauthorizedResponse,
} from "@/lib/api";
import { getPublicAppUrl, getServerEnv } from "@/lib/env";
import { calculatePartSize } from "@/lib/upload-parts";
import { abortMultipartUpload, createMultipartUpload } from "@/lib/storage";

export const runtime = "nodejs";

const initiateUploadSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  contentType: z
    .string()
    .trim()
    .refine(
      (value) =>
        value.startsWith("video/") || value === "application/octet-stream",
      "Only video uploads are supported.",
    ),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(100 * 1024 * 1024 * 1024),
  title: z.string().trim().min(1).max(240).optional(),
  recorderName: z.string().trim().min(1).max(120).optional(),
});

export async function POST(request: Request) {
  const authentication = await authenticateUploadRequest(request);
  if (!authentication) {
    return unauthorizedResponse();
  }

  let objectKey: string | undefined;
  let multipartUploadId: string | undefined;

  try {
    const input = initiateUploadSchema.parse(await request.json());
    const limit = getServerEnv().MAX_RECORDING_BYTES;
    if (input.sizeBytes > limit) {
      return Response.json(
        {
          error: {
            code: "recording_too_large",
            message: `This server accepts recordings up to ${Math.floor(limit / 1024 ** 2)} MiB. Your local file has not been uploaded.`,
          },
        },
        { status: 413 },
      );
    }
    const videoId = randomUUID();
    const slug = randomBytes(9).toString("base64url");
    const title = input.title ?? titleFromFileName(input.fileName);
    const extension = safeExtension(input.fileName);
    objectKey = `source/${videoId}/recording${extension}`;
    const partSizeBytes = calculatePartSize(input.sizeBytes);

    multipartUploadId = await createMultipartUpload({
      key: objectKey,
      contentType: input.contentType,
      title,
    });

    await getDb()
      .insert(videos)
      .values({
        id: videoId,
        workspaceId: authentication.workspaceId,
        slug,
        title,
        // The credential label identifies the machine, never the public author.
        recorderName: input.recorderName ?? "Screenly user",
        ownerUserId: authentication.ownerUserId,
        sourceObjectKey: objectKey,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        multipartUploadId,
      });

    const appUrl = getPublicAppUrl(request);

    return Response.json(
      {
        videoId,
        slug,
        shareUrl: `${appUrl}/v/${slug}`,
        uploadId: multipartUploadId,
        partSizeBytes,
        partCount: Math.ceil(input.sizeBytes / partSizeBytes),
      },
      { status: 201 },
    );
  } catch (error) {
    if (objectKey && multipartUploadId) {
      await abortMultipartUpload({
        key: objectKey,
        uploadId: multipartUploadId,
      }).catch((abortError) => {
        console.error("Failed to clean up multipart upload", abortError);
      });
    }

    return apiErrorResponse(error);
  }
}

function titleFromFileName(fileName: string) {
  const withoutExtension = fileName.replace(/\.[^.]+$/, "");
  return withoutExtension || "Untitled recording";
}

function safeExtension(fileName: string) {
  const match = fileName.toLowerCase().match(/\.(mp4|mov|m4v|webm)$/);
  return match?.[0] ?? ".mp4";
}
