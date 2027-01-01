import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import type { Rect } from "../core/capture-geometry";
import { matchesDestination } from "../core/checkpoint-store";
import { CancellationError, type FetchLike, sleep } from "../core/http";
import type { MultipartUploader, UploadReceipt } from "../core/multipart-uploader";
import {
  type RecordingState,
  canChangeAuthentication,
  isCapturingState,
  isTerminalState,
} from "../core/recording-state";
import { isAllowedServerURL } from "../core/server-url";
import type { RecorderSettings } from "../core/settings";
import { UploadAPIClient, UUID_PATTERN } from "../core/upload-api";
import type { CaptureEvent, CaptureStartConfig } from "../shared/ipc";
import type { CaptureEventHandler, CaptureHost } from "./capture-host";

export type RecordingPlan = {
  requires: { microphone: boolean; camera: boolean };
  /** Runs while "preparing", so it may show a system picker. */
  prepareConfig: () => Promise<CaptureStartConfig>;
};

export type RecordingHooks = {
  createCapture: (onEvent: CaptureEventHandler) => Pick<CaptureHost,
    "prepare" | "start" | "pause" | "resume" | "stop" | "dispose" | "updateWebcamFrame">;
  onShareLink: (receipt: UploadReceipt, opensSharePage: boolean) => void;
  checkMediaAccess: (requires: RecordingPlan["requires"]) => string | null;
};

type CurrentRecording = {
  filePath: string;
  contentType: string;
  recorderName: string;
  client: UploadAPIClient;
  queued: boolean;
};

