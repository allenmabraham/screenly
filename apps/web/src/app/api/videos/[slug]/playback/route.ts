import { findRecording, getVideoBySlug } from "@/features/videos/video-service";
import { getRequestAuth } from "@/lib/session";
import { streamMedia } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  if (slug === "demo1234") {
    const demo = await getVideoBySlug(slug);
    if (demo?.playbackUrl) return Response.redirect(demo.playbackUrl, 307);
  }
  const auth = await getRequestAuth(request);
  const video = await findRecording(slug, auth?.user.id);

  if (!video || video.status !== "ready") {
    return new Response(null, { status: 404 });
  }

  return streamMedia(
    request,
    video.playbackObjectKey ?? video.sourceObjectKey,
    "video/mp4",
  );
}
