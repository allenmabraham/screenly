import AVFoundation
import CoreImage
@preconcurrency import ScreenCaptureKit

final class CaptureEngine: NSObject, @unchecked Sendable {
    private let captureQueue = DispatchQueue(
        label: "com.screenly.capture",
        qos: .userInteractive
    )
    private let cameraQueue = DispatchQueue(
        label: "com.screenly.camera",
        qos: .userInteractive
    )
    private let cameraLock = NSLock()
    private let ciContext = CIContext(options: [.cacheIntermediates: false])
    private let outputColorSpace = CGColorSpaceCreateDeviceRGB()

    private var stream: SCStream?
    private var outputs: [SCStreamOutputType] = []
    private var acceptingSamples = false
    private var cameraSession: AVCaptureSession?
    private var cameraErrorObserver: NSObjectProtocol?
    private var writer: AVAssetWriter?
    private var writerObservation: NSKeyValueObservation?
    private var videoInput: AVAssetWriterInput?
    private var systemAudioInput: AVAssetWriterInput?
    private var microphoneInput: AVAssetWriterInput?
    private var pixelBufferAdaptor: AVAssetWriterInputPixelBufferAdaptor?
    private var latestCameraBuffer: CVPixelBuffer?
    private var firstPresentationTime: CMTime?
    private var accumulatedPauseDuration = CMTime.zero
    private var pauseStartedAt: CMTime?
    private var paused = false
    private var outputSize = CGSize.zero
    private var webcamFrame = RecordingOptions.defaults.webcamFrame
    private var includesWebcam = false
    private var onError: (@Sendable (Error) -> Void)?
    private var onCameraFrame: (@Sendable (CGImage) -> Void)?
    private var lastCameraPreviewTime = CFAbsoluteTimeGetCurrent()

    func start(
        target: CaptureTarget,
        options: RecordingOptions,
        outputURL: URL,
        onError: @escaping @Sendable (Error) -> Void,
        onCameraFrame: @escaping @Sendable (CGImage) -> Void
    ) async throws {
        self.onError = onError
        self.onCameraFrame = onCameraFrame
        webcamFrame = options.webcamFrame
        includesWebcam = options.showsWebcam
        do {
            try await startCapture(target: target, options: options, outputURL: outputURL)
        } catch {
            await cancel()
            throw error
        }
    }

    private func startCapture(
        target: CaptureTarget,
        options: RecordingOptions,
        outputURL: URL
    ) async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(
            false,
            onScreenWindowsOnly: true
        )
        try Task.checkCancellation()
        let capture = try makeCaptureConfiguration(
            target: target,
            content: content,
            options: options
        )
        outputSize = capture.outputSize

        try prepareWriter(
            outputURL: outputURL,
            outputSize: capture.outputSize,
            includesSystemAudio: options.capturesSystemAudio,
            includesMicrophone: options.capturesMicrophone
        )

        let stream = SCStream(
            filter: capture.filter,
            configuration: capture.configuration,
            delegate: self
        )
        self.stream = stream
        var requested: [SCStreamOutputType] = [.screen]
        if options.capturesSystemAudio { requested.append(.audio) }
        if options.capturesMicrophone { requested.append(.microphone) }
        for type in requested {
            try stream.addStreamOutput(self, type: type, sampleHandlerQueue: captureQueue)
            outputs.append(type)
        }

        if options.showsWebcam {
            try configureCamera(deviceID: options.cameraDeviceID)
        }

