import { and, eq, exists, or } from "drizzle-orm";

import { getDb } from "@/db";
import { videos, workspaceMembers, type Video } from "@/db/schema";
import { validRecordingSlug } from "./access";

export type PublicVideo = {
  slug: string;
  isPublicLink: boolean;
  title: string;
  recorderName: string;
  status: "uploading" | "processing" | "ready" | "failed";
  playbackUrl: string | null;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  viewCount: number;
  createdAt: string;
  readyAt: string | null;
  processing: PublicProcessingState | null;
};

export type PublicProcessingState = {
  stage: string | null;
  progressPercent: number | null;
  etaSeconds: number | null;
  heartbeatAt: string | null;
};

const demoVideo: PublicVideo = {
  slug: "demo1234",
  isPublicLink: true,
  title: "Welcome to Screenly",
  recorderName: "Screenly team",
  status: "ready",
  playbackUrl:
    "https://storage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
  thumbnailUrl: null,
  durationSeconds: 15,
  viewCount: 1,
  createdAt: "2026-07-19T00:00:00.000Z",
  readyAt: "2026-07-19T00:00:00.000Z",
  processing: null,
};

// An embed or an unfurl must only resolve a public link, even for a signed-in
// browser. The team slug itself never becomes an anonymous capability.
export function visibleRecording(slug: string, userId?: string) {
  const publicLink = eq(videos.publicSlug, slug);
  if (!userId) return publicLink;

  const membership = getDb()
    .select({ id: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, videos.workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    );
  return or(publicLink, and(eq(videos.slug, slug), exists(membership)));
}

export async function findRecording(slug: string, userId?: string) {
  if (!validRecordingSlug(slug)) return null;
  const [video] = await getDb()
    .select()
    .from(videos)
    .where(visibleRecording(slug, userId))
    .limit(1);
  return video ?? null;
}

export async function getVideoBySlug(slug: string, userId?: string) {
  if (slug === demoVideo.slug) {
    return demoVideo;
  }

  const video = await findRecording(slug, userId);
  return video ? toPublicVideo(video, slug) : null;
}

function toPublicVideo(video: Video, slug: string): PublicVideo {
  const base = `/api/videos/${encodeURIComponent(slug)}`;
  return {
    slug,
    isPublicLink: video.publicSlug === slug,
    title: video.title,
    recorderName: video.recorderName,
    status: video.status,
    playbackUrl: video.status === "ready" ? `${base}/playback` : null,
    thumbnailUrl: video.thumbnailObjectKey ? `${base}/thumbnail` : null,
    durationSeconds: video.durationSeconds,
    viewCount: video.viewCount,
    createdAt: video.createdAt.toISOString(),
    readyAt: video.readyAt?.toISOString() ?? null,
    processing:
      video.status === "processing"
        ? {
            stage: video.processingStage,
            progressPercent:
              video.processingProgress === null
                ? null
                : Math.round(
                    Math.min(10_000, Math.max(0, video.processingProgress)) /
                      100,
                  ),
            etaSeconds:
              video.processingEtaSeconds === null
                ? null
                : Math.max(0, video.processingEtaSeconds),
            heartbeatAt: video.processingHeartbeatAt?.toISOString() ?? null,
          }
        : null,
  };
}
