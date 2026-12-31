# pis — Pi in a Podman sandbox

`pis` is a Linux-only CLI that runs the entire [Pi coding agent](https://pi.dev) inside a rootless Podman container. An experimental `--claude` mode runs official Claude Code with separate state; its subscription token stays on the host behind a Claude-only proxy.

**Status: working initial implementation.** Project registration, editable configuration, custom images, additional mounts, persistent Pi state, shell/exec modes, and diagnostics are implemented. Host-side API-key proxy modes, ChatGPT/Codex OAuth and explicit keyless local Ollama profiles are implemented. JSON extension install sources, build-time installation, and automatic configuration hints/schema completion are implemented.

## Requirements

- Linux, running as a normal user (not root).
- Node.js 22.19 or newer.
- Local, rootless Podman with subordinate UID/GID mappings configured.
- Podman's init helper, usually supplied by the `catatonit` package.
- Network access to build the image and use model APIs.
- Vim, or another editor configured through `$VISUAL` / `$EDITOR`.

Tested on Ubuntu 24.04 with rootless Podman 4.9.3 and crun. SELinux behavior is implemented but has not yet been tested on an enforcing host.

The CLI has **no npm dependencies** and runs directly from the checkout.

If your terminal selects an older Node, check `node --version`. Sourcing `env.sh` automatically prefers Pi's bundled Node when it is installed at the following path; you can also prepend it manually:

```sh
export PATH="$HOME/.local/share/pi-node/current/bin:$PATH"
node --version
```

The launcher checks the Node version before loading modules that require newer built-ins.

## Try without installing

```sh
source ./env.sh
pis --help
```

This adds the checkout's `bin/` directory to PATH in the current Bash terminal only. If Pi's bundled Node is installed at `~/.local/share/pi-node/current/bin/node`, it is also prepended to PATH so `pis` uses it. No shell configuration files are changed.

## Install from this checkout

```sh
# From this repository:
mkdir -p ~/.local/bin
ln -s "$PWD/bin/pis.js" ~/.local/bin/pis
# Ensure ~/.local/bin is on your PATH.
pis --help
pis --doctor
```

Alternatively, run `./bin/pis.js` directly, use `npm exec -- pis`, or install the checkout with `npm link` using a user-writable npm prefix. No compilation is required.

## Quick start

```sh
cd ~/Prog/my-app
pis --new --name my-app
pis --edit
pis --login-codex              # Once on the host; shared by projects in this PIS_HOME
pis
```

The first launch builds an image with Node, Pi, Bash, Git, ripgrep, and CA certificates. Later launches reuse it. Interactive terminal launches print startup stages with elapsed time on stderr: image ready, credential proxy preparation, container start, then Pi/session/extension loading. The build completion line does not mean Pi is ready yet. These timings help locate a slow stage; they are not an estimate of remaining time. Protocol/custom-stdio launches do not enable startup progress. `pis --new` registers the directory; it does not launch Pi or build the image.

By default `pis` runs **`pi --tui-mode regular --continue`**. Pi uses sandbox-local state, not your host Pi installation or configuration. Pass an explicit `--tui-mode` after the wrapper separator to choose another Pi TUI mode. New projects use host Codex OAuth and give Pi a temporary dummy capability; real credentials stay outside the container. Existing projects retain their previous credential settings; see [enabling the proxy](docs/proxy.md#enable-it) to switch.

```sh
pis -- --model <model-id>       # Continue with additional Pi arguments
pis --fresh                    # New conversation, same project
pis --fresh -- -p "Run tests"   # Fresh noninteractive task
pis -- --resume                # Explicit selection replaces default continuation
pis --bash                     # Interactive Bash in the same environment
pis --exec -- python3 -m pytest
pis --exec -- bash -lc 'make test && git diff'
printf 'Explain this project' | pis --fresh -- -p
```

Arguments after `--` are passed unchanged to Pi, or to the program selected by `--exec`. Shell interpretation only occurs when you explicitly invoke a shell. Pi management subcommands such as `pis -- auth check --provider openai` do not receive implicit continuation.

## Claude Code (experimental)

Install official Claude Code on the host, then:

```sh
pis --login claude          # once per host: official setup-token, hidden paste
pis --claude                # official Claude Code in the container (= --agent claude); continues this directory's latest session when one exists
pis --claude --fresh        # force a new session
pis --claude --wait         # on a usage limit: stop, wait for the reset (+5 min), continue the session (= --wait-claude)
pis --claude --keep-going   # when Claude stops, ask it to continue until PIS-DONE (empty task list) or PIS-ASK (also for Pi/Codex: pis --keep-going)
pis --claude -- --resume    # Claude's own session selector
pis --claude -- --model sonnet # another model for one launch
```

Claude starts with **Opus** by default: pis passes `--model` from the project setting `claudeModel` (default `"opus"`; `"default"` leaves the choice to Claude Code). `/model` inside Claude lasts until the next start. `--keep-going` (or `"keepGoing": true` in `pis --edit`) is described in [docs/claude-code.md](docs/claude-code.md#keep-going-until-done---keep-going). An interactive `pis --claude` without a saved login offers to log in first. Set `"agent": "claude"` via `pis --edit` for a persistent choice; Pi remains the default otherwise.

The subscription token stays on the host and is shared by all Claude projects. Containers get only Claude Code's fixed placeholder and a private Unix socket to a Claude-only host proxy that adds the token to Messages API calls. API keys (per-token billing) are refused. Processes in the container can use the socket while it runs but cannot read the token. Pi's proxy settings are ignored, not changed. In an interactive terminal Claude gets the image-owned MCP tools `request_apt_packages` (verified on a real host) and `request_host_git` (same host approval and restart flow as Pi; each verified once on a real host).

Real `setup-token` login and real Claude Code use of the socket still need host verification; no live model calls have been made. See [Claude Code setup, security and testing limits](docs/claude-code.md).

## Shared environments

Projects with similar setups can share one image instead of each building their own:

```sh
pis --env-new cpp --from my-app   # my-app becomes owner
cd ../other && pis --env-use cpp  # follower; --owner to allow package requests
pis --env-list
```

Owners can request apt packages for the whole environment (host approval as usual); followers cannot. See [environments](docs/environments.md).

## Codex subscription sign-in

For Pi's `openai-codex` provider, sign in on the **host**:

```sh
pis --login-codex
# Or explicitly copy an existing host OAuth sign-in:
pis --import-codex ~/.pi/agent/auth.json
# Codex CLI file-based ~/.codex/auth.json is also supported.
```

Use `pis --edit` to set `credentials` to:

```json
{
  "env": [],
  "proxy": { "provider": "openai-codex" }
}
```

Remove any old `keyEnv` field; keep the rest of the project configuration. Start `pis` and select a Codex model using `/model`, or pass `pis -- --model openai-codex/<model-id>` explicitly. The real access/refresh tokens remain in private host storage and refresh there automatically; Pi and extensions get only a synthetic proxy token. `pis --logout-codex` removes only the selected local host profile; other saved accounts remain.

Prefer a dedicated sign-in: importing copies rotating tokens without synchronizing the original client. See [Codex setup, imports, and limitations](docs/codex.md). Live subscription sign-in is not covered by the fake-service tests.

### Multiple Codex accounts

The existing login is named `default`. Run management commands on the host:

```sh
pis --login-codex --codex-account spare  # Choose another account in the browser
pis --codex-accounts                    # Aliases and selected/automatic status
pis --codex-use spare                   # Switch subsequent requests, including live proxies
pis --codex-use default
pis --codex-auto-switch default,spare   # Optional ordered pool; OFF by default
pis --codex-auto-switch off
pis --codex-usage --codex-account spare
pis --logout-codex --codex-account spare # Other accounts untouched; no remote revocation
# Optional: rename your original login without signing in again:
pis --codex-rename primary --codex-account default
```

Selection/pooling is global per `PIS_HOME`. Pool members must be authorized to receive **the same project and conversation history**; new logins never join a pool implicitly. Automatic routing confirms exhausted subscription quota and an available enrolled alternative. It does not switch on an ordinary 429/auth/network error, reset proxy budgets, change provider/model, replay an upstream request or interrupt an in-flight stream. Partial-turn recovery still uses native retries or opt-in `--auto-wait-codex`; account-bound remote history is not rewritten. After installing this host-code change, start the updated wrapper once; subsequent account switches do not require restarting Pi. [Storage, privacy, routing and verification details](docs/codex.md#multiple-accounts-and-live-selection).

### Wait for Codex quota and continue

After exiting a quota-limited Pi session, run:

```sh
pis --wait-codex
```

This opt-in mode checks host usage, then sleeps until five minutes after the reported reset (rechecking at least every 30 minutes with an account pool), considers an explicitly configured account pool, waits until the returned short/weekly limits allow work, then starts the latest saved Pi session with an English continuation prompt (**uses model quota**). Ctrl-C cancels. No container or model request runs while waiting. It requires the Codex proxy and a saved session; no `--fresh` or trailing agent arguments. Usage/auth/network errors stop safely without starting Pi. This flag alone does not monitor an already running agent or switch to paid API access. See [behavior, session selection and verification limits](docs/codex-wait.md).

For automatic handling during a long-running **terminal Pi session** (`pis --wait` picks this for Codex projects and `--wait-claude` for Claude):

```sh
pis --wait                # = --auto-wait-codex in a Codex project
pis --auto-wait-codex
# New task, with automatic quota wait/resume enabled:
pis --fresh --auto-wait-codex -- "Work through the agreed implementation plan and tests"
```

After a quota-like Codex error, the host must independently confirm exhausted usage. Pi stays idle in the **same session and branch** while the host polls; once quota returns, an English continuation prompt resumes the task (**uses tokens**). No initial task or tool call is blindly replayed. Ordinary/transient errors do not trigger unconditional retries. Escape/Ctrl-C, new input or session/model changes cancel pending continuation; `/codex-auto off` disables it in the current extension runtime. Print/JSON/RPC and disabled sessions/extensions are not supported. Keep the terminal/host alive (e.g. `tmux`); permissions and host approvals still require you. See [automatic-mode safety and testing limits](docs/codex-wait.md#automatic-wait-during-a-run). Real subscription exhaustion/refill with the full Pi TUI remains unverified here.

## Berget AI and host API-key profiles

Berget uses the host-side credential proxy; its real API key stays in private host storage after login. To save the key interactively and use the built-in Berget model preset:

```sh
pis --login berget                 # prompts for URL and hidden key
pis --login-status                 # provider/profile presence only; never prints keys
pis --edit
```

Set the active credential configuration to:

```json
{
  "credentials": {
    "env": [],
    "proxy": { "provider": "berget", "models": [], "maxRequests": 1000, "maxConcurrent": 4 }
  }
}
```

Then run `pis --fresh -- --model berget/google/gemma-4-31B-it`, or use `/model` to select another Berget chat model. At each launch pis now fetches Berget's public catalogue (`GET https://api.berget.ai/v1/models`, no API key) and includes its streaming/tool-capable chat models. The offline fallback contains Gemma 4 31B, GLM 5.3 Flash, Kimi K3.1 Pro and Mistral Small 3.2 24B. Set `credentials.proxy.discoverModels` to `false` to use only that bundled list. Decision, embedding, rerank and speech models are not agent chat models and are excluded. Missing provider token limits use **local budgeting defaults**, not verified output ceilings (GLM now has 320000 context / 65536 output to leave room for thinking plus its answer; the higher output allowance can cost more and does not guarantee completion); `credentials.proxy.modelOverrides` can supply explicit context/output limits. See [catalogue policy and metadata overrides](docs/proxy.md#berget-model-catalogue). The sandbox route remains Chat Completions only; `/v1/models` and Responses are not exposed through its proxy. The matching saved login is selected automatically; environment API keys/`keyEnv` are no longer supported. `pis --logout berget` removes the stored profile; it does not revoke the provider key.

**Remote machines.** `"remote": { "bygg": { "to": "ssh://me@buildbox/~/pis/proj" } }` lets the agent run `pis-remote bygg make test`: the host mirrors the workspace there with rsync and runs the command over ssh with your keys, which never enter the container. Use a dedicated build account. See [docs/remote.md](docs/remote.md).

**Background agents.** `"autostart": ["claude:1", "codex:2"]` in `pis --edit` (or `pis --agents claude:1,codex:2`) starts those slots in the background when the main agent starts and stops them with it; `pis --up` runs the main agent in the background too, `pis --attach [NAME]` opens one, `pis --ps` lists and `pis --down` stops them. Needs dtach (`sudo apt install dtach`) or tmux. See [docs/background.md](docs/background.md).

**Ports.** To open a server the agent runs (dev server, web app), forward ports: `"ports": [5173, "40034:2034"]` in `pis --edit`, or `pis --ports 5173,40034:2034` for one launch. `HOST:CONTAINER`, your port first; you then open `http://localhost:40034`. Bound to localhost only unless an entry starts with `lan:`. See [docs/ports.md](docs/ports.md).

**Publishing over SSH.** Add named targets such as `"publish": { "site": { "from": "dist", "to": "ssh://deploy@example.com/var/www/site" } }` in `pis --edit`. The agent can then ask to publish a target with `request_host_publish`; pis stops it, shows folder, destination, file count and delete mode, and runs rsync on the host with your SSH keys after you type a two-digit code. See [docs/host-actions.md](docs/host-actions.md#publishing-a-folder-over-ssh-request_host_publish).

**Claude models in Pi (`pis --claude-api`).** Claude Max/Ultra/Team plans include monthly Claude API credits (claim them on claude.ai under Settings → Billing → API credits, linked to a Claude Console organization; they do not cover Claude Code). Create an API key (`sk-ant-api…` or `sk-ant-usr…`) in that Console organization, run `pis --login anthropic` once on the host, then start with `pis --claude-api`. That launch runs Pi with the `anthropic` provider and `anthropic/claude-opus-5-5` (pass `pis --claude-api -- --model anthropic/claude-sonnet-5-5` for another model); the project configuration is not changed. The key stays on the host; the proxy forwards only `POST /v1/messages` and `/v1/messages/count_tokens` to `https://api.anthropic.com`. Subscription tokens (`sk-ant-oat…`) are refused: they are only for Claude Code (`pis --claude`). To make it a project's permanent choice instead, set `credentials.proxy` to `{ "provider": "anthropic", "models": [] }`.

For Mistral API-key access (not a subscription), run `pis --login-mistral` on the host and change the project's `credentials.proxy` to `{ "provider": "mistral", "models": [] }` in `pis --edit`. Remove `keyEnv` and retain `credentials.env: []`. Use `pis --fresh` and select a `mistral` model in `/model`. The key stays in private shared host storage and only native `POST /v1/chat/completions` is proxied; `pis --logout-mistral` removes the local copy without revoking it. A future subscription login would require a separate authentication flow. Other API-key profiles can be managed with `pis --login openai` / `pis --logout openai`. For an OpenAI-compatible custom endpoint, `pis --login custom` asks for an HTTPS base URL ending in `/v1`, tool-call support, verified model IDs and metadata, then a hidden key. Custom profiles support only OpenAI Chat Completions, require public DNS addresses on port 443, and reject local/private destinations. Project config selects `provider: "custom"`, whose saved login profile is used automatically; the URL, model catalog, and key are not stored in project JSON. There is no automatic model discovery or connection test. See [proxy behavior and limits](docs/proxy.md#host-api-key-profiles).

## Local Ollama

Run `pis --login ollama` on the agent host. It defaults to `http://127.0.0.1:11434/v1` and asks for installed tool-capable model tags and **actual configured** context/output limits, not an API key. Start Ollama separately; setup makes no connection/inference/download request.

In `pis --edit`, set `credentials.env` to `[]` and `credentials.proxy` to `{ "provider": "ollama", "models": [] }`. Then select the model explicitly, e.g. `pis -- --model ollama/qwen2.5-coder:7b` (replace the tag with yours). Existing saved model/session choices are not automatically replaced. For web use, select/save it in Pi's terminal model picker first.

Only literal host-loopback HTTP `/v1` is allowed (`127.0.0.1` or `[::1]`, optional port); public `custom` HTTPS rules remain unchanged. The sandbox uses the existing capability/Unix relay, not direct host networking. Only Chat Completions and configured profile models are admitted; Ollama management/download routes are blocked and no upstream auth is sent. `pis --logout ollama` removes the private setup, not the service/models or other logins. A loopback endpoint does not prove a tag is locally hosted—avoid cloud tags if required. See [setup, limits and verification gaps](docs/proxy.md#local-ollama-explicit-host-loopback-profile).

## Several agents in one folder (agent slots)

`pis --slot NAME` starts another agent in the same project folder with its own sessions and history, an optional role and optional write folders (the rest of the project is then read-only except `.git`). Slots talk only to the main agent, which is the one that merges their work. See [docs/slots.md](docs/slots.md).

## Shared toolchains (`/pis/tools`)

Every agent has `/pis/tools` for large downloads such as emsdk: the main agent (in a shared environment: its owners) writes it, slots and followers only read it, and each tool's `env.sh` is active in every bash. See [docs/shared-tools.md](docs/shared-tools.md).

## Agent messaging

Setting a project's `network` lets it exchange messages with other projects on that network. A running terminal Pi checks its inbox automatically and an incoming message can start a model turn and use tokens. Interactive Claude gets messages through hooks, and an idle Claude with queued messages is stopped and restarted with `--continue` after about a minute (this discards any text you were typing). Set `"networkPush": false` to disable live delivery or `"networkWake": false` to disable only the restart, without leaving the network. No container that is not running is ever started. See [agent messaging](docs/network.md).

## Project discovery

Projects are explicitly registered, not inferred from Git repositories.

- `pis --new` registers the current canonical directory with a random five-character ID and an optional friendly name.
- Normal startup chooses the nearest registered project at or above the current directory.
- If none exists, `pis` complains and suggests `pis --new`; it does not create one silently.
- Starting in a subdirectory mounts the registered project root but starts Pi in that subdirectory.
- Nested projects exist only when explicitly registered with `pis --new`.
- Selecting a project from elsewhere starts at its root.

```sh
pis --list
pis --project k7m2q
pis --project my-app --bash
pis --relocate k7m2q            # Associate that project with the current directory
```

Relocation preserves project identity and state. It does not rewrite additional absolute mount paths.

To start a new project from an existing one's settings, run `pis --new --name NEW --from OLD_ID_OR_NAME` in the new directory. It copies `agent`, `network`, any explicit `networkPush` override, `image` (packages and instructions), `mounts`, `credentials`, `extensions` and `updates`; it does **not** copy the ID, root, sessions, sandbox state or managed-update receipts. Mount paths stay absolute, and the first start builds the image (shared layers are reused by Podman's cache). Later edits to either project are independent. An unknown source registers nothing.

## Configuration and packages

`pis --edit` opens a temporary draft using `$VISUAL`, `$EDITOR`, or `vim`. Only valid configuration is saved. Invalid edits leave the previous configuration intact; interactive use offers retry/discard, while noninteractive use retains the draft and reports its location.

Loading the selected project adds missing defaults and hints, writes an editor schema beside the configuration, and formats the JSON. The same completion runs after editing: newly supported fields appear automatically without overwriting existing values. Optional credential modes stay in inert examples; legacy direct-credential configurations fail validation with proxy migration instructions rather than being silently converted, and Codex never receives an API-only `keyEnv` field. An explicit `extensions: []` remains empty.

Configuration includes these editable fields. `project.json` accepts `//` and `/* ... */` comments; comments are parsed safely and may be removed when `pis` normalizes the file after loading or saving.

```json
{
  "extensions": [
    "npm:pi-web-access@0.40.0"
  ],
  "updates": { "enabled": false, "includePinnedExtensions": false },
  "image": {
    "packages": ["build-essential", "python3", "python3-venv", "make"],
    "extraInstructions": ["RUN npm install -g typescript"]
  },
  "mounts": [
    { "source": "/home/mattias/Prog/shared-library", "access": "read-only" },
    { "source": "/home/mattias/Data/test-fixtures", "access": "read-write" }
  ],
  "credentials": {
    "env": [],
    "proxy": {
      "provider": "openai-codex",
      "models": [],
      "maxRequests": 1000,
      "maxConcurrent": 4
    }
  }
}
```

This is a partial example, not a complete replacement configuration. Keep the generated `version`, `id`, and `root` fields. Use your own absolute paths; symlinks must be resolved, but trailing slashes and `//` or `/./` are normalized when the configuration is loaded and saved. Omitted extra-mount access defaults to read-only.

Generated configuration also contains an **inert `examples` section**. Copy examples into active fields to enable them; examples themselves never share directories or execute instructions.

- New projects include `build-essential` and `python3` in `image.packages`. Existing projects keep their current package lists. Packages are Debian apt package names, optionally with versions. Common tools/Pi/image extensions now precede project apt additions in a cache-friendly shared prefix; custom instructions still run after project apt. Built-in npm installs remove their caches in the same RUN, not in a later whiteout layer. No mutable shared-base tag is used and running containers/old caches are untouched. Packages needing project OS tools **during extension installation** may require reviewed custom preparation after apt; see [image layout, compatibility and host benchmark](docs/image-storage.md).
- In an interactive `pis` session, Pi can call the built-in `request_apt_packages` tool for missing apt packages. The sandbox can only propose: Pi exits, then **the host terminal** displays the exact names and asks you to type a new two-digit confirmation code. Enter rejects the request. Approval updates the project configuration atomically, builds the new image and restarts Pi with the latest saved session (`--continue`). After a successful build, Pi receives one English user message listing the approved packages and asking it to continue the previous task. This automatically triggers a new model turn and uses model tokens. The original prompt is not replayed; normal later starts do not repeat the installation message. Extra one-off Pi CLI options are not replayed either. The tool is unavailable in noninteractive/print modes, `--no-session`, `--no-extensions`, and `--exec`/`--bash`. Package suggestions cannot add arbitrary shell instructions or npm packages. The host request protocol is typed; it rejects unknown actions rather than executing arbitrary commands. The separate `request_host_git` tool can request a host-side push with an independent confirmation showing the remote URL, branch and exact commit. See [host actions and Git authentication requirements](docs/host-actions.md#host-git-commands-push-implemented).
- Advanced customization supports single-line `RUN` instructions only, without trailing continuations or build mounts. These are trusted executable code.
- Changes to image settings or extension install sources trigger a build on the next launch; mounts, credentials, hints, and formatting do not.
- Tools installed into the disposable root filesystem disappear with the container. Manual Pi packages installed into the persistent sandbox home remain in project state.
- Credential configuration selects a provider, never key values or environment-key sources. New projects default to the `openai-codex` host OAuth proxy; run `pis --login-codex` before launching. Proxy mode never falls back to exposing credentials. Direct host credential forwarding is disabled: `credentials.env` must be `[]`, even without a proxy. For OpenAI API-key access, run `pis --login openai` and use `credentials.proxy: { "provider": "openai" }`. Old `keyEnv` fields must be explicitly removed; environment API keys are no longer read. Matching legacy `profile` fields are optional compatibility aliases. Legacy direct configurations must be updated explicitly; see [migration instructions](docs/proxy.md#enable-it).
- OpenAI API-key mode supports Responses, Chat Completions, and model listing; Berget, Mistral, custom and local Ollama profiles support Chat Completions only; Codex mode supports its separate ChatGPT Responses endpoint with host OAuth refresh. API providers use only their matching saved login profile; missing profiles fail closed without environment fallback. All modes have per-run request/concurrency limits; POST model allowlists are optional except that Ollama always restricts to its configured host-profile models. See [proxy behavior and limitations](docs/proxy.md).

```sh
pis --check                    # Validate configuration and active paths
pis --show                     # Effective settings; no credential values
pis --build                    # Ensure the declared baseline image exists
pis --rebuild                  # Rebuild/select that baseline without cached build steps
pis --rebuild-defaults         # Explicitly add missing default Pi extensions, then rebuild
```

The Node base image is digest-pinned and Pi is pinned to 1.10.0. apt repositories and npm transitive dependencies are not fully locked, so uncached builds are not guaranteed to be bit-for-bit reproducible. The source baseline changes in `src/image-plan.js`; an opt-in managed updater can additionally stage tested Pi patch/npm plugin releases without source edits. Running sessions are never updated in place. Pi 1.5 and later change the Codex model catalogue (pi.dev serves newer models, such as gpt-6.3-astra, only to newer Pi releases): if a previously saved model is missing, choose a supported model using `/model` and explicitly adjust any allowlist. `pis --updates latest` lets a project follow new Pi releases automatically, each at least 7 days old, tested in a separate image and activated at a later start. See [managed updates and verification limits](docs/updates.md) and the [remaining design](docs/updates-plan.md).

### Automatic Pi/npm image updates (opt-in)

```sh
pis --updates all       # Enable once: Pi patches + compatible image npm updates, including pins
pis --updates on        # Or preserve exact plugin pins (keeps an existing prior 'all' choice)
pis --updates status
pis --updates check     # Optional immediate preparation/build, using only fake model services
pis --updates off       # Freeze the active release; no further checks/activation
pis --updates rollback  # Previous retained image, updates disabled; NOT a state restore
```

Checks run in a detached credential-free worker, at most daily after enable/start/exit. Exact candidates are built separately, SHA-512 checked and probed in a read-only, network-disabled container. They activate only on a later launch after a bounded private Pi-state backup. No task is interrupted/replayed and the update notice does not trigger a model turn. Default policy is off; `extensions: []` and declared sources remain unchanged. `PIS_AUTO_UPDATE=0` suppresses scheduling/activation. `--rebuild` selects the declared baseline for that invocation, not a reset of the active managed pointer.

Initial scope: Pi's pinned minor line (1.5.x), compatible stable npm plugin lines released at least 7 days ago, no Git/watchdog, Claude or state-installed plugin updates. Backups cover persisted `.pi`, not project files or the whole home; image rollback does not revert migrated state. Real Pi 1.5/Web Access fake-service probes passed, but the complete new Podman build path still needs host verification. [Policy, rollback, backup and test details](docs/updates.md).

## User-approved host Git

In an interactive `pis` session, the agent can use `request_host_git` with one Git argument array. Initially only `push REMOTE FULL_COMMIT:refs/heads/BRANCH` is supported. Pi stops, then the host shows the destination and exact commit for your two-digit confirmation. After success Pi restarts and receives an English message so it can continue working. Declining does not push or restart.

The push runs on the **host**, from a verified temporary bare repository, not from the shared working tree. Repository hooks, Git aliases/configuration, URL rewrites and credential helpers cannot execute on the host through this feature. SSH uses your host agent/default keys and known-hosts file, but not `~/.ssh/config`; HTTPS can ask for credentials in the host terminal. This first version supports ordinary SHA-1 repos with `.git` directories and SSH/HTTPS on standard ports. See [the limitations and security design](docs/host-actions.md#host-git-commands-push-implemented).

## Image cleanup

Automatic cleanup is enabled by default for normal pis launches after a successful image build. A detached host process works in the background, skips locked projects and retries after the built session exits. A fully successful pass runs at most once per day; incomplete passes can be retried sooner. Disable automatic scheduling with `PIS_AUTO_PRUNE=0 pis`.

```sh
pis --prune --dry-run   # List eligible old pis image tags; delete nothing
pis --prune             # Remove eligible old pis images
```

Cleanup only considers fingerprint-tagged `localhost/pis-<id>` images for registered projects in the current `PIS_HOME`. It retains the configured image and the most recent other image (or two existing versions if the configured image is not built), images younger than 24 hours, images referenced by containers, and images shared with another repository/project. Managed active/candidate/previous image leases are also protected; invalid leases skip that project. Update staging tags and private Pi snapshots are not swept. Builds, sessions and cleanup use the same project locks; configuration changes are also locked during cleanup. Busy projects are reported as skipped. Deletion never uses force or recursive parent pruning.

This deliberately does **not** remove arbitrary Podman images, untagged build-cache layers, Buildah workspaces, volumes, project files, sandbox homes or credentials. Podman run containers already use `--rm`. You may still need occasional separate cleanup of abandoned build workspaces and dangling layers when no builds are running. The automatic worker records its last result in `$PIS_HOME/prune-report.json` (default `~/.local/share/pis/prune-report.json`); removal failures leave images in place and do not prevent Pi from starting.

## Extensions

Specify Pi install sources in `pis --edit`—not local installation paths:

```json
{
  "extensions": [
    "npm:pi-web-access@0.40.0"
  ]
}
```

`pi-web-access@0.40.0`, `pi-subagents@0.88.1` and `pi-codex-tools@0.4.5` are the default packages when the field is missing. `pi-codex-tools` gives OpenAI/Codex models (GPT-5+) Codex's own `apply_patch` diff format instead of Pi's `edit`/`write` (other models are unchanged); existing projects get it automatically at the main agent's next start (pis prints a line and saves it in `extensions`). Defaults added later work the same way: each is added **once**; remove it from `extensions` to turn it off and it stays off. `"extensionDefaults": false` stops all such additions, and an explicit `"extensions": []` stays empty. Every container gets `PI_TELEMETRY=0`, which turns off extensions' install reports (pi-codex-tools would otherwise send its name, version, OS and Node version once per version). The former usage-bar package is no longer installed by default; the host-side GNOME extension in `gnome-codex-usage/` provides quota display instead. The image build runs `pi install` for each source with npm lifecycle scripts disabled. Packages live in the image and load automatically, including when you type `pi` inside `pis --bash`. No repeated `-e` flags or startup downloads are needed for these image packages.

```sh
pis --extensions-list          # Configured image install sources
pis --build                    # Build after changing sources (or just start pis)
pis -- list                    # Image sources plus manually installed Pi packages
pis -- --no-extensions         # Diagnostic run without image/discovered extensions
```

Use `"extensions": []` to disable all image defaults. Existing arrays are preserved during ordinary loading/builds, so removed packages are not silently re-added. Missing fields in older project files are completed on their next selected-project load.

To explicitly adopt missing current default extensions in an existing Pi project and force a fresh build, run **on the host**:

```sh
pis --rebuild-defaults
# Or select another registered project:
pis --project PROJECT_ID_OR_NAME --rebuild-defaults
```

This opts in even from an empty extension list. It adds missing package names, preserves existing custom sources/order/version pins and all other configuration, then builds the declared baseline with `--no-cache`. It does not start Pi or send a model request, update an existing pin, reset credentials/mounts/apt packages, or replace a running container. A busy project is refused; additions stay saved if the subsequent build fails so you can retry. Builds may download packages and consume disk; no image/cache purge is performed.

Supported install sources are `npm:<name>`, scoped npm packages, and optional exact versions or dist-tags. Default versions are pinned; unversioned/tagged sources require `pis --rebuild` or opt-in [managed updates](docs/updates.md) to fetch updates. Git sources and local source copying are not implemented. Local development through explicit `pis -- -e ./tools/my-extension.ts` remains supported.

Codex quota reads are routed through the credential proxy and return only validated usage windows and optional boolean availability flags. Web Access receives proxy-compatible defaults in sandbox `web-search.json`; existing explicit preferences are preserved. Neither package receives the real host token. See [extension setup and compatibility](docs/extensions-plan.md) for details and limitations.

Manual `pis -- install npm:...` still installs into writable project Pi state rather than the image. Avoid installing the same package both ways; remove its manual declaration when switching it to image configuration.

## Storage

Default: `~/.local/share/pis/`. Override with `$PIS_HOME`, or `$XDG_DATA_HOME/pis` when `PIS_HOME` is unset. Overrides must be absolute.

```text
~/.local/share/pis/
  index.json                    # Rebuildable cache; configs are authoritative
  auth/openai-codex.json         # Private host OAuth credentials; NEVER mounted
  auth/openai-api-key.json       # Optional private API-key profile; NEVER mounted
  auth/berget-api-key.json       # Optional private API-key profile; NEVER mounted
  auth/custom-api-key.json       # Optional private endpoint/model/key profile; NEVER mounted
  auth/ollama-local.json         # Optional private keyless local URL/model setup; NEVER mounted
  projects/k7m2q/
    project.json
    project.schema.json         # Generated editor descriptions/completions
    Containerfile               # Generated; do not edit
    build/                      # Generated Containerfile, manifest and bootstraps only
    state/                      # Persistent sandbox home and Pi state
    updates.json                # Private managed-release receipts, when enabled
    update-backup/              # Latest private pre-activation .pi snapshot; never mounted
```

Host Pi state at `~/.pi/agent` is not mounted. Conversations are stored in the project's sandbox state, with a shared session directory across invocation subdirectories. Pi still uses the invocation working directory for its own context/resource discovery.

Only one ordinary build/running container per registered project is allowed at a time. Opted-in update maintenance uses a separate private context/lock and may build/probe concurrently without touching the running session. Separate projects can run concurrently. Registry updates are also locked; conflicting edits are rejected rather than silently overwriting changes.

If a process is forcibly killed or the machine crashes, recover on the **host** with `pis --unlock --dry-run`, then `pis --unlock`. It checks the global `registry.lock`, any existing host-only `prune.lock` and the host-only Codex auth lock, and the selected/current project's `project.lock` and existing `updates.lock` without acquiring the stale registry lock. Only proven-dead owners are recovered; live/unknown owners, unsafe files and project locks with any remaining container are kept. Registry/prune-mutex/Codex-auth recovery needs no Podman and can succeed while an unrelated project is active. There is no force option and no container is killed/deleted. Recovery requires `/usr/bin/flock` (util-linux); its kernel guard releases automatically on process death. Normal launches never steal locks. New locks record boot/process-start identity and cleanup never removes another process's replacement lock.

`pis --forget ID_OR_NAME` deletes a project **permanently**: its registration, configuration and all sandbox state (Pi/Claude sessions, history, update backups) under `$PIS_HOME/projects/<id>/`. It needs an interactive host terminal and an explicit ID/name (never inferred from the current directory), shows what will be removed, and requires typing the project ID. It refuses while the project has any container, an update-maintenance lock or unverifiable Podman, and holds the project and registry locks throughout. The project source folder, extra mounts, shared host credentials/logins and other projects are never touched. Afterwards it non-forcibly untags `localhost/pis-<id>:*` images (tags in use or shared with another tag only lose this name); if Podman is unavailable, remove them manually. Client profiles/registrations of the web connector for that project are not removed. Cannot be undone. Old generated image tags of other projects can still accumulate when image configuration changes; `--prune` handles eligible ones.

## Security boundary

- Project and extra mounts preserve their absolute host paths, supporting file links.
- The project is read-write; explicitly shared directories default to read-only.
- Containers run with the invoking user's UID/GID, dropped capabilities, `no-new-privileges`, default seccomp, and a container init process.
- Host home, host Pi configuration, SSH agents, and container sockets are not automatically shared.
- Wrapper configuration is outside repositories; repositories cannot silently add wrapper mounts.
- On SELinux hosts, project/extra mounts use shared labels (`:z`) and state uses a private label (`:Z`). Relabeling changes host filesystem labels and may affect other applications.

**A writable mount permits the selected agent to change or delete those host files.** Secrets already in mounted directories, including `.env` files, remain accessible. Symlinks do not grant access to unmounted external targets. Resource limits are not configured yet.

**Proxy mode keeps host-provided API keys or Codex OAuth tokens outside the sandbox**, using a private Unix socket and a per-run dummy capability. Custom API profile destinations are host-selected HTTPS URLs, resolved to pinned public IPs, and limited to the profile's allowed route. No host TCP port is opened. Pi's selected provider auth/model entries are replaced with read-only per-run overlays; originals are unchanged. Previously stored credentials or secrets in mounted files remain visible; disabling host credential forwarding does not remove those secrets. The proxy does not retroactively scrub old state.

**Claude Code mode** keeps its subscription token on the host like the Pi proxy: the container gets only a placeholder and a private socket to a Claude-only proxy (Messages API routes only). Processes inside can use the socket while it runs but cannot read the token. Pi and Claude use separate sandbox homes. See [the Claude credential flow](docs/claude-code.md#credential-flow).

Hiding keys does not prevent API spending: sandboxed commands and extensions can use the capability within its host-enforced route/model/request limits. Outbound networking remains enabled; this is not a host/LAN access filter or exfiltration defense. Containers share the host kernel, not a VM-level boundary. Custom build instructions are trusted code; runtime keys and source are not supplied to builds. See [the proxy security notes](docs/proxy.md#security-boundaries-and-limitations).

## Web interface (moved to legacy)

The local web controller (`pis --server`, `--connect`, `--forward`), the dummy agent and the RPC adapter were moved to [legacy/](legacy/README.md). They are frozen: not maintained and not part of `npm run check`.

## Development and tests

```sh
npm run check                  # Syntax checks + fast tests; no model calls
npm run test:integration       # Builds and runs real rootless Podman containers
npm run test:storage           # Separate opt-in host legacy/new storage benchmark; >=10 GiB free
# Optional: real installed candidate CLI, only local fake model services:
PIS_PI_PACKAGE=/path/to/node_modules/@earendil-works/pi-coding-agent npm run test:pi-compat
```

Integration tests require the runtime prerequisites plus `script` from util-linux. They use fake credentials and a local fake OpenAI upstream, make no paid/external model API requests, remove temporary containers/project data/image tags, and may leave reusable Podman build caches/base images.

Real-container coverage includes package/custom instruction builds, absolute working directories, UID/GID ownership, extra mount permissions, credential selection, persistent state, Pi startup, pipes, exit codes, PTY Bash, project exclusivity, bounded shutdown, the Unix socket proxy, Pi API-key/Codex streaming against fake upstreams, host OAuth refresh, and TypeScript extensions seeing only dummy credentials. Berget/custom/Ollama profiles have fast fake-upstream route/streaming coverage but no real-container tool-round-trip coverage yet. Ollama also has an opt-in installed-Pi fake-fetch tool-call/encoding probe, not actual model/hardware certification. The Codex integration runs without container networking.

## Further documentation

- [Development map, verification boundaries and remaining work](docs/development.md)
- [Frozen web interface, dummy agent and RPC adapter](legacy/README.md)
- [User-approved apt and host Git operations](docs/host-actions.md)
- [Agent message network between projects (experimental)](docs/network.md)
- [Host Git identity defaults](docs/git-identity.md)
- [Agent slots: several agents in one folder](docs/slots.md)
- [Shared toolchain folder /pis/tools](docs/shared-tools.md)
- [Known issues and resolved CNI warning](docs/known-issues.md)
- [GNOME Codex quota indicator](gnome-codex-usage/README.md)
- [API proxy: API-key profiles, local Ollama, OAuth, and security](docs/proxy.md)
- [Berget/API-key implementation notes](docs/berget-plan.md)
- [Codex subscription sign-in and proxy](docs/codex.md)
- [Wait for Codex quota, then resume a saved task](docs/codex-wait.md)
- [Claude Code mode: setup and weaker credential boundary](docs/claude-code.md)
- [Image extension setup and remaining plans](docs/extensions-plan.md)
- [Cache-friendly shared image layers, compatibility and storage benchmark](docs/image-storage.md)
- [Managed Pi/npm updates, rollback and verification limits](docs/updates.md)
- [Pi 1.5 upgrade, watchdog compatibility and remaining update design](docs/updates-plan.md)
- [Design and configuration](docs/design.md)
- [Implementation roadmap and acceptance tests](docs/roadmap.md)

## References

- [Pi containerization guide](https://pi.dev/docs/latest/containerization)
- [Pi security guide](https://pi.dev/docs/latest/security)
- [Podman run reference](https://docs.podman.io/en/latest/markdown/podman-run.1.html)