        try Task.checkCancellation()
        captureQueue.sync { acceptingSamples = true }
        try await stream.startCapture()
        try Task.checkCancellation()
        cameraSession?.startRunning()
        if let cameraSession, !cameraSession.isRunning {
            throw CaptureError.cameraUnavailable
        }
        try Task.checkCancellation()
    }

    func setPaused(_ shouldPause: Bool) {
        captureQueue.async { [weak self] in
            self?.paused = shouldPause
        }
    }

    func updateWebcamFrame(_ frame: CGRect) {
        captureQueue.async { [weak self] in
            self?.webcamFrame = frame
        }
    }

    // The controller owns one engine per capture and awaits startup before teardown.
    private func stopSources() async {
        if let cameraErrorObserver {
            NotificationCenter.default.removeObserver(cameraErrorObserver)
            self.cameraErrorObserver = nil
        }
        cameraSession?.outputs.forEach {
            ($0 as? AVCaptureVideoDataOutput)?.setSampleBufferDelegate(nil, queue: nil)
        }
        cameraSession?.stopRunning()
        cameraSession = nil
        cameraQueue.sync { onCameraFrame = nil }

        if let stream {
            // An interrupted stream can already be stopped. Still detach every
            // output and drain pending samples before touching the writer.
            try? await stream.stopCapture()
            for type in outputs {
                try? stream.removeStreamOutput(self, type: type)
            }
            outputs.removeAll()
            self.stream = nil
        }
        captureQueue.sync {
            acceptingSamples = false
            latestCameraBuffer = nil
            onError = nil
            writerObservation = nil
        }
    }

    func cancel() async {
        await stopSources()
        captureQueue.sync {
            if writer?.status == .writing { writer?.cancelWriting() }
            releaseWriter()
        }
    }

    func stop() async throws -> URL {
        await stopSources()
        return try await withCheckedThrowingContinuation { continuation in
            captureQueue.async { [self] in
                guard let writer else {
                    releaseWriter()
                    continuation.resume(throwing: CaptureError.writerUnavailable)
                    return
                }
                guard writer.status == .writing, firstPresentationTime != nil else {
                    if writer.status == .writing { writer.cancelWriting() }
                    releaseWriter()
                    continuation.resume(throwing: writer.error ?? CaptureError.writerFailed)
                    return
                }

                videoInput?.markAsFinished()
                systemAudioInput?.markAsFinished()
                microphoneInput?.markAsFinished()

                let finalizer = AssetWriterFinalizer(writer)
                writer.finishWriting { [self, finalizer] in
                    let status = finalizer.writer.status
                    let outputURL = finalizer.writer.outputURL
                    let error = finalizer.writer.error
                    captureQueue.async {
                        self.releaseWriter()
                        if status == .completed {
                            continuation.resume(returning: outputURL)
                        } else {
                            continuation.resume(
                                throwing: error ?? CaptureError.writerFailed
                            )
                        }
                    }
                }
            }
        }
    }

    private func releaseWriter() {
        writer = nil
        videoInput = nil
        systemAudioInput = nil
        microphoneInput = nil
        pixelBufferAdaptor = nil
    }

    private func makeCaptureConfiguration(
        target: CaptureTarget,
        content: SCShareableContent,
        options: RecordingOptions
    ) throws -> (
        filter: SCContentFilter,
        configuration: SCStreamConfiguration,
        outputSize: CGSize
    ) {
        let filter: SCContentFilter
        let sourceSize: CGSize
        let sourceRect: CGRect?
        let excludedApplications = content.applications.filter {
            $0.bundleIdentifier == Bundle.main.bundleIdentifier
        }

        switch target {
        case let .display(displayID):
            guard let display = content.displays.first(where: {
                $0.displayID == displayID
            }) else {
                throw CaptureError.targetUnavailable
            }
            filter = SCContentFilter(
                display: display,
                excludingApplications: excludedApplications,
                exceptingWindows: []
            )
            sourceSize = CGSize(
                width: CGFloat(CGDisplayPixelsWide(displayID)),
                height: CGFloat(CGDisplayPixelsHigh(displayID))
            )
            sourceRect = nil

        case let .window(windowID):
            guard let window = content.windows.first(where: {
                $0.windowID == windowID
            }) else {
                throw CaptureError.targetUnavailable
            }
            filter = SCContentFilter(desktopIndependentWindow: window)
            sourceSize = CGSize(
                width: CGFloat(max(2, Int(window.frame.width * 2))),
                height: CGFloat(max(2, Int(window.frame.height * 2)))
            )
            sourceRect = nil

        case let .region(displayID, rect):
            guard let display = content.displays.first(where: {
                $0.displayID == displayID
            }) else {
                throw CaptureError.targetUnavailable
            }
            filter = SCContentFilter(
                display: display,
                excludingApplications: excludedApplications,
                exceptingWindows: []
            )
            let scale = CGFloat(CGDisplayPixelsWide(displayID)) /
                max(display.frame.width, 1)
            sourceSize = CGSize(
                width: CGFloat(max(2, Int(rect.width * scale))),
                height: CGFloat(max(2, Int(rect.height * scale)))
            )
            sourceRect = rect
        }

        let outputSize = fitForH264(sourceSize)
        let configuration = SCStreamConfiguration()
        configuration.width = Int(outputSize.width)
        configuration.height = Int(outputSize.height)
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        // Three 4K BGRA frames already need about 95 MiB of pixel storage.
        configuration.queueDepth = 3
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.showsCursor = true
        configuration.capturesAudio = options.capturesSystemAudio
        configuration.sampleRate = 48_000
        configuration.channelCount = 2
        configuration.captureMicrophone = options.capturesMicrophone
        configuration.microphoneCaptureDeviceID = options.microphoneDeviceID
        if let sourceRect {
            configuration.sourceRect = sourceRect
        }

        return (filter, configuration, outputSize)
    }

    private func fitForH264(_ size: CGSize) -> CGSize {
        let maximumDimension: CGFloat = 3_840
        let scale = min(1, maximumDimension / max(size.width, size.height))
        return CGSize(
            width: max(2, floor(size.width * scale / 2) * 2),
            height: max(2, floor(size.height * scale / 2) * 2)
        )
    }

    private func prepareWriter(
        outputURL: URL,
        outputSize: CGSize,
        includesSystemAudio: Bool,
        includesMicrophone: Bool
    ) throws {
        let writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)

        let pixels = outputSize.width * outputSize.height
        let bitRate = min(14_000_000, max(4_000_000, Int(pixels * 2.4)))
        let videoSettings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: Int(outputSize.width),
            AVVideoHeightKey: Int(outputSize.height),
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bitRate,
                AVVideoExpectedSourceFrameRateKey: 30,
                AVVideoMaxKeyFrameIntervalKey: 60,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel
            ]
        ]
        let videoInput = AVAssetWriterInput(
            mediaType: .video,
            outputSettings: videoSettings
        )
        videoInput.expectsMediaDataInRealTime = true
        guard writer.canAdd(videoInput) else {
            throw CaptureError.cannotAddVideoTrack
        }
        writer.add(videoInput)

        let adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: videoInput,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String:
                    kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: Int(outputSize.width),
                kCVPixelBufferHeightKey as String: Int(outputSize.height),
                kCVPixelBufferIOSurfacePropertiesKey as String: [:]
            ]
        )

        if includesSystemAudio {
            systemAudioInput = try addAudioInput(to: writer, channels: 2)
        }
        if includesMicrophone {
            microphoneInput = try addAudioInput(to: writer, channels: 1)
        }

        guard writer.startWriting() else {
            throw writer.error ?? CaptureError.writerFailed
        }

        self.writer = writer
        writerObservation = writer.observe(\.status, options: [.new]) { [weak self] writer, _ in
            guard writer.status == .failed else { return }
            let error = writer.error ?? CaptureError.writerFailed
            self?.captureQueue.async { [weak self] in self?.report(error) }
        }
        self.videoInput = videoInput
        pixelBufferAdaptor = adaptor
    }

    private func addAudioInput(
        to writer: AVAssetWriter,
        channels: Int
    ) throws -> AVAssetWriterInput {
        let input = AVAssetWriterInput(
            mediaType: .audio,
            outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 48_000,
                AVNumberOfChannelsKey: channels,
                AVEncoderBitRateKey: channels == 1 ? 96_000 : 160_000
            ]
        )
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else {
            throw CaptureError.cannotAddAudioTrack
        }
        writer.add(input)
        return input
    }

    private func configureCamera(deviceID: String?) throws {
        let discovery = AVCaptureDevice.DiscoverySession(
            deviceTypes: [.builtInWideAngleCamera, .external],
            mediaType: .video,
            position: .unspecified
        )
        guard let device = discovery.devices.first(where: {
            deviceID == nil || $0.uniqueID == deviceID
        }) else {
            throw CaptureError.cameraUnavailable
        }

        let session = AVCaptureSession()
        session.beginConfiguration()
        session.sessionPreset = .high
        let input = try AVCaptureDeviceInput(device: device)
        guard session.canAddInput(input) else {
            throw CaptureError.cameraUnavailable
        }
        session.addInput(input)

        let output = AVCaptureVideoDataOutput()
        output.alwaysDiscardsLateVideoFrames = true
        output.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String:
                kCVPixelFormatType_32BGRA
        ]
        guard session.canAddOutput(output) else {
            throw CaptureError.cameraUnavailable
        }
        output.setSampleBufferDelegate(self, queue: cameraQueue)
        session.addOutput(output)
        session.commitConfiguration()
        cameraSession = session
        cameraErrorObserver = NotificationCenter.default.addObserver(
            forName: AVCaptureSession.runtimeErrorNotification,
            object: session,
            queue: nil
        ) { [weak self] _ in
            self?.captureQueue.async { [weak self] in self?.report(CaptureError.cameraUnavailable) }
        }
    }

    private func appendScreenSample(_ sampleBuffer: CMSampleBuffer) {
        guard CMSampleBufferIsValid(sampleBuffer),
              let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
              let writer,
              let videoInput,
              let pixelBufferAdaptor else {
            return
        }

        let presentationTime = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        guard let adjustedTime = adjustedVideoTime(for: presentationTime) else {
            return
        }

        if firstPresentationTime == nil {
            firstPresentationTime = presentationTime
            writer.startSession(atSourceTime: adjustedTime)
        }
        guard videoInput.isReadyForMoreMediaData,
              let pool = pixelBufferAdaptor.pixelBufferPool else {
            return
        }

        var outputBuffer: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(
            nil,
            pool,
            &outputBuffer
        ) == kCVReturnSuccess, let outputBuffer else {
            return
        }

        var composedImage = scaleToCanvas(CIImage(cvImageBuffer: imageBuffer))
        if includesWebcam, let cameraImage = cameraImage() {
            composedImage = compositeCamera(cameraImage, over: composedImage)
        }
        ciContext.render(
            composedImage,
            to: outputBuffer,
            bounds: CGRect(origin: .zero, size: outputSize),
            colorSpace: outputColorSpace
        )
        if !pixelBufferAdaptor.append(outputBuffer, withPresentationTime: adjustedTime) {
            report(writer.error ?? CaptureError.writerFailed)
        }
    }

    private func appendAudioSample(
        _ sampleBuffer: CMSampleBuffer,
        to input: AVAssetWriterInput?
    ) {
        guard firstPresentationTime != nil,
              let input,
              input.isReadyForMoreMediaData,
              let adjusted = adjustedSampleBuffer(sampleBuffer) else {
            return
        }
        if !input.append(adjusted) {
            report(writer?.error ?? CaptureError.writerFailed)
        }
    }

    private func adjustedVideoTime(for time: CMTime) -> CMTime? {
        if paused {
            if pauseStartedAt == nil {
                pauseStartedAt = time
            }
            return nil
        }

        if let pauseStartedAt {
            accumulatedPauseDuration = CMTimeAdd(
                accumulatedPauseDuration,
                CMTimeSubtract(time, pauseStartedAt)
            )
            self.pauseStartedAt = nil
        }
        return CMTimeSubtract(time, accumulatedPauseDuration)
    }

    private func adjustedSampleBuffer(
        _ sampleBuffer: CMSampleBuffer
    ) -> CMSampleBuffer? {
        guard !paused, pauseStartedAt == nil else {
            return nil
        }

        var count = 0
        CMSampleBufferGetSampleTimingInfoArray(
            sampleBuffer,
            entryCount: 0,
            arrayToFill: nil,
            entriesNeededOut: &count
        )
        var timing = Array(
            repeating: CMSampleTimingInfo(
                duration: .invalid,
                presentationTimeStamp: .invalid,
                decodeTimeStamp: .invalid
            ),
            count: count
        )
        timing.withUnsafeMutableBufferPointer { buffer in
            CMSampleBufferGetSampleTimingInfoArray(
                sampleBuffer,
                entryCount: count,
                arrayToFill: buffer.baseAddress,
                entriesNeededOut: &count
            )
        }

        for index in timing.indices {
            timing[index].presentationTimeStamp = CMTimeSubtract(
                timing[index].presentationTimeStamp,
                accumulatedPauseDuration
            )
            if timing[index].decodeTimeStamp.isValid {
                timing[index].decodeTimeStamp = CMTimeSubtract(
                    timing[index].decodeTimeStamp,
                    accumulatedPauseDuration
                )
            }
        }

        var adjustedBuffer: CMSampleBuffer?
        let status = timing.withUnsafeMutableBufferPointer { buffer in
            CMSampleBufferCreateCopyWithNewTiming(
                allocator: kCFAllocatorDefault,
                sampleBuffer: sampleBuffer,
                sampleTimingEntryCount: count,
                sampleTimingArray: buffer.baseAddress,
                sampleBufferOut: &adjustedBuffer
            )
        }
        return status == noErr ? adjustedBuffer : nil
    }

    private func scaleToCanvas(_ image: CIImage) -> CIImage {
        let scaleX = outputSize.width / image.extent.width
        let scaleY = outputSize.height / image.extent.height
        return image
            .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
            .cropped(to: CGRect(origin: .zero, size: outputSize))
    }

    private func compositeCamera(
        _ image: CIImage,
        over background: CIImage
    ) -> CIImage {
        let frame = CGRect(
            x: webcamFrame.minX * outputSize.width,
            y: webcamFrame.minY * outputSize.height,
            width: webcamFrame.width * outputSize.width,
            height: webcamFrame.height * outputSize.height
        )
        let square = min(image.extent.width, image.extent.height)
        let crop = CGRect(
            x: image.extent.midX - square / 2,
            y: image.extent.midY - square / 2,
            width: square,
            height: square
        )
        let camera = image
            .cropped(to: crop)
            .transformed(
                by: CGAffineTransform(
                    translationX: -crop.minX,
                    y: -crop.minY
                )
            )
            .transformed(
                by: CGAffineTransform(
                    scaleX: frame.width / square,
                    y: frame.height / square
                )
            )
            .transformed(
                by: CGAffineTransform(
                    translationX: frame.minX,
                    y: frame.minY
                )
            )
        let mask = CIFilter(
            name: "CIRoundedRectangleGenerator",
            parameters: [
                "inputExtent": CIVector(cgRect: frame),
                "inputRadius": min(frame.width, frame.height) / 2,
                "inputColor": CIColor.white
            ]
        )?.outputImage

        guard let mask else {
            return camera.composited(over: background)
        }
        return camera.applyingFilter(
            "CIBlendWithMask",
            parameters: [
                kCIInputBackgroundImageKey: background,
                kCIInputMaskImageKey: mask
            ]
        )
    }

    private func cameraImage() -> CIImage? {
        cameraLock.lock()
        defer { cameraLock.unlock() }
        return latestCameraBuffer.map(CIImage.init(cvImageBuffer:))
    }

    private func report(_ error: Error) {
        acceptingSamples = false
        onError?(error)
        onError = nil
    }
}

