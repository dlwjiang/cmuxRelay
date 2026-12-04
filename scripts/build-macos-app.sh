#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_NAME="Relay"
BUILD_DIR="$REPO_DIR/macos/build"
APP_BUNDLE="$BUILD_DIR/${APP_NAME}.app"
CONTENTS_DIR="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

# Remove legacy app name if present
rm -rf "$BUILD_DIR/cmux Remote.app"

mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

echo "Compiling ${APP_NAME}.app..."
mkdir -p /tmp/cmux-swift-cache
TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/cmux-swift-cache swiftc \
  -O \
  -module-cache-path /tmp/cmux-swift-cache \
  -framework AppKit \
  -framework CoreImage \
  -o "$MACOS_DIR/RelayMenu" \
  "$REPO_DIR/macos/CmuxRemoteMenu.swift"

if [[ -f "$REPO_DIR/macos/AppIcon.icns" ]]; then
  cp "$REPO_DIR/macos/AppIcon.icns" "$RESOURCES_DIR/AppIcon.icns"
fi

cat > "$CONTENTS_DIR/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>com.cmux.relay.menubar</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleExecutable</key>
  <string>RelayMenu</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>CmuxRepoPath</key>
  <string>${REPO_DIR}</string>
</dict>
</plist>
EOF

# Touch bundle root so Finder refreshes its icon cache immediately
touch "$APP_BUNDLE"

echo "Built: $APP_BUNDLE"

if [[ "${1:-}" == "--install-desktop" ]]; then
  ln -sfn "$APP_BUNDLE" "$HOME/Desktop/${APP_NAME}.app"
  echo "Shortcut added to Desktop: $HOME/Desktop/${APP_NAME}.app"
elif [[ "${1:-}" == "--install-applications" ]]; then
  rm -rf "/Applications/${APP_NAME}.app"
  cp -R "$APP_BUNDLE" "/Applications/${APP_NAME}.app"
  echo "Installed to: /Applications/${APP_NAME}.app"
fi
