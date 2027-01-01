import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RecordingController, type RecordingHooks } from "../main/recording-controller";
import { DEFAULT_WEBCAM_FRAME } from "./capture-geometry";
import { UploadCheckpointStore } from "./checkpoint-store";
import { CancellationError, type FetchLike } from "./http";
import { MultipartUploader } from "./multipart-uploader";
import { canChangeAuthentication } from "./recording-state";
import { RecorderSettings } from "./settings";
import { UploadAPIClient, UploadError } from "./upload-api";
import { jsonResponse, MemoryPreferences, MemoryVault } from "./test-support";

const VIDEO_ID = "3f1b0f5e-8d4c-4d8e-9a57-3c1d6f0b2a11";
const SERVER = "https://video.example.com";

class FakeScreenly {
  readonly storedParts = new Map<number, Uint8Array>();
  readonly requests: string[] = [];
  completedParts: unknown = null;
  initiateBody: Record<string, unknown> | null = null;
  failPartAttempts = new Map<number, number>();
  initiateStatus = 201;
  onInitiate?: () => Promise<void>;
  signCount = 0;
  rejectedSignature = 0;
  attemptedSignatures: number[] = [];
  onPartUploaded: ((partNumber: number) => void) | null = null;

  constructor(private readonly partSize: number, private readonly partCount: number) {}

  fetch: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const { pathname } = new URL(url);
    this.requests.push(`${method} ${pathname}`);

    if (pathname === "/api/uploads" && method === "POST") {
      this.initiateBody = JSON.parse(String(init?.body));
      await this.onInitiate?.();
      if (this.initiateStatus !== 201) {
        return jsonResponse(this.initiateStatus, {
          error: { message: "Recorder token revoked." },
        });
      }
      return jsonResponse(201, {
        videoId: VIDEO_ID,
        slug: "abc123",
        shareUrl: `${SERVER}/v/abc123`,
        uploadId: "upload-1",
        partSizeBytes: this.partSize,
        partCount: this.partCount,
      });
    }
    if (pathname === `/api/uploads/${VIDEO_ID}/parts`) {
      this.signCount++;
      const { partNumbers } = JSON.parse(String(init?.body)) as {
        partNumbers: number[];
      };
      return jsonResponse(200, {
        parts: partNumbers.map((partNumber) => ({
          partNumber,
          url: `https://storage.example.com/part/${partNumber}?signature=${this.signCount}`,
        })),
      });
    }
    if (pathname.startsWith("/part/") && method === "PUT") {
      const signature = Number(new URL(url).searchParams.get("signature"));
      this.attemptedSignatures.push(signature);
      if (signature <= this.rejectedSignature) {
        return new Response(null, { status: 403 });
      }
      const partNumber = Number(pathname.split("/").at(-1));
      const failures = this.failPartAttempts.get(partNumber) ?? 0;
      if (failures > 0) {
        this.failPartAttempts.set(partNumber, failures - 1);
        return new Response(null, { status: 503 });
      }
      this.storedParts.set(partNumber, new Uint8Array(init?.body as Uint8Array));
      this.onPartUploaded?.(partNumber);
      return new Response(null, {
        status: 200,
        headers: { ETag: `"etag-${partNumber}"` },
      });
    }
    if (pathname === `/api/uploads/${VIDEO_ID}/complete`) {
      this.completedParts = JSON.parse(String(init?.body)).parts;
      return jsonResponse(202, { videoId: VIDEO_ID, slug: "abc123", status: "processing" });
    }
    if (pathname === `/api/uploads/${VIDEO_ID}` && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    return jsonResponse(404, { error: { message: "Not found" } });
  };

  reassembled() {
    const numbers = [...this.storedParts.keys()].sort((a, b) => a - b);
    return Buffer.concat(numbers.map((number) => this.storedParts.get(number)!));
  }
}

