#!/usr/bin/env bash
# List the directories Claude Code was most recently used in, newest first.
#
# ~/.claude.json holds the real paths; the transcript directories hold the dates. The
# path-to-directory encoding replaces / and . with -, which is lossy, so the mapping is
# only ever computed in that direction.
set -uo pipefail

CONFIG=${CONFIG:-$HOME/.claude.json}
PROJECTS_DIR=${PROJECTS_DIR:-$HOME/.claude/projects}
LIMIT=${LIMIT:-8}

[ -r "$CONFIG" ] || { printf '[]\n'; exit 0; }

jq -r '.projects // {} | keys[]' "$CONFIG" 2>/dev/null \
  | while read -r path; do
      [ -d "$path" ] || continue
      dir="$PROJECTS_DIR/$(printf '%s' "$path" | tr '/.' '--')"
      [ -d "$dir" ] || continue
      printf '%s\t%s\n' "$(stat -c %Y "$dir" 2>/dev/null || echo 0)" "$path"
    done \
  | sort -rn \
  | head -n "$LIMIT" \
  | cut -f2- \
  | jq -R -s -c 'split("\n") | map(select(length > 0)) | map({path: ., name: (split("/") | last)})'
