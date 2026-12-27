# Design

This document records the agreed direction for `pis`. The core registry, CLI, editor, image generation, and container runner are now implemented; see [the README](../README.md) for current usage and [the roadmap](roadmap.md) for remaining work. The OpenAI API-key and Codex OAuth credential proxies are implemented; npm-source image extensions and JSON completion/hints are implemented; advanced package management and hardening remain planned. See [proxy details](proxy.md) and [the extension plan](extensions-plan.md). Details marked open still need to be settled.

## 1. Scope and architecture

Build a Linux-only host CLI that launches the entire Pi process in rootless Podman. Pi extensions, tools, shell commands, and child processes run inside the container, rather than delegating only selected tools from a host Pi process.

Implementation language: native Node.js ES modules, with no npm dependencies or compilation step. This replaces the initial TypeScript proposal to keep installation and the first working version simple. Pi SDK integration is not needed for the wrapper.

```text
Host pis CLI
  ├─ Discover registered project
  ├─ Load and validate host-managed configuration
  ├─ Ensure generated project image exists
  ├─ Resolve mounts, identity, credentials, and working directory
  └─ Launch Podman with an argument array, never an interpolated shell command
       └─ Pi, Bash, or an explicitly selected program
```

Containers are disposable. Project files and per-project Pi state persist.

## 2. Project identity and discovery

A project has:

- A random five-character ID, generated with collision checking.
- An optional unique friendly name.
- A canonical absolute root directory.
- Its configuration, generated image inputs, and persistent Pi state.

A project is not a Pi conversation. Multiple Pi conversations can belong to the same project.

### Registration

`pis --new` registers the current canonical directory. `--name NAME` assigns a friendly name. Registration at an already registered root fails clearly rather than replacing its state.

Registration does not search for a Git root. A directory inside another project can be registered explicitly, creating a nested project.

### Normal discovery

1. Canonicalize the current directory, resolving symlinks.
2. Find registered roots equal to or containing that directory.
3. Select the nearest matching ancestor.
4. Fail with guidance to run `pis --new` if no root matches.

Path ancestry must be checked by path components, not naive string prefixes: `/work/app` must not match `/work/application`.

When discovered from a subdirectory, mount the project root and retain the invocation directory as the container working directory. This grants access to the registered root, not just the invocation subdirectory.

### Explicit selection and relocation

`pis --project ID_OR_NAME` selects a project without depending on directory discovery. Preserve the invocation directory when it is inside the selected root; otherwise start at the project root.

`pis --list` displays IDs, names, and roots.

`pis --relocate ID_OR_NAME` explicitly updates an existing project's root to the current canonical directory, preserving its ID and state. Do not guess identity or create a replacement when a root disappears. Relocation must check for root conflicts; absolute additional mounts are not silently rewritten.

## 3. Host storage

Initial default layout:

```text
~/.local/share/pis/
  index.json
  auth/
    openai-codex.json
  projects/
    k7m2q/
      project.json
      project.schema.json
      Containerfile
      build/
      state/
```

- `auth/openai-codex.json` retains the legacy/default Codex credential. Named credentials use `auth/openai-codex-account-NAME.json`; `auth/openai-codex-accounts.json` contains only selected alias, explicit pool and revision. All are private/user-global, never mounted or included in builds; see [Codex accounts](codex.md).
- `auth/{openai,berget,custom}-api-key.json` are optional private host API-key profiles, never mounted or included in builds; custom profiles include a trusted HTTPS endpoint and verified model catalog.
- `project.json` is authoritative.
- `index.json` is a rebuildable lookup cache for roots, IDs, and names.
- `project.schema.json` is a generated editor schema referenced by the completed configuration's `$schema`.
- `Containerfile` is generated and marked as such.
- `build/` contains only the generated, minimal build context.
- `state/` holds container-local Pi settings, credentials saved by Pi, and conversations.
- `claude-state/` is a separate writable home for experimental official Claude Code (sessions, settings, history). It never holds the subscription token and is never mounted into Pi launches.

