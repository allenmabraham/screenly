import AppKit
import Combine
import Foundation

@MainActor
final class RecordingController: ObservableObject {
    @Published private(set) var state: RecordingState = .idle
    @Published private(set) var elapsedSeconds = 0
    @Published private(set) var webcamPreview: CGImage?

    let settings: RecorderSettings
    let permissions: PermissionManager

    var isChangingAccount = false
    private var engine: CaptureEngine?
    private var captureClient: ScreenlyAPIClient?
    private let uploader = MultipartUploader()
    private var elapsedTimer: Timer?
    private var currentFileURL: URL?
    private var startupTask: Task<Void, Never>?
    private var activeUploadTask: Task<Void, Never>?
    private var finishingTask: Task<Void, Never>?
    private var isQuitting = false
    private var discardRequested = false

    var canRetryUpload: Bool { currentFileURL != nil }

    init(
        settings: RecorderSettings,
        permissions: PermissionManager
    ) {
        self.settings = settings
        self.permissions = permissions
    }

    func start(target: CaptureTarget, options: RecordingOptions) {
        guard !isQuitting, !isChangingAccount, state == .idle || isTerminalState else {
            return
        }
        currentFileURL = nil
        guard let client = makeClient() else {
            state = .failed(
                message: "Sign in or add a server and recorder token in Settings."
            )
            return
        }
        guard permissions.canRecordScreen else {
            state = .failed(message: "Screen Recording permission is required.")
            return
        }
        if options.capturesMicrophone,
           permissions.microphoneStatus != .authorized {
            state = .failed(message: "Microphone permission is required.")
            return
        }
        if options.showsWebcam,
           permissions.cameraStatus != .authorized {
            state = .failed(message: "Camera permission is required.")
            return
        }

        captureClient = client
        discardRequested = false
        state = .preparing
        startupTask = Task { [weak self] in
            guard let self else { return }
            defer { startupTask = nil }
            do {
                for count in stride(from: 3, through: 1, by: -1) {
                    try Task.checkCancellation()
                    state = .countdown(count)
                    try await Task.sleep(for: .seconds(1))
                }

                try Task.checkCancellation()
                state = .preparing
                let outputURL = try makeRecordingURL()
                let capture = CaptureEngine()
                engine = capture
                try await capture.start(
                    target: target,
                    options: options,
                    outputURL: outputURL
                ) { [weak self, weak capture] error in
                    Task { @MainActor [weak self, weak capture] in
                        guard let self, let capture, self.engine === capture else { return }
                        self.finish(error: error)
                    }
                } onCameraFrame: { [weak self, weak capture] image in
                    Task { @MainActor [weak self, weak capture] in
                        guard let self, let capture, self.engine === capture,
                              self.state == .recording || self.state == .paused else { return }
                        self.webcamPreview = image
                    }
                }
                guard state != .finishing else { return }
                elapsedSeconds = 0
                startElapsedTimer()
                state = .recording
            } catch {
                engine = nil
                if state != .finishing {
                    captureClient = nil
                    state = .failed(message: error.localizedDescription)
                }
            }
        }
    }

    func pauseOrResume() {
        switch state {
        case .recording:
            engine?.setPaused(true)
            stopElapsedTimer()
            state = .paused
        case .paused:
            engine?.setPaused(false)
            startElapsedTimer()
            state = .recording
        default:
            break
        }
    }

    func stop() {
        guard state == .recording || state == .paused else { return }
        finish()
    }

    private func finish(error captureError: Error? = nil) {
        guard state.isActive, state != .finishing, finishingTask == nil else { return }
        stopElapsedTimer()
        webcamPreview = nil
        state = .finishing
        if discardRequested || isQuitting { startupTask?.cancel() }
        finishingTask = Task { [weak self] in
            guard let self else { return }
            defer {
                finishingTask = nil
                self.engine = nil
                captureClient = nil
            }
            await startupTask?.value
            guard let engine = self.engine, let client = captureClient else {
                if let captureError, !discardRequested {
                    state = .failed(message: captureError.localizedDescription)
                } else {
                    state = .idle
                }
                return
            }
            if discardRequested {
                await engine.cancel()
                state = .idle
                return
            }
            do {
                let fileURL = try await engine.stop()
                currentFileURL = fileURL
                try await uploader.enqueue(fileURL: fileURL, client: client)
                if discardRequested {
                    await discardFile(fileURL, client: client)
                } else if let captureError {
                    state = .failed(message: "\(captureError.localizedDescription) The partial recording was saved.")
                } else if !isQuitting {
                    beginUpload(client: client, file: fileURL, opensSharePage: true)
                }
            } catch {
                state = .failed(message: (captureError ?? error).localizedDescription)
            }
        }
    }

