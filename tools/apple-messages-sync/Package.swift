// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OlympusMessagesSync",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .library(name: "AppleMessagesSyncCore", targets: ["AppleMessagesSyncCore"]),
        .executable(name: "OlympusMessagesSync", targets: ["OlympusMessagesSync"]),
    ],
    targets: [
        .target(
            name: "AppleMessagesSyncCore",
            linkerSettings: [
                .linkedLibrary("sqlite3"),
                .linkedFramework("Security"),
            ]
        ),
        .executableTarget(
            name: "OlympusMessagesSync",
            dependencies: ["AppleMessagesSyncCore"],
            linkerSettings: [
                .linkedFramework("AppKit"),
            ]
        ),
        .testTarget(
            name: "AppleMessagesSyncCoreTests",
            dependencies: ["AppleMessagesSyncCore"],
            linkerSettings: [
                .linkedLibrary("sqlite3"),
            ]
        ),
    ]
)
