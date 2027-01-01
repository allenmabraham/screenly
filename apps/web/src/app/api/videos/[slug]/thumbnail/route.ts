import { findRecording } from "@/features/videos/video-service";
import { getRequestAuth } from "@/lib/session";
import { streamMedia } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  const auth = await getRequestAuth(request);
  const video = await findRecording(slug, auth?.user.id);

  if (!video || video.status !== "ready" || !video.thumbnailObjectKey) {
    return new Response(null, { status: 404 });
  }

  return streamMedia(request, video.thumbnailObjectKey, "image/jpeg");
}
