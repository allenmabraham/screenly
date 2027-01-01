import type { WorkspaceRole } from "@/db/schema";

export function canManageRecording(
  role: WorkspaceRole,
  userId: string,
  ownerUserId: string | null,
) {
  // Unattributed legacy and bootstrap uploads are managed by admins only.
  return role === "owner" || role === "admin" || ownerUserId === userId;
}

export function recordingPath(slug: string) {
  return `/v/${encodeURIComponent(slug)}`;
}

export function validRecordingSlug(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,16}$/.test(value);
}
