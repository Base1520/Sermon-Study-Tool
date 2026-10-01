#!/bin/sh
# Offline allow-listed export. Never uploads or reads environment/credential files.
set -eu
cd "$(dirname "$0")/.."
node scripts/stage-server-deploy.cjs "$@"
