import { apiErrorResponse } from "@/lib/api";
import { getVideoBySlug } from "@/features/videos/video-service";
import { getRequestAuth } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  try {
    const { slug } = await params;
    const auth = await getRequestAuth(request);
    const video = await getVideoBySlug(slug, auth?.user.id);

    if (!video) {
      return Response.json(
        {
          error: {
            code: "video_not_found",
            message: "This video does not exist or has been removed.",
          },
        },
        { status: 404 },
      );
    }

    return Response.json(video, {
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
