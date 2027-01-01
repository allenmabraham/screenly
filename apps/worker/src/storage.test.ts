import assert from "node:assert/strict";
import { constants } from "node:fs";
import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { parseConfig } from "./config.js";
import { ObjectStorage } from "./storage.js";

const storage = new ObjectStorage(parseConfig({
  DATABASE_URL: "postgresql://localhost/screenly",
  STORAGE_BUCKET: "test",
  STORAGE_ACCESS_KEY_ID: "fake",
  STORAGE_SECRET_ACCESS_KEY: "fake",
  PROCESSING_TEMP_DIR: tmpdir(),
}));

test("storage confines files to the configured worker scratch directory", async (t) => {
  const outside = path.join(tmpdir(), "..", "outside");
  await assert.rejects(storage.uploadFile(outside, "key"), /outside the worker scratch/);
  await assert.rejects(storage.download("key", outside, 1), /outside the worker scratch/);
  const dir = await mkdtemp(path.join(tmpdir(), "screenly-path-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const link = path.join(dir, "playback.mp4");
  await symlink(outside, link);
  // Windows has no O_NOFOLLOW and reports the missing target instead.
  await assert.rejects(storage.uploadFile(link, "key"), {
    code: constants.O_NOFOLLOW ? "ELOOP" : "ENOENT",
  });
});

test("download enforces expected bytes even without Content-Length", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "screenly-download-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "source");
  const body = Readable.from([Buffer.alloc(4)]);
  t.mock.method(S3Client.prototype, "send", async () => ({
    ContentLength: 4, Body: body,
  }));
  await assert.rejects(storage.download("source", file, 3), /declared size/);
  assert.equal(body.destroyed, true);
  t.mock.restoreAll();
  t.mock.method(S3Client.prototype, "send", async () => ({
    Body: Readable.from([Buffer.alloc(2), Buffer.alloc(2)]),
  }));
  await assert.rejects(storage.download("source", file, 3), /declared size/);
  assert.ok((await stat(file)).size <= 3);
  await assert.rejects(storage.download("source", `${file}-short`, 5), /Incomplete/);
  await storage.download("source", `${file}-complete`, 4);
  assert.equal((await stat(`${file}-complete`)).size, 4);
});

test("every playback, preview and HLS upload forbids shared caching", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "screenly-upload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const names = ["video.mp4", "preview.webp", "thumbnail.jpg", "index.m3u8", "segment.m4s"];
  for (const name of names) await writeFile(path.join(dir, name), "media");
  const uploads = t.mock.method(S3Client.prototype, "send", async (command: PutObjectCommand) => {
    assert.equal(command.input.CacheControl, "private, no-store");
    assert.ok(command.input.Body instanceof Readable);
    await command.input.Body.toArray();
  });
  await storage.uploadDirectory(dir, "processed");
  assert.equal(uploads.mock.callCount(), names.length);
});

test("cleanup preserves all committed lease objects", async (t) => {
  const prefix = "processed/video/attempts/";
  const winner = `${prefix}winner/`;
  const stale = { Key: `${prefix}stale/video.mp4` };
  t.mock.method(S3Client.prototype, "send", async (command: ListObjectsV2Command | DeleteObjectsCommand) => {
    if (command instanceof ListObjectsV2Command) {
      assert.equal(command.input.Prefix, prefix);
      return { Contents: [stale, { Key: `${winner}hls/index.m3u8` }, { Key: `${winner}video.mp4` }] };
    }
    assert.deepEqual(command.input.Delete?.Objects, [stale]);
    return {};
  });
  await storage.deletePrefix(prefix, winner);
});
