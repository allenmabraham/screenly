import { createHash, randomBytes } from "node:crypto";

import { and, desc, eq, exists, gt, isNull, lt, or } from "drizzle-orm";

import { getDb } from "@/db";
import { recorderTokens, userSessions, workspaceMembers } from "@/db/schema";

import {
  canManageWorkspace,
  getUserWorkspace,
  type AuthTransaction,
} from "./users";

const LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1_000;

export async function createRecorderToken(
  workspaceId: string,
  name: string,
  createdByUserId: string,
) {
  return getDb().transaction(async (tx) => {
    const workspace = await getUserWorkspace(createdByUserId, workspaceId, tx);
    if (!workspace || !canManageWorkspace(workspace.role)) {
      return null;
    }
    return issueRecorderToken(tx, workspaceId, name, createdByUserId);
  });
}

export async function issueRecorderToken(
  tx: AuthTransaction,
  workspaceId: string,
  name: string,
  createdByUserId: string,
  deviceSessionId?: string,
) {
  const secret = randomBytes(32).toString("base64url");
  const prefix = secret.slice(0, 8);
  const token = `screenly_${prefix}_${secret}`;
  const values = {
    workspaceId,
    createdByUserId,
    name,
    tokenPrefix: prefix,
    tokenHash: hashToken(token),
  };
  // PostgreSQL treats null session IDs as distinct for manual credentials.
  // Never let a switch reactivate an explicitly revoked device token.
  const [record] = await tx
    .insert(recorderTokens)
    .values({ ...values, deviceSessionId })
    .onConflictDoUpdate({
      target: recorderTokens.deviceSessionId,
      set: {
        ...values,
        createdAt: new Date(),
        lastUsedAt: null,
      },
      setWhere: and(
        eq(recorderTokens.createdByUserId, createdByUserId),
        isNull(recorderTokens.revokedAt),
      ),
    })
    .returning({
      id: recorderTokens.id,
      name: recorderTokens.name,
      tokenPrefix: recorderTokens.tokenPrefix,
      createdAt: recorderTokens.createdAt,
    });

  if (!record) {
    return null;
  }

  return {
    ...record,
    createdAt: record.createdAt.toISOString(),
    token,
  };
}

function activeRecorderToken() {
  const db = getDb();
  return and(
    isNull(recorderTokens.revokedAt),
    or(
      isNull(recorderTokens.createdByUserId),
      exists(
        db
          .select({ id: workspaceMembers.userId })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, recorderTokens.workspaceId),
              eq(workspaceMembers.userId, recorderTokens.createdByUserId),
            ),
          ),
      ),
    ),
    or(
      isNull(recorderTokens.deviceSessionId),
      exists(
        db
          .select({ id: userSessions.id })
          .from(userSessions)
          .where(
            and(
              eq(userSessions.id, recorderTokens.deviceSessionId),
              eq(userSessions.userId, recorderTokens.createdByUserId),
              isNull(userSessions.revokedAt),
              gt(userSessions.expiresAt, new Date()),
            ),
          ),
      ),
    ),
  );
}

export async function listRecorderTokens(workspaceId: string) {
  const rows = await getDb()
    .select({
      id: recorderTokens.id,
      name: recorderTokens.name,
      tokenPrefix: recorderTokens.tokenPrefix,
      createdAt: recorderTokens.createdAt,
      lastUsedAt: recorderTokens.lastUsedAt,
    })
    .from(recorderTokens)
    .where(
      and(eq(recorderTokens.workspaceId, workspaceId), activeRecorderToken()),
    )
    .orderBy(desc(recorderTokens.createdAt));

  return rows.map((row) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  }));
}

export async function revokeRecorderToken(workspaceId: string, id: string) {
  const [record] = await getDb()
    .update(recorderTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(recorderTokens.id, id),
        eq(recorderTokens.workspaceId, workspaceId),
        isNull(recorderTokens.revokedAt),
      ),
    )
    .returning({ id: recorderTokens.id });

  return Boolean(record);
}

export async function revokeDeviceRecorderToken(
  tx: AuthTransaction,
  userId: string,
  sessionId: string,
) {
  await tx
    .update(recorderTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(recorderTokens.createdByUserId, userId),
        eq(recorderTokens.deviceSessionId, sessionId),
        isNull(recorderTokens.revokedAt),
      ),
    );
}

export async function authenticateRecorderToken(token: string) {
  const tokenHash = hashToken(token);
  const [record] = await getDb()
    .select({
      id: recorderTokens.id,
      name: recorderTokens.name,
      workspaceId: recorderTokens.workspaceId,
      createdByUserId: recorderTokens.createdByUserId,
      lastUsedAt: recorderTokens.lastUsedAt,
    })
    .from(recorderTokens)
    .where(and(eq(recorderTokens.tokenHash, tokenHash), activeRecorderToken()))
    .limit(1);

  if (!record) {
    return null;
  }

  const staleBefore = new Date(Date.now() - LAST_USED_WRITE_INTERVAL_MS);
  await getDb()
    .update(recorderTokens)
    .set({ lastUsedAt: new Date() })
    .where(
      and(
        eq(recorderTokens.id, record.id),
        eq(recorderTokens.tokenHash, tokenHash),
        or(
          isNull(recorderTokens.lastUsedAt),
          lt(recorderTokens.lastUsedAt, staleBefore),
        ),
      ),
    );

  return {
    name: record.name,
    workspaceId: record.workspaceId,
    createdByUserId: record.createdByUserId,
  };
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
