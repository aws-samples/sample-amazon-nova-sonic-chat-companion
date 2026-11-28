// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SonicChat",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        // Everything an app target needs: views, audio pipeline and Socket.IO client.
        .library(name: "SonicChatKit", targets: ["SonicChatKit"]),
        .executable(name: "SonicChat", targets: ["SonicChat"]),
    ],
    targets: [
        .target(name: "SonicChatKit", path: "Shared"),
        .executableTarget(
            name: "SonicChat",
            dependencies: ["SonicChatKit"],
            path: "App",
            exclude: ["Info.plist"]
        ),
        .testTarget(
            name: "SonicChatKitTests",
            dependencies: ["SonicChatKit"],
            path: "Tests/SonicChatKitTests"
        ),
    ]
)
