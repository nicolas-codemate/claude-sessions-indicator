# Claude Sessions Indicator

A GNOME Shell indicator for [Claude Code](https://claude.com/claude-code): every live session
in the top bar, with its state, and one click to jump to its terminal.

Claude Code can run in several terminals at once, and nothing tells you which one is waiting
on an answer. This puts that in the panel.

## What it shows

The panel carries the mascot in one of three moods, coloured and animated by the most
demanding session:

| State | Icon | Colour | Motion |
|---|---|---|---|
| Waiting on you | wide eyes | amber | sweeping gaze, and the icon pulses |
| Working | open eyes | blue | legs stepping |
| Idle | closed eyes | grey | still |

Beside it, the count says how many sessions are in that state out of how many are live, so
one session working among three reads `1/3` and three working reads `3`. Sessions waiting on
an answer take a `?` prefix: `? 2/3`.

Opening it lists every session:

```
● Rebase and merge YT-6008
    waiting on you · 12 min ago · opus-5
    📁 ~/work/app-worktrees/YT-6560-import
    🌿 YT-6560-import
    🌲 worktree of ~/work/app
```

Clicking a row focuses its terminal window. Each row also carries actions: closing an
interactive session and its terminal, or resuming, stopping and deleting a background one.
Destructive actions arm on the first click and fire on the second.

The footer starts a new session in one of the directories Claude was last used in, or in one
picked from a folder chooser.

## Install

```sh
git clone https://github.com/nicolas-codemate/claude-sessions-indicator
cd claude-sessions-indicator
./install.sh
```

GNOME Shell only picks up a newly installed extension when it starts, and on Wayland it
cannot be restarted without ending the session. Log out and log back in — the installer has
already registered the extension, so it comes up enabled.

## Requirements

- GNOME Shell 46 — the only version this has been tested against
- Claude Code, installed natively at `~/.local/bin/claude`
- `jq`, `git`, and GNU coreutils
- `zenity` for the folder chooser
- A terminal reachable as `x-terminal-emulator` — the Debian and Ubuntu alternatives system

**This has only ever run on Ubuntu 24.04.** The last two requirements are Debian-family
specific: on Fedora, Arch or openSUSE there is no `x-terminal-emulator`, and an npm or
Homebrew install of Claude Code puts the binary somewhere other than `~/.local/bin`. Patches
welcome.

## How it finds a session's window

This is the part worth knowing about, because it is both the useful trick and the fragile one.

Claude Code writes a live description of its current task into the terminal window title, and
stores that same string in the session transcript under `aiTitle`. Matching one against the
other is what links a session to its window — a PID cannot, since Terminator hosts every one
of its windows in a single process.

When a session runs inside an IDE's built-in terminal, that title never reaches the window.
There the fallback walks up from the `claude` process to whatever owns the window, and matches
on that instead.

Both routes read data no public interface promises: `claude agents --json` is a research
preview, and `aiTitle` is an internal transcript field. Expect to fix this when Claude Code
changes.

## Design notes

The data gathering lives in shell scripts rather than in the extension's JavaScript, so the
compositor never blocks on reading a transcript that can reach megabytes. Each is runnable on
its own:

```sh
claude-sessions@codemate.consulting/claude-sessions.sh | jq .
```

The poll cadence follows the panel: it refreshes every 2 seconds while a session is working
or waiting on you, and drops to every 10 seconds once everything is at rest — respawning the
collector on a machine where nothing is changing only costs battery.

A background session keeps its last state on disk after its process dies, so one left waiting
weeks ago still reports itself as blocked. Past a day without an update it is shown as
dormant and stops driving the panel's attention colour — otherwise a session you abandoned in
July would demand your attention forever.

## Licence

GPL-2.0-or-later. See [LICENSE](LICENSE).
