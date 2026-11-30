# Sonic Chat — native SwiftUI client

A native macOS / iOS version of the web voice UI in `packages/web`. It talks to the same
API server (`packages/api`) over the Socket.IO protocol described in `WEBSOCKET_API.md`.

| Web (React)                              | Swift                                             |
| ---------------------------------------- | ------------------------------------------------- |
| `VoiceOrb` + WebGL `voiceOrbRenderer`    | `VoiceOrbView` + Metal port in `OrbShader.swift`  |
| `OrganicBackground`, `.voice-experience` | `OrganicBackground`, `Theme`                      |
| Live transcript in `App.tsx`             | `LiveTranscript`                                  |
| `Controls`                               | `ControlsBar`                                     |
| `ChatContainer` / `SwipeIndicator`       | `ChatHistoryPanel` / edge tab + swipe             |
| `ConfigPanel`                            | `SettingsView`                                    |
| `ErrorToast`, `DebugPanel`               | `NoticeOverlay`, `DebugOverlay`                   |
| `socketStore` + `socket.io-client`       | `ConversationController` + `SocketIOClient`       |
| AudioWorklets + Web Audio                | `AudioPipeline` (AVAudioEngine, voice processing) |

There are no third-party dependencies. `SocketIOClient` implements the small part of
Engine.IO v4 / Socket.IO v5 the server uses: websocket transport, JSON events and heartbeats.

## Requirements

Xcode 16 or later (Swift 6), macOS 14+ / iOS 17+.

## Run on macOS

```bash
cd SonicChat
./scripts/build-app.sh          # builds .build/SonicChat.app (release)
open .build/SonicChat.app
```

The bundle carries `App/Info.plist`, which holds the microphone usage description that
macOS needs before it shows the permission prompt. You can also open `Package.swift` in
Xcode and run the `SonicChat` scheme.

Start the API server first (`pnpm dev` from the repo root, or `packages/api`). The app
connects to `http://localhost:3000` by default. You can change the server in
**Configuration › Server**.

## Run on iOS

The iOS app target lives in `iOS/` and is generated with [XcodeGen](https://github.com/yonaskolb/XcodeGen):

```bash
cd SonicChat/iOS
xcodegen
open SonicChatiOS.xcodeproj      # scheme "SonicChatiOS"; pick your team under Signing & Capabilities, then Run
# or from the command line:
xcodebuild -project SonicChatiOS.xcodeproj -scheme SonicChatiOS -destination 'generic/platform=iOS' \
  DEVELOPMENT_TEAM=<your team id> -allowProvisioningUpdates build
```

The phone needs Developer Mode on (Settings › Privacy & Security) and must trust this Mac.

## Deployed servers (Cognito sign-in)

When the server URL points at the deployed stack (`https://<API_NAME>.<DOMAIN_NAME>`), the
app sees the load balancer's redirect to Cognito and shows **Sign in**. That opens the
site's own Cognito login in a web view. After you sign in, the app keeps the load balancer
session cookie in the Keychain and sends it with the Socket.IO handshake. When the session
expires (7 days), the app asks you to sign in again. You can sign out in Configuration › Server.

When the server is an AgentCore deployment (`SonicAgentCoreStack`), the app finds its
`/config.json` and signs in with the user pool's Cognito managed login instead. It keeps the
Cognito tokens in the Keychain, refreshes them automatically, and connects straight to the
AgentCore Runtime WebSocket endpoint with an `Authorization` header.

On a phone, a local development server must be reachable from the phone, so the deployed
stack is the simpler target.

## Tests

```bash
swift test
```

`SocketIOClientIntegrationTests` only runs when `SONICCHAT_TEST_SERVER` points at a
Socket.IO server that echoes every event back as `echo` with `{ name, data }`.

## Not ported yet

- The MCP tool panel, local conversation recording and playback, input/output device
  pickers, and loopback gain.
