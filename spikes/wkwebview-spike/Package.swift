// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "LassoWKWebViewSpike",
    platforms: [
        .macOS("14.2")
    ],
    products: [
        .library(name: "LassoWKSpikeCore", targets: ["LassoWKSpikeCore"]),
        .executable(name: "lasso-wk-spike", targets: ["lasso-wk-spike"])
    ],
    targets: [
        .target(
            name: "LassoWKSpikeCore",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("WebKit"),
                .linkedFramework("CryptoKit")
            ]
        ),
        .executableTarget(
            name: "lasso-wk-spike",
            dependencies: ["LassoWKSpikeCore"]
        ),
        .testTarget(
            name: "LassoWKSpikeTests",
            dependencies: ["LassoWKSpikeCore"]
        )
    ]
)
