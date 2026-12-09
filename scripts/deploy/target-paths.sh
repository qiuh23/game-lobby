#!/bin/bash
# Root-owned settings written by install-ci.sh after selecting the local vhosts.
DEPLOY_TARGET=${DEPLOY_TARGET:-production}
DEPLOY_GROUP=www-data
DEPLOY_SETTINGS=/etc/game-lobby-deploy
case "$DEPLOY_TARGET" in
    production)
        DEPLOY_BASE=/var/www/game-lobby
        DEPLOY_VERIFY_HOST=magical-athlete-online.cn
        DEPLOY_VERIFY_URL=http://127.0.0.1
        DEPLOY_VHOST=/etc/nginx/sites-enabled/game-lobby
        if [[ -f $DEPLOY_SETTINGS/apex ]]; then read -r DEPLOY_VERIFY_HOST < "$DEPLOY_SETTINGS/apex"; fi
        ;;
    preview)
        DEPLOY_BASE=/var/www/game-lobby-preview
        DEPLOY_PREVIEW_PORT=8088
        DEPLOY_VERIFY_HOST=115.29.188.62
        DEPLOY_VHOST=/etc/nginx/sites-enabled/game-lobby-preview
        if [[ -f $DEPLOY_SETTINGS/preview-ip ]]; then read -r DEPLOY_VERIFY_HOST < "$DEPLOY_SETTINGS/preview-ip"; fi
        if [[ -f $DEPLOY_SETTINGS/preview-port ]]; then read -r DEPLOY_PREVIEW_PORT < "$DEPLOY_SETTINGS/preview-port"; fi
        DEPLOY_VERIFY_URL="http://127.0.0.1:$DEPLOY_PREVIEW_PORT"
        ;;
    *) echo 'DEPLOY_TARGET must be production or preview.' >&2; exit 1 ;;
esac
DEPLOY_LOCK="/run/lock/game-lobby-$DEPLOY_TARGET.deploy.lock"

verify_release_files() {
    local routing="$SCRIPT_DIR/routing.mjs"
    if [[ ! -f $routing ]]; then routing="$SCRIPT_DIR/../../lobby/routing.mjs"; fi
    node --input-type=module - "$routing" "$@" <<'NODE'
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [routing, release, target, commit, run, pr] = process.argv.slice(2);
const { validateConfig } = await import(pathToFileURL(routing).href);
const publicDirectory = join(release, 'public');
const files = ['index.html', 'style.css', 'app.mjs', 'routing.mjs', 'favicon.svg',
  'config.json', 'build-info.json', 'art/athlete.svg', 'art/wizard.svg', 'art/catan.svg', 'art/duel.svg', 'art/wonders.svg'];
if (lstatSync(join(publicDirectory, 'deployment.json'), { throwIfNoEntry: false }) || run) files.push('deployment.json');
if (!lstatSync(release).isDirectory() || !lstatSync(publicDirectory).isDirectory() ||
    !lstatSync(join(publicDirectory, 'art')).isDirectory()) throw Error('Unsafe static release directory.');
const actual = readdirSync(publicDirectory).filter(name => name !== 'art')
  .concat(readdirSync(join(publicDirectory, 'art')).map(name => 'art/' + name));
if (actual.length !== files.length || actual.some(name => !files.includes(name))) throw Error('Unexpected static release files.');
function read(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.size > 65_536) throw Error('Invalid release metadata file.');
  return JSON.parse(readFileSync(path, 'utf8'));
}
for (const file of files) if (!lstatSync(join(publicDirectory, file)).isFile()) throw Error('Expected a regular public file.');
const config = validateConfig(read(join(publicDirectory, 'config.json')));
if (config.siteEdition !== 'cn') throw Error('Only a CN lobby config can be activated on ECS.');
if (read(join(publicDirectory, 'build-info.json'))?.revision !== commit) throw Error('Static source revision mismatch.');
const manifest = read(join(release, 'release.json'));
if (!manifest || manifest.target !== target || manifest.commit !== commit) throw Error('Static release identity mismatch.');
if (files.includes('deployment.json')) {
  const deployment = read(join(publicDirectory, 'deployment.json'));
  if (!deployment || deployment.target !== target || deployment.commit !== commit ||
      !Number.isSafeInteger(deployment.runId) || deployment.runId < 1 ||
      (target === 'preview' ? !Number.isSafeInteger(deployment.prNumber) || deployment.prNumber < 1 :
        Object.hasOwn(deployment, 'prNumber')) ||
      deployment.runId !== manifest.runId || deployment.prNumber !== manifest.prNumber ||
      (run && (deployment.runId !== Number(run) || (deployment.prNumber ?? 0) !== Number(pr)))) {
    throw Error('Static deployment identity mismatch.');
  }
}
NODE
}

verify_local_http() {
    local commit=$1 host=$DEPLOY_VERIFY_HOST url=$DEPLOY_VERIFY_URL response file
    local -a curl_args=(--silent --show-error --fail --noproxy '*' --max-time 8)
    if [[ ! -e $DEPLOY_VHOST ]] || ! systemctl is-active --quiet nginx; then return 0; fi
    if [[ $DEPLOY_TARGET == production ]]; then
        url="https://$host"
        curl_args+=(--resolve "$host:443:127.0.0.1")
    else
        curl_args+=(-H "Host: $host")
    fi
    response=$(curl "${curl_args[@]}" "$url/" --output /dev/null --write-out '%{http_code}') || return
    [[ $response == 200 ]] || return 1
    for file in app.mjs routing.mjs; do
        response=$(curl "${curl_args[@]}" "$url/$file" --output /dev/null --write-out '%{http_code} %{content_type}') || return
        [[ $response == '200 text/javascript'* ]] || return 1
    done
    response=$(curl "${curl_args[@]}" "$url/build-info.json") || return
    node --input-type=module -e 'const info=JSON.parse(process.argv[1]); if(info?.revision!==process.argv[2])process.exitCode=1;' "$response" "$commit"
}

point_release() {
    local name=$1 destination=$2
    ln -sfn -- "$destination" "$DEPLOY_BASE/$name.next" &&
        mv -Tf -- "$DEPLOY_BASE/$name.next" "$DEPLOY_BASE/$name"
}

ready_release() {
    local path=$1
    [[ $path == "$DEPLOY_BASE/releases/"* && ${path##*/} =~ ^[a-f0-9]{40}(-[1-9][0-9]*)?$ &&
       $path == "$DEPLOY_BASE/releases/${path##*/}" && -d $path && ! -L $path && -f $path/.ready && ! -L $path/.ready ]]
}
