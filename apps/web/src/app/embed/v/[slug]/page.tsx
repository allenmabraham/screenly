import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";

import { getVideoBySlug } from "@/features/videos/video-service";

export const dynamic = "force-dynamic";

// Embeds may appear on arbitrary sites. Never use the visitor's session here.
const getVideo = cache((slug: string) => getVideoBySlug(slug));

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const video = await getVideo(slug);

  return {
    title: video?.title ?? "Video",
    robots: {
      index: false,
      follow: false,
    },
  };
}

export default async function EmbeddedVideoPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const video = await getVideo(slug);

  if (!video || video.status !== "ready" || !video.playbackUrl) {
    notFound();
  }

  return (
    <main className="embed-stage">
      <video
        aria-label={video.title}
        controls
        playsInline
        poster={video.thumbnailUrl ?? undefined}
        preload="metadata"
        src={video.playbackUrl}
      />
    </main>
  );
}