extension CaptureEngine: SCStreamOutput, SCStreamDelegate {
    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of outputType: SCStreamOutputType
    ) {
        guard acceptingSamples else { return }
        switch outputType {
        case .screen:
            appendScreenSample(sampleBuffer)
        case .audio:
            appendAudioSample(sampleBuffer, to: systemAudioInput)
        case .microphone:
            appendAudioSample(sampleBuffer, to: microphoneInput)
        @unknown default:
            break
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        captureQueue.async { [weak self] in self?.report(error) }
    }
}

extension CaptureEngine: AVCaptureVideoDataOutputSampleBufferDelegate {
    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }
        cameraLock.lock()
        latestCameraBuffer = imageBuffer
        cameraLock.unlock()

        let now = CFAbsoluteTimeGetCurrent()
        guard now - lastCameraPreviewTime >= 0.1 else {
            return
        }
        lastCameraPreviewTime = now
        let image = CIImage(cvImageBuffer: imageBuffer)
        if let preview = ciContext.createCGImage(image, from: image.extent) {
            onCameraFrame?(preview)
        }
    }
}

private final class AssetWriterFinalizer: @unchecked Sendable {
    let writer: AVAssetWriter

    init(_ writer: AVAssetWriter) {
        self.writer = writer
    }
}

enum CaptureError: LocalizedError {
    case cameraUnavailable
    case cannotAddAudioTrack
    case cannotAddVideoTrack
    case targetUnavailable
    case writerFailed
    case writerUnavailable

    var errorDescription: String? {
        switch self {
        case .cameraUnavailable:
            "The selected camera is unavailable."
        case .cannotAddAudioTrack:
            "The recording encoder could not create the selected audio track."
        case .cannotAddVideoTrack:
            "The recording encoder could not create a video track."
        case .targetUnavailable:
            "The selected screen or window is no longer available."
        case .writerFailed:
            "The recording could not be encoded."
        case .writerUnavailable:
            "The recording encoder was not started."
        }
    }
}
