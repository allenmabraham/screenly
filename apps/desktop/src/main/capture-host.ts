import { type BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { type FileHandle, open } from "node:fs/promises";

import type { Rect } from "../core/capture-geometry";
import {
  CHANNELS,
  type CaptureCommand,
  type CaptureEvent,
  type CapturePrepared,
  type CaptureReply,
  type CaptureStartConfig,
} from "../shared/ipc";
import { createPageWindow } from "./windows";

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const MAX_PENDING_CHUNKS = 16;

export type CaptureEventHandler = (event: CaptureEvent) => void;

/**
 * Hosts one recording in a hidden renderer. Chromium owns capture and
 * encoding; this class owns the output file and the command protocol.
 */
export class CaptureHost {
  private window: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private nextID = 1;
  private readonly pending = new Map<number, Pending>();
  private file: FileHandle | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private writeError: Error | null = null;
  private bytesWritten = 0;
  private pendingBytes = 0;
  private pendingChunks = 0;

  constructor(private readonly onEvent: CaptureEventHandler) {
    ipcMain.on(CHANNELS.captureReply, this.handleReply);
    ipcMain.on(CHANNELS.captureEvent, this.handleEvent);
    ipcMain.handle(CHANNELS.captureChunk, this.handleChunk);
  }

  /**
   * Acquires every capture source and opens `<outputBasePath><extension>`
   * for the encoder format the renderer selected.
   */
  async prepare(config: CaptureStartConfig, outputBasePath: string) {
    await this.dispose();
    this.writeQueue = Promise.resolve();
    this.writeError = null;
    this.bytesWritten = 0;

    const window = createPageWindow("capture", {
      width: 320,
      height: 240,
      show: false,
      skipTaskbar: true,
      webPreferences: { backgroundThrottling: false },
    });
    this.window = window;
    this.ready = new Promise<void>((resolve, reject) => {
      window.webContents.once("did-finish-load", () => resolve());
      window.webContents.once("did-fail-load", (_event, _code, description) =>
        reject(new Error(`The capture surface failed to load: ${description}`)),
      );
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      if (this.window !== window) {
        return;
      }
      this.rejectAll(new Error(`The capture process stopped (${details.reason}).`));
      this.onEvent({
        type: "error",
        message: "The recording stopped unexpectedly. Try recording again.",
      });
    });

    const prepared = (await this.send({ type: "prepare", config })) as CapturePrepared;
    if (prepared.format.extension !== ".mp4" && prepared.format.extension !== ".webm") {
      throw new Error("The recording encoder returned an unsupported file format.");
    }
    const filePath = `${outputBasePath}${prepared.format.extension}`;
    this.file = await open(filePath, "wx", 0o600);
    return { ...prepared, filePath };
  }

  async start() {
    await this.send({ type: "start" });
  }

  async pause() {
    await this.send({ type: "pause" });
  }

  async resume() {
    await this.send({ type: "resume" });
  }

  updateWebcamFrame(frame: Rect) {
    if (this.window && !this.window.isDestroyed()) {
      void this.send({ type: "webcamFrame", frame }).catch(() => undefined);
    }
  }

  /** Stops the recording and resolves once every byte is on disk. */
  async stop() {
    try {
      await this.send({ type: "stop" });
      this.destroyWindow();
      await this.writeQueue;
      if (this.writeError) {
        throw this.writeError;
      }
      if (!this.file || this.bytesWritten === 0) {
        throw new Error("The recording did not contain any video.");
      }
      await this.file.sync();
      return this.bytesWritten;
    } finally {
      this.destroyWindow();
      await this.writeQueue;
      await this.closeFile();
    }
  }

  /** Abandons the capture. The caller removes the output file. */
  async dispose() {
    // Stop IPC before draining. A wedged renderer may never acknowledge cancel.
    this.destroyWindow();
    await this.writeQueue;
    await this.closeFile().catch(() => undefined);
  }

  private async send(command: CaptureCommand) {
    const window = this.window;
    if (!window || window.isDestroyed() || !this.ready) {
      throw new Error("The recording encoder was not started.");
    }
    const ready = this.ready;
    const id = this.nextID++;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error("The recording encoder timed out.")), 60_000);
        void ready.then(() => {
          if (this.pending.has(id)) {
            window.webContents.send(CHANNELS.captureCommand, { id, command });
          }
        }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  private readonly handleReply = (event: IpcMainEvent, reply: CaptureReply) => {
    if (!this.isCaptureSender(event)) {
      return;
    }
    const pending = this.pending.get(reply.id);
    if (!pending) {
      return;
    }
    this.pending.delete(reply.id);
    if (reply.ok) {
      pending.resolve(reply.value);
    } else {
      pending.reject(new Error(reply.message));
    }
  };

  private readonly handleEvent = (event: IpcMainEvent, payload: CaptureEvent) => {
    if (this.isCaptureSender(event)) {
      if (payload.type === "error") {
        this.writeError ??= new Error(payload.message);
        this.rejectAll(this.writeError);
      }
      this.onEvent(payload);
    }
  };

  private readonly handleChunk = (
    event: IpcMainInvokeEvent,
    chunk: ArrayBuffer,
  ) => {
    if (!this.isCaptureSender(event) || !(chunk instanceof ArrayBuffer)) {
      return;
    }
    const file = this.file;
    if (!file || this.writeError || !chunk.byteLength) {
      return;
    }
    if (this.pendingBytes + chunk.byteLength > MAX_PENDING_BYTES ||
        this.pendingChunks >= MAX_PENDING_CHUNKS) {
      this.writeError = new Error("The disk could not keep up with the recording.");
      this.onEvent({ type: "error", message: this.writeError.message });
      return;
    }
    this.pendingBytes += chunk.byteLength;
    this.pendingChunks++;
    const data = new Uint8Array(chunk);
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        if (this.writeError) {
          return;
        }
        // Unlike a single write(), writeFile handles short writes.
        await file.writeFile(data);
        this.bytesWritten += data.byteLength;
      } catch (error) {
        this.writeError =
          error instanceof Error ? error : new Error("The recording could not be saved.");
        this.onEvent({
          type: "error",
          message: "The recording could not be saved to disk. Check free space and try again.",
        });
      } finally {
        this.pendingBytes -= data.byteLength;
        this.pendingChunks--;
      }
    });
    return this.writeQueue;
  };

  private isCaptureSender(event: IpcMainEvent | IpcMainInvokeEvent) {
    return (
      this.window !== null &&
      !this.window.isDestroyed() &&
      event.sender === this.window.webContents
    );
  }

  private rejectAll(error: Error) {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  private async closeFile() {
    const file = this.file;
    this.file = null;
    if (file) {
      await file.close();
    }
  }

  private destroyWindow() {
    const window = this.window;
    this.window = null;
    this.ready = null;
    this.rejectAll(new Error("The recording was cancelled."));
    if (window && !window.isDestroyed()) {
      window.destroy();
    }
  }
}
