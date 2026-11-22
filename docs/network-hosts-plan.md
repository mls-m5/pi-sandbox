# Messaging between computers (plan, not implemented)

Status: **plan only.** Nothing here exists yet. It extends the [message network](network.md) so agents on different computers can message each other. Requested by the user; start only on a fresh request.

## Decisions so far

- **Hub topology.** One computer is the hub, the others are spokes. Spokes link to the hub; the hub routes between spokes. Messages are forwarded at most once (spoke → hub → spoke), never spoke → spoke → spoke, so loops are impossible.
- **Transport: SSH, using the user's own SSH configuration.** A link names an SSH host alias; pis runs `ssh -o BatchMode=yes ALIAS pis --net-serve` and nothing else. Multi-step routes (jump hosts, ports, identity files, `ProxyJump`) belong in `~/.ssh/config`, so pis needs no own routing. pis never disables host-key checking, never prompts for passwords and never prints raw SSH stderr. Other transports (Tailscale, TCP with TLS) may later sit behind the same stream interface.
- **Messages first.** Files, `git worktree` and file synchronization come later (see below).
- Containers stay unchanged: they speak only to their own local per-launch socket. Link management is host-only.

## Design

### Links

```sh
pis --link add hub ssh-alias-or-ssh://USER@HOST   # asks for confirmation on both hosts
pis --link list
pis --link remove hub
```

- Stored in a private global `$PIS_HOME/links.json`: alias, SSH target, bridged networks. Only an SSH alias or explicit `ssh://[USER@]HOST[:PORT]` is accepted (same parsing as `--forward`).
- `restrict,command="pis --net-serve"` in the remote `authorized_keys` is the recommended way to stop the key giving a shell. The documentation should show it.
- New links need a two-digit confirmation code on **both** hosts (like `--connect`). The code alone is not authentication; SSH keys are.
- A link bridges only the networks it lists (`networks: ["team-a"]`). Other traffic is refused.

### Addresses and identity

- Recipient `worker@laptop`: `laptop` is the **local alias of the link** (spoke) or the hub's own alias for the spoke. Names without `@` stay local.
- The receiving host stamps the sender as `boss@LINK_ALIAS`. The remote host cannot choose how its projects are named locally, only which of its own project names it reports; it cannot impersonate a project of another host.
- Via the hub, the hub restamps the sender as `boss@spoke-a` for spoke B, so every host sees the origin as the hub knows it. Spokes must trust the hub, which is inherent in the topology and should be stated in the setup docs.

### Protocol

JSON lines over the SSH stdin/stdout stream, one connection per link, both directions:
`hello{version, alias, networks}`, `send{id, network, from, to, reply_to, text}`, `ack{id}`, later `file…`. No other operation: no remote execution, no apt/Git approval, no host credential access.

- **Outbox with ids and acks.** Unreachable links queue messages (bounded count/age); the receiver deduplicates by id. A link reconnects with backoff. The sender sees a clear error, not silence, when the queue overflows.
- **Limits** are the existing ones (size, per-sender per-hour, unread depth) plus per-link limits; they are enforced by the receiving host, never trusted from the sender.
- Messages remain **untrusted data**, marked as today, with the origin host in the header.
- `pis --list` shows linked networks/links; an agent sees remote peers in `list_peers` marked with their link alias and whether the link is currently up.

### Who runs what

The link process runs on the host while at least one agent of a bridged network runs (like the network server today), or as `pis --link serve` for an always-on hub. It is not a background installer: nothing starts at boot.

## Later: files and worktrees

- `send_file(to, path)`: host resolves the path **inside the project root**, rejects symlinks, caps the size (about 5 MB), delivers to the recipient project's `.pis-inbox/SENDER/`, never overwrites, and sends a normal message with name/size/sha256.
- Larger code and branches: git bundles/worktrees transferred over the same link, applied by the receiving **host** into a new branch only; no direct write to a checked-out branch; the existing exact-commit push approval remains the only way to reach a remote.
- File sync is explicitly out of scope for the first stages; it needs its own conflict policy.

## Stages

1. Relay protocol over a stream, outbox/ack/dedupe, `name@link` addressing, hub routing, tests using a fake transport that connects two `PIS_HOME` directories in one process. Real OpenSSH between machines is a separate host verification, as with `--forward`.
2. `--link add/list/remove`, pairing codes, `--list` display, SSH alias handling and docs (`authorized_keys` restriction example).
3. Files.
4. Worktrees/bundles and other transports.

## Open questions

- Should the hub be allowed to be offline (spokes queue) or must it always be on?
- Hop limit exactly one forward — is a second hub ever needed?
- Network names: same name on every host (assumed) or a mapping per link?
