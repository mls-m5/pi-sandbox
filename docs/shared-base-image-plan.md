# Shared environments: one image for many projects

Status: **design agreed with the user; step 1 implemented** (see [environments.md](environments.md) for what exists now). Everything else here is still a plan. Implement in small verified steps (see the end) and keep this document as the contract.

## Goal and why

Several projects with near-identical image configurations each get their own image, and old versions plus build-cache layers accumulate until the disk fills (host snapshot: 424 images, ~39 GB, root filesystem 100% full). Running containers are cheap (a thin writable layer over the image, removed with `--rm`); the cost is **divergent images, retained old versions, dangling build layers and large toolchains baked into layers**.

Direction: **one image per environment, still one container per agent.** Agents never share a running container: each keeps its own sandbox home, sessions, proxy capability, project lock and mounts. Sharing a container would break the locks and isolation for a negligible saving.

## Environments

A host-level, named environment holds what is today the project `image` section plus shared folders:

```text
$PIS_HOME/environments/<name>/
  environment.json   packages, extensions, extraInstructions, shared folders, owners
  history.jsonl      who added what and when (approved changes only)
  shared/<folder>/   shared tool folders (see below)
image tags: localhost/pis-env-<name>:<fingerprint>
```

- A project opts in with `"environment": "<name>"` and then has **no own `image` section** (rejected by validation). No per-project exceptions in the first version; a project needing something else uses another environment or stays on its own image.
- Projects without the field keep today's per-project image unchanged. Migration is explicit only, never automatic.
- **Pi and Claude share the image**: an environment always contains both Pi and official Claude Code (a few hundred MB once, instead of separate Pi/Claude images). Agent state, credentials and proxies remain separate per project and agent as today.
- Suggested commands (names not final): `pis --env-new NAME [--from PROJECT]`, `pis --env-edit NAME`, `pis --env-list` (environments, owners, followers, image versions, disk use), `pis --env-use NAME` / `--env-leave` for the current project.

A typical machine has a few broad environments (e.g. one `cpp` per computer) rather than one per project.

## Owners and followers

`environment.json` lists **owners** (project IDs). Several unrelated projects can be owners of the same environment.

- **Owners** get `request_apt_packages` as today. An approved change updates the shared environment for **all** its projects. The host approval dialog must say so explicitly: environment name and the number/names of affected projects. Changes stay additive and typed (package names only); the approval still happens on the host after the requesting container stopped, with a fresh two-digit code. `history.jsonl` records the approved packages and requesting project, so the user can later review and remove packages with `pis --env-edit`.
- **Followers** do not get the apt tool. If they need something they send an ordinary message to an owner through the existing [message network](network.md) (untrusted data, no approval authority). An owner may then make the request itself.
- **Implemented:** `"messages": "owners"` in the environment restricts followers to messaging the owners only (both directions, host-enforced; see [environments.md](environments.md)).
- Owner edits use the existing registry lock/stale-config check, now on the environment file. Two owners requesting concurrently: the second save fails on the stale check rather than overwriting; the user retries.
- Trade-off accepted by the user: a broad shared package set grows over time and one owner's addition affects everybody. Mitigated by history, explicit editing and the "affects N projects" approval text, not by per-project exceptions.

## Package needs: marking packages as no longer needed

Every package added to an environment records **which projects need it** (claims) in `environment.json`, so packages nobody uses can be removed for everybody.

- An approved install request automatically records the requesting project as a claimant.
- Three image-owned tools for **all** agents in the environment (owners and followers), bookkeeping only, no host approval because nothing is installed or removed:
  - `list_environment_packages()`: environment packages with their claimants and which have none.
  - `mark_packages_needed(packages)`: this project relies on these existing packages (e.g. one an owner installed for someone else).
  - `mark_packages_unneeded(packages)`: this project no longer needs them; removes only its own claim.
  Only names already in the environment list are accepted (same validation as apt requests); the host fixes the sender's project, an agent cannot change other projects' claims. Bounded (max 10 names per call, rate limited).
- Tool instructions (also in the `request_apt_packages` description): claim packages you depend on, and when a task no longer needs a package, mark it unneeded instead of leaving it. Do not mark packages unneeded on behalf of others.
- **Removal is never automatic.** A package with zero claims is only a *candidate*: `pis --env-list` and the host approval/edit flow show unclaimed packages, and the user removes them with `pis --env-edit` or an explicit host prompt (fresh confirmation, "affects N projects"). Agents may forget to claim, so an unclaimed package can still be in use; the user decides. The next build rebuilds without it, and running agents get the usual new-version notice.
- Packages present when an environment is created or migrated have **unknown** claimants (shown as such, not as unneeded) until a project claims them or the user decides.
- Base image tools (bash, git, ripgrep, CA certificates, Pi, Claude) are not tracked or removable this way. Shared tool folders are not tracked in the first version.

