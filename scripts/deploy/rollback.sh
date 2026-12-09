#!/bin/bash
set -euo pipefail
[[ $EUID -eq 0 && ( $# == 0 || ( $# == 1 && $1 == --ci-first-release ) ) ]] || {
    echo 'Usage: sudo rollback.sh' >&2; exit 1;
}
export PATH=/opt/node/bin:/usr/sbin:/usr/bin:/sbin:/bin
SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$SCRIPT_DIR/target-paths.sh"
if [[ ${DEPLOY_LOCK_HELD:-false} != true ]]; then
    exec env DEPLOY_LOCK_HELD=true flock --wait 60 "$DEPLOY_LOCK" /bin/bash "$0" "$@"
fi
BASE=$DEPLOY_BASE
CURRENT=$(readlink -f -- "$BASE/current")
ready_release "$CURRENT"
if [[ ! -e $BASE/previous && ! -L $BASE/previous && ${1:-} == --ci-first-release ]]; then
    rm -- "$BASE/current"
    echo 'Removed the first failed activation pointer.'
    exit 0
fi
TARGET=$(readlink -f -- "$BASE/previous")
ready_release "$TARGET" || { echo 'No validated previous release.' >&2; exit 1; }
[[ $CURRENT != "$TARGET" ]] || { echo 'Current and previous pointers are identical.' >&2; exit 1; }
COMMIT=${TARGET##*/}
COMMIT=${COMMIT%%-*}
verify_release_files "$TARGET" "$DEPLOY_TARGET" "$COMMIT"
point_release current "$TARGET"
if ! verify_local_http "$COMMIT"; then
    point_release current "$CURRENT"
    echo 'The previous release failed verification. Restored the active release.' >&2
    exit 1
fi
# Keep the known-good target as the rollback pointer until the next install.
# A failed release must not become the fallback for another rollback request.
echo "Restored $DEPLOY_TARGET commit $COMMIT"
