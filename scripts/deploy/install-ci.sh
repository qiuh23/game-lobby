#!/bin/bash
# Run on the ECS host from a reviewed, root-controlled checkout.
set -euo pipefail
[[ $EUID -eq 0 && $(uname -s) == Linux ]] || { echo 'Run as root on Linux.' >&2; exit 1; }
export PATH=/opt/node/bin:/usr/sbin:/usr/bin:/sbin:/bin
SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
SOURCE_DIR=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
SWITCH_NGINX=${SWITCH_NGINX:-false}
if [[ $# == 1 && $1 == --switch-nginx ]]; then
    SWITCH_NGINX=true
elif [[ $# != 0 ]]; then
    echo 'Usage: sudo install-ci.sh [--switch-nginx]' >&2; exit 1
fi
APEX_DOMAIN=${APEX_DOMAIN:-magical-athlete-online.cn}
PUBLIC_IP=${PUBLIC_IP:-}
PREVIEW_PORT=${PREVIEW_PORT:-8088}
NODE=/opt/node/bin/node
"$NODE" -e 'if(+process.versions.node.split(".")[0]<24)process.exit(1)'
python3 -c 'import sys; sys.exit(sys.version_info < (3, 12))'
for user in game-lobby-deploy game-lobby-preview-deploy; do
    if ! id -u "$user" >/dev/null 2>&1; then
        useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$user"
    fi
done

LIB=/usr/local/lib/game-lobby-deploy
install -d -o root -g root -m 0755 "$LIB"
install -o root -g root -m 0644 "$SCRIPT_DIR"/{ci-install.mjs,extract-release.py,unpack-ci-artifact.py,target-paths.sh,update.sh,rollback.sh} "$LIB/"
install -o root -g root -m 0644 "$SOURCE_DIR/lobby/routing.mjs" "$LIB/routing.mjs"
install -o root -g root -m 0755 "$SCRIPT_DIR/ci-install.sh" /usr/local/sbin/game-lobby-ci-install
install -d -o root -g root -m 0700 /var/lib/game-lobby-deploy-state /etc/game-lobby-deploy
for base in /var/www/game-lobby /var/www/game-lobby-preview; do
    install -d -o root -g www-data -m 0750 "$base" "$base/releases"
done

SUDOERS=$(mktemp)
trap 'rm -f -- "$SUDOERS"' EXIT
cat > "$SUDOERS" <<'POLICY'
Defaults:game-lobby-deploy env_reset, !setenv
Defaults:game-lobby-preview-deploy env_reset, !setenv
game-lobby-deploy ALL=(root) NOPASSWD: /usr/local/sbin/game-lobby-ci-install *
game-lobby-preview-deploy ALL=(root) NOPASSWD: /usr/local/sbin/game-lobby-ci-install *
POLICY
visudo --check --file "$SUDOERS"
install -o root -g root -m 0440 "$SUDOERS" /etc/sudoers.d/game-lobby-deploy
rm -f -- "$SUDOERS"
trap - EXIT
if [[ $SWITCH_NGINX != true ]]; then
    echo 'Installed the constrained ECS release tooling.'
    exit 0
fi

"$NODE" --input-type=module - "$APEX_DOMAIN" "$PUBLIC_IP" "$PREVIEW_PORT" <<'NODE'
import { isIPv4 } from 'node:net';
const [apex, ip, port] = process.argv.slice(2);
if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(apex) ||
    apex.length > 253 || (ip && !isIPv4(ip)) || !/^[1-9][0-9]{0,4}$/.test(port) ||
    Number(port) > 65535 || ['80', '443'].includes(port)) throw Error('Invalid apex domain, preview IPv4 address or preview port.');
NODE
exec 8>/run/lock/game-lobby-production.deploy.lock
flock --wait 60 8
exec 9>/run/lock/game-lobby-preview.deploy.lock
flock --wait 60 9

DEPLOY_TARGET=production
source "$SCRIPT_DIR/target-paths.sh"
if [[ ! -e $DEPLOY_BASE/current && ! -L $DEPLOY_BASE/current ]]; then
    cd "$SOURCE_DIR"
    if [[ ! -f dist/cn/index.html ]]; then "$NODE" scripts/build.mjs --cn; fi
    COMMIT=$("$NODE" --input-type=module -e 'import {sourceRevision} from "./scripts/build-info.mjs"; console.log(sourceRevision());')
    "$NODE" scripts/build-info.mjs --check "$COMMIT" dist/cn
    RELEASE="$DEPLOY_BASE/releases/$COMMIT"
    if [[ ! -e $RELEASE && ! -L $RELEASE ]]; then
        SEED=$(mktemp -d "$DEPLOY_BASE/releases/.seed-XXXXXXXX")
        trap 'rm -rf -- "$SEED"' EXIT
        mkdir "$SEED/public"
        "$NODE" --input-type=module - "$SEED" "$COMMIT" "$APEX_DOMAIN" <<'NODE'
import { copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PUBLIC_FILES } from './scripts/build.mjs';
import { validateConfig } from './lobby/routing.mjs';
const [seed, commit, apex] = process.argv.slice(2);
if (!lstatSync('dist/cn').isDirectory() || !lstatSync('dist/cn/art').isDirectory()) throw Error('Unsafe CN build.');
mkdirSync(join(seed, 'public/art'));
for (const file of [...PUBLIC_FILES, 'build-info.json', 'config.json']) {
  if (!lstatSync(join('dist/cn', file)).isFile()) throw Error('Seed must contain regular static files.');
  copyFileSync(join('dist/cn', file), join(seed, 'public', file));
}
const path = join(seed, 'public/config.json');
const config = validateConfig(JSON.parse(readFileSync(path, 'utf8')));
if (config.siteEdition !== 'cn') throw Error('Seed requires a CN build.');
config.lobbies.aliyun.url = 'https://' + apex + '/';
writeFileSync(path, JSON.stringify(validateConfig(config), null, 2) + '\n');
writeFileSync(join(seed, 'release.json'), JSON.stringify({ target: 'production', commit }) + '\n');
NODE
        verify_release_files "$SEED" production "$COMMIT"
        touch "$SEED/.ready"
        chown -R root:www-data "$SEED"
        chmod -R u=rwX,g=rX,o= "$SEED"
        mv -T -- "$SEED" "$RELEASE"
        trap - EXIT
    fi
    ready_release "$RELEASE"
    verify_release_files "$RELEASE" production "$COMMIT"
    point_release current "$RELEASE"
fi
ACTIVE=$(readlink -f -- "$DEPLOY_BASE/current")
ready_release "$ACTIVE"
ACTIVE_COMMIT=${ACTIVE##*/}
ACTIVE_COMMIT=${ACTIVE_COMMIT%%-*}
verify_release_files "$ACTIVE" production "$ACTIVE_COMMIT"
"$NODE" --input-type=module -e '
  import {readFileSync} from "node:fs";
  if(JSON.parse(readFileSync(process.argv[1],"utf8")).lobbies.aliyun.url!=="https://"+process.argv[2]+"/")throw Error("Active CN config does not match APEX_DOMAIN.");
' "$ACTIVE/public/config.json" "$APEX_DOMAIN"

AVAILABLE=/etc/nginx/sites-available
ENABLED=/etc/nginx/sites-enabled
install -d -o root -g root -m 0700 /var/backups/game-lobby-nginx
BACKUP=$(mktemp -d /var/backups/game-lobby-nginx/cutover-XXXXXXXX)
mkdir "$BACKUP/available" "$BACKUP/enabled" "$BACKUP/settings"
sites=(game-lobby)
settings=(apex)
if [[ -n $PUBLIC_IP ]]; then
    sites+=(game-lobby-preview)
    settings+=(preview-ip preview-port)
fi
for site in "${sites[@]}"; do
    if [[ -e $AVAILABLE/$site || -L $AVAILABLE/$site ]]; then cp -a -- "$AVAILABLE/$site" "$BACKUP/available/"; fi
    if [[ -L $ENABLED/$site ]]; then
        cp -a -- "$ENABLED/$site" "$BACKUP/enabled/"
    elif [[ -e $ENABLED/$site ]]; then
        echo "Expected $ENABLED/$site to be a symlink." >&2; exit 1
    fi
done
for key in "${settings[@]}"; do
    if [[ -f $DEPLOY_SETTINGS/$key ]]; then cp -a -- "$DEPLOY_SETTINGS/$key" "$BACKUP/settings/"; fi
done
legacy=()
for link in "$ENABLED"/*; do
    [[ -L $link && ${link##*/} != game-lobby && ${link##*/} != game-lobby-preview ]] || continue
    # Only disable a dedicated legacy apex proxy. Shared configs are left for
    # the administrator to split if nginx reports conflicting server names.
    if awk -v apex="$APEX_DOMAIN;" '
        $1=="server_name" {names++; if(NF!=2 || $2!=apex) other=1}
        /proxy_pass[[:space:]]+http:\/\/127\.0\.0\.1:3000\/lobby\// {lobby=1}
        END {exit !(lobby && names && !other)}
    ' "$link"; then
        cp -a -- "$link" "$BACKUP/enabled/"
        legacy+=("$link")
    fi
done

restore_on_failure() {
    local status=$?
    trap - EXIT
    if (( status == 0 )); then return; fi
    for site in "${sites[@]}"; do rm -f -- "$AVAILABLE/$site" "$ENABLED/$site"; done
    for key in "${settings[@]}"; do rm -f -- "$DEPLOY_SETTINGS/$key"; done
    cp -a -- "$BACKUP/available/." "$AVAILABLE/"
    cp -a -- "$BACKUP/enabled/." "$ENABLED/"
    cp -a -- "$BACKUP/settings/." "$DEPLOY_SETTINGS/"
    if [[ ${RELOADED:-false} == true ]]; then systemctl reload nginx || true; fi
    echo "Nginx cutover failed. Restored configuration from $BACKUP." >&2
    exit "$status"
}
trap restore_on_failure EXIT

sed "s/__APEX_DOMAIN__/$APEX_DOMAIN/g" "$SOURCE_DIR/deploy/nginx-lobby.conf.template" > "$BACKUP/game-lobby.new"
rm -f -- "$AVAILABLE/game-lobby"
install -o root -g root -m 0644 "$BACKUP/game-lobby.new" "$AVAILABLE/game-lobby"
ln -sfn -- "$AVAILABLE/game-lobby" "$ENABLED/game-lobby"
if (( ${#legacy[@]} )); then rm -- "${legacy[@]}"; fi
printf '%s\n' "$APEX_DOMAIN" > "$DEPLOY_SETTINGS/apex"
if [[ -n $PUBLIC_IP ]]; then
    export PUBLIC_IP PREVIEW_PORT
    envsubst '${PUBLIC_IP} ${PREVIEW_PORT}' < "$SOURCE_DIR/deploy/nginx-lobby-preview.conf.template" > "$BACKUP/game-lobby-preview.new"
    rm -f -- "$AVAILABLE/game-lobby-preview"
    install -o root -g root -m 0644 "$BACKUP/game-lobby-preview.new" "$AVAILABLE/game-lobby-preview"
    ln -sfn -- "$AVAILABLE/game-lobby-preview" "$ENABLED/game-lobby-preview"
    printf '%s\n' "$PUBLIC_IP" > "$DEPLOY_SETTINGS/preview-ip"
    printf '%s\n' "$PREVIEW_PORT" > "$DEPLOY_SETTINGS/preview-port"
fi
nginx -t 2>&1 | tee "$BACKUP/nginx-test.log"
if grep -F "conflicting server name \"$APEX_DOMAIN\"" "$BACKUP/nginx-test.log" >/dev/null ||
    { [[ -n $PUBLIC_IP ]] && grep -F "conflicting server name \"$PUBLIC_IP\"" "$BACKUP/nginx-test.log" >/dev/null; }; then
    echo 'Conflicting lobby vhost detected.' >&2
    exit 1
fi
RELOADED=true
systemctl reload nginx
DEPLOY_VERIFY_HOST=$APEX_DOMAIN
for attempt in 1 2 3 4 5; do
    if systemctl is-active --quiet nginx && verify_local_http "$ACTIVE_COMMIT"; then
        echo "Enabled static Nginx lobby. Previous vhost configuration saved at $BACKUP."
        exit 0
    fi
    sleep 1
done
exit 1
