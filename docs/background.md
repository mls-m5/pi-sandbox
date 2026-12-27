# Background agents and autostart slots

Agents can run in detached terminal sessions on the host and be opened later. A session runs the ordinary `pis` command for that agent, so approvals, restarts after approved pushes/packages and cleanup work exactly as in a foreground terminal.

Needs **dtach** (recommended: your terminal keeps its own scrolling while attached) or **tmux** on the host: `sudo apt install dtach`. Choose with `"sessions": "auto" | "dtach" | "tmux"` in `pis --edit` (`auto`: dtach, else tmux). A matmux backend is planned once matmux can start detached, list and end terminals by name.

## Configure

```json
"autostart": ["claude:1", "codex:2", "web"]
```

| Entry | Meaning |
|---|---|
| `claude:2` | slots `claude-1`, `claude-2` with Claude Code |
| `codex:2` / `pi:2` | slots `codex-1`, `codex-2` (or `pi-…`) with Pi and the project's provider (`codex` is a name for `pi`) |
| `web` | an existing slot by name; its agent is `slots.web.agent` (default: the project's agent) |

Missing `TYPE:COUNT` slots are created on first use with `{"agent": TYPE}`; set roles and write folders under `slots` ([slots.md](slots.md)). The type comes only from `TYPE:COUNT`, never guessed from a plain name. At most 16. For one launch, `--agents claude:1,codex:2` replaces the list and `--agents none` starts no slots.

## Use

```sh
pis                         # main agent here; autostart slots start in the background
pis --up [--agents LIST]    # main agent in the background too (it starts the slots)
pis --attach [NAME]         # open main (default) or a slot; dtach: Ctrl-\ leaves it, tmux: Ctrl-b d
pis --ps                    # every agent of the project: background, terminal (foreground elsewhere) or stopped
pis --down                  # stop all agents of the project (slots first, then main)
```

- A normal `pis` starts the slots **after its image is ready** (building the other agent type's image first if a slot needs it, under the main agent's project lock), so slots never race the build. Slots that already run are skipped, also after restarts.
- The slots it started are stopped when the main `pis` ends. A restart after an approved push or package (same `pis` process) does not count. Autostarted slots also watch the main agent's `pis` process (`PIS_FOLLOW_PID`, with its start time) every 5 s and stop themselves if it is gone, e.g. when its terminal was closed.
- `pis --up` while the main agent already runs (in a terminal or session) only starts the missing slots, tied to that main agent.
- Stopping means SIGTERM to the agent's `pis` process, found through its own lock (`project.lock` or `slots/NAME/agent.lock`, with pid and start time), which stops its container normally. `--down` waits up to 20 s per round.
- Approval questions (Git push, apt packages, publish) appear in **that agent's session**; attach to answer them. A background agent waits there until you do.
- If a background agent fails to start, its message is kept (`$XDG_RUNTIME_DIR/pis-sessions/NAME.error`) and shown by `pis --ps` and `pis --attach`.
- Sessions are named `pis-<project id>-<agent>`; dtach sockets live in `$XDG_RUNTIME_DIR/pis-sessions` (private, 0700). Sessions inherit your host environment (SSH agent etc.), as a terminal would; nothing about them enters the container.
- With dtach, output that arrived while detached is not replayed into your scrollback; the agent redraws its screen on attach (`-r winch`).

## Verification

Tested offline with fake dtach/Podman and a real pseudo-terminal: list parsing and validation, slot creation, start order after the image check, session commands and names, `--up`/`--ps`/`--attach`/`--down`, stopping a real lock-holding process with SIGTERM, and the watchdog. **Not yet tested on a host** with real dtach/tmux, Podman and agents (attach/redraw, approvals inside a session, stopping a running container).
