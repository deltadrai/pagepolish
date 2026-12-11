#!/bin/sh
# Runs as root: lays out the data volume for the server's user (pagepolish)
# and the agent's (pagepolish-agent, primary group pagepolish-work), then
# becomes pagepolish, keeping only the capabilities it needs to start the agent
# as its own user and to stop it: CAP_SETUID, CAP_SETGID, CAP_KILL.
#   entrypoint.sh            the server
#   entrypoint.sh sandbox    test/sandbox.mjs (mounted at /app/test) instead,
#                            in a fresh data directory, never the volume
set -eu

# The sandbox test writes its own secrets where the server keeps them.
if [ "${1:-}" = sandbox ]; then
  PAGEPOLISH_DATA_DIR=$(mktemp -d /tmp/pagepolish-sandbox.XXXXXX)
  chmod 0755 "$PAGEPOLISH_DATA_DIR"
  export PAGEPOLISH_DATA_DIR
fi
data=${PAGEPOLISH_DATA_DIR:-/data}
work=$data/work
home=$work/agent-home

# dir <path> <owner:group> <mode>; the parents of each are not writable by the
# agent, so the path cannot be a link it planted.
dir() {
  mkdir -p -- "$1"
  chown -- "$2" "$1"
  chmod -- "$3" "$1"
}

dir "$data/server" pagepolish:pagepolish 0700
# git's HOME and the server's temp files: its own, not /tmp, which the agent
# can write (git reads $HOME/.config/git/* and libcurl $HOME/.netrc).
dir "$data/server/git-home" pagepolish:pagepolish 0700
dir "$data/server/tmp" pagepolish:pagepolish 0700
export TMPDIR="$data/server/tmp"
dir "$work" pagepolish:pagepolish-work 2750
dir "$work/runs" pagepolish:pagepolish-work 2710
dir "$home" pagepolish:pagepolish-work 2770

# Rounds never survive a restart (the server marks them failed): whatever an
# agent left in the workdirs goes. rm does not follow links.
find "$work/runs" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +

# The Vibe config, fresh at every start: the agent can rewrite its home, so
# anything it put at .vibe or .vibe/config.toml (a link included) is replaced.
vibe=$home/.vibe
if [ -L "$vibe" ] || { [ -e "$vibe" ] && [ ! -d "$vibe" ]; }; then rm -f -- "$vibe"; fi
dir "$vibe" pagepolish:pagepolish-work 2770
rm -rf -- "$vibe/config.toml"
cp -- /app/agents/vibe/config.toml "$vibe/config.toml"
chown -- pagepolish:pagepolish-work "$vibe/config.toml"
chmod -- 0660 "$vibe/config.toml"

case "${1:-}" in
  '') set -- node /app/server.mjs ;;
  sandbox) set -- node /app/test/sandbox.mjs ;;
  *)
    echo "usage: entrypoint.sh [sandbox]" >&2
    exit 2
    ;;
esac

exec setpriv --reuid=pagepolish --regid=pagepolish --init-groups \
  --inh-caps=-all,+setuid,+setgid,+kill \
  --ambient-caps=-all,+setuid,+setgid,+kill \
  --bounding-set=-all,+setuid,+setgid,+kill \
  -- "$@"
