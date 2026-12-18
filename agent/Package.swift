// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "stt-agent",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(
            name: "stt-agent",
            path: "Sources/stt-agent",
            linkerSettings: [.linkedLibrary("sqlite3")]
        )
    ]
)