async function setup(fileBytes: number, partSize: number) {
  const directory = await mkdtemp(path.join(tmpdir(), "screenly-upload-"));
  const filePath = path.join(directory, "recording.mp4");
  const contents = Buffer.alloc(fileBytes);
  for (let index = 0; index < fileBytes; index += 1) {
    contents[index] = index % 251;
  }
  await writeFile(filePath, contents);
  const checkpointDirectory = path.join(directory, "Uploads");
  const store = new UploadCheckpointStore(checkpointDirectory);
  const server = new FakeScreenly(partSize, Math.ceil(fileBytes / partSize));
  const client = new UploadAPIClient(
    { baseURL: SERVER, token: "recorder-token", workspaceID: "workspace-1" },
    server.fetch,
  );
  const uploader = new MultipartUploader(store, server.fetch, {
    retryDelayMs: () => 1,
    signedPartBatchSize: 2,
  });
  return {
    directory,
    filePath,
    contents,
    checkpointDirectory,
    store,
    server,
    client,
    uploader,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

test("uploads every part, reports the share link first, then completes", async () => {
  const context = await setup(2_500, 1_000);
  try {
    const events: string[] = [];
    const receipt = await context.uploader.upload(context.client, {
      filePath: context.filePath,
      contentType: "video/mp4",
      recorderName: "Ada",
      onInitiated: (value) => events.push(`initiated ${value.shareURL}`),
      onProgress: (fraction) => events.push(`progress ${fraction.toFixed(2)}`),
    });

    assert.equal(receipt.shareURL, `${SERVER}/v/abc123`);
    assert.deepEqual(events, [
      `initiated ${SERVER}/v/abc123`,
      "progress 0.00",
      "progress 0.40",
      "progress 0.80",
      "progress 1.00",
      "progress 1.00",
    ]);
    assert.deepEqual(context.server.initiateBody, {
      fileName: "recording.mp4",
      contentType: "video/mp4",
      sizeBytes: 2_500,
      title: "Screen recording",
      recorderName: "Ada",
    });
    assert.deepEqual(context.server.reassembled(), context.contents);
    assert.deepEqual(context.server.completedParts, [
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 2, etag: '"etag-2"' },
      { partNumber: 3, etag: '"etag-3"' },
    ]);
    assert.deepEqual(await readdir(context.checkpointDirectory), []);
  } finally {
    await context.cleanup();
  }
});

test("transient storage failures are retried", async () => {
  const context = await setup(1_500, 1_000);
  try {
    context.server.failPartAttempts.set(2, 2);
    await context.uploader.upload(context.client, {
      filePath: context.filePath,
      contentType: "video/mp4",
      recorderName: "Ada",
    });
    assert.equal(
      context.server.requests.filter((request) => request === "PUT /part/2").length,
      3,
    );
    assert.deepEqual(context.server.reassembled(), context.contents);
  } finally {
    await context.cleanup();
  }
});

test("client errors are not retried", async () => {
  const context = await setup(1_500, 1_000);
  try {
    context.server.initiateStatus = 401;
    await assert.rejects(
      context.uploader.upload(context.client, {
        filePath: context.filePath,
        contentType: "video/mp4",
        recorderName: "Ada",
      }),
      (error: unknown) =>
        error instanceof UploadError &&
        error.message === "Upload failed (401): Recorder token revoked.",
    );
    assert.equal(context.server.requests.length, 1);
  } finally {
    await context.cleanup();
  }
});

test("a cancelled upload resumes from its checkpoint with the same link", async () => {
  const context = await setup(3_500, 1_000);
  try {
    const controller = new AbortController();
    context.server.onPartUploaded = (partNumber) => {
      if (partNumber === 2) {
        controller.abort();
      }
    };
    await assert.rejects(
      context.uploader.upload(context.client, {
        filePath: context.filePath,
        contentType: "video/mp4",
        recorderName: "Ada",
        signal: controller.signal,
      }),
      CancellationError,
    );

    const pending = await context.uploader.pendingFiles(context.client);
    assert.deepEqual(
      pending.map((checkpoint) => checkpoint.filePath),
      [context.filePath],
    );
    assert.equal(pending[0]?.completedParts.length, 2);

    context.server.onPartUploaded = null;
    context.server.requests.length = 0;
    const receipt = await context.uploader.upload(context.client, {
      filePath: context.filePath,
      contentType: "video/mp4",
      recorderName: "Ada",
    });
    assert.equal(receipt.videoId, VIDEO_ID);
    assert.equal(context.server.requests.includes("POST /api/uploads"), false);
    assert.deepEqual(
      context.server.requests.filter((request) => request.startsWith("PUT")),
      ["PUT /part/3", "PUT /part/4"],
    );
    assert.deepEqual(context.server.reassembled(), context.contents);
  } finally {
    await context.cleanup();
  }
});

test("checkpoints are scoped to the server and workspace", async () => {
  const context = await setup(1_500, 1_000);
  try {
    const controller = new AbortController();
    context.server.onPartUploaded = () => controller.abort();
    await assert.rejects(
      context.uploader.upload(context.client, {
        filePath: context.filePath,
        contentType: "video/mp4",
        recorderName: "Ada",
        signal: controller.signal,
      }),
    );
    const otherWorkspace = new UploadAPIClient(
      { baseURL: SERVER, token: "other", workspaceID: "workspace-2" },
      context.server.fetch,
    );
    assert.deepEqual(await context.uploader.pendingFiles(otherWorkspace), []);
    assert.equal((await context.uploader.pendingFiles(context.client)).length, 1);
  } finally {
    await context.cleanup();
  }
});

test("discarding an upload aborts it on the server and removes its checkpoint", async () => {
  const context = await setup(1_500, 1_000);
  try {
    const controller = new AbortController();
    context.server.onPartUploaded = () => controller.abort();
    await assert.rejects(
      context.uploader.upload(context.client, {
        filePath: context.filePath,
        contentType: "video/mp4",
        recorderName: "Ada",
        signal: controller.signal,
      }),
    );
    await context.uploader.discard(context.client, context.filePath);
    assert.equal(context.server.requests.at(-1), `DELETE /api/uploads/${VIDEO_ID}`);
    assert.deepEqual(await context.uploader.pendingFiles(context.client), []);
  } finally {
    await context.cleanup();
  }
});

test("persists before initiation and resumes offline work with the original metadata", async (t) => {
  const context = await setup(1_500, 1_000);
  t.after(context.cleanup);
  const { uploader, client, server, store, filePath, checkpointDirectory } = context;
  const request = { filePath, contentType: "video/mp4", recorderName: "Ada" };
  server.initiateStatus = 401;
  let observed = false;
  server.onInitiate = async () => {
    const records = await store.all();
    observed = records.length === 1 && records[0]?.initiation === null;
    assert.ok(!JSON.stringify(records).includes("recorder-token"));
  };
  await assert.rejects(uploader.upload(client, request), /revoked/);
  assert.ok(observed);
  const restarted = new MultipartUploader(new UploadCheckpointStore(checkpointDirectory), server.fetch);
  server.initiateStatus = 201;
  const pending = await restarted.pendingFiles(client);
  assert.equal(pending.length, 1);
  await restarted.upload(client, { ...request, recorderName: "Grace" });
  assert.equal(server.initiateBody?.recorderName, "Ada");
  assert.deepEqual(await store.all(), []);
});

test("manual tokens are isolated, null workspace isn't a wildcard, and discard is local before initiation", async (t) => {
  const context = await setup(100, 100);
  t.after(context.cleanup);
  const { filePath, uploader, server, store } = context;
  const request = { filePath, contentType: "video/mp4", recorderName: "Ada" };
  const manual = { baseURL: SERVER, token: "manual", workspaceID: null };
  const client = new UploadAPIClient(manual, server.fetch);
  await uploader.enqueue(client, request);
  for (const config of [
    { ...manual, token: "different" },
    { ...manual, workspaceID: "workspace-1" },
    { ...manual, baseURL: "https://other.example.com" },
  ]) {
    const other = new UploadAPIClient(config, server.fetch);
    assert.deepEqual(await uploader.pendingFiles(other), []);
    await assert.rejects(uploader.upload(other, request), /original upload account/);
    await assert.rejects(uploader.discard(other, filePath, true), /original upload account/);
  }
  assert.equal((await uploader.pendingFiles(client)).length, 1);
  await uploader.discard(client, filePath, true);
  assert.deepEqual(await store.all(), []);
  assert.deepEqual(server.requests, []);
  assert.deepEqual(await readdir(context.directory), ["Uploads"]);
});

test("a token rotation within an account is safe but a different member cannot adopt its recording", async (t) => {
  const context = await setup(100, 100);
  t.after(context.cleanup);
  const { filePath, uploader, server } = context;
  const client = (accountID: string, token: string) =>
    new UploadAPIClient({ baseURL: SERVER, workspaceID: "team", accountID, token }, server.fetch);
  await uploader.enqueue(client("ada", "first"), { filePath, contentType: "video/mp4", recorderName: "Ada" });
  assert.equal((await uploader.pendingFiles(client("ada", "new"))).length, 1);
  assert.deepEqual(await uploader.pendingFiles(client("another", "first")), []);
});

test("refreshes an expired batch before another PUT, and bounds permanent signature failures", async (t) => {
  const context = await setup(1_500, 1_000);
  t.after(context.cleanup);
  const { uploader, client, filePath, server } = context;
  const request = { filePath, contentType: "video/mp4", recorderName: "Ada" };
  server.rejectedSignature = 4;
  await assert.rejects(uploader.upload(client, request), /Object storage/);
  assert.deepEqual(server.attemptedSignatures, [1, 2, 3, 4]);
  server.rejectedSignature = 5;
  await uploader.upload(client, request);
  assert.deepEqual(server.attemptedSignatures, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(server.reassembled(), context.contents);
});

test("missing media is pruned and a changed file is never uploaded", async (t) => {
  const context = await setup(100, 100);
  t.after(context.cleanup);
  const { filePath, uploader, server, client, store } = context;
  const request = { filePath, contentType: "video/mp4", recorderName: "Ada" };
  await uploader.enqueue(client, request);
  await writeFile(filePath, "changed");
  await assert.rejects(uploader.upload(client, request), /could not be read/);
  assert.deepEqual(server.requests, []);
  await rm(filePath);
  assert.deepEqual(await uploader.pendingFiles(client), []);
  assert.deepEqual(await store.all(), []);
});

function recoveryController(context: Awaited<ReturnType<typeof setup>>, createCapture: RecordingHooks["createCapture"]) {
  const settings = new RecorderSettings(new MemoryPreferences(), new MemoryVault(), { recorderName: "Ada" });
  settings.useManualConfiguration(SERVER, "manual");
  const client = new UploadAPIClient({ baseURL: SERVER, token: "manual", workspaceID: null }, context.server.fetch);
  const controller = new RecordingController(
    settings, context.uploader, context.server.fetch, context.directory, {
      createCapture,
      onShareLink: () => undefined,
      checkMediaAccess: () => null,
    },
  );
  const enqueue = async () => {
    const filePath = path.join(context.directory, `${randomUUID()}.mp4`);
    await writeFile(filePath, context.contents);
    return context.uploader.enqueue(client, { filePath, contentType: "video/mp4", recorderName: "Ada" });
  };
  return { controller, enqueue, settings };
}

const fakeCapture: RecordingHooks["createCapture"] = () => ({
  prepare: async () => { throw new Error("No capture expected."); },
  pause: async () => undefined,
  resume: async () => undefined,
  start: async () => undefined,
  stop: async () => 100,
  dispose: async () => undefined,
  updateWebcamFrame: () => undefined,
});

test("restoration drains past failures, then retries or discards each failure without losing media", async (t) => {
  const context = await setup(100, 100);
  t.after(context.cleanup);
  const { controller, enqueue } = recoveryController(context, fakeCapture);
  const { server, store } = context;
  await Promise.all([enqueue(), enqueue(), enqueue()]);
  let attempts = 0;
  server.onInitiate = async () => { server.initiateStatus = ++attempts === 2 ? 201 : 401; };
  await Promise.all([controller.resumePendingUploads(), controller.resumePendingUploads()]);
  assert.equal(attempts, 3);
  assert.equal((await store.all()).length, 2);
  const failed = controller.state;
  assert.ok(failed.kind === "failed" && failed.canRetry && failed.failedCount === 2);
  assert.ok(canChangeAuthentication(failed));
  controller.reset();
  assert.equal(controller.state, failed);
  server.onInitiate = undefined;
  server.initiateStatus = 201;
  const retried = new Promise<void>((resolve) => {
    const unsubscribe = controller.onChange(() => {
      if (controller.state.kind === "failed" && controller.state.failedCount === 1) {
        unsubscribe();
        resolve();
      }
    });
  });
  controller.retryUpload();
  await retried;
  assert.equal((await store.all()).length, 1);
  await controller.discard();
  assert.deepEqual(controller.state, { kind: "idle" });
  assert.deepEqual(await store.all(), []);
  assert.deepEqual((await readdir(context.directory)).sort(), ["Uploads", "recording.mp4"]);
});

test("sign-out hides failures and only the original manual token resumes them", async (t) => {
  const context = await setup(100, 100);
  t.after(context.cleanup);
  const { controller, enqueue, settings } = recoveryController(context, fakeCapture);
  await enqueue();
  context.server.initiateStatus = 401;
  await controller.resumePendingUploads();
  settings.clearAuthentication();
  await controller.resumePendingUploads();
  assert.deepEqual(controller.state, { kind: "idle" });
  settings.useManualConfiguration(SERVER, "another");
  await controller.resumePendingUploads();
  assert.equal(context.server.requests.length, 1);
  settings.useManualConfiguration(SERVER, "manual");
  context.server.initiateStatus = 201;
  await controller.resumePendingUploads();
  assert.equal(controller.state.kind, "uploaded");
  assert.deepEqual(await context.store.all(), []);
});

test("shutdown waits for a successful part checkpoint and does not start more uploads", async (t) => {
  const context = await setup(200, 100);
  t.after(context.cleanup);
  const { controller, enqueue } = recoveryController(context, fakeCapture);
  await Promise.all([enqueue(), enqueue()]);
  let quitting: Promise<void> | undefined;
  context.server.onPartUploaded = () => { quitting = controller.shutdown(); };
  await controller.resumePendingUploads();
  await quitting;
  const records = await context.store.all();
  assert.deepEqual(records.map((record) => record.completedParts.length), [1, 0]);
  assert.equal(context.server.requests.filter((request) => request.startsWith("PUT")).length, 1);
  assert.equal(context.server.completedParts, null);
});

test("quit during finalization waits for a durable queue entry without initiating an upload", async (t) => {
  const context = await setup(100, 100);
  t.after(context.cleanup);
  const { controller } = recoveryController(context, (onEvent) => ({
    ...fakeCapture(onEvent),
    prepare: async (config, basePath) => {
      const filePath = `${basePath}.webm`;
      await writeFile(filePath, context.contents);
      return {
        filePath,
        size: config.requestedSize,
        format: { mimeType: "video/webm", contentType: "video/webm", extension: ".webm" },
      };
    },
  }));
  t.after(() => controller.shutdown());
  const started = new Promise<void>((resolve) => {
    const unsubscribe = controller.onChange(() => {
      if (controller.state.kind === "recording") {
        unsubscribe();
        resolve();
      }
    });
  });
  controller.start({
    requires: { microphone: false, camera: false },
    prepareConfig: async () => ({
      sourceId: "screen:0",
      requestedSize: { width: 1280, height: 720 },
      crop: null,
      systemAudio: false,
      microphone: null,
      camera: null,
      webcamFrame: DEFAULT_WEBCAM_FRAME,
    }),
  });
  await started;
  controller.stop();
  assert.equal(controller.state.kind, "finishing");
  await controller.shutdown();
  const [record] = await context.store.all();
  assert.equal(record?.initiation, null);
  assert.equal(record?.contentType, "video/webm");
  assert.deepEqual(context.server.requests, []);
});
