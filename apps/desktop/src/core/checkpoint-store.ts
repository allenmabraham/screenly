import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  type CompletedUploadPart,
  type InitiateUploadResponse,
  type UploadAPIClient,
  UUID_PATTERN,
  isInitiateUploadResponse,
} from "./upload-api";

export type UploadCheckpoint = {
  queueID: string;
  filePath: string;
  sizeBytes: number;
  contentType: string;
  recorderName: string;
  serverURL: string;
  workspaceID: string | null;
  accountKey: string;
  initiation: InitiateUploadResponse | null;
  completedParts: CompletedUploadPart[];
  uploadedBytes: number;
};

export class UploadCheckpointStore {
  constructor(private readonly directory: string) {}

  async find(filePath: string) {
    const checkpoints = await this.all();
    return checkpoints.find((checkpoint) => checkpoint.filePath === filePath);
  }

  async all() {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }

    const checkpoints: UploadCheckpoint[] = [];
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".json")) {
        continue;
      }
      try {
        const value: unknown = JSON.parse(
          await readFile(path.join(this.directory, entry), "utf8"),
        );
        // Older, unscoped records cannot establish which account owned the file.
        // Leave them on disk, never adopt them under the current credentials.
        if (isUploadCheckpoint(value) && entry === `${value.queueID}.json`) {
          checkpoints.push(value);
        }
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
    return checkpoints;
  }

  async save(checkpoint: UploadCheckpoint) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = this.fileFor(checkpoint.queueID);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(checkpoint), {
        mode: 0o600, flag: "wx", flush: true,
      });
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async remove(queueID: string) {
    await rm(this.fileFor(queueID), { force: true });
  }

  private fileFor(queueID: string) {
    if (!UUID_PATTERN.test(queueID)) {
      throw new Error("Invalid queue identifier.");
    }
    return path.join(this.directory, `${queueID}.json`);
  }
}

export function matchesDestination(
  checkpoint: Pick<UploadCheckpoint, "serverURL" | "workspaceID" | "accountKey">,
  client: UploadAPIClient,
) {
  return (
    checkpoint.serverURL === client.baseURL &&
    checkpoint.workspaceID === client.workspaceID &&
    checkpoint.accountKey === client.accountKey
  );
}

function isUploadCheckpoint(value: unknown): value is UploadCheckpoint {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const checkpoint = value as Record<string, unknown>;
  const { initiation, sizeBytes, completedParts, uploadedBytes } = checkpoint;
  if (
    typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 ||
    !Array.isArray(completedParts) ||
    (initiation === null
      ? completedParts.length !== 0 || uploadedBytes !== 0
      : !isInitiateUploadResponse(initiation) ||
        initiation.partCount !== Math.ceil(sizeBytes / initiation.partSizeBytes) ||
        completedParts.length > initiation.partCount ||
        uploadedBytes !== Math.min(sizeBytes, completedParts.length * initiation.partSizeBytes))
  ) {
    return false;
  }
  return (
    typeof checkpoint.queueID === "string" && UUID_PATTERN.test(checkpoint.queueID) &&
    typeof checkpoint.filePath === "string" &&
    typeof checkpoint.contentType === "string" &&
    typeof checkpoint.recorderName === "string" &&
    typeof checkpoint.serverURL === "string" &&
    typeof checkpoint.accountKey === "string" && /^[a-f0-9]{64}$/.test(checkpoint.accountKey) &&
    (checkpoint.workspaceID === null ||
      typeof checkpoint.workspaceID === "string") &&
    completedParts.every(
      (part, index) =>
        typeof part === "object" &&
        part !== null &&
        part.partNumber === index + 1 &&
        typeof part.etag === "string" && part.etag.length > 0,
    )
  );
}
