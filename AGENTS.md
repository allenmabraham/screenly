# Screenly

See `README.md` for the architecture, commands, and deployment. Next.js notes for
the web app are in `apps/web/AGENTS.md`.

## Cursor Cloud specific instructions

These notes are for the macOS cloud environment, where the native recorder in
`apps/mac` can be built and run. Its `start` script brings up PostgreSQL (5432),
MinIO (9000), and the web app (`http://localhost:3000`). Allow 2 to 4 minutes after
boot before `/api/health/ready` answers. Docker is not available.

- Local account: `admin` / `screenly-local-owner`.
- `apps/web/.env.local` is created on first boot and is not committed.
- `pnpm test`, `pnpm lint`, and `pnpm typecheck` all run here.

### Never use production from the Mac app

The recorder defaults to the production server. Pass
`-serverURL http://localhost:3000` on **every** launch, and confirm the server in
Settings before you sign in or record.

### Rebuild and launch the Mac app

Quit Screenly first, by PID. The re-sign step matches the environment's install
script.

```bash
cd /agent/repos/screenly/apps/mac
xcodegen generate
xcodebuild -project Screenly.xcodeproj -scheme Screenly -configuration Debug \
  -destination 'platform=macOS,arch=arm64' -derivedDataPath build/DerivedData \
  CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- -quiet build
codesign --force --sign - --preserve-metadata=entitlements,flags \
  --requirements '=designated => identifier "com.screenly.recorder"' \
  build/DerivedData/Build/Products/Debug/Screenly.app
```

After any build that changes the binary, delete the app's saved local session.
Otherwise it hangs at launch on a keychain password prompt. If you see that prompt,
click **Deny** and sign in again.

```bash
while security find-generic-password -s com.screenly.recorder.session.v2 >/dev/null 2>&1; do
  security delete-generic-password -s com.screenly.recorder.session.v2 >/dev/null || break
done
```

Launch it from tmux, then sign in:

```bash
tmux new-session -d -s screenly-app -- \
  /agent/repos/screenly/apps/mac/build/DerivedData/Build/Products/Debug/Screenly.app/Contents/MacOS/Screenly \
  -serverURL http://localhost:3000
```

- Launched this way, the app uses the agent shell's existing screen access. With
  `open`, Screen Recording is not granted, and granting it needs an admin password.
- Turn **Microphone** off in the New recording window (Option+Shift+R). macOS refuses
  microphone access with this launch method, and Start fails while it is on.
- A plain background process (`nohup ... &`) does not survive the shell call.

This setup cannot test the Screen Recording permission flow or microphone capture.
Say so when a change touches either one. Webcam and area recording have not been
tried here.

### Process recordings

`PROCESSOR_MODE` is `manual`, so uploads stay queued until the worker runs. The block
in the next section starts it. A finished recording plays at `/v/<slug>`.

### Start or recover the local services

The VM can reboot while the agent is idle, and `start` may not run again. Local data
survives. This block is safe to rerun: it skips healthy services and replaces stale
tmux sessions.

```bash
cd /agent/repos/screenly
export LC_ALL=en_US.UTF-8 PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"
pg_isready -q -h 127.0.0.1 -p 5432 || pg_ctl -D /opt/homebrew/var/postgresql@17 -l /tmp/postgres.log -w start
curl -sf -m 5 -o /dev/null http://127.0.0.1:9000/minio/health/live || { tmux kill-session -t screenly-minio 2>/dev/null; tmux new-session -d -s screenly-minio -- /bin/bash -c 'MINIO_ROOT_USER=screenly MINIO_ROOT_PASSWORD=screenly-local-development-secret exec minio server "$HOME/.local/share/screenly/minio" --address 127.0.0.1:9000 --console-address 127.0.0.1:9001 >> "$HOME/.local/share/screenly/minio.log" 2>&1'; }
for i in $(seq 1 15); do curl -sf -m 5 -o /dev/null http://127.0.0.1:9000/minio/health/live && break; perl -e 'select(undef,undef,undef,1)'; done
curl -sf -m 20 -o /dev/null http://localhost:3000/api/health/ready || { tmux kill-session -t screenly-web 2>/dev/null; tmux new-session -d -s screenly-web -c /agent/repos/screenly -- /bin/bash -c 'set -a; . apps/web/.env.local; set +a; exec pnpm dev --hostname 127.0.0.1 --port 3000'; }
for i in $(seq 1 60); do curl -sf -m 20 http://localhost:3000/api/health/ready && break; perl -e 'select(undef,undef,undef,2)'; done
pgrep -qf '^node dist/index.js' || { tmux kill-session -t screenly-worker 2>/dev/null; tmux new-session -d -s screenly-worker -c /agent/repos/screenly -- /bin/bash -c 'set -a; . apps/web/.env.local; set +a; pnpm --filter @screenly/worker build && pnpm --filter @screenly/worker start'; }
```

Right after a fresh boot, wait for `/api/health/ready` instead of running this, or it
races the `start` script to start the web app. Then run it to start the worker. Success is the `{"status":"ok",...}`
line. If it is missing, read `tmux capture-pane -p -S - -t screenly-web`.
