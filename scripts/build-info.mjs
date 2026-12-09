import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const revisionPattern = /^[a-f0-9]{40}$/;

export function sourceRevision() {
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  const head = git('rev-parse', '--verify', 'HEAD');
  const revision = head.stdout?.trim();
  const override = process.env.BUILD_REVISION;
  if (head.status === 0 && revisionPattern.test(revision)) {
    return revisionPattern.test(override) ? override : revision;
  }

  if (!process.env.CI && !process.env.GITHUB_ACTIONS) {
    if (revisionPattern.test(override)) return override;
    const symbolic = git('symbolic-ref', '-q', 'HEAD');
    const refs = git('for-each-ref', '--count=1', '--format=%(objectname)');
    if (symbolic.status === 0 && refs.status === 0 && !refs.stdout.trim()) return '0'.repeat(40);
  }
  throw Error('Cannot resolve the source commit from Git.');
}

export async function writeBuildInfo(directory, revision = sourceRevision()) {
  if (!revisionPattern.test(revision)) throw Error('Build information requires a full source commit SHA.');
  await writeFile(resolve(directory, 'build-info.json'), JSON.stringify({ revision }, null, 2) + '\n');
}

export async function verifyBuildInfo(directory, expectedRevision) {
  if (!revisionPattern.test(expectedRevision)) throw Error('Build verification requires a full source commit SHA.');
  const info = JSON.parse(await readFile(resolve(directory, 'build-info.json'), 'utf8'));
  if (info?.revision !== expectedRevision) throw Error('Built source revision differs from the checked commit.');
  return info;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const check = args[0] === '--check';
  const directories = check ? args.slice(2) : args;
  if (!directories.length || directories.some(value => value.startsWith('--'))) {
    throw Error('Usage: build-info.mjs [--check <revision>] <directory...>');
  }
  const revision = check ? args[1] : sourceRevision();
  for (const directory of directories) {
    if (check) await verifyBuildInfo(directory, revision);
    else await writeBuildInfo(directory, revision);
  }
}
