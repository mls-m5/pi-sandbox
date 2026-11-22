# Messaging between computers (plan, not implemented)

Status: **plan only.** Nothing here exists yet. It extends the [message network](network.md) so agents on different computers can message each other. Requested by the user; start only on a fresh request.

## Decisions so far

- **Hub topology, hub holds the keys.** One computer is the hub, the others are spokes. **The hub connects to the spokes, never the other way round**: only the hub has SSH keys to the spokes, and a spoke holds no credential for the hub or for other spokes (a compromised spoke gains nothing). The hub routes between spokes. Messages are forwarded at most once (spoke → hub → spoke), so loops are impossible.
- **No extra hops by default.** The hub reaches each spoke directly. If a route needs more steps (jump hosts, ports, identity files), the user expresses it in `~/.ssh/config` (`ProxyJump` etc.); pis has no routing of its own.
- **The hub may be offline sometimes.** Spokes queue outgoing messages in a bounded outbox and flush it when the hub next connects; the hub queues for spokes that are down.
- **Same network names on every computer.** No per-link name mapping.
- **A project may be in several networks** (see below).
- **Transport: SSH, using the user's own SSH configuration.** A link names an SSH host alias; the hub runs `ssh -o BatchMode=yes ALIAS pis --net-serve` and nothing else. pis never disables host-key checking, never prompts for passwords and never prints raw SSH stderr. Other transports (Tailscale, TCP with TLS) may later sit behind the same stream interface.
- **Messages first.** Files, `git worktree` and file synchronization come later (see below).
- Containers stay unchanged: they speak only to their own local per-launch socket. Link management is host-only.

## Design

### Links

Run on the **hub** only; spokes need no link configuration beyond allowing the hub's key:

```sh
pis --link add laptop ssh-alias-or-ssh://USER@HOST   # asks for confirmation on both hosts
pis --link list
pis --link remove laptop
```

The spoke side is one `authorized_keys` line for the hub's key; the pairing code (below) confirms the first connection there.

- Stored in a private global `$PIS_HOME/links.json`: alias, SSH target, bridged networks. Only an SSH alias or explicit `ssh://[USER@]HOST[:PORT]` is accepted (same parsing as `--forward`).
- `restrict,command="pis --net-serve"` in the spoke's `authorized_keys` is the recommended way to stop the hub's key giving a shell there. The documentation should show it.
- New links need a two-digit confirmation code on **both** hosts (like `--connect`). The code alone is not authentication; SSH keys are.
- A link bridges only the networks it lists (`networks: ["team-a"]`). Other traffic is refused.

### Addresses and identity

- Recipient `worker@laptop`: `laptop` is the hub's alias for the link; on a spoke the hub appears as `hub` and other spokes as the hub reports them. Names without `@` stay local.
- The receiving host stamps the sender as `boss@LINK_ALIAS`. The remote host cannot choose how its projects are named locally, only which of its own project names it reports; it cannot impersonate a project of another host.
- Via the hub, the hub restamps the sender as `boss@spoke-a` for spoke B, so every host sees the origin as the hub knows it. Spokes must trust the hub, which is inherent in the topology and should be stated in the setup docs.

### Protocol

JSON lines over the SSH stdin/stdout stream, one connection per link, both directions:
`hello{version, alias, networks}`, `send{id, network, from, to, reply_to, text}`, `ack{id}`, later `file…`. No other operation: no remote execution, no apt/Git approval, no host credential access.

- **Outbox with ids and acks.** The hub keeps one persistent stream per spoke while it runs and reconnects with backoff. Messages in either direction go over that stream, so a spoke's queued messages are sent as soon as the hub connects (spokes cannot dial out themselves). Unreachable peers queue messages (bounded count/age); the receiver deduplicates by id. The sender sees a clear error, not silence, when the queue overflows. While the hub is down a spoke can still message its own local network; remote delivery waits.
- **Limits** are the existing ones (size, per-sender per-hour, unread depth) plus per-link limits; they are enforced by the receiving host, never trusted from the sender.
- Messages remain **untrusted data**, marked as today, with the origin host in the header.
- `pis --list` shows linked networks/links; an agent sees remote peers in `list_peers` marked with their link alias and whether the link is currently up.

### Who runs what

The hub's link process runs while `pis --link serve` runs (foreground, e.g. under `tmux` or a user-managed service); a spoke only runs `pis --net-serve` when the hub connects. It is not a background installer: nothing starts at boot.

## Several networks per project

Today a project has one `network` string. Proposed: `networks: [...]` (array of the same names; `network` stays valid as shorthand for one). A project sees the union of its networks' peers, grouped by network in `list_peers`. Every message carries the network it was sent in. `send_message` takes an optional `network`; it is required only when sender and recipient share more than one network. Limits and mailboxes stay per project and per network; a link bridges only the networks it lists, and a message never crosses into a network the recipient is not in. This is useful on one computer too, so it can be built **before** any link work.

## Later: files and worktrees

- `send_file(to, path)`: host resolves the path **inside the project root**, rejects symlinks, caps the size (about 5 MB), delivers to the recipient project's `.pis-inbox/SENDER/`, never overwrites, and sends a normal message with name/size/sha256.
- Larger code and branches: git bundles/worktrees transferred over the same link, applied by the receiving **host** into a new branch only; no direct write to a checked-out branch; the existing exact-commit push approval remains the only way to reach a remote.
- File sync is explicitly out of scope for the first stages; it needs its own conflict policy.

## Stages

0. **Several networks per project** (config `networks`, per-network addressing in the tools, `pis --list`, docs). Independent of links; strict validator and version-skew behaviour stay as for `network` today.
1. Relay protocol over a stream: hub-initiated, outbox/ack/dedupe, `name@link` addressing, hub routing, tests using a fake transport that connects two or three `PIS_HOME` directories in one process. Real OpenSSH between machines is a separate host verification, as with `--forward`.
2. `pis --link add/list/remove/serve`, pairing codes, `--list` display, SSH alias handling and docs (`authorized_keys` restriction example, `ProxyJump` example).
3. Files.
4. Worktrees/bundles and other transports.

## Open questions

- Queue limits while a peer is offline (count and age) and what the sender sees when they are exceeded.
- Whether a spoke can be promoted/replaced as hub without re-pairing.
- How `list_peers` should mark links that are currently down.
