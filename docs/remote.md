# Remote machines (`pis-remote`)

The agents keep running here; heavy work (builds, tests) runs on another computer over SSH. Your SSH keys stay on the host and never enter a container.

## Configure

In `pis --edit`:

```json
"remote": {
  "bygg": {
    "to": "ssh://mattias@byggdator/~/pis/myproject",
    "exclude": ["node_modules/"],
    "description": "32-core build box"
  }
}
```

- `to`: `ssh://[user@]host[:port]/folder`, or `/~/folder` inside the home. It must name a folder for pis, not the home itself. Agent slots use `FOLDER-slot-NAME`.
- Requirements: `rsync` and `ssh` on both computers, the host key in `~/.ssh/known_hosts` (connect once with `ssh` first), and your SSH agent or default key able to log in. `~/.ssh/config` aliases are not used.

## Use (inside the sandbox)

```sh
pis-remote bygg make -j32 test     # copy the workspace, then run there
pis-remote --no-sync bygg ls        # run without copying
```

1. The host checks the remote folder once per launch: it must be missing, empty or marked by pis (`.pis-remote`); otherwise nothing is copied (exit 3). pis never mirrors into a folder with other content.
2. rsync mirrors the agent's workspace (the project folder, or a slot's worktree) into it: `--delete`, symlinks copied as links and never followed, without `.git`, `.worktrees/` and gitignored files (`.gitignore` filters on the sending side, so build output in ignored folders on the remote side is kept), plus `exclude`.
3. ssh runs `cd FOLDER/<same relative folder> && exec COMMAND` with a terminal (`-tt`), so ending the client (Ctrl-C, a tool timeout) also ends the remote command. Output (stdout and stderr together) streams back; the exit code is the command's.

Files are copied only to the machine, never back. At most 4 commands run at once per agent. The agent's system prompt names the machines and how to use them.

## Security

- **The agent gets a shell on that account.** It can run anything there that the account can. Use a dedicated build account or machine, not your normal account with access to other systems.
- ssh/rsync run on the host with the same hardening as the host Git push: `-F /dev/null`, `BatchMode=yes`, `StrictHostKeyChecking=yes` against your `known_hosts`, no proxies, forwardings or local commands, and an environment with only `PATH`, `HOME`, `TERM`, `LANG` and `SSH_AUTH_SOCK`. The command arguments are quoted for the remote shell; the agent cannot change the destination, user, port or options.
- The request socket is per launch, mounted read-only into the container; only the target name, a folder relative to the workspace, the command and the sync flag cross it.

## Verification

Tested offline with fake ssh/rsync and the real `pis-remote` client: configuration and request validation, call order (folder check, copy, run), rsync options, quoting, slot folders, the refusal of a foreign folder, `--no-sync`, exit codes and the environment. **Not yet tested against a real remote machine.**