    func discard() {
        guard !isQuitting, !discardRequested else { return }
        if case .uploading = state, let client = makeClient(), let file = currentFileURL {
            discardRequested = true
            state = .finishing
            activeUploadTask?.cancel()
            finishingTask = Task {
                await activeUploadTask?.value
                await discardFile(file, client: client)
                finishingTask = nil
            }
        } else if state.isActive {
            discardRequested = true
            finish()
        }
    }

    private func discardFile(_ file: URL, client: ScreenlyAPIClient) async {
        await uploader.discard(fileURL: file, client: client)
        try? FileManager.default.removeItem(at: file)
        currentFileURL = nil
        state = .idle
    }

    func prepareForTermination() async {
        isQuitting = true
        if state.isActive { finish() }
        await finishingTask?.value
        activeUploadTask?.cancel()
        await activeUploadTask?.value
    }

    func reset() {
        guard isTerminalState else { return }
        currentFileURL = nil
        state = .idle
        elapsedSeconds = 0
    }

    func retryUpload() {
        guard case .failed = state, let currentFileURL, let client = makeClient() else {
            return
        }
        beginUpload(client: client, file: currentFileURL, opensSharePage: false)
    }

    func updateWebcamFrame(_ frame: CGRect) {
        engine?.updateWebcamFrame(frame)
    }

    func resumePendingUploads() {
        guard state == .idle || isTerminalState, let client = makeClient() else { return }
        beginUpload(client: client, file: nil, opensSharePage: false)
    }

    private func beginUpload(client: ScreenlyAPIClient, file: URL?, opensSharePage: Bool) {
        guard !isQuitting, activeUploadTask == nil else { return }
        let previousState = state
        discardRequested = false
        state = .uploading(progress: 0)
        activeUploadTask = Task { [weak self] in
            guard let self else { return }
            defer { activeUploadTask = nil }
            let files: [URL]
            if let file {
                files = [file]
            } else {
                files = await uploader.pendingFiles(for: client)
            }
            var failure: (URL, Error)?
            var lastReceipt: UploadReceipt?
            for fileURL in files {
                guard !Task.isCancelled else { return }
                currentFileURL = fileURL
                state = .uploading(progress: 0)
                do {
                    lastReceipt = try await uploader.upload(
                        fileURL: fileURL,
                        client: client,
                        recorderName: settings.recorderName
                    ) { [weak self] receipt in
                        guard !Task.isCancelled else { return }
                        self?.handleUploadInitiated(receipt, opensSharePage: opensSharePage)
                    } onProgress: { [weak self] progress in
                        guard !Task.isCancelled else { return }
                        self?.state = .uploading(progress: progress)
                    }
                    try? FileManager.default.removeItem(at: fileURL)
                } catch {
                    if failure == nil { failure = (fileURL, error) }
                }
                currentFileURL = nil
            }
            guard !Task.isCancelled else { return }
            if let (failedFile, error) = failure {
                currentFileURL = failedFile
                state = .failed(message: error.localizedDescription)
            } else if let lastReceipt {
                state = .uploaded(shareURL: lastReceipt.shareURL)
            } else {
                state = previousState
            }
        }
    }

    private func makeClient() -> ScreenlyAPIClient? {
        guard !settings.hasStoredSession || (settings.userID != nil && settings.isAuthenticated),
              let baseURL = URL(string: settings.serverURL),
              let scheme = baseURL.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = baseURL.host?.lowercased(),
              !host.isEmpty,
              !settings.apiToken.isEmpty else {
            return nil
        }
        if scheme == "http",
           !["localhost", "127.0.0.1", "::1"].contains(host) {
            return nil
        }
        return ScreenlyAPIClient(
            baseURL: baseURL,
            token: settings.apiToken,
            workspaceID: settings.activeWorkspaceID,
            userID: settings.userID
        )
    }

    private func makeRecordingURL() throws -> URL {
        let directory = UploadCheckpointStore.recordingsDirectory
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: true
        )
        return directory.appending(path: "\(UUID().uuidString).mp4")
    }

    private func startElapsedTimer() {
        elapsedTimer?.invalidate()
        elapsedTimer = Timer.scheduledTimer(
            withTimeInterval: 1,
            repeats: true
        ) { [weak self] _ in
            Task { @MainActor in
                self?.elapsedSeconds += 1
            }
        }
    }

    private func stopElapsedTimer() {
        elapsedTimer?.invalidate()
        elapsedTimer = nil
    }

    private func handleUploadInitiated(
        _ receipt: UploadReceipt,
        opensSharePage: Bool
    ) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(
            receipt.shareURL.absoluteString,
            forType: .string
        )
        state = .uploading(progress: 0)
        if opensSharePage {
            NSWorkspace.shared.open(receipt.shareURL)
        }
    }

    private var isTerminalState: Bool {
        switch state {
        case .uploaded, .failed:
            true
        default:
            false
        }
    }
}
