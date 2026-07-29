#!/usr/bin/env bash
# Close the terminal hosting an interactive Claude session, given its shell PID.
# SIGTERM is useless here: an interactive shell ignores it by design. SIGHUP is the
# signal a shell answers by quitting, which in turn makes the terminal close.
set -uo pipefail

pid=${1:-}

case "$pid" in
  ''|*[!0-9]*) echo "failed: PID invalide"; exit 1 ;;
esac

comm=$(cat "/proc/$pid/comm" 2>/dev/null) || { echo "failed: le processus $pid n'existe plus"; exit 1; }

# PIDs get recycled; refuse to signal anything that is not a login shell.
case "$comm" in
  zsh|bash|fish|sh|dash) ;;
  *) echo "failed: le processus $pid est un « $comm », pas un shell"; exit 1 ;;
esac

kill -HUP "$pid" 2>/dev/null || { echo "failed: signal refusé sur $pid"; exit 1; }

for _ in 1 2 3 4 5 6; do
  sleep 0.5
  kill -0 "$pid" 2>/dev/null || { echo "closed"; exit 0; }
done

echo "failed: le shell $pid a survécu au SIGHUP"
exit 1
