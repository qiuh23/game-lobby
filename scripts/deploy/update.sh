#!/bin/bash
set -euo pipefail
[[ $EUID -eq 0 && $# == 2 ]] || { echo 'Usage: sudo update.sh COMMIT BUNDLE' >&2; exit 1; }
export PATH=/opt/node/bin:/usr/sbin:/usr/bin:/sbin:/bin
SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$SCRIPT_DIR/target-paths.sh"
if [[ ${DEPLOY_LOCK_HELD:-false} != true ]]; then
    exec env DEPLOY_LOCK_HELD=true flock --wait 60 "$DEPLOY_LOCK" /bin/bash "$0" "$@"
fi
COMMIT=$1
[[ $COMMIT =~ ^[a-f0-9]{40}$ && $COMMIT != 0000000000000000000000000000000000000000 ]] || {
    echo 'A full nonzero checked commit SHA is required.' >&2; exit 1;
}
BUNDLE=$(realpath -e -- "$2")
[[ -f $BUNDLE && -f $BUNDLE.sha256 && ! -L $BUNDLE.sha256 ]] || { echo 'Bundle and digest sidecar are required.' >&2; exit 1; }
read -r EXPECTED NAME EXTRA < "$BUNDLE.sha256"
[[ $EXPECTED =~ ^[a-f0-9]{64}$ && ( $NAME == "${BUNDLE##*/}" || $NAME == "*${BUNDLE##*/}" ) && -z $EXTRA ]]
ACTUAL=$(sha256sum < "$BUNDLE")
[[ ${ACTUAL%% *} == "$EXPECTED" ]] || { echo 'Bundle SHA-256 mismatch.' >&2; exit 1; }

RUN_ID=${DEPLOY_BUILD_ID:-}
PR_NUMBER=${DEPLOY_PR_NUMBER:-0}
RELEASE_NAME=$(node --input-type=module - "$SCRIPT_DIR/ci-install.mjs" "$COMMIT" "$RUN_ID" <<'NODE'
import { pathToFileURL } from 'node:url';
const { releaseName } = await import(pathToFileURL(process.argv[2]).href);
console.log(releaseName(process.argv[3], process.argv[4]));
NODE
)
BASE=$DEPLOY_BASE
RELEASE="$BASE/releases/$RELEASE_NAME"
[[ $(realpath -e -- "$BASE/releases") == "$BASE/releases" ]]
PREVIOUS=
if [[ -e $BASE/current || -L $BASE/current ]]; then
    PREVIOUS=$(readlink -f -- "$BASE/current")
    ready_release "$PREVIOUS" || { echo 'Current pointer is outside the ready release tree.' >&2; exit 1; }
fi
PRIOR_FALLBACK=
if [[ -e $BASE/previous || -L $BASE/previous ]]; then
    PRIOR_FALLBACK=$(readlink -f -- "$BASE/previous")
    ready_release "$PRIOR_FALLBACK" || { echo 'Invalid previous release pointer.' >&2; exit 1; }
fi

if [[ ! -e $RELEASE && ! -L $RELEASE ]]; then
    STAGING=$(mktemp -d "$BASE/releases/.install-XXXXXXXX")
    trap 'rm -rf -- "$STAGING"' EXIT
    python3 "$SCRIPT_DIR/extract-release.py" "$BUNDLE" "$STAGING"
    verify_release_files "$STAGING" "$DEPLOY_TARGET" "$COMMIT" "$RUN_ID" "$PR_NUMBER"
    touch "$STAGING/.ready"
    chown -R "root:$DEPLOY_GROUP" "$STAGING"
    chmod -R u=rwX,g=rX,o= "$STAGING"
    mv -T -- "$STAGING" "$RELEASE"
fi
ready_release "$RELEASE"
verify_release_files "$RELEASE" "$DEPLOY_TARGET" "$COMMIT" "$RUN_ID" "$PR_NUMBER"
# Save the rollback pointer first so an interrupted switch remains recoverable.
if [[ -n $PREVIOUS && $PREVIOUS != "$RELEASE" ]]; then point_release previous "$PREVIOUS"; fi
point_release current "$RELEASE"
if ! verify_local_http "$COMMIT"; then
    echo 'Local HTTP verification failed. Restoring the prior release.' >&2
    if [[ -z $PREVIOUS ]]; then
        rm -- "$BASE/current"
    elif [[ $PREVIOUS != "$RELEASE" ]]; then
        point_release current "$PREVIOUS"
        if [[ -n $PRIOR_FALLBACK ]]; then
            point_release previous "$PRIOR_FALLBACK"
        else
            rm -- "$BASE/previous"
        fi
    elif [[ -n $PRIOR_FALLBACK && $PRIOR_FALLBACK != "$RELEASE" ]]; then
        point_release current "$PRIOR_FALLBACK"
    fi
    exit 1
fi

if ! node --input-type=module - "$SCRIPT_DIR/ci-install.mjs" "$BASE" <<'NODE'
import { pathToFileURL } from 'node:url';
const { pruneReleases } = await import(pathToFileURL(process.argv[2]).href);
await pruneReleases(process.argv[3]);
NODE
then
    echo 'Release is active. Old release pruning failed.' >&2
fi
echo "Active $DEPLOY_TARGET commit $COMMIT"
