import { z } from "zod";

import {
  deleteVideo,
  mayManageVideo,
  renameVideo,
  setPublicLink,
} from "@/features/videos/library-service";
import { retryProcessing } from "@/features/videos/processing-service";
import { apiErrorResponse } from "@/lib/api";
import { getRequestAuth, workspaceUnauthorizedResponse } from "@/lib/session";

export const runtime = "nodejs";

const videoIdSchema = z.uuid();
const renameSchema = z.object({
  title: z.string().trim().min(1).max(240),
});

const actionSchema = z.object({
  action: z.enum(["createPublicLink", "revokePublicLink", "retryProcessing"]),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  const auth = await getRequestAuth(request);
  if (!auth) return workspaceUnauthorizedResponse();
  try {
    const videoId = videoIdSchema.parse((await params).videoId);
    const { action } = actionSchema.parse(await request.json());
    if (!(await mayManageVideo(auth, videoId))) return notFoundResponse();
    if (action === "retryProcessing") {
      const queued = await retryProcessing(auth.workspace.id, videoId);
      return queued
        ? Response.json({ status: "processing" }, { status: 202 })
        : Response.json({ error: { code: "not_failed" } }, { status: 409 });
    }
    const result = await setPublicLink(
      auth.workspace.id,
      videoId,
      action === "createPublicLink",
    );
    return result
      ? Response.json(result, {
          headers: { "Cache-Control": "private, no-store" },
        })
      : notFoundResponse();
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  const authentication = await getRequestAuth(request);
  if (!authentication) {
    return workspaceUnauthorizedResponse();
  }

  try {
    const { videoId: rawVideoId } = await params;
    const videoId = videoIdSchema.parse(rawVideoId);
    const { title } = renameSchema.parse(await request.json());
    const video = await renameVideo(
      authentication.workspace.id,
      videoId,
      title,
    );

    if (!video) {
      return notFoundResponse();
    }

    return Response.json(video);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  const authentication = await getRequestAuth(request);
  if (!authentication) {
    return workspaceUnauthorizedResponse();
  }

  try {
    const { videoId: rawVideoId } = await params;
    const videoId = videoIdSchema.parse(rawVideoId);
    if (!(await mayManageVideo(authentication, videoId)))
      return notFoundResponse();
    const deleted = await deleteVideo(authentication.workspace.id, videoId);

    return deleted ? new Response(null, { status: 204 }) : notFoundResponse();
  } catch (error) {
    return apiErrorResponse(error);
  }
}

function notFoundResponse() {
  return Response.json(
    {
      error: {
        code: "video_not_found",
        message: "The video does not exist.",
      },
    },
    { status: 404 },
  );
}
