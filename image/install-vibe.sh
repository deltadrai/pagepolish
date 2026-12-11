#!/bin/sh
# Install Mistral Vibe from the hash-locked requirements into <prefix>:
#   <prefix>/lib   the packages (pip --target)
#   <prefix>/bin   vibe, vibe-app-server and vibe-acp (what pagepolish
#                  starts), side by side. The vibe launcher starts
#                  vibe-app-server from the directory of its own (resolved)
#                  argv[0], so both must be real scripts there.
# Usage: install-vibe.sh <requirements.txt> <prefix> [python]
set -eu
req=$1 prefix=$2 python=${3:-python3}
python=$(command -v "$python")
"$python" -m pip install --no-deps --require-hashes --no-cache-dir --break-system-packages \
  --target "$prefix/lib" -r "$req"
"$python" -m compileall -q "$prefix/lib"
mkdir -p "$prefix/bin"
script() {  # script <name> <module>
  cat > "$prefix/bin/$1" <<PY
#!$python
import sys
sys.path.insert(0, "$prefix/lib")
from $2 import main
sys.exit(main())
PY
  chmod 755 "$prefix/bin/$1"
}
script vibe vibe.cli.launcher
script vibe-app-server vibe.app_server.stdio
script vibe-acp vibe.acp.entrypoint
"$prefix/bin/vibe" --version
