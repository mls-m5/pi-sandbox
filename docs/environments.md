# Shared environments (step 1 implemented)

Several projects can use **one image** by joining a named environment. Each agent still runs in its own container with its own sandbox home, sessions, credentials proxy and project lock; only the image recipe is shared. The full design and the remaining steps are in [shared-base-image-plan.md](shared-base-image-plan.md).

## Commands (host)

```sh
pis --env-new cpp --from my-app   # copy my-app's packages/extraInstructions/extensions; my-app joins as owner
pis --env-new cpp                 # or: empty environment with default packages, no owners
pis --env-use cpp                 # current project joins as follower
pis --env-use cpp --owner         # ... or as owner (may request apt packages for everyone)
pis --env-list                    # owners, followers, packages, extensions (JSON)
pis --env-edit cpp                # edit packages, extraInstructions, extensions, owners
pis --env-leave                   # back to the project's own image settings
```

`pis --list` shows the environment as a fifth column. `pis --show` prints the project file plus an `environment` block (name, role, effective image recipe) and the shared image tag. `pis --new --from OLD` copies the environment field (the new project joins as follower).

## How it works

- `$PIS_HOME/environments/<name>/environment.json` (private, edited with the same stale-draft protection as projects) holds `image` (`packages`, `extraInstructions`), `extensions` and `owners` (project IDs). Unknown fields are rejected.
- A project with `"environment": "<name>"` takes image and extensions from the environment. Its own `image`/`extensions` stay saved but unused, so `--env-leave` restores the previous setup. Mounts, credentials, network and other project settings are unchanged and per project.
- The image is tagged `localhost/pis-env-<name>:<fingerprint>` and is identical for every project in the environment, Pi or Claude: environment images always include official Claude Code. Builds use a fresh private context directory per build, so two projects may start at the same time.
- **Owners** get `request_apt_packages`. The host approval shows `Shared environment cpp: affects N projects (…)`; approval adds the packages to the environment file (stale-checked), rebuilds and restarts the requesting agent. Other projects get the packages at their next start; running containers keep their image.
- **Followers** get no package tool (Pi and Claude), but keep `request_host_git` with the same host approval. To get a package they message an owner over the [message network](network.md); the owner decides whether to request it.
- **Owner-only messaging (optional):** set `"messages": "owners"` with `pis --env-edit` (default `"all"`). Followers of that environment can then exchange [network](network.md) messages **only with its owners**, in both directions: they do not see other followers or outsiders in `list_peers`, cannot send to them, and others cannot send to them. Owners keep talking to anyone in the network. A `reply_to` must also be someone the recipient may message. The host enforces this when it stamps the sender, so an agent cannot get around it. Changes apply to running agents at their next send (the files are read on each request) once the host pis processes run this version; messages already queued before the change are still delivered. If the environment file is unreadable, all its members are isolated (fail closed). The projects still need the same `network` name to talk at all.
- Managed updates (`--updates`) are refused for environment projects and `--rebuild-defaults` points to `--env-edit`; per-project update state is ignored while a project is in an environment.

## Not yet implemented

Package claims (`mark_packages_needed/unneeded`), the history log, shared tool folders, `restart_sandbox`, new-version notices to running followers, and environment-aware pruning. Old environment images are not pruned automatically yet (`pis --prune` handles only per-project tags); remove unused `localhost/pis-env-*` tags manually if needed.

## Verification

`test/environments.test.js`: validation, creation from a project, stale saves, role resolution, identical image tags for Pi/Claude projects, CLI parsing, the follower Git-only socket and Claude MCP tool list, the approval text, and a CLI flow with fake Podman (`--env-new --from`, `--env-use`, `--env-list`, `--show`, a launch using the shared tag, `--env-leave`, refused `--updates`/`--rebuild-defaults`). No real Podman build or physical disk measurement has been done.