Keep these directories private to the user. Writes to configuration and index files should be atomic. Registration and index changes need locking to avoid concurrent corruption.

Host `~/.pi/agent` is never automatically mounted. Project `state/` is mounted at `/pis/home`, with `HOME` set accordingly. `PI_CODING_AGENT_DIR` points at `/pis/home/.pi/agent`; `PI_CODING_AGENT_SESSION_DIR` points at its `sessions` directory so invocations from subdirectories share project conversation storage. Ownership is preserved by `--userns=keep-id` plus an explicit current UID/GID; this is tested with real rootless Podman.

`PIS_HOME` overrides storage, followed by `XDG_DATA_HOME/pis`; otherwise use the layout above. Overrides must be absolute.

## 4. Project configuration

Proposed active configuration:

```json
{
  "version": 1,
  "id": "k7m2q",
  "name": "my-app",
  "root": "/home/mattias/Prog/my-app",
  "agent": "pi",
  "image": {
    "packages": [
      "python3",
      "python3-venv",
      "make"
    ],
    "extraInstructions": []
  },
  "mounts": [],
  "extensions": ["npm:pi-web-access@0.40.0"],
  "credentials": {
    "env": [],
    "proxy": {
      "provider": "openai",
      "models": [],
      "maxRequests": 1000,
      "maxConcurrent": 4
    }
  },
  "examples": {
    "mounts": [
      {
        "source": "/home/mattias/Prog/shared-library",
        "access": "read-only"
      },
      {
        "source": "/home/mattias/Data/test-fixtures",
        "access": "read-write"
      }
    ],
    "extraInstructions": [
      "RUN npm install -g typescript"
    ]
  }
}
```

Generated examples should use appropriate sample paths, not assume this particular host username. JSON has no comments, so `examples` is a documented, inert section: none of its contents creates mounts or executes build steps. Copy entries into active fields to enable them.

Configuration lives outside repositories so a checkout cannot silently grant itself additional host access. Do not automatically load a repository-local `pis` configuration.

### Mounts

- The project root is always mounted read-write at the identical absolute path.
- Additional `source` directories are mounted at their identical absolute paths.
- Omitted `access` defaults to `read-only`.
- Extra mounts apply only to the selected project.
- Resolve and validate paths before invoking Podman; do not execute shell expansions.
- Reject missing sources, duplicate or overlapping mount definitions, and collisions with container-managed locations.
- Reject excessively broad sources such as `/` or the entire invoking user's home directory.
- Do not use recursive ownership-changing mount options on host project data.
- Handle SELinux labels deliberately without disabling container separation globally.

A symlink inside the project does not itself expose an external target. Its target must also be available inside the container. Files already inside a shared directory, including `.env` and Git metadata, are accessible to Pi. External Git worktree metadata may require an additional explicit mount.

### Missing-field completion and hints

Selected-project loads complete missing defaults, contextual credential fields, readable `hints`, and inert examples, then write formatted JSON and a sibling editor schema. Saving through `pis --edit` uses the same completion. Explicit values, including empty arrays, are preserved. Legacy direct-mode credentials fail validation and must be migrated explicitly to the host proxy. Missing extension settings receive the current web extension default; an existing extension array is not appended to. Unknown fields and malformed types still fail validation. Discovery/listing does not rewrite every unselected project.

### Image extensions

`extensions` is an array of npm install sources, not paths. The build runs Pi's installer inside the container with lifecycle scripts disabled, stores packages in the image, and copies an image-owned manifest/bootstrap. Startup injects only installed local extension paths; the `pi` command inside Bash also uses this loader. `--no-extensions`/`-ne` suppresses automatic image loading while explicit user `-e` remains available. `pis --extensions-list` lists configured image sources. See [extension setup](extensions-plan.md).

### Validation

Validate JSON syntax, schema version, unknown fields, field types, identity fields, root consistency, package names, environment variable names, and mount rules. Validate active paths for existence and suitability. Example paths need not exist.

Keep wrapper identity fields (`id` and `root`) protected from accidental edits; root changes should go through relocation. Do not accept arbitrary Podman arguments from configuration.