## Shared tool folders

For large toolchains (emscripten, SDKs) that should not be image layers:

- Declared in the environment, e.g. `"shared": [{ "name": "tools", "path": "/pis/tools" }]`, backed by the pis-managed host directory `$PIS_HOME/environments/<name>/shared/tools` (a bind mount; plain host directories are easier to inspect and clean than anonymous Podman volumes). SELinux: shared `,z` label.
- **Owners mount it read-write, followers read-only.** Owners download/install into it from inside their sandbox; no image rebuild needed and every agent sees it at once.
- The image sources `/pis/tools/*/env.sh` from bash startup (login and interactive shells, and the agent's tool shells), so a toolchain sets its own `PATH`/variables (e.g. `EMSDK`) by shipping an `env.sh`. Only files on these declared mounts are shared; homes, dotfiles, sessions and histories stay per agent.
- Not a credential channel: never mount host home, auth, SSH or Podman sockets this way, and validate paths like existing `mounts` (no overlap with pis storage, reserved container paths or project roots). Concurrent writes by several owners are the owners' responsibility (one subfolder per tool recommended); pis does not lock tool installs.

## Restart to pick up a new version

- New tool `restart_sandbox` (Pi extension and Claude MCP, image-owned). It needs no approval because it grants nothing: the host stops this agent's container, verifies it is gone and starts it again with `--continue` on the **current** environment image, reusing the existing apt/Git restart and Claude wake paths. One short fixed continuation notice; no prompt replay. Bounded (e.g. at most once per few minutes) so a model cannot loop.
- When an environment image changes, running followers keep their old image and receive one short host notice ("environment cpp has a new version; call restart_sandbox when convenient"). Never auto-restart a working agent.
- The owner whose request was approved restarts automatically as today.

## More aggressive cleanup

Today `--prune` keeps the configured image plus one older version per project, only touches images older than a day and removes tags with `rmi --no-prune`. That leaves their **untagged parent build layers** behind, and nothing in pis removes them. That is probably a significant part of the disk growth. Planned:

1. **Label pis builds**: `LABEL pis.owned=1` (and `pis.environment=<name>`) directly after `FROM`, so every intermediate `--layers` image carries the label. This changes fingerprints once (one rebuild per project/environment).
2. **Per environment keep only** the current image, images used by any container (running or stopped), and no previous versions by default (the user decided old versions can simply be rebuilt when needed; an explicit `keepPrevious: 1` may be offered). Drop the 24-hour minimum for images superseded by a successful newer build.
3. **Remove dangling pis-owned layers**: after removing tags, run a filtered dangling-image prune limited to `label=pis.owned=1`, never a global `podman image prune`/`system prune`, never foreign images, volumes, Buildah workspaces in use or the base Node image while a pis image still uses it.
4. **Retire per-project images** of projects that moved to an environment (their old `localhost/pis-<id>:*` tags become eligible once unused).
5. `pis --prune --dry-run` lists tags/layers and an estimate of what would be removed; `pis --env-list` shows per-environment usage. Measure real allocated bytes on the host before/after (virtual image sizes are not physical savings).

Still forbidden: `podman system reset`, deleting graph storage, sweeping unlabeled layers or other users' images, deleting state/toolchain folders.

## Preserved boundaries

Host approval for apt (now environment-scoped), exact-commit Git push, separate credentials/proxies, Claude token only in the host proxy, project locks and per-agent state, no host home/agent/engine sockets. Managed updates (`pis --updates`) must become environment-aware before environments are released; until then, environments use declared baselines only.

## Implementation steps

1. **Done:** environment storage/validation, `--env-new/--env-edit/--env-list/--env-use`, launch with the environment image (Pi+Claude), followers without the apt tool. Tests with fake Podman.
2. Owner approval scoped to the environment, history file, approval text with affected projects, follower notices, package claims and the needed/unneeded/list tools with host-approved removal of unclaimed packages.
3. **Done:** shared tool folders with owner rw/follower ro and `env.sh` sourcing ([shared-tools.md](shared-tools.md)); fixed path `/pis/tools`, also per project for projects without an environment.
4. `restart_sandbox` for Pi and Claude.
5. Labelled builds and the stricter environment-aware prune with dangling pis-layer removal.
6. Host verification: real build, two projects on one image, physical disk measurement before/after, emscripten in a shared folder.

Decided: commands `--env-new/--env-edit/--env-list/--env-use [--owner]/--env-leave`; no previous versions kept by default. Open: how environment changes interact with managed updates (refused for environment projects for now).
