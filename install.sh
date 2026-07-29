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

echo "Installed into $TARGET_DIR"

if gnome-extensions info "$UUID" >/dev/null 2>&1; then
  gnome-extensions enable "$UUID"
  echo "Enabled."
  exit 0
fi

# GNOME Shell only scans the extensions directory when it starts, and on Wayland it cannot
# restart without ending the session. Listing the uuid now means the next login enables it
# without a second command.
current=$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null || echo "[]")
case "$current" in
  *"'$UUID'"*) ;;
  '@as []'|'[]') gsettings set org.gnome.shell enabled-extensions "['$UUID']" ;;
  \[*\])       gsettings set org.gnome.shell enabled-extensions "${current%]}, '$UUID']" ;;
  *)            echo "Could not read the enabled-extensions setting; enable it by hand after logging back in." ;;
esac

echo "GNOME Shell picks up a new extension only when it starts. Log out, log back in, and it"
echo "will be enabled for you."
