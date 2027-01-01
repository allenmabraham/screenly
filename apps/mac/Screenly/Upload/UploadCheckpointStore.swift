import Foundation

struct UploadCheckpoint: Codable, Sendable {
    let fileURL: URL
    let serverURL: URL
    let workspaceID: String?
    let accountKey: String?
    var initiation: InitiateUploadResponse?
    var completedParts: [CompletedUploadPart]
    var uploadedBytes: Int

    func belongs(to client: ScreenlyAPIClient) -> Bool {
        // Legacy checkpoints lack an owner. Never infer one from the current login.
        serverURL == client.baseURL && workspaceID == client.workspaceID &&
            accountKey == client.accountKey
    }
}

actor UploadCheckpointStore {
    static let supportDirectory = URL.applicationSupportDirectory
        .appending(path: "Screenly", directoryHint: .isDirectory)
    static let recordingsDirectory = supportDirectory
        .appending(path: "Recordings", directoryHint: .isDirectory)

    private let directoryURL: URL
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    init(directoryURL: URL = UploadCheckpointStore.supportDirectory.appending(path: "Uploads")) {
        self.directoryURL = directoryURL
    }

    func enqueue(fileURL: URL, client: ScreenlyAPIClient) throws -> UploadCheckpoint {
        let destination = checkpointURL(for: fileURL)
        if FileManager.default.fileExists(atPath: destination.path) {
            let existing = try readCheckpoint(at: destination)
            guard existing.fileURL == fileURL, existing.belongs(to: client) else {
                throw UploadError.differentAccount
            }
            return existing
        }
        let checkpoint = UploadCheckpoint(
            fileURL: fileURL,
            serverURL: client.baseURL,
            workspaceID: client.workspaceID,
            accountKey: client.accountKey,
            initiation: nil,
            completedParts: [],
            uploadedBytes: 0
        )
        try save(checkpoint)
        return checkpoint
    }

    func all() -> [UploadCheckpoint] {
        // Foundation refuses to enumerate a directory symlink directly. Resolve
        // the queue only; keep each child unresolved for readCheckpoint's checks.
        guard let files = try? FileManager.default.contentsOfDirectory(
            at: directoryURL.resolvingSymlinksInPath(),
            includingPropertiesForKeys: nil
        ) else {
            return []
        }

        return files.compactMap { try? readCheckpoint(at: $0) }
    }

    private func readCheckpoint(at file: URL) throws -> UploadCheckpoint {
        let attributes = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard file.pathExtension == "json", attributes.isRegularFile == true,
              attributes.isSymbolicLink == false else {
            throw UploadError.invalidResponse
        }
        let checkpoint = try decoder.decode(UploadCheckpoint.self, from: Data(contentsOf: file))
        // Both callers supply a direct child of directoryURL. Foundation can
        // enumerate /var as /private/var, so compare the exact leaf, not the prefix.
        guard checkpointURL(for: checkpoint.fileURL).lastPathComponent == file.lastPathComponent else {
            throw UploadError.invalidResponse
        }
        return checkpoint
    }

    func save(_ checkpoint: UploadCheckpoint) throws {
        try FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)
        let data = try encoder.encode(checkpoint)
        try data.write(
            to: checkpointURL(for: checkpoint.fileURL),
            options: .atomic
        )
    }

    func remove(fileURL: URL) {
        try? FileManager.default.removeItem(at: checkpointURL(for: fileURL))
    }

    private func checkpointURL(for fileURL: URL) -> URL {
        directoryURL.appending(path: fileURL.lastPathComponent + ".json")
    }
}
