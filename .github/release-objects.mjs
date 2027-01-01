import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Use the web workspace's locked S3 SDK for both storage providers.
const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { HeadObjectCommand, PutObjectCommand, S3Client } = require("@aws-sdk/client-s3");

export async function publish(client, platform, version, storageUri, endpoint) {
  const location = /^s3:\/\/([a-z0-9.-]+)(?:\/([^?#]*?))?\/?$/.exec(storageUri);
  if (!location || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("Invalid release storage URI or version");
  }
  const [, Bucket, prefix] = location;
  const key = name => ({ Bucket, Key: prefix ? `${prefix}/${name}` : name });
  const gcs = endpoint && new URL(endpoint).hostname === "storage.googleapis.com";
  const targets = {
    desktop: [
      [`Screenly-Setup-${version}.exe`, "Screenly-Setup-latest.exe", "application/vnd.microsoft.portable-executable"],
      [`Screenly-${version}-x86_64.AppImage`, "Screenly-latest-x86_64.AppImage", "application/octet-stream"],
      [`screenly_${version}_amd64.deb`, "screenly-latest-amd64.deb", "application/vnd.debian.binary-package"],
    ],
    macos: [[`Screenly-${version}.dmg`, "Screenly-latest.dmg", "application/x-apple-diskimage"]],
  };
  const artifacts = targets[platform].map(([name, latest, contentType]) => {
    const file = platform === "macos" ? "Screenly.dmg" : name;
    const sha256 = readFileSync(`${file}.sha256`, "utf8").trim();
    return { name, latest, file, contentType, sha256 };
  });

  // Check the entire set before any PUT. Only a definitive 404 means absent.
  for (const { name } of artifacts) {
    try {
      await client.send(new HeadObjectCommand(key(name)));
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 404) continue;
      throw new Error(`Cannot verify whether ${name} already exists`);
    }
    throw new Error(`${name} already exists. Bump the release version.`);
  }

  // A concurrent publisher can win after HEAD. Use atomic create-only requests
  // and finish every versioned object before changing even one latest alias.
  for (const immutable of [true, false]) {
    for (const { name, latest, file, contentType, sha256 } of artifacts) {
      const Body = readFileSync(file);
      if (!Body.length || createHash("sha256").update(Body).digest("hex") !== sha256) {
        throw new Error(`Digest mismatch for ${file}`);
      }
      const put = new PutObjectCommand({
        ...key(immutable ? name : latest),
        Body,
        ContentType: contentType,
        Metadata: { version, sha256 },
        IfNoneMatch: immutable && !gcs ? "*" : undefined,
      });
      if (immutable && gcs) {
        // The Cloud Storage XML API uses a generation precondition instead.
        put.middlewareStack.add(next => args => {
          args.request.headers["x-goog-if-generation-match"] = "0";
          return next(args);
        }, { step: "build", name: "createOnly" });
      }
      await client.send(put);
      if (!immutable) {
        await client.send(new PutObjectCommand({
          ...key(`${latest}.sha256`), Body: `${sha256}\n`, ContentType: "text/plain",
        }));
      }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REF, GITHUB_EVENT_NAME, AWS_DEFAULT_REGION, STORAGE_ENDPOINT_URL, STORAGE_URI, VERSION } = process.env;
  if (GITHUB_REF !== "refs/heads/main" || !["push", "workflow_dispatch"].includes(GITHUB_EVENT_NAME)) {
    throw new Error("Only main may publish releases");
  }
  const client = new S3Client({
    region: AWS_DEFAULT_REGION,
    endpoint: STORAGE_ENDPOINT_URL || undefined,
    forcePathStyle: !!STORAGE_ENDPOINT_URL,
    requestChecksumCalculation: "WHEN_REQUIRED",
  });
  await publish(client, process.argv[2], VERSION, STORAGE_URI, STORAGE_ENDPOINT_URL);
}
