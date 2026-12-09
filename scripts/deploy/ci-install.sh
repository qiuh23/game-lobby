#!/bin/bash
set -euo pipefail
[[ $EUID -eq 0 && $# == 1 && $1 =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || {
    echo 'Use the constrained sudo entrypoint with one encoded deployment request.' >&2
    exit 1
}
exec /usr/bin/env -i PATH=/opt/node/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root SUDO_USER="${SUDO_USER:-}" \
    /opt/node/bin/node /usr/local/lib/game-lobby-deploy/ci-install.mjs "$1"
