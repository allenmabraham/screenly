import Foundation

actor MultipartUploader {
    private let session: URLSession
    private let checkpointStore: UploadCheckpointStore
    private let recordingsDirectory: URL
    private let maximumAttempts = 4

    init(
        session: URLSession = .shared,
        checkpointStore: UploadCheckpointStore = UploadCheckpointStore(),
        recordingsDirectory: URL = UploadCheckpointStore.recordingsDirectory
    ) {
        self.session = session
        self.checkpointStore = checkpointStore
        self.recordingsDirectory = recordingsDirectory
    }

    func enqueue(fileURL: URL, client: ScreenlyAPIClient) async throws {
        _ = try await checkpointStore.enqueue(fileURL: fileURL, client: client)
    }

    func upload(
        fileURL: URL,
        client: ScreenlyAPIClient,
        recorderName: String,
        onInitiated: @MainActor @Sendable (UploadReceipt) -> Void,
        onProgress: @MainActor @Sendable (Double) -> Void
    ) async throws -> UploadReceipt {
        var checkpoint = try await checkpointStore.enqueue(fileURL: fileURL, client: client)
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        let fileSize = try fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard fileSize > 0 else { throw UploadError.cannotReadRecording }

        let initiation: InitiateUploadResponse
        if let existing = checkpoint.initiation {
            initiation = existing
        } else {
            // Initiation is not idempotent; don't create duplicate videos on a lost response.
            try Task.checkCancellation()
            initiation = try await client.initiate(
                fileURL: fileURL,
                recorderName: recorderName
            )
            checkpoint.initiation = initiation
            try await checkpointStore.save(checkpoint)
        }
        guard let scheme = initiation.shareURL.scheme?.lowercased(),
              ["https", "http"].contains(scheme),
              initiation.shareURL.host != nil,
              (1 ... 10_000).contains(initiation.partCount),
              (1 ... 64 * 1024 * 1024).contains(initiation.partSizeBytes),
              initiation.partCount == (fileSize - 1) / initiation.partSizeBytes + 1,
              checkpoint.completedParts.count <= initiation.partCount,
              checkpoint.completedParts.enumerated().allSatisfy({ $0.element.partNumber == $0.offset + 1 }),
              checkpoint.uploadedBytes == min(fileSize, checkpoint.completedParts.count * initiation.partSizeBytes)
        else { throw UploadError.invalidResponse }
        try Task.checkCancellation()
        let receipt = UploadReceipt(
            videoID: initiation.videoID,
            slug: initiation.slug,
            shareURL: initiation.shareURL
        )
        await onInitiated(receipt)

        var completedParts = checkpoint.completedParts
        var uploadedBytes = checkpoint.uploadedBytes
        try handle.seek(toOffset: UInt64(uploadedBytes))

        while completedParts.count < initiation.partCount {
            try Task.checkCancellation()
            let partNumber = completedParts.count + 1
            let size = min(initiation.partSizeBytes, fileSize - uploadedBytes)
            guard let data = try handle.read(upToCount: size), data.count == size else {
                throw UploadError.cannotReadRecording
            }
            let etag = try await withRetry {
                // Sign just in time on every attempt, including after a stale PUT.
                let signed = try await client.signParts(
                    videoID: initiation.videoID,
                    partNumbers: [partNumber]
                )
                guard signed.count == 1, let part = signed.first, part.partNumber == partNumber else {
                    throw UploadError.invalidPartResponse
                }
                try Task.checkCancellation()
                return try await uploadPart(data, to: part.url)
            }
            completedParts.append(CompletedUploadPart(partNumber: partNumber, etag: etag))
            uploadedBytes += data.count
            checkpoint.completedParts = completedParts
            checkpoint.uploadedBytes = uploadedBytes
            try await checkpointStore.save(checkpoint)
            await onProgress(Double(uploadedBytes) / Double(fileSize))
        }

        try await withRetry {
            try await client.complete(
                videoID: initiation.videoID,
                parts: completedParts
            )
        }
        await checkpointStore.remove(fileURL: fileURL)
        return receipt
    }

    func pendingFiles(for client: ScreenlyAPIClient) async -> [URL] {
        let directory = recordingsDirectory.resolvingSymlinksInPath().path
        return await checkpointStore.all()
            .filter { $0.belongs(to: client) }
            .map(\.fileURL)
            .filter { file in
                file.isFileURL && file.pathExtension == "mp4" &&
                    UUID(uuidString: file.deletingPathExtension().lastPathComponent) != nil &&
                    file.resolvingSymlinksInPath().deletingLastPathComponent().path == directory &&
                    (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
            }
            .sorted { $0.path < $1.path }
    }

    func discard(fileURL: URL, client: ScreenlyAPIClient) async {
        let checkpoints = await checkpointStore.all()
        guard let checkpoint = checkpoints.first(where: {
            $0.fileURL == fileURL && $0.belongs(to: client)
        }) else { return }
        await checkpointStore.remove(fileURL: fileURL)
        if let initiation = checkpoint.initiation {
            try? await client.discard(videoID: initiation.videoID)
        }
    }

    private func uploadPart(_ data: Data, to url: URL) async throws -> String {
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = 10 * 60
        let (_, response) = try await session.upload(
            for: request,
            from: data
        )
        guard let response = response as? HTTPURLResponse,
              200 ..< 300 ~= response.statusCode,
              let etag = response.value(forHTTPHeaderField: "ETag") else {
            throw UploadError.invalidPartResponse
        }
        return etag
    }

    private func withRetry<Value: Sendable>(
        operation: () async throws -> Value
    ) async throws -> Value {
        var lastError: Error?

        for attempt in 1 ... maximumAttempts {
            try Task.checkCancellation()
            do {
                return try await operation()
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                lastError = error
                guard attempt < maximumAttempts else {
                    break
                }
                let delay = UInt64(1 << (attempt - 1)) * 1_000_000_000
                try await Task.sleep(nanoseconds: delay)
            }
        }

        throw lastError ?? UploadError.invalidResponse
    }
}
