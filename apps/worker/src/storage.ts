import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import type { WorkerConfig } from "./config.js";

type TransferProgressCallback = (
  transferredBytes: number,
  totalBytes: number,
) => void;

export class ObjectStorage {
  private readonly bucket: string;
  private readonly client: S3Client;
  private readonly scratchRoot: string;

  constructor(config: WorkerConfig) {
    this.bucket = config.STORAGE_BUCKET;
    this.scratchRoot = path.resolve(config.PROCESSING_TEMP_DIR);
    this.client = new S3Client({
      region:
        config.STORAGE_BACKEND === "gcs" ? "auto" : config.STORAGE_REGION,
      endpoint:
        config.STORAGE_BACKEND === "gcs"
          ? "https://storage.googleapis.com"
          : config.STORAGE_ENDPOINT,
      forcePathStyle:
        config.STORAGE_BACKEND === "gcs"
          ? false
          : config.STORAGE_FORCE_PATH_STYLE,
      requestChecksumCalculation: "WHEN_REQUIRED",
      credentials: {
        accessKeyId: config.STORAGE_ACCESS_KEY_ID,
        secretAccessKey: config.STORAGE_SECRET_ACCESS_KEY,
      },
    });
  }

  private scratchPath(input: string) {
    const resolved = path.resolve(input);
    const relative = path.relative(this.scratchRoot, resolved);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("Media path is outside the worker scratch directory.");
    }
    return resolved;
  }

  async download(
    key: string,
    destination: string,
    expectedBytes: number,
    onProgress?: TransferProgressCallback,
    abortSignal?: AbortSignal,
  ) {
    const output = this.scratchPath(destination);
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
      { abortSignal },
    );

    if (!(response.Body instanceof Readable)) {
      throw new Error(`Object ${key} did not return a Node.js byte stream.`);
    }

    if (response.ContentLength !== undefined && response.ContentLength !== expectedBytes) {
      response.Body.destroy();
      throw new Error("Recording length does not match its declared size.");
    }
    try {
      const counter = createCountingTransform(expectedBytes, onProgress);
      const destinationFile = await open(output, "wx", 0o600);
      await pipeline(response.Body, counter, destinationFile.createWriteStream(), {
        signal: abortSignal,
      });
    } finally {
      response.Body.destroy();
    }
  }

  async uploadFile(
    filePath: string,
    key: string,
    onProgress?: TransferProgressCallback,
    abortSignal?: AbortSignal,
  ) {
    const input = this.scratchPath(filePath);
    // Stat and read from the same descriptor. Never follow a symlink in the
    // generated media directory when selecting an object to publish.
    const handle = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const file = await handle.stat();
      const counter = createCountingTransform(file.size, onProgress);
      const source = handle.createReadStream({ autoClose: false });
      source.once("error", (error) => counter.destroy(error));
      source.pipe(counter);
      try {
        await this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Body: counter,
            ContentLength: file.size,
            ContentType: contentTypeFor(filePath),
            CacheControl: "private, no-store",
          }),
          { abortSignal },
        );
      } finally {
        source.destroy();
        counter.destroy();
      }
    } finally {
      await handle.close();
    }
  }

  async uploadDirectory(
    directoryPath: string,
    keyPrefix: string,
    onProgress?: TransferProgressCallback,
    abortSignal?: AbortSignal,
  ) {
    const entries = await readdir(this.scratchPath(directoryPath), {
      recursive: true,
      withFileTypes: true,
    });
    const files = await Promise.all(
      entries
        .filter((entry) => entry.isFile())
        .map(async (entry) => {
          const sourcePath = path.join(entry.parentPath, entry.name);
          const file = await stat(sourcePath);
          return { sourcePath, size: file.size };
        }),
    );
    const totalBytes = files.reduce((total, file) => total + file.size, 0);
    let completedBytes = 0;

    for (const file of files) {
      const relativePath = path.relative(directoryPath, file.sourcePath);
      await this.uploadFile(
        file.sourcePath,
        `${keyPrefix}/${relativePath.split(path.sep).join("/")}`,
        (transferredBytes) => {
          onProgress?.(completedBytes + transferredBytes, totalBytes);
        },
        abortSignal,
      );
      completedBytes += file.size;
    }
    onProgress?.(totalBytes, totalBytes);
  }

  async deletePrefix(prefix: string, preservePrefix?: string) {
    let continuationToken: string | undefined;

    do {
      const result = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      const objects =
        result.Contents?.flatMap((object) =>
          object.Key &&
          (!preservePrefix || !object.Key.startsWith(preservePrefix))
            ? [{ Key: object.Key }]
            : [],
        ) ?? [];
      if (objects.length > 0) {
        const deletion = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: objects, Quiet: true },
          }),
        );
        if (deletion.Errors?.length) {
          throw new Error(
            `Could not delete processing attempt objects: ${deletion.Errors.map((error) => error.Key).join(", ")}`,
          );
        }
      }
      continuationToken = result.NextContinuationToken;
    } while (continuationToken);
  }
}

function createCountingTransform(
  totalBytes: number,
  onProgress?: TransferProgressCallback,
) {
  let transferredBytes = 0;
  onProgress?.(0, totalBytes);

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      transferredBytes += chunk.length;
      if (transferredBytes > totalBytes) {
        callback(new Error("Transfer exceeds its declared size."));
        return;
      }
      onProgress?.(transferredBytes, totalBytes);
      callback(null, chunk);
    },
    flush(callback) {
      callback(transferredBytes === totalBytes ? null : new Error("Incomplete transfer."));
    },
  });
}

function contentTypeFor(filePath: string) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".mp4":
      return "video/mp4";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".m3u8":
      return "application/vnd.apple.mpegurl";
    case ".m4s":
      return "video/iso.segment";
    case ".ts":
      return "video/mp2t";
    default:
      return "application/octet-stream";
  }
}
