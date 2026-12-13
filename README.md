# opencode-swarm-dashboard

Watch your OpenCode subagent swarms live, right inside the TUI.

Open `/swarm` and you get a studio-style split view: the selected session's
chat on the left (the main session by default), and on the right the swarm
list with a live activity feed underneath it. Running sessions get a braille
spinner so you can see at a glance who's actually working.

## Features

- **`/swarm` studio layout** — chat left, swarm + livestream right; chat
  follows your selection as you move through the list.
- **Spinner** for running sessions, with `active Ns ago` freshness hints.
- **Active-only by default** — toggle to all sessions with `a`.
- **`PgUp` / `PgDn`** — scroll the chat in 20-message windows.
- **`m`** — jump back to the main session.
- **`s`** — send a message to the selected session via dialog.
- **`/swarm-tabs`** — open session tabs for every running session in the family.
- **Footer summary** — `swarm: N running · M idle` in the home footer status row.

## Install

Clone (or copy) this folder somewhere stable, then register it in your
global TUI config at `~/.config/opencode/cli.json`:

```json
{
  "plugins": ["./opencode-swarm-dashboard"]
}
```

Use the path to your clone: if the folder sits inside `~/.config/opencode/`,
the relative `./opencode-swarm-dashboard` works; otherwise use an absolute
path to the cloned folder.

Restart the TUI fully, then run `/swarm` (alias `/swarm-dashboard`, or
`Ctrl+.`).

## Keys

| Key | Action |
| --- | --- |
| `↑` / `↓` | Select session (chat follows) |
| `Enter` | Open selected session |
| `m` | Select the main session |
| `a` | Toggle all / running-only |
| `r` | Refresh |
| `PgUp` / `PgDn` | Scroll chat older / newer |
| `s` | Send a message to the selected session (dialog) |
| `Ctrl+.` or `/swarm` | Open the dashboard |

## Honesty box

- Experimental. The TUI plugin API is still moving — especially around
  OpenTUI versions — so shapes are read defensively and best-effort.
- Message freshness and text shapes vary between host versions; the
  dashboard refreshes live when it can and falls back to `r`.
- Read-mostly, plus one deliberate write: `s` sends a prompt to the
  selected session via the dialog. No telemetry, no network calls of its own.

## Credits

Built with OpenCode.

## License

MIT — see [LICENSE](LICENSE).
