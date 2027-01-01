import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import path from "node:path";

import {
  type UploadCheckpoint,
  type UploadCheckpointStore,
  matchesDestination,
} from "./checkpoint-store";
import {
  type FetchLike,
  CancellationError,
  isCancellation,
  sleep,
  throwIfCancelled,
  withTimeout,
} from "./http";
import {
  type CompletedUploadPart,
  type InitiateUploadResponse,
  type UploadAPIClient,
  UploadError,
} from "./upload-api";

export type UploadReceipt = {
  videoId: string;
  slug: string;
  shareURL: string;
};

export type UploadRequest = {
  filePath: string;
  contentType: string;
  recorderName: string;
  signal?: AbortSignal;
  removeOnSuccess?: boolean;
  onQueued?: () => void;
  onInitiated?: (receipt: UploadReceipt) => void;
  onProgress?: (fraction: number) => void;
};

export type UploaderOptions = {
  maximumAttempts?: number;
  signedPartBatchSize?: number;
  retryDelayMs?: (attempt: number) => number;
  partTimeoutMs?: number;
};

export class MultipartUploader {
  private readonly maximumAttempts: number;
  private readonly signedPartBatchSize: number;
  private readonly retryDelayMs: (attempt: number) => number;
  private readonly partTimeoutMs: number;

  constructor(
    private readonly checkpoints: UploadCheckpointStore,
    private readonly fetchImpl: FetchLike,
    options: UploaderOptions = {},
  ) {
    this.maximumAttempts = options.maximumAttempts ?? 4;
    this.signedPartBatchSize = options.signedPartBatchSize ?? 20;
    this.retryDelayMs =
      options.retryDelayMs ?? ((attempt) => 1_000 * 2 ** (attempt - 1));
    this.partTimeoutMs = options.partTimeoutMs ?? 10 * 60_000;
  }

  /** Persist the destination and local file even when the server is offline. */
  async enqueue(client: UploadAPIClient, request: UploadRequest): Promise<UploadCheckpoint> {
    const { filePath, contentType, recorderName } = request;
    let file;
    try {
      file = await lstat(filePath);
    } catch {
      throw new UploadError("cannotReadRecording");
    }
    if (!file.isFile() || file.size <= 0) {
      throw new UploadError("cannotReadRecording");
    }

    const existing = await this.checkpoints.find(filePath);
    if (existing) {
      if (!matchesDestination(existing, client)) {
        throw new Error("Switch back to the original upload account and workspace.");
      }
      if (existing.sizeBytes !== file.size) {
        throw new UploadError("cannotReadRecording");
      }
      return existing;
    }
    const checkpoint: UploadCheckpoint = {
      queueID: randomUUID(),
      filePath,
      sizeBytes: file.size,
      contentType,
      recorderName,
      serverURL: client.baseURL,
      workspaceID: client.workspaceID,
      accountKey: client.accountKey,
      initiation: null,
      completedParts: [],
      uploadedBytes: 0,
    };
    await this.checkpoints.save(checkpoint);
    return checkpoint;
  }

  async upload(
    client: UploadAPIClient,
    request: UploadRequest,
  ): Promise<UploadReceipt> {
    const { filePath, signal } = request;
    const checkpoint = await this.enqueue(client, request);
    request.onQueued?.();
    throwIfCancelled(signal);
    const fileSize = checkpoint.sizeBytes;
    if (!checkpoint.initiation) {
      checkpoint.initiation = await this.withRetry(signal, () =>
        client.initiate(
          {
            fileName: path.basename(filePath),
            contentType: checkpoint.contentType,
            sizeBytes: fileSize,
            recorderName: checkpoint.recorderName,
          },
          signal,
        ),
      );
      try {
        await this.checkpoints.save(checkpoint);
      } catch (error) {
        // The pending record is still durable. Don't leave an untracked upload.
        await client.discard(checkpoint.initiation.videoId, signal).catch(() => undefined);
        throw error;
      }
    }

    throwIfCancelled(signal);
    const { initiation } = checkpoint;
    const receipt: UploadReceipt = {
      videoId: initiation.videoId,
      slug: initiation.slug,
      shareURL: initiation.shareUrl,
    };
    request.onInitiated?.(receipt);
    request.onProgress?.(progressFraction(checkpoint.uploadedBytes, fileSize));

    const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const file = await handle.stat();
      if (!file.isFile() || file.size !== checkpoint.sizeBytes) {
        throw new UploadError("cannotReadRecording");
      }
      await this.uploadRemainingParts(client, checkpoint, initiation, handle, request);
    } finally {
      await handle.close();
    }

