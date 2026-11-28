#!/usr/bin/env zsh
set -euo pipefail

cd "$(dirname "$0")"

if command -v flutter >/dev/null 2>&1; then
  FLUTTER_BIN="$(command -v flutter)"
else
  FLUTTER_BIN="/Volumes/Mac_Files/Development/SDK/flutter/bin/flutter"
fi

echo "🎨 正在启动《喵朵朵》（MoewDoodle）..."
exec "$FLUTTER_BIN" run -d macos "$@"