### Editing

`pis --edit`:

1. Resolve the selected project.
2. Create a temporary draft of its configuration, including examples when needed.
3. Open the draft using `$VISUAL`, then `$EDITOR`, falling back to `vim`.
4. Validate after the editor exits successfully.
5. Atomically replace the saved configuration only when valid.
6. On validation failure, offer to reopen or discard the draft; retain the previous valid configuration.

Configuration editing requires a registered project. `pis --new` creates the initial configuration; `--edit` does not implicitly register a directory.

`pis --check` validates without launching a container. `pis --show` displays effective configuration and planned mounts, never credential values.

## 5. Image generation and packages

Use a pinned base image and pinned Pi version. The base image should provide Node, Bash, Git, ripgrep, and CA certificates. Start with a Debian-based image and an apt package list.

`image.packages` installs additional OS packages during image creation. Validate package entries and handle them as data, not shell fragments. The current cache-friendly layout installs the fixed common apt baseline and Pi/plugin runtime first, then project apt additions and custom instructions, then small bootstrap files. Same-runtime projects can reuse layers despite differing tools. npm cache cleanup happens in the installation RUN; no mutable global base tag is introduced. Project-specific OS tools are no longer available during the earlier common npm install; reviewed install-time preparation belongs in custom instructions after apt. See [implemented layout, compatibility and verification limits](image-storage.md).

`image.extraInstructions` supports advanced Containerfile customization, for example:

```json
{
  "extraInstructions": [
    "RUN npm install -g typescript"
  ]
}
```

These are trusted executable build instructions, not a security-restricted package format. Only single-line `RUN` instructions are supported, without trailing continuations or `RUN --mount`. Insert them before wrapper-controlled final runtime instructions. The wrapper owns the final entrypoint, working-directory behavior, and runtime user selection. These syntax restrictions are not a security boundary against malicious build code.

Build context must not include project files, persistent state, API keys, or the entire project configuration directory. Never pass runtime credentials as build arguments or build environment by default.

### Build lifecycle

Before launching a project:

1. Validate configuration.
2. Generate the Containerfile and minimal build context.
3. Fingerprint the template version, pinned dependencies, image configuration, and generated build inputs.
4. Reuse the matching image if available; otherwise build it.

Mount, credential, formatting, and hint changes do not trigger image rebuilds. Package lists, extension install sources, generated startup helpers, and custom instruction changes do. A declared-configuration build failure must stop startup rather than silently ignoring requested settings. A separately staged optional update failure keeps the existing release; it does not replace a running agent.

`pis --build` ensures the image exists. `pis --rebuild` explicitly rebuilds with `--no-cache`. The Node 24.14.0 Bookworm-slim base is digest-pinned and Pi is pinned to 1.10.0 in source; apt packages and npm transitive dependencies are not fully locked. The declared baseline is source-pinned; opt-in [managed updates](updates.md) can stage Pi patches/compatible image npm releases with exact top-level SHA-512 locks. Separate credential-free builds and network-disabled fake-service probes use an update lock, not the normal session lock. Later-launch activation preserves a bounded private `.pi` snapshot and checks current policy under a short registry lock; image rollback is not state restoration. Managed build IDs prevent a rebuilt version set from overwriting a retained image tag. This initial slice is off by default; Git, full dependency locks and broader migration/TUI certification remain in [the remaining design](updates-plan.md).

Packages installed manually in a disposable running container do not persist. Add permanent tools to configuration.

## 6. Runtime and command interface

| Command | Intended behavior |
| --- | --- |
| `pis` | Run `pi --continue` |
| `pis -- PI_ARGS...` | Run Pi with forwarded arguments and default continuation |
| `pis --fresh` | Run Pi without implicit `--continue` |
| `pis --fresh -- PI_ARGS...` | Run Pi with forwarded arguments and no implicit continuation |
| `pis --bash` | Open interactive Bash instead of Pi |
| `pis --exec -- PROGRAM ARGS...` | Run another program directly |
| `pis --new [--name NAME]` | Register the current directory |
| `pis --project ID_OR_NAME` | Select a registered project |
| `pis --list` | List projects |
| `pis --edit` | Edit and validate project JSON |
| `pis --check` | Validate project configuration and paths |
| `pis --show` | Show effective settings without secret values |
| `pis --extensions-list` | Show configured image extension install sources |
| `pis --build` | Ensure the project image exists |
| `pis --rebuild` | Force an image rebuild |
| `pis --doctor` | Diagnose rootless Podman and host prerequisites |
| `pis --relocate ID_OR_NAME` | Associate an existing project with the current directory |

