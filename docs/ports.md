# Forwarded ports

The sandbox has outgoing network access, but nothing can connect **into** it unless you forward a port. Ports are chosen by you on the host; the agent cannot open them.

## Configuration

In `pis --edit` (an inert copy is in `examples.ports`):

```json
"ports": [5173, "40034:2034", "lan:8000"]
```

For one launch only (added to the configured ones; same syntax, comma-separated, not saved):

```sh
pis --ports 5173,40034:2034
pis --claude --ports lan:8000
```

| Entry | Meaning |
|---|---|
| `5173` | your `http://localhost:5173` → container port 5173 |
| `"40034:2034"` | your `localhost:40034` → container port 2034. **HOST:CONTAINER**, your port first, as in `podman -p` / `docker -p` |
| `"lan:8000"` | as above, but bound to all host interfaces, so other computers on your network can connect too |

Host ports must be 1024–65535 (rootless Podman cannot open lower ports); at most 32. A `--ports` entry with the same host port as a configured one replaces it for that launch.

## Behaviour

- Ports are published with `podman run --publish 127.0.0.1:HOST:CONTAINER/tcp` (or `0.0.0.0:` for `lan:`), TCP only. They exist while the container runs and are freed when it exits; after an approved apt/Git/publish restart the new container gets the same ports.
- Before starting, pis checks that each host port is free and stops with a clear message if another pis agent or program already uses it.
- pis prints `pis: ports: http://localhost:5173 -> container 5173` at start, and the agent's system prompt lists the ports and asks it to serve on `0.0.0.0` inside the container (e.g. `vite --host 0.0.0.0`). Depending on Podman's port forwarder (pasta or slirp4netns), a server that listens only on the container's `127.0.0.1` may not be reachable.
- `--bash` and `--exec` launches get the same ports.
- Agent slots do not get the main agent's `ports` (both may run at once). Give a slot its own with `slots.NAME.ports` or `pis --slot NAME --ports …`. One host port may not be configured for both the main agent and a slot.

## Verification

Tested offline: syntax, configuration validation, busy-port detection, Podman arguments, agent instructions and the CLI path with a fake Podman. A real connection through rootless Podman (pasta/slirp4netns) and the `127.0.0.1`-inside-the-container case are **not yet verified on a host**.
