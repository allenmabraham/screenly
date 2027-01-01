import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";

import { DELETE as removeMember } from "@/app/api/library/members/[userId]/route";
import { getDb } from "@/db";
import {
  recorderTokens,
  users,
  userSessions,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
} from "@/db/schema";
import { createSessionToken, SESSION_COOKIE_NAME } from "@/lib/session";

import {
  authenticateDeviceRequest,
  createDeviceSession,
  hashOpaqueToken,
  revokeDeviceSession,
  switchDeviceWorkspace,
} from "./device-sessions";
import {
  authenticateRecorderToken,
  createRecorderToken,
  listRecorderTokens,
  revokeRecorderToken,
} from "./recorder-tokens";
import { getUserWorkspace } from "./users";

// From apps/web: pg_virtualenv -t sh -c 'createdb screenly_auth_test &&
// SCREENLY_AUTH_TEST=1 ../../node_modules/.bin/tsx --test src/features/auth/*.test.ts'
test(
  "recorder and membership lifecycle",
  {
    skip: process.env.SCREENLY_AUTH_TEST !== "1",
  },
  async (t) => {
    assert.match(process.env.PGPORT ?? "", /^\d+$/);
    delete process.env.CLOUD_SQL_INSTANCE;
    process.env.DATABASE_URL = `postgres://localhost:${process.env.PGPORT}/screenly_auth_test`;
    process.env.SESSION_SECRET = randomUUID();
    const db = getDb();
    t.after(() => db.$client.end());
    await migrate(db, { migrationsFolder: "drizzle" });
    const [owner, admin, member] = await db
      .insert(users)
      .values(
        ["owner", "admin", "member"].map((username) => ({
          username,
          email: `${username}@example.org`,
          passwordHash: randomUUID(),
        })),
      )
      .returning();
    const [a, b] = await db
      .insert(workspaces)
      .values([
        { name: "First", slug: "first" },
        { name: "Second", slug: "second" },
      ])
      .returning();
    for (const workspace of [a, b]) {
      await db.insert(workspaceMembers).values([
        { workspaceId: workspace.id, userId: owner.id, role: "owner" },
        { workspaceId: workspace.id, userId: admin.id, role: "admin" },
        { workspaceId: workspace.id, userId: member.id, role: "member" },
      ]);
    }

    function remove(
      actor: string,
      target: string,
      workspaceId = a.id,
      expected = workspaceId,
    ) {
      // The role in the cookie must not override the database.
      const cookie = createSessionToken({
        userId: actor,
        workspaceId,
        role: "owner",
      });
      return removeMember(
        new Request(`https://example.org/?workspaceId=${expected}`, {
          method: "DELETE",
          headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` },
        }),
        { params: Promise.resolve({ userId: target }) },
      );
    }

    function bearer(token: string) {
      return new Request("https://example.org/", {
        headers: { authorization: `Bearer ${token}` },
      });
    }

    await t.test(
      "switch rotates one row; logout leaves same-name sessions and manual tokens alone",
      async () => {
        const manual = await createRecorderToken(a.id, "Laptop", owner.id);
        const first = await createDeviceSession(owner.id, "Laptop", a.id);
        const second = await createDeviceSession(owner.id, "Laptop", a.id);
        assert.ok(first && second && manual);
        const session = await authenticateDeviceRequest(
          bearer(first.sessionToken),
        );
        assert.ok(session);
        assert.notEqual(first.recorderToken.id, session.sessionId);
        assert.equal(first.recorderToken.tokenPrefix.length, 8);
        const switched = await switchDeviceWorkspace(
          owner.id,
          session.sessionId,
          b.id,
        );
        assert.ok(switched && switched !== "unauthorized");
        assert.equal(
          await authenticateRecorderToken(first.recorderToken.token),
          null,
        );
        assert.equal(
          (await authenticateRecorderToken(switched.recorderToken.token))
            ?.workspaceId,
          b.id,
        );
        const back = await switchDeviceWorkspace(
          owner.id,
          session.sessionId,
          a.id,
        );
        assert.ok(back && back !== "unauthorized");
        assert.equal(
          await authenticateRecorderToken(switched.recorderToken.token),
          null,
        );
        assert.equal(
          (await db.select({ id: recorderTokens.id }).from(recorderTokens))
            .length,
          3,
        );
        assert.ok(await revokeDeviceSession(bearer(first.sessionToken)));
        assert.equal(
          await authenticateRecorderToken(back.recorderToken.token),
          null,
        );
        assert.equal(
          await switchDeviceWorkspace(owner.id, session.sessionId, b.id),
          "unauthorized",
        );
        assert.ok(await authenticateRecorderToken(second.recorderToken.token));
        assert.ok(await authenticateRecorderToken(manual.token));
        const secondSession = await authenticateDeviceRequest(
          bearer(second.sessionToken),
        );
        assert.ok(secondSession);
        await db
          .update(userSessions)
          .set({ expiresAt: new Date(0) })
          .where(eq(userSessions.id, secondSession.sessionId));
        assert.equal(
          await authenticateRecorderToken(second.recorderToken.token),
          null,
        );
        assert.deepEqual(
          (await listRecorderTokens(a.id)).map((row) => row.id),
          [manual.id],
        );
      },
    );

    await t.test(
      "an explicit device revocation cannot be undone by switching workspaces",
      async () => {
        const device = await createDeviceSession(owner.id, "Laptop", a.id);
        assert.ok(device);
        const session = await authenticateDeviceRequest(
          bearer(device.sessionToken),
        );
        assert.ok(session);
        assert.ok(await revokeRecorderToken(a.id, device.recorderToken.id));
        for (const workspace of [a, b]) {
          assert.equal(
            await switchDeviceWorkspace(
              owner.id,
              session.sessionId,
              workspace.id,
            ),
            "unauthorized",
          );
        }
        assert.equal(
          await authenticateRecorderToken(device.recorderToken.token),
          null,
        );
        await db
          .delete(userSessions)
          .where(eq(userSessions.id, session.sessionId));
        const linked = await db
          .select({ id: recorderTokens.id })
          .from(recorderTokens)
          .where(eq(recorderTokens.id, device.recorderToken.id));
        assert.equal(linked.length, 0);
      },
    );

    await t.test(
      "upload authentication independently rejects a stale membership",
      async () => {
        const device = await createDeviceSession(member.id, "Laptop", a.id);
        assert.ok(device);
        await db
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.userId, member.id),
              eq(workspaceMembers.workspaceId, a.id),
            ),
          );
        assert.equal(
          await authenticateRecorderToken(device.recorderToken.token),
          null,
        );
        await db
          .insert(workspaceMembers)
          .values({ userId: member.id, workspaceId: a.id });
      },
    );

    await t.test(
      "legacy unowned credentials still work; concurrent logout wins over rotation",
      async () => {
        const legacy = randomUUID();
        await db.insert(recorderTokens).values({
          workspaceId: a.id,
          name: "Laptop",
          tokenPrefix: legacy.slice(0, 8),
          tokenHash: hashOpaqueToken(legacy),
        });
        const device = await createDeviceSession(owner.id, "Laptop", a.id);
        assert.ok(device);
        const session = await authenticateDeviceRequest(
          bearer(device.sessionToken),
        );
        assert.ok(session);
        const [rotation, revoked] = await Promise.all([
          switchDeviceWorkspace(owner.id, session.sessionId, b.id),
          revokeDeviceSession(bearer(device.sessionToken)),
        ]);
        assert.ok(revoked);
        assert.equal(
          await authenticateRecorderToken(device.recorderToken.token),
          null,
        );
        if (rotation && rotation !== "unauthorized") {
          assert.equal(
            await authenticateRecorderToken(rotation.recorderToken.token),
            null,
          );
        }
        assert.ok(await authenticateRecorderToken(legacy));
      },
    );

    await t.test(
      "offboarding protects owners, scopes revocations and preserves other workspaces",
      async () => {
        assert.equal((await remove(admin.id, owner.id)).status, 403);
        assert.equal((await remove(admin.id, admin.id)).status, 403);
        assert.equal((await remove(member.id, admin.id)).status, 403);
        assert.equal(
          (await remove(owner.id, member.id, a.id, b.id)).status,
          409,
        );
        assert.equal((await remove(admin.id, member.id)).status, 204);
        const manual = await createRecorderToken(a.id, "Laptop", admin.id);
        const other = await createRecorderToken(b.id, "Laptop", admin.id);
        const device = await createDeviceSession(admin.id, "Laptop", a.id);
        assert.ok(manual && other && device);
        await db.insert(workspaceInvitations).values({
          workspaceId: a.id,
          invitedByUserId: owner.id,
          email: admin.email,
          tokenHash: hashOpaqueToken(randomUUID()),
          expiresAt: new Date(Date.now() + 60_000),
        });

        assert.equal((await remove(owner.id, admin.id)).status, 204);
        assert.equal((await remove(owner.id, admin.id)).status, 404);
        assert.equal(await getUserWorkspace(admin.id, a.id), null);
        assert.ok(await getUserWorkspace(admin.id, b.id));
        const [invitation] = await db.select().from(workspaceInvitations);
        assert.ok(invitation.revokedAt);
        const revoked = await db
          .select()
          .from(recorderTokens)
          .where(
            and(
              eq(recorderTokens.workspaceId, a.id),
              eq(recorderTokens.createdByUserId, admin.id),
            ),
          );
        assert.equal(revoked.length, 2);
        assert.ok(revoked.every((token) => token.revokedAt));
        assert.equal(await authenticateRecorderToken(manual.token), null);
        assert.equal(
          await authenticateRecorderToken(device.recorderToken.token),
          null,
        );
        assert.ok(await authenticateRecorderToken(other.token));
        const session = await authenticateDeviceRequest(
          bearer(device.sessionToken),
        );
        assert.ok(session);
        assert.equal(
          await switchDeviceWorkspace(admin.id, session.sessionId, a.id),
          null,
        );
        const switched = await switchDeviceWorkspace(
          admin.id,
          session.sessionId,
          b.id,
        );
        assert.ok(switched && switched !== "unauthorized");
        assert.ok(
          await authenticateRecorderToken(switched.recorderToken.token),
        );
        assert.equal((await remove(owner.id, admin.id, b.id)).status, 204);
        assert.equal(
          await authenticateDeviceRequest(bearer(device.sessionToken)),
          null,
        );
      },
    );
  },
);
