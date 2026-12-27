# Agent slots: several agents in one project folder

Status: **implemented, tested with fake Podman only.** Not yet run with real agents.

```sh
pis                         # main agent (as before)
pis --slot tester           # a second agent in the same folder; created on first use
pis --claude --slot review  # a Claude slot
```

A slot is declared in the project configuration (`pis --edit`); `pis --slot NAME` adds an empty declaration the first time:

```json
"slots": {
  "tester": { "role": "Write and run tests. Report failures to the main agent.", "write": ["test"] },
  "review": { "role": "Review the main agent's commits.", "write": [] },
  "ui": { "agent": "claude" }
}
```

- `role`: text added to the slot agent's system prompt (`--append-system-prompt`, Pi and Claude).
- `write`: folders (relative to the project) the slot may write. When set, the project folder is mounted **read-only** except `.git` (so the slot can commit and create worktrees) and these folders, which are created if missing. `[]` is a read-only reviewer. Omit it for full write access. This is enforced by the mounts, not just by the instructions. Because other agents can write the project folder, every component of a write folder (and of `.worktrees/NAME`) is checked right before `podman run`: a symlink or file there stops the launch and nothing is mounted (folders are created one component at a time, never through a link).
- `agent`: `pi` or `claude`; defaults to the project agent. `--claude`/`--agent` on the command line still win.

Names: lowercase letters, digits and dashes, max 16; `main` and `update` are reserved.

## What a slot gets

- **Its own Git worktree** (default; `slots.NAME.worktree: false` turns it off): `.worktrees/NAME` on branch `slot/NAME`, for projects whose root has an ordinary `.git` folder. The host only creates the empty folder (it never runs Git in the shared repository, whose hooks/config are untrusted); the container's entry runs `git worktree add` (a new branch from the current HEAD, or the existing `slot/NAME` branch), reuses an existing worktree and leaves a non-empty non-worktree folder alone. `/.worktrees/` is added to `.git/info/exclude`. It never runs a global `git worktree prune` (the container cannot see your other worktrees and would drop their registrations); only a stale registration of exactly this folder is removed. A `.git` file that is not a working worktree is reported and left alone. The slot starts in the worktree, which stays writable even with a `write` list. The main agent merges `slot/NAME`. Claude slots also get folder trust for their worktree when the main agent trusted the project folder.

- **Its own home**: `$PIS_HOME/projects/<id>/slots/<name>/state` (Pi) or `claude-state` (Claude), so sessions, history and `--continue` are separate from the main agent and other slots. Image, credentials, Git identity, mounts and proxy settings are the project's.
- **Claude first-run screens skipped**: a new Claude slot's empty home would show Claude Code's onboarding (theme, notes, folder trust), which nobody sees in a background session. When the main agent's Claude home has completed onboarding, pis copies only `hasCompletedOnboarding`, `lastOnboardingVersion`, `theme` and, if the main agent trusted this project folder, its `hasTrustDialogAccepted` into the slot's `.claude.json` (once; links are not followed). Nothing else (account, user ID, history) is copied.
- **Its own lock** (`slots/<name>/agent.lock`), so it runs while the main agent holds the project lock. Each slot runs once at a time.
- **Instructions**: its role, that the main agent leads (the slot takes its tasks from the main agent's messages and waits for one when it has none; the user's direct instructions come first), the write rule, and the merge rule: commit on its own worktree/branch inside a folder it may write; never commit to, merge into or switch branches of the main working tree, because only the main agent merges. The main agent is told which slots exist, that it leads them with concrete tasks and that it is the one that merges.
- **Messaging only with the main agent**, both directions, host-enforced. Slots cannot reach each other or other projects, and other projects in the same network see only the main agent. A project without `network` always has a private network `slots-<id>` (names starting with `slots-` are reserved), so the main agent can reach slots created after it started; it learns their names with `list_peers` (the slot list in its instructions is only refreshed at its next start). Network push/wake/hooks work as for any agent ([network.md](network.md)).
- **Its own ports only**: the main agent's `ports` are not forwarded to slots; set `slots.NAME.ports` or use `pis --slot NAME --ports …` ([ports.md](ports.md)).
- **No host requests**: a slot gets none of the proposal tools (apt packages, Git push, publishing); the host starts no proposal socket for it. It asks the main agent, which merges the slot's branch, pushes and can request packages for the project. (Until 2026-12-27 slots could propose Git pushes; approvals then appeared only in the slot's own session.)

Slots can start automatically with the main agent and run in the background (`autostart`, `pis --agents`, `pis --up`); see [background.md](background.md).

## Limits

- A slot never builds its image while the main agent runs: when the image is missing (for example a Claude slot in a Pi project), start the slot while the main agent is stopped, or run `pis --build` (`--claude` for a Claude image) first. In a shared environment slots build like any project.
- Managed updates ([updates.md](updates.md)) work with slots: a slot starts on the release the main agent has active and never activates one itself. The main agent activates a checked candidate only when **no slot of the project runs** (their `agent.lock` is held); otherwise it prints that the update waits, keeps the current image and tries again at its next start. To switch: stop the slots, restart the main agent, then start the slots. A slot that starts in the moment between that check and the switch runs on the previous release, which stays protected from pruning. Slots do not support `--wait-codex`/`--auto-wait-codex`.
- Git in a shared folder: slots and the main agent share `.git`. Simultaneous Git commands can hit `index.lock`; worktrees avoid conflicts in the working tree but not every Git race. A read-only project folder also means a slot cannot `git checkout` in the main working tree, which is intended.
- Claude Code may try to write project-local files such as `.claude/settings.local.json`; with a write list that fails (read-only), which is intended.
- `pis --unlock` recovers a dead slot lock only when no container of that slot (`pis-<id>-<slot>-*`) exists. `pis --forget` refuses while any container of the project, slots included, exists.
