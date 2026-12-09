import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { games, validateConfig } from '../lobby/routing.mjs';
import { sourceRevision, writeBuildInfo } from './build-info.mjs';

export const PUBLIC_FILES = Object.freeze([
  'index.html', 'style.css', 'app.mjs', 'routing.mjs', 'favicon.svg',
  'art/athlete.svg', 'art/wizard.svg', 'art/catan.svg', 'art/duel.svg', 'art/wonders.svg',
]);
export const SITE_FILES = Object.freeze([...PUBLIC_FILES, 'config.json', 'build-info.json', 'deployment.json']);
export const GLOBAL_HEADERS = '/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  Cache-Control: no-store\n';

const root = fileURLToPath(new URL('..', import.meta.url));
const lobby = resolve(root, 'lobby');
const editions = { cn: 'aliyun', global: 'cloudflare' };

export function projectLobbyConfig(source, siteEdition) {
  if (!Object.hasOwn(editions, siteEdition)) throw Error('Unknown lobby edition.');
  const server = editions[siteEdition];
  return validateConfig({
    version: 2,
    siteEdition,
    lobbies: { [server]: source.lobbies[server] },
    entries: Object.fromEntries(games.map(game => [game, { [server]: source.entries[game][server] }])),
  });
}

function contains(parent, child) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !path.startsWith(sep));
}

async function replaceBuild(directory, config, revision) {
  const existing = await lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && (!existing.isDirectory() || (await readdir(directory)).length &&
    !/^[a-f0-9]{40}$/.test(JSON.parse(await readFile(resolve(directory, 'build-info.json'), 'utf8'))?.revision))) {
    throw Error('Build output must be empty or contain a previous lobby build.');
  }

  const staging = await mkdtemp(resolve(dirname(directory), '.lobby-build-'));
  let preserveStaging = false;
  try {
    const output = resolve(staging, 'public');
    await mkdir(resolve(output, 'art'), { recursive: true });
    for (const file of PUBLIC_FILES) await copyFile(resolve(lobby, file), resolve(output, file));
    await writeFile(resolve(output, 'config.json'), JSON.stringify(config, null, 2) + '\n');
    await writeBuildInfo(output, revision);
    if (config.siteEdition === 'global') await writeFile(resolve(output, '_headers'), GLOBAL_HEADERS);
    const previous = resolve(staging, 'previous');
    if (existing) await rename(directory, previous);
    try {
      await rename(output, directory);
    } catch (error) {
      if (existing) {
        try {
          await rename(previous, directory);
        } catch {
          preserveStaging = true;
          throw Error(`Could not replace the build. The previous build is available in ${previous}.`, { cause: error });
        }
      }
      throw error;
    }
  } finally {
    if (!preserveStaging) await rm(staging, { recursive: true, force: true });
  }
}

export async function buildLobby(options = {}) {
  const { cn = true, global = true, cnDir = resolve(root, 'dist/cn'), globalDir = resolve(root, 'dist/global') } = options;
  const selected = [
    ...(cn ? [['cn', resolve(cnDir)]] : []),
    ...(global ? [['global', resolve(globalDir)]] : []),
  ];
  if (!selected.length) throw Error('Select at least one lobby edition.');
  const source = JSON.parse(await readFile(resolve(lobby, 'config.json'), 'utf8'));
  const revision = sourceRevision();
  const targets = [];
  for (const [edition, directory] of selected) {
    const protectedPaths = ['lobby', 'scripts', 'deploy', 'tests', 'docs', '.github', '.git', 'node_modules']
      .map(path => resolve(root, path));
    const outsideSource = path => !contains(path, root) &&
      protectedPaths.every(protectedPath => !contains(protectedPath, path));
    if (!outsideSource(directory)) throw Error('Build output overlaps source files.');
    await mkdir(dirname(directory), { recursive: true });
    const canonical = resolve(await realpath(dirname(directory)), relative(dirname(directory), directory));
    if (!outsideSource(canonical)) throw Error('Build output overlaps source files.');
    if (targets.some(([, other]) => contains(other, canonical) || contains(canonical, other))) {
      throw Error('Build output directories must be separate.');
    }
    targets.push([edition, canonical, projectLobbyConfig(source, edition)]);
  }
  for (const [, directory, config] of targets) await replaceBuild(directory, config, revision);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => !['--cn', '--global'].includes(arg))) throw Error('Usage: build.mjs [--cn] [--global]');
  await buildLobby({ cn: !args.length || args.includes('--cn'), global: !args.length || args.includes('--global') });
}
