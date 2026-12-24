// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OlympusPhotosSync",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .executable(name: "OlympusPhotosSync", targets: ["OlympusPhotosSync"]),
    ],
    targets: [
        .executableTarget(
            name: "OlympusPhotosSync",
            linkerSettings: [
                .linkedFramework("Photos"),
                .linkedFramework("AppKit"),
                .linkedFramework("ImageIO"),
                .linkedFramework("Security"),
            ]
        ),
    ]
)