    await this.withRetry(signal, () =>
      client.complete(initiation.videoId, checkpoint.completedParts, signal),
    );
    if (request.removeOnSuccess) {
      // Keep the checkpoint until local cleanup succeeds. Complete is idempotent.
      await rm(filePath, { force: true });
    }
    await this.checkpoints.remove(checkpoint.queueID);
    request.onProgress?.(1);
    return receipt;
  }

  async pendingFiles(client: UploadAPIClient) {
    const checkpoints = await this.checkpoints.all();
    const pending: UploadCheckpoint[] = [];
    for (const checkpoint of checkpoints) {
      if (!matchesDestination(checkpoint, client)) {
        continue;
      }
      try {
        await lstat(checkpoint.filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          await this.checkpoints.remove(checkpoint.queueID);
          continue;
        }
      }
      pending.push(checkpoint);
    }
    return pending;
  }

  async discard(client: UploadAPIClient, filePath: string, removeRecording = false) {
    const checkpoint = await this.checkpoints.find(filePath);
    if (checkpoint && !matchesDestination(checkpoint, client)) {
      throw new Error("Switch back to the original upload account and workspace.");
    }
    if (removeRecording) {
      await rm(filePath, { force: true });
    }
    if (!checkpoint) {
      return;
    }
    await this.checkpoints.remove(checkpoint.queueID);
    if (checkpoint.initiation) {
      // The server expires abandoned multipart uploads; local cleanup wins.
      await client.discard(checkpoint.initiation.videoId, AbortSignal.timeout(5_000))
        .catch(() => undefined);
    }
  }

  private async uploadRemainingParts(
    client: UploadAPIClient,
    checkpoint: UploadCheckpoint,
    initiation: InitiateUploadResponse,
    handle: Awaited<ReturnType<typeof open>>,
    request: UploadRequest,
  ) {
    const fileSize = checkpoint.sizeBytes;
    const { signal } = request;

    for (
      let batchStart = checkpoint.completedParts.length + 1;
      batchStart <= initiation.partCount;
      batchStart += this.signedPartBatchSize
    ) {
      throwIfCancelled(signal);
      const batchEnd = Math.min(
        initiation.partCount,
        batchStart + this.signedPartBatchSize - 1,
      );
      const partNumbers = Array.from(
        { length: batchEnd - batchStart + 1 },
        (_, index) => batchStart + index,
      );
      const signedParts = await this.withRetry(signal, () =>
        client.signParts(initiation.videoId, partNumbers, signal),
      );
      const signedByNumber = new Map(
        signedParts.map((part) => [part.partNumber, part.url]),
      );

      for (const partNumber of partNumbers) {
        throwIfCancelled(signal);
        const data = await readPart(
          handle,
          partNumber,
          initiation.partSizeBytes,
          fileSize,
        );
        if (data.byteLength === 0) {
          throw new UploadError("invalidPartResponse");
        }

        const etag = await this.withRetry(signal, async () => {
          if (!signedByNumber.has(partNumber)) {
            const refreshed = await client.signParts(initiation.videoId, [partNumber], signal);
            for (const part of refreshed) {
              signedByNumber.set(part.partNumber, part.url);
            }
          }
          const url = signedByNumber.get(partNumber);
          if (!url) {
            throw new UploadError("invalidPartResponse");
          }
          try {
            throwIfCancelled(signal);
            return await this.uploadPart(data, url, signal);
          } catch (error) {
            // A whole batch can expire during a long transfer. Re-sign on retry.
            signedByNumber.clear();
            throw error;
          }
        });
        const completed: CompletedUploadPart = { partNumber, etag };
        checkpoint.completedParts = [...checkpoint.completedParts, completed];
        checkpoint.uploadedBytes += data.byteLength;
        await this.checkpoints.save(checkpoint);
        request.onProgress?.(
          progressFraction(checkpoint.uploadedBytes, fileSize),
        );
      }
    }
  }

  private async uploadPart(
    data: Uint8Array<ArrayBuffer>,
    url: string,
    signal?: AbortSignal,
  ) {
    const response = await this.fetchImpl(url, {
      method: "PUT",
      redirect: "error",
      credentials: "omit",
      body: data,
      signal: withTimeout(signal, this.partTimeoutMs),
    });
    const etag = response.headers.get("etag");
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok || !etag) {
      throw new UploadError("invalidPartResponse", undefined, response.status);
    }
    return etag;
  }

  private async withRetry<T>(
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maximumAttempts; attempt += 1) {
      throwIfCancelled(signal);
      try {
        return await operation();
      } catch (error) {
        if (isCancellation(error, signal)) {
          throw new CancellationError();
        }
        if (!isRetryable(error)) {
          throw error;
        }
        lastError = error;
        if (attempt < this.maximumAttempts) {
          await sleep(this.retryDelayMs(attempt), signal);
        }
      }
    }
    throw lastError ?? new UploadError("invalidResponse");
  }
}

async function readPart(
  handle: Awaited<ReturnType<typeof open>>,
  partNumber: number,
  partSizeBytes: number,
  fileSize: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const offset = (partNumber - 1) * partSizeBytes;
  const length = Math.max(0, Math.min(partSizeBytes, fileSize - offset));
  const buffer = new Uint8Array(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const result = await handle.read(
      buffer,
      bytesRead,
      length - bytesRead,
      offset + bytesRead,
    );
    if (result.bytesRead === 0) {
      throw new UploadError("cannotReadRecording");
    }
    bytesRead += result.bytesRead;
  }
  return buffer;
}

function isRetryable(error: unknown) {
  if (error instanceof UploadError) {
    const status = error.status ?? 0;
    if (error.kind === "invalidPartResponse" && [400, 401, 403].includes(status)) {
      return true;
    }
    return status === 408 || status === 429 || status >= 500;
  }
  return true;
}

function progressFraction(uploadedBytes: number, fileSize: number) {
  return fileSize > 0 ? Math.min(1, uploadedBytes / fileSize) : 0;
}
