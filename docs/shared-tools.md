# Shared toolchain folder (`/pis/tools`)

Status: **implemented, default on; tested with unit tests and fake Podman only.** No real emsdk install has been run through it yet.

Large toolchains (emsdk, SDKs) are downloaded once into a folder shared by related agents instead of into every agent's home or into the image.

| Project | Host folder | Writes | Reads |
| --- | --- | --- | --- |
| Own image | `$PIS_HOME/projects/<id>/tools` | main agent | its [agent slots](slots.md) |
| Shared environment | `$PIS_HOME/environments/<name>/tools` | owner projects' main agents | followers and all slots |

It is mounted at the fixed path `/pis/tools` (fixed so absolute paths that toolchains record stay valid in every container), with the shared SELinux label. Set `"sharedTools": false` in `pis --edit` to disable it for a project.

## Activation

Every image sources `/opt/pis/tools-env.sh`, which sources each `/pis/tools/<name>/env.sh` once per process tree. Three hooks cover the ways bash starts:

- `BASH_ENV`: plain non-interactive shells and scripts.
- The **first** line of `/etc/bash.bashrc`: interactive shells, and non-interactive bash whose stdin is a socket. Node (Pi/Claude tool shells) starts children with socket stdin, and bash then reads `bash.bashrc` instead of `BASH_ENV`; Debian's file returns early for non-interactive shells, so the line must come first.
- `/etc/profile.d/pis-tools.sh`: login shells.

An `env.sh` should export the tool's variables and **append** to `PATH`, so a toolchain's bundled Node/Python does not shadow the image's. Output and errors of `env.sh` are discarded.

## Agent instructions

Every agent's system prompt gets a short note:

- **Writers**: install toolchains into `/pis/tools/<name>` and write `env.sh`. Add new versions beside old ones rather than deleting a tool others may be using.
- **Readers**: the folder is read-only; ask the main agent (or an environment owner) by message for what is missing.

## Emscripten

Emscripten writes to its cache (`/pis/tools/emsdk/upstream/emscripten/cache`) whenever a build needs a library *variant* or port that is not there yet (for example `-pthread`, exceptions, `-sUSE_SDL=2`), even in a finished installation. Read-only agents cannot, so the writer fills the cache for them:

```sh
cd /pis/tools && git clone https://github.com/emscripten-core/emsdk.git && cd emsdk
./emsdk install latest && ./emsdk activate latest
./upstream/emscripten/embuilder build ALL      # plus ports the project uses, e.g. sdl2
# or: run the project's real web build once with the same flags
```

`/pis/tools/emsdk/env.sh`:

```sh
export EMSDK=/pis/tools/emsdk EM_CONFIG=/pis/tools/emsdk/.emscripten
export PATH="$PATH:/pis/tools/emsdk:/pis/tools/emsdk/upstream/emscripten"
[ -w /pis/tools/emsdk ] || export EM_FROZEN_CACHE=1
```

With `EM_FROZEN_CACHE` a read-only agent gets a clear "cache file is missing" error naming the library instead of `Read-only file system`, and its instructions tell it to message the writer with that name and its emcc flags. Copying the cache into the agent's home and pointing `EM_CACHE` there also works, but costs the whole cache (about 200 MB) per agent and misses later additions; it is the last resort. Unverified here: that the pinned emsdk honours `EM_FROZEN_CACHE` from the environment, and how long `embuilder build ALL` takes.

## Limits

- Not a credential channel and not a lock: concurrent installs by several writers are their responsibility (one folder per tool).
- Trust: readers run code that writers placed there. Sharing is therefore limited to a project's own agents or an environment you set up, never global.
- Changing the image to add the activation hooks rebuilds each image once.
- `pis --forget` deletes a project's tools folder with the project; environment tools folders stay until removed by hand. Prune does not touch them.
- Unverified on a real host: the socket-stdin path through `bash.bashrc` inside the real image, and a real emsdk install/cache.
