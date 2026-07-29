#!/usr/bin/env bash
# Collect every live Claude Code session as a single JSON array for the GNOME indicator.
# Kept out of the extension's JS so the compositor never blocks on disk reads.
set -uo pipefail

CLAUDE_BIN=${CLAUDE_BIN:-$HOME/.local/bin/claude}
PROJECTS_DIR=${PROJECTS_DIR:-$HOME/.claude/projects}
JOBS_DIR=${JOBS_DIR:-$HOME/.claude/jobs}

# Claude derives a transcript directory from the cwd by replacing / and . with -
transcript_dir_for() {
  printf '%s' "$1" | tr '/.' '--'
}

# Title and model live in the same transcript lines, so one tail feeds both. 400 KB is
# far more than the gap between two occurrences on any real session. A session that has
# not been prompted yet has no transcript at all, hence the empty defaults.
FACT_TITLE=''; FACT_BRANCH=''; FACT_MODEL=''; FACT_ACTIVITY=0
read_transcript_facts() {
  local file buf
  FACT_TITLE=''; FACT_BRANCH=''; FACT_MODEL=''; FACT_ACTIVITY=0
  file="$PROJECTS_DIR/$1/$2.jsonl"
  [ -r "$file" ] || return 0

  FACT_ACTIVITY=$(( $(stat -c %Y "$file" 2>/dev/null || echo 0) * 1000 ))
  buf=$(tail -c 400000 "$file" 2>/dev/null)
  FACT_TITLE=$(printf '%s' "$buf" | grep -o '"aiTitle":"[^"]*"' | tail -1 | sed 's/^"aiTitle":"//; s/"$//')
  FACT_MODEL=$(printf '%s' "$buf" | grep -o '"model":"claude-[^"]*"' | tail -1 | sed 's/^"model":"claude-//; s/"$//')
}

# Walk up to the process that owns the window: a terminal emulator, or an IDE hosting
# its own terminal. Session managers are dropped — every window would match them.
ancestors_of() {
  local pid="$1" ppid comm out=""
  [ "$pid" = "0" ] && { printf '[]'; return 0; }
  for _ in 1 2 3 4 5 6 7 8; do
    ppid=$(awk '{print $4}' "/proc/$pid/stat" 2>/dev/null) || break
    [ -z "$ppid" ] || [ "$ppid" = "0" ] || [ "$ppid" = "1" ] && break
    comm=$(cat "/proc/$ppid/comm" 2>/dev/null)
    case "$comm" in
      systemd|init|gnome-shell|gnome-session-binary) break ;;
    esac
    out="$out${out:+,}$ppid"
    pid="$ppid"
  done
  printf '[%s]' "$out"
}

# A background session keeps its last state on disk after its process dies, so a session
# blocked weeks ago still reports "blocked". updatedAt is what tells the two apart.
updated_at_for() {
  local file
  file="$JOBS_DIR/$1/state.json"
  [ -r "$file" ] || return 0
  date -d "$(jq -r '.updatedAt // empty' "$file" 2>/dev/null)" +%s%3N 2>/dev/null
}

sessions=$("$CLAUDE_BIN" agents --json 2>/dev/null) || sessions=""
[ -z "$sessions" ] && { printf '[]\n'; exit 0; }

# Unit separator rather than tab: bash collapses runs of IFS whitespace, so an empty
# field (interactive sessions carry no short id) would shift every column after it.
printf '%s' "$sessions" \
  | jq -rc '.[] | [.sessionId // "", .id // "", .name // "", .cwd // "", .kind // "", (.status // .state // "headless"), (.pid // 0 | tostring)] | join("")' \
  | while IFS=$'\x1f' read -r id short_id name cwd kind state pid; do
      read_transcript_facts "$(transcript_dir_for "$cwd")" "$id"
      # git is the better branch source than the transcript: instant, correct on a
      # session that has not been prompted yet, and current if the branch changed.
      FACT_BRANCH=$(git -C "$cwd" branch --show-current 2>/dev/null || echo "")
      # A linked worktree has its own .git dir distinct from the repository's common
      # one; the statusline marks those with a different glyph, so the row does too.
      is_worktree=false
      main_repo=""
      common=$(git -C "$cwd" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
      if [ -n "$common" ] && [ "$(git -C "$cwd" rev-parse --path-format=absolute --git-dir 2>/dev/null)" != "$common" ]; then
        is_worktree=true
        # The common dir is the main checkout's .git, so its parent is that checkout.
        main_repo=$(dirname "$common")
      fi
      updated=$(updated_at_for "$short_id")
      # Closing an interactive session means closing the shell that owns its terminal:
      # killing claude alone would leave an orphan prompt behind.
      shell_pid=0
      [ "${pid:-0}" != "0" ] && shell_pid=$(awk '{print $4}' "/proc/$pid/stat" 2>/dev/null || echo 0)
      # A session hosted by an IDE terminal has no window title of its own, so its
      # window can only be found through the process that owns it.
      ancestors=$(ancestors_of "${pid:-0}")
      jq -nc --arg id "$id" --arg short "$short_id" --arg name "$name" --arg cwd "$cwd" \
             --arg kind "$kind" --arg state "$state" --arg title "$FACT_TITLE" \
             --arg branch "$FACT_BRANCH" --arg model "$FACT_MODEL" \
             --argjson updated "${updated:-0}" --argjson shell "${shell_pid:-0}" \
             --argjson activity "${FACT_ACTIVITY:-0}" --argjson worktree "$is_worktree" \
             --argjson ancestors "${ancestors:-[]}" --arg main "$main_repo" \
        '{id: $id, short: $short, name: $name, cwd: $cwd, kind: $kind, state: $state,
          title: $title, branch: $branch, model: $model,
          updatedAt: $updated, lastActivity: $activity, shellPid: $shell,
          isWorktree: $worktree, mainRepo: $main, ancestors: $ancestors}'
    done \
  | jq -sc '.'
