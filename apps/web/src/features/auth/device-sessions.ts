import { createHash, randomBytes } from "node:crypto";

import { and, eq, gt, isNull } from "drizzle-orm";

import { getDb } from "@/db";
import { users, userSessions } from "@/db/schema";

import {
  issueRecorderToken,
  revokeDeviceRecorderToken,
} from "./recorder-tokens";
import { getUserWorkspace } from "./users";

const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1_000;

export async function createDeviceSession(
  userId: string,
  deviceName: string,
  workspaceId: string,
) {
  const token = `screenly_user_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);
  return getDb().transaction(async (tx) => {
    const activeWorkspace = await getUserWorkspace(userId, workspaceId, tx);
    if (!activeWorkspace) {
      return null;
    }

    const [session] = await tx
      .insert(userSessions)
      .values({
        userId,
        tokenHash: hashOpaqueToken(token),
        deviceName,
        expiresAt,
      })
      .returning({ id: userSessions.id });

    const recorderToken = await issueRecorderToken(
      tx,
      workspaceId,
      deviceName,
      userId,
      session.id,
    );
    if (!recorderToken) {
      throw new Error("The recorder token could not be created.");
    }
    return {
      sessionToken: token,
      sessionExpiresAt: expiresAt.toISOString(),
      activeWorkspace,
      recorderToken,
    };
  });
}

export async function switchDeviceWorkspace(
  userId: string,
  sessionId: string,
  workspaceId: string,
) {
  return getDb().transaction(async (tx) => {
    const activeWorkspace = await getUserWorkspace(userId, workspaceId, tx);
    if (!activeWorkspace) {
      return null;
    }

    // Serialize rotation with logout, using the authenticated device's name.
    const [session] = await tx
      .select({ deviceName: userSessions.deviceName })
      .from(userSessions)
      .where(
        and(
          eq(userSessions.id, sessionId),
          eq(userSessions.userId, userId),
          isNull(userSessions.revokedAt),
          gt(userSessions.expiresAt, new Date()),
        ),
      )
      .for("update");
    if (!session) {
      return "unauthorized" as const;
    }

    const recorderToken = await issueRecorderToken(
      tx,
      workspaceId,
      session.deviceName,
      userId,
      sessionId,
    );
    if (!recorderToken) {
      return "unauthorized" as const;
    }
    return { activeWorkspace, recorderToken };
  });
}

export async function authenticateDeviceRequest(request: Request) {
  const token = readBearerToken(request);
  if (!token) {
    return null;
  }

  const [session] = await getDb()
    .select({
      id: userSessions.id,
      userId: userSessions.userId,
      username: users.username,
      email: users.email,
      expiresAt: userSessions.expiresAt,
    })
    .from(userSessions)
    .innerJoin(users, eq(users.id, userSessions.userId))
    .where(
      and(
        eq(userSessions.tokenHash, hashOpaqueToken(token)),
        isNull(userSessions.revokedAt),
        gt(userSessions.expiresAt, new Date()),
      ),
    )
    .limit(1);

  if (!session) {
    return null;
  }

  await getDb()
    .update(userSessions)
    .set({ lastUsedAt: new Date() })
    .where(eq(userSessions.id, session.id));

  return {
    sessionId: session.id,
    user: {
      id: session.userId,
      username: session.username,
      email: session.email,
    },
    expiresAt: session.expiresAt.toISOString(),
  };
}

export async function revokeDeviceSession(request: Request) {
  const token = readBearerToken(request);
  if (!token) {
    return false;
  }

  return getDb().transaction(async (tx) => {
    const [session] = await tx
      .update(userSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(userSessions.tokenHash, hashOpaqueToken(token)),
          isNull(userSessions.revokedAt),
        ),
      )
      .returning({ id: userSessions.id, userId: userSessions.userId });

    if (!session) {
      return false;
    }
    await revokeDeviceRecorderToken(tx, session.userId, session.id);
    return true;
  });
}

export function hashOpaqueToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function deviceUnauthorizedResponse() {
  return Response.json(
    {
      error: {
        code: "authentication_required",
        message: "A valid user session token is required.",
      },
    },
    { status: 401 },
  );
}

function readBearerToken(request: Request) {
  const authorization = request.headers.get("authorization");
  return authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : null;
}
