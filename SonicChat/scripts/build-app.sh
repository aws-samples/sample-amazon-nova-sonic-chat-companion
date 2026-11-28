#!/usr/bin/env bash
# Builds SonicChat.app (macOS) from the Swift package. The bundle carries the
# Info.plist with the microphone usage description that macOS requires.
set -euo pipefail
cd "$(dirname "$0")/.."

configuration="${1:-release}"
swift build -c "$configuration" --product SonicChat
binary="$(swift build -c "$configuration" --show-bin-path)/SonicChat"

app=".build/SonicChat.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$binary" "$app/Contents/MacOS/SonicChat"
cp App/Info.plist "$app/Contents/Info.plist"
codesign --force --sign - "$app" >/dev/null
echo "Built $app — open it with: open $app"
