# pis: activate shared toolchains in /pis/tools. Sourced by every bash: BASH_ENV for plain
# non-interactive shells; the FIRST line of /etc/bash.bashrc for interactive shells and for
# non-interactive bash whose stdin is a socket (how Node starts tool shells; bash then skips
# BASH_ENV); /etc/profile.d for login shells. POSIX sh only. Each toolchain may ship
# /pis/tools/<name>/env.sh that exports its variables and appends to PATH (see docs/shared-tools.md).
if [ -z "${PIS_TOOLS_ENV_LOADED:-}" ] && [ -d /pis/tools ]; then
  PIS_TOOLS_ENV_LOADED=1
  export PIS_TOOLS_ENV_LOADED
  for __pis_tool_env in /pis/tools/*/env.sh; do
    [ -r "$__pis_tool_env" ] && . "$__pis_tool_env" >/dev/null 2>&1
  done
  unset __pis_tool_env
fi
