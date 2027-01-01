import assert from "node:assert/strict";
import test from "node:test";

import type { SlackVideo } from "./database.js";
import { SlackNotifier } from "./slack.js";

const origin = "https://screenly.example";
const video: SlackVideo = {
  id: "video",
  slug: "current-public",
  title: "Test",
  recorderName: "Test",
  status: "ready",
};

function harness(
  sharedUrl: string,
  current: SlackVideo | null = video,
  status = 200,
) {
  const target = {
    id: "unfurl",
    videoID: video.id,
    channelId: "channel",
    messageTs: "1",
    unfurlId: null,
    source: null,
    sharedUrl,
  };
  const requests: string[] = [];
  const deliveries: string[] = [];
  const failures: string[] = [];
  let checks = 0;
  const notifier = new SlackNotifier({
    getSlackVideo: async () => current,
    listPendingSlackUnfurls: async () => [target],
    nextFailedSlackUnfurl: async () => target,
    markSlackUnfurlAttempt: async () => ++checks === 1,
    markSlackUnfurlDelivered: async (id) => { deliveries.push(id); },
    markSlackUnfurlFailed: async (id) => { failures.push(id); },
  }, origin, "fake", async (_, init) => {
    requests.push(String(init?.body));
    return Response.json({ ok: status === 200 }, { status });
  });
  return { notifier, requests, deliveries, failures, checks: () => checks };
}

test("Slack never sends revoked, private, rotated, or unrelated links", async () => {
  for (const url of [
    `${origin}/v/private`,
    `${origin}/v/previous-public`,
    `${origin}/v/current-public?key=other`,
    `${origin}/v/current-public//`,
    "https://other.example/v/current-public",
  ]) {
    const h = harness(url);
    await h.notifier.refreshVideo(video.id);
    await h.notifier.retryOneFailedUnfurl();
    assert.equal(h.requests.length, 0);
    assert.equal(h.deliveries.length, 0);
  }
  const h = harness(`${origin}/v/current-public`, null);
  await h.notifier.refreshVideo(video.id);
  await h.notifier.retryOneFailedUnfurl();
  assert.equal(h.requests.length, 0);
});

test("Slack accepts both public URL spellings and embeds only the public slug", async () => {
  for (const suffix of ["", "/"]) {
    const url = `${origin}/v/current-public${suffix}`;
    const h = harness(url);
    await h.notifier.refreshVideo(video.id);
    assert.deepEqual(h.deliveries, ["unfurl"]);
    const block = JSON.parse(JSON.parse(h.requests[0]!).unfurls)[url].blocks[0];
    assert.equal(block.video_url, `${origin}/embed/v/current-public`);
    assert.equal(block.thumbnail_url, `${origin}/api/videos/current-public/thumbnail`);
  }
});

test("revocation during retry prevents another Slack request", async () => {
  const h = harness(`${origin}/v/current-public`, video, 500);
  await h.notifier.refreshVideo(video.id);
  assert.equal(h.checks(), 2);
  assert.equal(h.requests.length, 1);
  assert.equal(h.deliveries.length, 0);
});

test("idle retry makes one bounded delivery attempt", async () => {
  const h = harness(`${origin}/v/current-public/`, video, 500);
  await assert.rejects(h.notifier.retryOneFailedUnfurl(), /http_500/);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.failures, ["unfurl"]);
});
