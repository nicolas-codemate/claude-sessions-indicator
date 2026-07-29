#!/usr/bin/env bash
# Install the Claude Sessions indicator into the GNOME extensions directory.
# A copy rather than a symlink: GNOME Shell does not follow symlinked extensions.
set -euo pipefail

UUID=claude-sessions@codemate.consulting
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$UUID"
TARGET_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"

mkdir -p "$(dirname "$TARGET_DIR")"
rm -rf "$TARGET_DIR"
cp -r "$SOURCE_DIR" "$TARGET_DIR"
chmod +x "$TARGET_DIR"/*.sh

echo "Installé dans $TARGET_DIR"

if gnome-extensions info "$UUID" >/dev/null 2>&1; then
  gnome-extensions enable "$UUID"
  echo "Activée."
else
  echo "GNOME Shell ne verra l'extension qu'après une reconnexion de session (limite Wayland)."
  echo "Déconnecte-toi et reconnecte-toi, puis : gnome-extensions enable $UUID"
fi
