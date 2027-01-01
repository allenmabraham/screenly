import { and, eq, inArray, isNull } from "drizzle-orm";

import { getDb } from "@/db";
import {
  recorderTokens,
  users,
  userSessions,
  workspaceInvitations,
  workspaceMembers,
} from "@/db/schema";

import { canRemoveMember } from "./member-policy";

export async function removeWorkspaceMember(
  workspaceId: string,
  actorId: string,
  userId: string,
): Promise<"forbidden" | "not_found" | "removed"> {
  return getDb().transaction(async (tx) => {
    // Lock both memberships in a consistent order and authorize the current
    // roles, not the roles from the cookie or an earlier request.
    const members = await tx
      .select({ userId: workspaceMembers.userId, role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          inArray(workspaceMembers.userId, [actorId, userId]),
        ),
      )
      .orderBy(workspaceMembers.userId)
      .for("update");
    const actor = members.find((member) => member.userId === actorId);
    const target = members.find((member) => member.userId === userId);
    if (!actor || actorId === userId) {
      return "forbidden";
    }
    if (!target) {
      return "not_found";
    }
    if (!canRemoveMember(actor.role, target.role)) {
      return "forbidden";
    }

    // Serialize the last-workspace check across concurrent removals.
    const [user] = await tx
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .for("no key update");
    const revokedAt = new Date();
    await tx
      .update(workspaceInvitations)
      .set({ revokedAt })
      .where(
        and(
          eq(workspaceInvitations.workspaceId, workspaceId),
          eq(workspaceInvitations.email, user.email),
          isNull(workspaceInvitations.acceptedAt),
          isNull(workspaceInvitations.revokedAt),
        ),
      );
    await tx
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
        ),
      );

    const [remaining] = await tx
      .select({ id: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId))
      .limit(1);
    if (!remaining) {
      await tx
        .update(userSessions)
        .set({ revokedAt })
        .where(
          and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)),
        );
    }
    // Retire this workspace's credentials permanently, freeing the session
    // to get a new token in a remaining workspace. Explicit blocks stay linked.
    await tx
      .update(recorderTokens)
      .set({ revokedAt, deviceSessionId: null })
      .where(
        and(
          eq(recorderTokens.workspaceId, workspaceId),
          eq(recorderTokens.createdByUserId, userId),
          isNull(recorderTokens.revokedAt),
        ),
      );
    return "removed";
  });
}
