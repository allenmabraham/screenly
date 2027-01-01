import { app } from "electron";

import { ScreenlyApp } from "./app";

const isWayland =
  process.platform === "linux" &&
  (process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY));

app.setName("Screenly");
if (process.platform === "win32") {
  app.setAppUserModelId("com.screenly.recorder");
}
if (isWayland) {
  // Screen capture and global shortcuts go through the XDG desktop portal.
  app.commandLine.appendSwitch(
    "enable-features",
    "WebRTCPipeWireCapturer,GlobalShortcutsPortal",
  );
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let screenly: ScreenlyApp | null = null;

  app.on("second-instance", () => {
    screenly?.handleSecondInstance();
  });

  // The recorder lives in the tray; closing its windows must not quit it.
  app.on("window-all-closed", () => undefined);

  // Keep the capture renderer alive until final chunks and the local upload
  // checkpoint are durable. exit() avoids entering before-quit a second time.
  let shuttingDown = false;
  app.on("before-quit", (event) => {
    if (!screenly) return;
    event.preventDefault();
    if (shuttingDown) return;
    shuttingDown = true;
    void screenly.shutdown().then(() => app.exit(0), () => app.exit(1));
  });

  void app.whenReady().then(async () => {
    screenly = new ScreenlyApp(isWayland);
    await screenly.start();
  });
}
