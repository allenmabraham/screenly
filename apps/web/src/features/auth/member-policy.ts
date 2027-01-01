import type { WorkspaceRole } from "@/db/schema";

export function canRemoveMember(actor: WorkspaceRole, target: WorkspaceRole) {
  return (
    (actor === "owner" && (target === "member" || target === "admin")) ||
    (actor === "admin" && target === "member")
  );
}
