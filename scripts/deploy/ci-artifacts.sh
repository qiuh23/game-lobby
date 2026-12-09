#!/usr/bin/env bash
set -euo pipefail
[[ $# == 5 ]] || { echo 'Usage: ci-artifacts.sh COMMIT TARGET RUN_ID PR_NUMBER OUTPUT' >&2; exit 1; }
cd "$(dirname -- "$0")/../.."
COMMIT=$1 TARGET=$2 RUN_ID=$3 PR_NUMBER=$4 OUTPUT=$5
[[ $(uname -s) == Linux && $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || { echo 'Use Linux with Node 24.' >&2; exit 1; }
[[ $COMMIT =~ ^[a-f0-9]{40}$ && $COMMIT != 0000000000000000000000000000000000000000 && $(git rev-parse HEAD) == "$COMMIT" &&
   $RUN_ID =~ ^[1-9][0-9]*$ && $OUTPUT == /* && ! -e $OUTPUT && ! -L $OUTPUT ]] || { echo 'Invalid build identity or output.' >&2; exit 1; }
[[ $TARGET == production && $PR_NUMBER == 0 || $TARGET == preview && $PR_NUMBER =~ ^[1-9][0-9]*$ ]] || {
    echo 'Invalid deployment target/PR.' >&2
    exit 1
}
node scripts/build-info.mjs --check "$COMMIT" dist/cn dist/global
mkdir -m 0700 -- "$OUTPUT"
WORK=$(mktemp -d)
trap 'rm -rf -- "$WORK"' EXIT
mkdir -p -- "$OUTPUT/aliyun" "$OUTPUT/worker/assets/art" "$WORK/public/art"
node --input-type=module - "$WORK" "$OUTPUT" "$COMMIT" "$TARGET" "$RUN_ID" "$PR_NUMBER" <<'NODE'
import { copyFile, lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { PUBLIC_FILES, GLOBAL_HEADERS } from './scripts/build.mjs';
import { validateConfig } from './lobby/routing.mjs';

const [work, output, commit, target, run, pr] = process.argv.slice(2);
const runId = Number(run);
const prNumber = Number(pr);
if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(prNumber)) throw Error('Invalid workflow run/PR.');
const deployment = { target, commit, runId, ...(target === 'preview' ? { prNumber } : {}) };
const json = JSON.stringify(deployment) + '\n';

for (const [edition, directory] of [['cn', work + '/public'], ['global', output + '/worker/assets']]) {
  const source = 'dist/' + edition;
  const files = [...PUBLIC_FILES, 'config.json', 'build-info.json', ...(edition === 'global' ? ['_headers'] : [])];
  if (!(await lstat(source)).isDirectory() || !(await lstat(source + '/art')).isDirectory()) throw Error('Unsafe build directory.');
  const actual = (await readdir(source)).filter(name => name !== 'art')
    .concat((await readdir(source + '/art')).map(name => 'art/' + name));
  if (actual.length !== files.length || actual.some(file => !files.includes(file))) throw Error('Unexpected public output.');
  for (const file of files) {
    if (!(await lstat(source + '/' + file)).isFile()) throw Error('Public output must contain regular files.');
    await copyFile(source + '/' + file, directory + '/' + file);
  }
  const config = validateConfig(JSON.parse(await readFile(directory + '/config.json', 'utf8')));
  if (config.siteEdition !== edition) throw Error('Unexpected lobby edition.');
  if (edition === 'global' && await readFile(directory + '/_headers', 'utf8') !== GLOBAL_HEADERS) {
    throw Error('Unexpected Worker header policy.');
  }
  await writeFile(directory + '/deployment.json', json);
}
await writeFile(work + '/release.json', json);
await writeFile(output + '/worker/release.json', json);
NODE
tar -czf "$OUTPUT/aliyun/aliyun.tar.gz" -C "$WORK" public release.json
(cd "$OUTPUT/aliyun" && sha256sum aliyun.tar.gz > aliyun.tar.gz.sha256)
