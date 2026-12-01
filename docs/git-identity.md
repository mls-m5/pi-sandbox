# Git identity in the sandbox

Commits made inside the sandbox get the host user's global Git `user.name` and `user.email` by default. This is separate from [host Git push approval](host-actions.md).

## How it works

- At every launch (Pi, Claude, `--bash`, `--exec`), the host runs `/usr/bin/git config --global --includes --get user.name` and the same for `user.email`, as argument arrays, never through a shell. Includes are followed so an identity kept in an included file is found; nothing in them is executed.
- The two values (trimmed; empty values, control/bidi characters or more than 256 bytes are dropped) are written to the private host file `$PIS_HOME/projects/<id>/git-identity.gitconfig`. It is mounted read-only at `/pis/git/identity.gitconfig`, and the container gets `GIT_CONFIG_SYSTEM` pointing at it.
- That is Git's **lowest** precedence level. A sandbox `git config --global` (stored in the sandbox home, which persists) or a repository's own `.git/config` always wins. Host changes take effect at the next launch; running containers keep the file they started with.
- The file ends with an include of `/etc/gitconfig`, so system settings deliberately placed in an image (custom instructions) still apply and win over the host defaults.
- If the host has neither value, or Git is missing or slow (3 s timeout), startup continues without the file and the variable.
- Nothing else is copied: no credential helpers, tokens, signing keys/config, hooks, URL rewrites, SSH configuration or the rest of `.gitconfig`.

## Configuration

`"hostGitIdentity": false` in `pis --edit` disables it for a project (the identity file is removed at the next launch). The default is `true`, including for existing projects without the field. `pis --new --from OLD` copies the setting.

## Verification

`test/git-identity.test.js` covers value cleaning, missing values, reading only the two keys from a temporary global config (including an include, ignoring a credential helper), quoting of quotes/backslashes/non-ASCII, real Git precedence (system file < sandbox global < repository), file refresh/removal/permissions and launch arguments. It runs host Git against temporary directories. A real container launch has not been run in the development sandbox.
