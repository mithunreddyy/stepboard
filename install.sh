#!/bin/sh
# Installs StepBoard's dependencies and builds the board. Run it from the downloaded folder:
#   ./install.sh && npm start
set -eu
cd "$(dirname "$0")"

command -v node >/dev/null 2>&1 || { echo "Node.js isn't installed. Get Node 26 from https://nodejs.org, then run this again." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "npm isn't on your PATH. It comes with Node.js." >&2; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 24 ]; then
  echo "StepBoard needs Node 26 (24 may work). You have $(node -v)." >&2
  exit 1
fi
[ "$major" -ge 26 ] || echo "Warning: StepBoard is tested on Node 26; you have $(node -v)."

npm --prefix server ci
npm --prefix web ci
npm --prefix web run build

echo
echo "Installed. Start it with:  npm start"
echo "Then open http://127.0.0.1:4317 and add an AI key on the Settings page (or run Ollama)."