Explicit Pi session-selection options suppress implicit `--continue`: `--continue`/`-c`, `--resume`/`-r`, `--session`, `--session-id`, `--fork`, and `--no-session`. Pi management subcommands also skip implicit continuation. Arguments following a Pi-level `--` are not interpreted as session selectors. Forward Pi arguments unchanged otherwise.

`--fresh` starts a conversation; `--new` creates a registered project. They must not be confused.

Bash and exec modes use the same project image, mounts, identity, credentials, state, and working-directory rules as Pi mode. No extra permissions are granted.

Arguments are passed as an array, without implicit shell interpretation. Shell syntax is explicit:

```sh
pis --exec -- bash -lc 'make test && git diff'
```

Use a terminal only for interactive invocations. Piped/noninteractive usage must preserve stdin, stdout, stderr, signals, and exit status without forcing a TTY. Mutually exclusive launch and management options should produce helpful errors.

## 7. Isolation and credentials

Baseline runtime:

- Rootless Podman only; no automatic sudo fallback.
- Current UID/GID via `--userns=keep-id`, with writable state initialized correctly.
- Drop Linux capabilities and set `no-new-privileges`.
- Keep default seccomp and SELinux protections. Use shared SELinux labels for project/extra mounts and private labels for per-project state; relabeling changes host file labels.
- Use Podman's init helper for signal forwarding and child reaping. Bound SIGTERM/SIGHUP client shutdown, then forcibly clean up any remaining container.
- No host PID/network namespace, privileged mode, host container socket, or automatic SSH agent sharing.
- Mount only the registered root, approved additional directories, and required sandbox state.

Verify support and practical behavior on the target Linux system rather than assuming identical Podman versions or cgroup capabilities.

### Credential modes

New projects use `credentials.proxy.provider: "openai-codex"` with global host OAuth and an empty `credentials.env`. API-key routes remain explicit alternatives. The host creates a private per-run Unix-socket HTTP proxy and gives the container only a temporary dummy capability. A container-local relay listens on loopback; no host TCP port is opened.

Read-only per-run `models.json` and `auth.json` overlays redirect Pi's selected provider to the relay and replace its OpenAI credentials without changing existing files. Runtime files contain no host-supplied key and are removed on normal shutdown. Host reads of sandbox-controlled state reject symlinked directories/files and non-regular or oversized JSON files.

OpenAI API-key mode fixes the upstream to `https://api.openai.com` and allows Responses/Chat Completions/model-list routes. Berget fixes the upstream to `https://api.berget.ai` and allows only Chat Completions. Mistral fixes it to `https://api.mistral.ai` and supports Pi's native Chat Completions path with host API-key storage. Custom API profiles select a host-trusted HTTPS `/v1` base URL with public-DNS pinning and only Chat Completions; profile credentials/endpoints never enter project configuration. Codex mode (`provider: "openai-codex"`, without `keyEnv`) uses private host OAuth sign-in/import/refresh and only `https://chatgpt.com/backend-api/codex/responses`, injecting the real account header on the host. Pi receives a synthetic JWT, and its automatic transport falls back to SSE; bounded zstd requests are decoded before validation. See [Codex setup](codex.md).

All proxy modes reject redirects, rebuild request headers, and bound request size, response size, time, concurrency, and per-run request count. They support streaming and cancellation and do not log payloads or credentials. See [proxy configuration and limits](proxy.md).

