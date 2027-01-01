import { z } from "zod";

import { getVideoPreviewKey } from "@/features/videos/library-service";
import { apiErrorResponse } from "@/lib/api";
import { getRequestAuth, workspaceUnauthorizedResponse } from "@/lib/session";
import { streamMedia } from "@/lib/storage";

export const runtime = "nodejs";

const videoIdSchema = z.uuid();

/**
 * Stream the animated preview only after checking the current membership.
 */
export async function GET(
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
    const previewKey = await getVideoPreviewKey(
      authentication.workspace.id,
      videoId,
    );

    if (!previewKey) {
      return new Response(null, { status: 404 });
    }

    return await streamMedia(request, previewKey, "image/webp");
  } catch (error) {
    return apiErrorResponse(error);
  }
}
