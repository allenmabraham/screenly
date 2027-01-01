import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";

import { DELETE, POST } from "@/app/api/library/videos/[videoId]/route";
import { GET as playback } from "@/app/api/videos/[slug]/playback/route";
import { GET as thumbnail } from "@/app/api/videos/[slug]/thumbnail/route";
import { GET as metadata } from "@/app/api/videos/[slug]/route";
import { POST as view } from "@/app/api/videos/[slug]/views/route";
import { getDb } from "@/db";
import {
  slackUnfurls,
  users,
  videoProcessingAttempts,
  videos,
  videoViews,
  workspaceMembers,
  workspaces,
} from "@/db/schema";
import { createSessionToken, SESSION_COOKIE_NAME } from "@/lib/session";
import { handleSlackLinkSharedEvent } from "./slack-unfurls";
import { getVideoBySlug } from "./video-service";

test(
  "recording access, public link lifecycle and processing recovery",
  {
    skip: process.env.SCREENLY_AUTH_TEST !== "1",
  },
  async (t) => {
    assert.match(process.env.PGPORT ?? "", /^\d+$/);
    delete process.env.CLOUD_SQL_INSTANCE;
    process.env.DATABASE_URL = `postgres://localhost:${process.env.PGPORT}/screenly_recording_test`;
    process.env.SESSION_SECRET = randomUUID();
    process.env.PROCESSOR_MODE = "worker-pool";
    const db = getDb();
    t.after(() => db.$client.end());
    await migrate(db, { migrationsFolder: "drizzle" });
    const [team, other] = await db
      .insert(workspaces)
      .values([
        { name: "Team", slug: "team" },
        { name: "Other", slug: "other" },
      ])
      .returning();
    const [creator, colleague, admin, outsider] = await db
      .insert(users)
      .values(
        ["creator", "colleague", "admin", "outsider"].map((username) => ({
          username,
          email: `${username}@example.org`,
          passwordHash: randomUUID(),
        })),
      )
      .returning();
    await db.insert(workspaceMembers).values([
      { workspaceId: team.id, userId: creator.id, role: "member" },
      { workspaceId: team.id, userId: colleague.id, role: "member" },
      { workspaceId: team.id, userId: admin.id, role: "admin" },
      { workspaceId: other.id, userId: outsider.id, role: "owner" },
    ]);
    const [recording, legacy] = await db
      .insert(videos)
      .values(
        ["teamLink", "legacyTeam"].map((slug, index) => ({
          slug,
          workspaceId: team.id,
          title: "Test recording",
          ownerUserId: index ? null : creator.id,
          publicSlug: index ? "previousLink" : null,
          status: "ready" as const,
          contentType: "video/mp4",
          sizeBytes: 100,
          sourceObjectKey: "source",
          thumbnailObjectKey: "poster",
        })),
      )
      .returning();
    const request = (actor?: typeof creator, action?: string) => {
      const session =
        actor &&
        createSessionToken({
          userId: actor.id,
          workspaceId: actor.id === outsider.id ? other.id : team.id,
          role: "owner", // Verify that the live membership, not this hint, wins.
        });
      return new Request("https://example.org", {
        headers: session ? { cookie: `${SESSION_COOKIE_NAME}=${session}` } : {},
        method: action ? "POST" : "GET",
        body: action && JSON.stringify({ action }),
      });
    };
    const bySlug = (slug: string) => ({ params: Promise.resolve({ slug }) });
    const byId = (videoId: string) => ({
      params: Promise.resolve({ videoId }),
    });
    const manage = (actor: typeof creator, action: string, id = recording.id) =>
      POST(request(actor, action), byId(id));
    async function assertPrivate(slug: string) {
      for (const actor of [undefined, outsider]) {
        for (const route of [metadata, thumbnail, playback, view]) {
          assert.equal((await route(request(actor), bySlug(slug))).status, 404);
        }
      }
      // Embeds use exactly this unauthenticated lookup.
      assert.equal(await getVideoBySlug(slug), null);
    }

    await assertPrivate(recording.slug);
    assert.equal(
      (await metadata(request(colleague), bySlug(recording.slug))).status,
      200,
    );
    for (const actor of [colleague, outsider]) {
      assert.equal((await manage(actor, "createPublicLink")).status, 404);
      assert.equal(
        (await DELETE(request(actor), byId(recording.id))).status,
        404,
      );
    }
    const link = await (await manage(creator, "createPublicLink")).json();
    assert.ok(link.publicSlug);
    assert.notEqual(link.publicSlug, recording.slug);
    await assertPrivate(recording.slug);
    const shared = await getVideoBySlug(link.publicSlug);
    assert.equal(
      shared?.playbackUrl,
      `/api/videos/${link.publicSlug}/playback`,
    );
    assert.equal(
      shared?.thumbnailUrl,
      `/api/videos/${link.publicSlug}/thumbnail`,
    );
    assert.ok(!JSON.stringify(shared).includes(recording.slug));
    await view(request(outsider), bySlug(link.publicSlug));
    assert.equal((await db.select().from(videoViews)).length, 0);
    await view(request(colleague), bySlug(recording.slug));
    assert.equal(
      (await db.select().from(videoViews))[0].viewerUserId,
      colleague.id,
    );

    const send = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ok: true }),
    );
    const unfurl = (slug: string) =>
      handleSlackLinkSharedEvent(
        {
          teamId: "T",
          channelId: "C",
          messageTs: "123",
          unfurlId: null,
          source: null,
          links: [{ url: `https://example.org/v/${slug}` }],
        },
        { appUrl: "https://example.org", botToken: randomUUID() },
      );
    await unfurl(recording.slug);
    assert.equal(send.mock.callCount(), 0);
    await unfurl(link.publicSlug);
    assert.equal(send.mock.callCount(), 1);
    assert.equal((await manage(colleague, "revokePublicLink")).status, 404);
    assert.equal((await manage(admin, "revokePublicLink")).status, 200);
    await assertPrivate(link.publicSlug);
    await unfurl(link.publicSlug);
    assert.equal(send.mock.callCount(), 1);
    assert.equal((await db.select().from(slackUnfurls)).length, 0);
    const replacement = await (
      await manage(creator, "createPublicLink")
    ).json();
    assert.notEqual(replacement.publicSlug, link.publicSlug);
    await assertPrivate(link.publicSlug);

    assert.ok(await getVideoBySlug("previousLink"));
    assert.equal(
      (await manage(creator, "revokePublicLink", legacy.id)).status,
      404,
    );
    assert.equal((await DELETE(request(creator), byId(legacy.id))).status, 404);
    assert.equal(
      (await manage(admin, "revokePublicLink", legacy.id)).status,
      200,
    );
    await assertPrivate("previousLink");

    await db
      .update(videos)
      .set({ status: "failed", processingError: "insufficient disk" });
    await db
      .insert(videoProcessingAttempts)
      .values({ videoId: recording.id, attemptCount: 4 });
    assert.equal((await manage(colleague, "retryProcessing")).status, 404);
    assert.equal((await manage(outsider, "retryProcessing")).status, 404);
    assert.equal(
      (await manage(creator, "retryProcessing", legacy.id)).status,
      404,
    );
    assert.equal(
      (await manage(admin, "retryProcessing", legacy.id)).status,
      202,
    );
    const retries = await Promise.all([
      manage(creator, "retryProcessing"),
      manage(admin, "retryProcessing"),
    ]);
    assert.deepEqual(retries.map((r) => r.status).sort(), [202, 409]);
    assert.equal((await db.select().from(videoProcessingAttempts)).length, 0);
    const [queued] = await db
      .select()
      .from(videos)
      .where(eq(videos.id, recording.id));
    assert.equal(queued.processingStage, "queued");
    assert.equal(queued.processingError, null);
    assert.equal(queued.status, "processing");
  },
);