Codex sign-in is explicit through host-only `--login-codex`, `--import-codex FILE`, and `--logout-codex`, optionally targeting a named alias. Listing, selection and rename are host management actions; live proxies use the current selection for subsequent requests without changing the dummy capability. Refresh rotation is serialized across projects and bound to the captured alias, with atomic writes/cancellation and identity-change refusal. An opt-in explicit account pool supports quota-confirmed request routing, not blind retries, provider fallback or shared-budget resets. All members must be authorized for the same project/history. Account-bound remote history is not rewritten. Nothing imports or mounts host Pi credentials automatically.

Existing projects are not silently migrated. Legacy nonempty `credentials.env` arrays fail validation with proxy migration instructions. Credentials previously stored inside sandbox state or mounted files remain accessible there; removing forwarding does not scrub old secrets.

Dummy capabilities do not prevent API spending by sandboxed commands or extensions. Counts are not monetary quotas. This does not scrub previously exposed secrets or secrets in mounted files, and it does not impose general network restrictions.

### Network limitations

The initial runtime allows outbound networking for model APIs and development workflows. Default Podman networking is not a destination allowlist and can permit access to host or LAN services. Do not advertise network isolation or exfiltration prevention.

Stronger egress controls, host/LAN restrictions, and proxy-only access are a separate tested milestone.

Direct host credential forwarding is disabled. `credentials.env` must be empty; a missing proxy permits credential-free launches only. Existing direct configurations are rejected with migration guidance, never silently converted. API keys are stored only through host login (`pis --login openai|berget|mistral|custom`). The provider selects its matching profile automatically; environment-key sources and keyEnv are no longer supported. Active legacy keyEnv configurations fail with migration guidance; matching existing profile aliases remain accepted.

### Official Claude Code mode

`agent` defaults to `pi`; `claude` selects the unmodified pinned official Claude Code binary. `--agent`/`--claude` override the choice without saving it. A global host `pis --login claude` runs official `claude setup-token` in a fresh private config directory and saves the long-lived subscription token (API keys refused) under `$PIS_HOME/auth/`. Each Claude launch starts a Claude-only host proxy on a private Unix socket; the container gets Claude Code's fixed `ssh-placeholder` token and `ANTHROPIC_UNIX_SOCKET`, and the proxy injects the real token into fixed Messages API routes to `api.anthropic.com`. The token is never mounted or in the container environment; Pi can never receive this proxy. Pi's configured credential proxy and approval sockets are not used. No automatic permission bypass is added. See [setup, security and verification limits](claude-code.md).

### User-approved host actions

Image-owned tools can propose apt package additions or an exact-commit Git push. The container cannot approve them. The host stops the sandbox, checks that it is gone, presents a colored two-digit confirmation dialog, then applies only the validated action. Successful actions restart Pi with one English user message asking it to continue; this consumes model tokens. Host Git runs from a fresh verified bare snapshot with controlled configuration, not the shared repository. See [host actions](host-actions.md) and [the development map](development.md) for detailed contracts and verification limits.

## 8. Open implementation decisions

- Real-Podman verification of the new managed-updater slice and a broader supported compatibility matrix; earlier container behavior was tested on Podman 4.9.3, not the new update flags/build path.
- Verification on an SELinux-enforcing host. Shared project labels are implemented, but not tested there yet.
- Concurrent Pi invocations within one project are currently rejected with a per-project lock; independent projects can run concurrently. Crash-left locks require explicit manual recovery.
- Mount overlap is currently rejected entirely, including overlaps with project root, pis storage, and reserved container paths; evaluate whether narrower exceptions are useful.
- Resource-limit defaults and read-only root filesystem feasibility.
- `pis --forget` deletes a project's registration, state and image tags after typed confirmation (see README); state-retention/archive options remain future work. Conservative old-image cleanup is implemented (`--prune` and default background scheduling); it never deletes project source or sandbox state. See README for retention and locking.
- Configuration schema migration strategy; XDG/PIS_HOME storage overrides are implemented.
- npm-source image extensions and configuration completion are implemented. Git/local build sources, transitive dependency update/rollback, and advanced package reconciliation remain future work; see [extension setup and remaining plans](extensions-plan.md).