export class RecordingController {
  private stateValue: RecordingState = { kind: "idle" };
  private elapsedMs = 0;
  private resumedAt: number | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private current: CurrentRecording | null = null;
  private failures: { recording: CurrentRecording; message: string }[] = [];
  private startAbort: AbortController | null = null;
  private uploadAbort: AbortController | null = null;
  private work: Promise<void> = Promise.resolve();
  private closed = false;
  private restoreVersion = 0;
  private readonly capture: ReturnType<RecordingHooks["createCapture"]>;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly settings: RecorderSettings,
    private readonly uploader: MultipartUploader,
    private readonly fetchImpl: FetchLike,
    private readonly recordingsDirectory: string,
    private readonly hooks: RecordingHooks,
  ) {
    this.capture = hooks.createCapture((event) => this.handleCaptureEvent(event));
  }

  get state() {
    return this.stateValue;
  }

  get elapsedSeconds() {
    const running = this.resumedAt === null ? 0 : Date.now() - this.resumedAt;
    return Math.floor((this.elapsedMs + running) / 1_000);
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(plan: RecordingPlan) {
    const state = this.stateValue;
    if (this.closed || this.failures.length || (state.kind !== "idle" && !isTerminalState(state))) {
      return;
    }
    const client = this.makeClient();
    if (!client) {
      this.setState({
        kind: "failed",
        message: "Sign in or add a server and recorder token in Settings.",
      });
      return;
    }
    const accessProblem = this.hooks.checkMediaAccess(plan.requires);
    if (accessProblem) {
      this.setState({ kind: "failed", message: accessProblem });
      return;
    }

    this.restoreVersion++;
    const abort = new AbortController();
    this.startAbort = abort;
    this.work = this.runStart(plan, client, abort.signal);
  }

  pauseOrResume() {
    if (this.stateValue.kind === "recording") {
      void this.capture.pause().catch((error) => this.fail(error));
      this.stopClock();
      this.setState({ kind: "paused" });
    } else if (this.stateValue.kind === "paused") {
      void this.capture.resume().catch((error) => this.fail(error));
      this.startClock();
      this.setState({ kind: "recording" });
    }
  }

  stop() {
    if (this.stateValue.kind !== "recording" && this.stateValue.kind !== "paused") {
      return;
    }
    this.stopClock();
    this.setState({ kind: "finishing" });
    const current = this.current;
    this.work = (async () => {
      try {
        await this.capture.stop();
      } catch (error) {
        await this.cancelCapture(error);
        return;
      }
      this.current = null;
      if (current) {
        await this.runUploads([current], true);
      }
    })();
  }

  discard() {
    const state = this.stateValue;
    if (this.closed) {
      return Promise.resolve();
    }
    if (state.kind === "failed" && state.canRetry) {
      const failure = this.failures[0];
      if (failure) {
        this.restoreVersion++;
        this.setState({ kind: "finishing" });
        this.work = (async () => {
          const { client, filePath } = failure.recording;
          try {
            await this.uploader.discard(client, filePath, true);
            this.failures.shift();
          } catch (error) {
            failure.message = messageFor(error);
          }
          this.showResult();
        })();
      }
    } else if (isCapturingState(state) || state.kind === "preparing" || state.kind === "countdown") {
      this.work = this.cancelCapture();
    }
    return this.work;
  }

  reset() {
    if (this.failures.length || !isTerminalState(this.stateValue)) {
      return;
    }
    this.elapsedMs = 0;
    this.setState({ kind: "idle" });
  }

  retryUpload() {
    if (this.closed || this.stateValue.kind !== "failed" || !this.stateValue.canRetry) {
      return;
    }
    const failure = this.failures.shift();
    if (failure) {
      this.restoreVersion++;
      this.setState({ kind: "finishing" });
      this.work = this.runUploads([failure.recording], false);
    }
  }

  updateWebcamFrame(frame: Rect) {
    this.capture.updateWebcamFrame(frame);
  }

  async resumePendingUploads() {
    if (this.closed || !canChangeAuthentication(this.stateValue)) {
      return;
    }
    const version = ++this.restoreVersion;
    const client = this.makeClient();
    if (this.failures.length) {
      this.failures = [];
      this.setState({ kind: "idle" });
    }
    if (!client) {
      return;
    }
    try {
      const pending = await this.uploader.pendingFiles(client);
      if (version !== this.restoreVersion || this.closed || !this.isCurrentClient(client)) {
        return;
      }
      const recordings = pending
        .filter(({ filePath }) => {
          const { dir, name, ext } = path.parse(filePath);
          return dir === this.recordingsDirectory && UUID_PATTERN.test(name) &&
            (ext === ".mp4" || ext === ".webm");
        })
        .map(({ filePath, contentType, recorderName }) => ({
          client, filePath, contentType, recorderName, queued: true,
        }));
      if (recordings.length) {
        this.setState({ kind: "uploading", progress: 0 });
        this.work = this.runUploads(recordings, false);
        await this.work;
      }
    } catch (error) {
      if (!this.closed && version === this.restoreVersion) {
        this.setState({ kind: "failed", message: messageFor(error) });
      }
    }
  }

  /** Stops background work at quit; pending uploads resume on next launch. */
  async shutdown() {
    this.closed = true;
    this.uploadAbort?.abort();
    this.stopClock();
    if (this.startAbort || isCapturingState(this.stateValue)) {
      this.work = this.cancelCapture();
    }
    await this.work;
  }

  private async runStart(plan: RecordingPlan, client: UploadAPIClient, signal: AbortSignal) {
    let filePath: string | null = null;
    try {
      this.setState({ kind: "preparing" });
      // The OS picker can stay open indefinitely, even after quit or discard.
      const config = await Promise.race([
        plan.prepareConfig(),
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(new CancellationError()), { once: true });
        }),
      ]);
      throwIfAborted(signal);

      await mkdir(this.recordingsDirectory, { recursive: true, mode: 0o700 });
      throwIfAborted(signal);
      const prepared = await this.capture.prepare(
        config,
        path.join(this.recordingsDirectory, randomUUID()),
      );
      filePath = prepared.filePath;
      throwIfAborted(signal);

      for (let count = 3; count >= 1; count -= 1) {
        this.setState({ kind: "countdown", count });
        await sleep(1_000, signal);
      }

      await this.capture.start();
      throwIfAborted(signal);
      this.current = {
        filePath, contentType: prepared.format.contentType,
        client, recorderName: this.settings.recorderName, queued: false,
      };
      this.elapsedMs = 0;
      this.startClock();
      this.setState({ kind: "recording" });
    } catch (error) {
      await this.capture.dispose();
      if (filePath) {
        await rm(filePath, { force: true }).catch(() => undefined);
      }
      if (!signal.aborted) {
        this.setState(error instanceof CancellationError
          ? { kind: "idle" }
          : { kind: "failed", message: messageFor(error) });
      }
    } finally {
      if (this.startAbort?.signal === signal) {
        this.startAbort = null;
      }
    }
  }

  private async runUploads(recordings: CurrentRecording[], opensSharePage: boolean) {
    const abort = new AbortController();
    this.uploadAbort = abort;
    let lastReceipt: UploadReceipt | undefined;
    for (const recording of recordings) {
      const { client, filePath, recorderName, contentType } = recording;
      if (this.closed && recording.queued) {
        break;
      }
      try {
        lastReceipt = await this.uploader.upload(client, {
          filePath, contentType, recorderName,
          removeOnSuccess: true,
          signal: abort.signal,
          onQueued: () => {
            recording.queued = true;
            if (this.closed || !this.isCurrentClient(client)) {
              abort.abort();
              return;
            }
            this.setState({ kind: "uploading", progress: 0 });
          },
          onInitiated: (value) => {
            if (!abort.signal.aborted) {
              this.hooks.onShareLink(value, opensSharePage);
            }
          },
          onProgress: (progress) => {
            if (!abort.signal.aborted) {
              this.setState({ kind: "uploading", progress, linkCopied: true });
            }
          },
        });
      } catch (error) {
        if (abort.signal.aborted) {
          break;
        }
        this.failures.push({ recording, message: messageFor(error) });
      }
    }
    this.uploadAbort = null;
    if (!this.closed) {
      this.showResult(lastReceipt);
    }
  }

  private showResult(receipt?: UploadReceipt) {
    this.elapsedMs = 0;
    const failure = this.failures[0];
    if (failure) {
      this.setState({
        kind: "failed", message: failure.message, canRetry: true,
        unqueued: !failure.recording.queued, failedCount: this.failures.length,
      });
    } else {
      this.setState(receipt ? { kind: "uploaded", shareURL: receipt.shareURL } : { kind: "idle" });
    }
  }

  private handleCaptureEvent(event: CaptureEvent) {
    if (event.type === "sourceEnded") {
      if (this.stateValue.kind === "recording" || this.stateValue.kind === "paused") {
        this.stop();
      }
      return;
    }
    this.fail(new Error(event.message));
  }

  private fail(error: unknown) {
    if (isCapturingState(this.stateValue) || this.stateValue.kind === "countdown" ||
      this.stateValue.kind === "preparing") {
      this.work = this.cancelCapture(error);
    }
  }

  private async cancelCapture(error?: unknown) {
    const starting = this.startAbort ? this.work : null;
    this.setState({ kind: "finishing" });
    this.stopClock();
    this.startAbort?.abort();
    const current = this.current;
    this.current = null;
    try {
      await this.capture.dispose();
      await starting;
      if (current) {
        await rm(current.filePath, { force: true });
      }
    } catch (cleanupError) {
      error ??= cleanupError;
    }
    this.elapsedMs = 0;
    this.setState(error ? { kind: "failed", message: messageFor(error) } : { kind: "idle" });
  }

  private isCurrentClient(client: UploadAPIClient) {
    const active = this.makeClient();
    return active && matchesDestination({
      serverURL: client.baseURL, workspaceID: client.workspaceID, accountKey: client.accountKey,
    }, active);
  }

  private makeClient() {
    const { serverURL, apiToken, activeWorkspaceID, hasStoredSession, isAuthenticated } = this.settings;
    if (!isAllowedServerURL(serverURL) || !apiToken || (hasStoredSession && !isAuthenticated)) {
      return null;
    }
    return new UploadAPIClient(
      {
        baseURL: serverURL, token: apiToken, workspaceID: activeWorkspaceID,
        accountID: isAuthenticated ? this.settings.userID ?? undefined : undefined,
      },
      this.fetchImpl,
    );
  }

  private startClock() {
    this.resumedAt = Date.now();
    this.ticker ??= setInterval(() => this.emit(), 1_000);
  }

  private stopClock() {
    if (this.resumedAt !== null) {
      this.elapsedMs += Date.now() - this.resumedAt;
      this.resumedAt = null;
    }
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private setState(state: RecordingState) {
    this.stateValue = state;
    this.emit();
  }

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) {
    throw new CancellationError();
  }
}

function messageFor(error: unknown) {
  return error instanceof Error && error.message
    ? error.message
    : "Something went wrong. Try again.";
}
