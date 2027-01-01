#if SCREENLY_UPLOAD_TESTS
import Foundation

// From apps/mac: swiftc -swift-version 6 -D SCREENLY_UPLOAD_TESTS Screenly/Models/RecordingModels.swift Screenly/Upload/*.swift -o /tmp/screenly-recovery && /tmp/screenly-recovery
@main
private enum UploadRecoveryTests {
    static func main() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        let directory = root.appending(path: "Recordings", directoryHint: .isDirectory)
        let queue = root.appending(path: "Uploads", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let server = URL(string: "https://example.invalid")!
        let owner = ScreenlyAPIClient(
            baseURL: server, token: UUID().uuidString, workspaceID: "team", userID: "one"
        )
        let another = ScreenlyAPIClient(
            baseURL: server, token: UUID().uuidString, workspaceID: "team", userID: "two"
        )
        let store = UploadCheckpointStore(directoryURL: queue)
        let files = (0 ..< 2).map { _ in directory.appending(path: "\(UUID().uuidString).mp4") }
        for file in files {
            try Data([1]).write(to: file)
            let checkpoint = try await store.enqueue(fileURL: file, client: owner)
            precondition(checkpoint.initiation == nil)
            precondition(!checkpoint.belongs(to: another))
            precondition(!checkpoint.belongs(to: ScreenlyAPIClient(
                baseURL: server, token: owner.token, workspaceID: "other", userID: "one"
            )))
        }
        do {
            _ = try await store.enqueue(fileURL: files[0], client: another)
            preconditionFailure("Must not replace a different owner's checkpoint")
        } catch UploadError.differentAccount {}

        let restarted = UploadCheckpointStore(directoryURL: queue)
        let uploader = MultipartUploader(checkpointStore: restarted, recordingsDirectory: directory)
        let pending = await uploader.pendingFiles(for: owner)
        precondition(Set(pending) == Set(files))
        let wrongAccount = await uploader.pendingFiles(for: another)
        precondition(wrongAccount.isEmpty)

        // The queue's parent can be an alias (e.g. /var → /private/var),
        // but a checkpoint itself must be a regular file with the exact name.
        let alias = root.appending(path: "QueueAlias", directoryHint: .isDirectory)
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: queue)
        let aliased = UploadCheckpointStore(directoryURL: alias)
        let aliasedFiles = await aliased.all()
        precondition(Set(aliasedFiles.map(\.fileURL)) == Set(files))
        let leaf = files[0].lastPathComponent + ".json"
        let original = queue.appending(path: leaf)
        let moved = root.appending(path: leaf)
        try FileManager.default.moveItem(at: original, to: moved)
        try FileManager.default.copyItem(at: moved, to: queue.appending(path: "wrong.json"))
        try FileManager.default.createSymbolicLink(at: original, withDestinationURL: moved)
        let safeFiles = await restarted.all()
        precondition(safeFiles.map(\.fileURL) == [files[1]])
        do {
            _ = try await restarted.enqueue(fileURL: files[0], client: owner)
            preconditionFailure("Must not resume through a checkpoint symlink")
        } catch UploadError.invalidResponse {}
        try FileManager.default.removeItem(at: original)
        try FileManager.default.moveItem(at: moved, to: original)

        var started = try await restarted.enqueue(fileURL: files[0], client: owner)
        let videoID = UUID()
        started.initiation = InitiateUploadResponse(
            videoID: videoID, slug: "slug", shareURL: server,
            uploadID: "upload", partSizeBytes: 1, partCount: 1
        )
        started.completedParts = [CompletedUploadPart(partNumber: 1, etag: "etag")]
        started.uploadedBytes = 1
        try await restarted.save(started)
        let resumed = try await store.enqueue(fileURL: files[0], client: owner)
        precondition(resumed.initiation?.videoID == videoID && resumed.uploadedBytes == 1)
        let all = await store.all()
        precondition(all.count == 2)

        let manual = ScreenlyAPIClient(baseURL: server, token: UUID().uuidString)
        let record = try await store.enqueue(
            fileURL: directory.appending(path: "\(UUID().uuidString).mp4"), client: manual
        )
        precondition(!record.belongs(to: ScreenlyAPIClient(baseURL: server, token: UUID().uuidString)))
        precondition(!record.belongs(to: owner))
        let data = try JSONEncoder().encode(record)
        precondition(!String(decoding: data, as: UTF8.self).contains(manual.token))
    }
}
#endif
