import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { publish } from "./release-objects.mjs";

const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { S3Client } = require("@aws-sdk/client-s3");
const root = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), "screenly-release-"));
process.chdir(tmp);
after(() => {
  process.chdir(root);
  rmSync(tmp, { recursive: true });
});

const version = "1.2.3";
const names = ["Screenly-Setup-1.2.3.exe", "Screenly-1.2.3-x86_64.AppImage", "screenly_1.2.3_amd64.deb"];
for (const file of [...names, "Screenly.dmg"]) {
  writeFileSync(file, file);
  writeFileSync(`${file}.sha256`, createHash("sha256").update(file).digest("hex"));
}

// Intercept serialized SDK requests in memory. No sockets, credentials or storage required.
function storage(endpoint, respond) {
  const requests = [];
  const client = new S3Client({
    region: "auto", endpoint, forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    requestHandler: {
      async handle({ method, path, headers }) {
        requests.push({ method, path, condition: headers["if-none-match"], generation: headers["x-goog-if-generation-match"] });
        const statusCode = respond(method, path);
        return { response: { statusCode, headers: {}, body: Readable.from([]) } };
      },
    },
  });
  return { requests, run: platform => publish(client, platform, version, "s3://bucket/releases/", endpoint) };
}

test("existing last desktop key or unknown Mac storage status prevents all uploads", async () => {
  for (const [platform, status] of [["desktop", 200], ["macos", 200], ["macos", 403], ["macos", 500]]) {
    const { run, requests } = storage("https://example.invalid", (_, path) =>
      path.endsWith(".deb") || path.endsWith(".dmg") ? status : 404);
    await assert.rejects(run(platform), status === 200 ? /already exists/ : /Cannot verify/);
    assert.equal(requests.length, platform === "desktop" ? 3 : 1);
    assert.ok(requests.every(r => r.method === "HEAD"));
  }
});

test("concurrent create fails without publishing latest or retrying unconditionally", async () => {
  const { run, requests } = storage("https://example.invalid", (method, path) =>
    method === "HEAD" ? 404 : path.endsWith(".deb") ? 412 : 200);
  await assert.rejects(run("desktop"));
  assert.deepEqual(requests.map(r => r.method), ["HEAD", "HEAD", "HEAD", "PUT", "PUT", "PUT"]);
  assert.deepEqual(requests.slice(3).map(r => r.path), names.map(n => `/bucket/releases/${n}`));
  assert.ok(requests.slice(3).every(r => r.condition === "*"));
});

test("only latest keys are mutable, on S3 and GCS", async () => {
  for (const gcs of [true, false]) {
    const endpoint = gcs ? "https://storage.googleapis.com" : "https://example.invalid";
    const { run, requests } = storage(endpoint, method => method === "HEAD" ? 404 : 200);
    await run("macos");
    assert.deepEqual(requests.map(r => r.method), ["HEAD", "PUT", "PUT", "PUT"]);
    assert.equal(requests[1].path, "/bucket/releases/Screenly-1.2.3.dmg");
    assert.equal(requests[1].condition, gcs ? undefined : "*");
    assert.equal(requests[1].generation, gcs ? "0" : undefined);
    assert.deepEqual(requests.slice(2).map(r => r.path), [
      "/bucket/releases/Screenly-latest.dmg", "/bucket/releases/Screenly-latest.dmg.sha256",
    ]);
    assert.ok(requests.slice(2).every(r => !r.condition && !r.generation));
  }
});
