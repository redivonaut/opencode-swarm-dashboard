# opencode-swarm-dashboard

Watch your OpenCode subagent swarm live, inside the TUI.

`opencode-swarm-dashboard` is a TUI plugin for OpenCode. It opens a
livestream-style view of the current session family (the main session plus
its subagent descendants): the streamer's chat on the left, with the swarm
list and activity feed on the right. Running sessions spin, the main agent
stays pinned, and the view updates as messages arrive.

## Features

- **Livestream layout** — a `● LIVE` banner over bordered chat, swarm, and
  activity panels.
- **Streamer pinned** — the main session is first in the list, marked `★`.
- **Chat follows selection** — the left pane switches as you move.
- **Styled chat** — colored role labels (`YOU`, `AGENT`, `TOOL`, `SYS`) and
  inline `**bold**`, `*italic*`, and `` `code` `` markdown.
- **Live status** — running sessions get a braille spinner, and each row
  shows an `active 12s ago`-style freshness hint.
- **Running-only by default** — press `a` to include idle and errored
  sessions too.
- **Windowed chat** — the last 20 messages, with `PgUp` / `PgDn` to page
  through older history.
- **Activity feed** — the latest message from each running descendant
  (up to 8).
- **Live updates** — driven by `data.listen` and throttled to 400 ms,
  with `r` as a manual fallback.
- **Footer summary** — `swarm: N running · M idle` in the home footer
  status row.
- **Session tabs** — `/swarm-tabs` opens a tab for every running session
  in the family.

## Install / Setup

Clone or copy this folder somewhere stable, then register it in your
global TUI config at `~/.config/opencode/cli.json`:

```json
{
  "plugins": ["./opencode-swarm-dashboard"]
}
```

Use the path to your clone: if the folder sits inside `~/.config/opencode/`,
the relative `./opencode-swarm-dashboard` works; otherwise use an absolute path.

Restart the TUI fully after changing `cli.json`.

## Usage

Open the dashboard with `/swarm` (alias `/swarm-dashboard`) or `Ctrl+.`.

- `↑` / `↓` moves the selection; the chat pane follows.
- `Enter` or `o` opens the selected session in the normal session view.
- `Esc` or `q` exits back to the main session (or home if there is none).
- `m` selects the main session, `a` toggles the filter, `r` refreshes.
- `s` opens a prompt dialog and sends your message to the selected session.
- `/swarm-tabs` opens tabs for all running sessions in the family
  (session tabs must be enabled in the host).

## Keys

| Key | Action |
| --- | --- |
| `↑` / `↓` | Select session (chat follows) |
| `Enter` / `o` | Open selected session |
| `Esc` / `q` | Exit to the main session |
| `m` | Select the main session (streamer) |
| `a` | Toggle all / running only |
| `r` | Refresh rows, chat, and feed |
| `PgUp` / `PgDn` | Scroll chat older / newer (20 messages) |
| `s` | Send a message to the selected session |
| `Ctrl+.` or `/swarm` | Open the dashboard |
| `/swarm-tabs` | Open tabs for running sessions |

## How it works

- The plugin registers a TUI route (`swarm-dashboard`) and a global keymap
  layer with `/swarm`, `/swarm-tabs`, and `Ctrl+.`. The dashboard's own keys,
  including `Esc` / `q` to exit, are bound there too.
- On open it snapshots the current session family: `session.family` when
  available, otherwise a BFS over parent links from the root and anchor.
- The main session is the streamer: pinned first in the default
  running-only list and selected by default, so its chat fills the pane and
  the LIVE banner tags it `STREAMER`. `m` is just a shortcut.
- Chat is the last-20 window of `message.list` for the selected session,
  sliced before text extraction. `PgUp` / `PgDn` move the window by 20.
- One `data.listen` subscription watches for message activity. Events for
  the selected session or a running descendant schedule a single trailing
  400 ms refresh that updates chat and feed together.
- Everything is fail-soft: payload shapes are read defensively, the footer
  slot is optional, and `r` always re-snapshots.

## Requirements

- OpenCode with TUI plugin support, loaded from `cli.json`.
- `@opencode/plugin` (runtime dependency).
- Peer dependencies: `@opentui/core` >= 0.8.0, `@opentui/solid` >= 0.8.0,
  `solid-js` >= 1.9.0.
- Session tabs enabled in the host for `/swarm-tabs`.

The plugin API is still moving, so OpenTUI behavior may vary.

## Development / Layout

```
opencode-swarm-dashboard/
├─ src/tui.tsx    # plugin entry: route, keymap, dashboard UI
├─ package.json   # exports "./tui" → "./src/tui.tsx"
├─ README.md
└─ LICENSE
```

No build step: `package.json` exports `./tui` directly to `src/tui.tsx`,
and the host loads it. Current version: `0.1.1`.

## License

MIT — see [LICENSE](LICENSE).
