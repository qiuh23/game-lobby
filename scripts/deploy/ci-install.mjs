import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const directory = dirname(fileURLToPath(import.meta.url));
export const allowedUsers = Object.freeze({
  'game-lobby-deploy': 'production',
  'game-lobby-preview-deploy': 'preview',
});
const bases = { production: '/var/www/game-lobby', preview: '/var/www/game-lobby-preview' };
const stateDirectory = '/var/lib/game-lobby-deploy-state';
const sha = /^(?!0{40}$)[a-f0-9]{40}$/;
export function releaseName(commit, buildId) {
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) throw Error('Invalid release commit.');
  if (buildId === undefined || buildId === '') return commit;
  if (!/^[1-9][0-9]*$/.test(String(buildId)) || !Number.isSafeInteger(Number(buildId))) {
    throw Error('Invalid release build ID.');
  }
  return `${commit}-${buildId}`;
}

export function rollbackDestinationCommit(active, base) {
  if (typeof active !== 'string' || active !== join(base, 'releases', basename(active)) ||
      !/^[a-f0-9]{40}(?:-[1-9][0-9]*)?$/.test(basename(active))) throw Error('Unexpected rollback destination.');
  const [commit, buildId] = basename(active).split('-');
  releaseName(commit, buildId);
  return commit;
}

export async function pruneReleases(base) {
  const releases = join(base, 'releases');
  if (await realpath(releases) !== releases || !(await lstat(releases)).isDirectory()) {
    throw Error('Unsafe releases directory.');
  }
  const keep = new Set();
  for (const name of ['current', 'previous']) {
    const pointer = join(base, name);
    if (name === 'previous' && !(await lstat(pointer).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    }))) continue;
    const target = await realpath(pointer);
    rollbackDestinationCommit(target, base);
    if (!(await lstat(target)).isDirectory()) throw Error(`Invalid ${name} release directory.`);
    keep.add(target);
  }
  const history = [];
  for (const entry of await readdir(releases, { withFileTypes: true })) {
    const path = join(releases, entry.name);
    if (!entry.isDirectory() || keep.has(path)) continue;
    try {
      rollbackDestinationCommit(path, base);
    } catch {
      continue;
    }
    const stat = await lstat(path, { bigint: true });
    if (stat.isDirectory()) history.push({ path, mtime: stat.mtimeNs });
  }
  history.sort((a, b) => a.mtime === b.mtime ? a.path.localeCompare(b.path) : a.mtime > b.mtime ? -1 : 1);
  for (const { path } of history.slice(1)) await rm(path, { recursive: true });
}

export function validateArtifactUrl(value) {
  let url;
  try {
    if (typeof value !== 'string' || !/^https:\/\//.test(value) || /[\s\\]/.test(value)) throw Error();
    url = new URL(value);
  } catch {
    throw Error('Artifact URL is not a trusted GitHub Actions result-storage URL.');
  }
  if (url.port || url.username || url.password || value.includes('#') || url.protocol !== 'https:' ||
      !/^productionresultssa[a-z0-9]*\.blob\.core\.windows\.net$/.test(url.hostname)) {
    throw Error('Artifact URL is not a trusted GitHub Actions result-storage URL.');
  }
  return url.href;
}

export function validateRequest(encoded, sudoUser) {
  if (typeof encoded !== 'string' || encoded.length > 32_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw Error('Invalid deployment request encoding.');
  }
  let value;
  try {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw Error();
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw Error('Invalid deployment request encoding or JSON.');
  }
  const allowed = ['action', 'target', 'commit', 'runId', 'artifactUrl', 'artifactSha256', 'prNumber'];
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw Error('Unexpected deployment request fields.');
  if (!Object.hasOwn(allowedUsers, sudoUser) || value.target !== allowedUsers[sudoUser]) {
    throw Error('Deployment target is not permitted for this operating-system user.');
  }
  if (typeof value.commit !== 'string' || !sha.test(value.commit) ||
      !Number.isSafeInteger(value.runId) || value.runId <= 0) throw Error('Invalid commit or workflow run.');
  if (value.target === 'preview' ? !Number.isSafeInteger(value.prNumber) || value.prNumber <= 0 :
    Object.hasOwn(value, 'prNumber')) throw Error('Invalid deployment pull-request metadata.');
  if (value.action === 'rollback') {
    if (Object.hasOwn(value, 'artifactUrl') || Object.hasOwn(value, 'artifactSha256')) throw Error('Invalid rollback metadata.');
  } else {
    if (value.action !== undefined && value.action !== 'install') throw Error('Invalid deployment action.');
    if (typeof value.artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.artifactSha256)) throw Error('Invalid artifact hash.');
    validateArtifactUrl(value.artifactUrl);
  }
  return value;
}

async function run(command, args, env) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(Error(`Deployment operation failed (${code}).`)));
  });
}

// Keep partial downloads private and publish a ZIP only after hashing it.
export async function downloadArtifact(request, zip, {
  fetchImpl = fetch,
  maxAttempts = 3,
  attemptTimeoutMs = 180_000,
  idleTimeoutMs = 30_000,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  progress = message => console.log(message),
} = {}) {
  const maximum = 64 * 1024 * 1024;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw Error('Invalid download retry count.');
  const url = validateArtifactUrl(request.artifactUrl);
  if (!/^[a-f0-9]{64}$/.test(request.artifactSha256 ?? '')) throw Error('Invalid artifact hash.');
  const directory = await mkdtemp(join(dirname(zip), '.download-'));
  const partial = join(directory, 'artifact.zip');

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      let bytes = 0;
      let idleTimer;
      let reason = 'network';
      let retryable = true;
      let lastProgress = Date.now();
      const abort = kind => {
        reason = kind;
        controller.abort();
      };
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => abort('idle-timeout'), idleTimeoutMs);
        idleTimer.unref?.();
      };
      const totalTimer = setTimeout(() => abort('attempt-timeout'), attemptTimeoutMs);
      totalTimer.unref?.();
      try {
        progress(`Deployment stage: download-start attempt=${attempt}`);
        resetIdle();
        const response = await fetchImpl(url, { redirect: 'error', signal: controller.signal });
        if (!response.ok || !response.body) {
          reason = `http-${response.status}`;
          retryable = response.status === 429 || (response.status >= 500 && response.status <= 599);
          await response.body?.cancel();
          throw Error('Artifact response unavailable.');
        }
        if (Number(response.headers.get('content-length')) > maximum) {
          reason = 'size-limit';
          retryable = false;
          await response.body.cancel();
          throw Error('Artifact too large.');
        }
        const digest = createHash('sha256');
        const limit = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length;
            resetIdle();
            if (bytes > maximum) {
              reason = 'size-limit';
              retryable = false;
              callback(Error('Artifact too large.'));
              return;
            }
            digest.update(chunk);
            if (Date.now() - lastProgress >= 30_000) {
              progress(`Deployment stage: download-progress attempt=${attempt} bytes=${bytes}`);
              lastProgress = Date.now();
            }
            callback(null, chunk);
          },
        });
        await pipeline(response.body, limit, createWriteStream(partial, { mode: 0o600, flags: 'wx' }),
          { signal: controller.signal });
        if (digest.digest('hex') !== request.artifactSha256) {
          reason = 'sha256-mismatch';
          retryable = false;
          throw Error('Artifact digest mismatch.');
        }
        await rename(partial, zip);
        progress(`Deployment stage: download-verified bytes=${bytes}`);
        return;
      } catch {
        progress(`Deployment stage: download-failed attempt=${attempt} bytes=${bytes} reason=${reason}`);
        if (!retryable || attempt === maxAttempts) throw Error(`Artifact download failed (${reason}; attempt ${attempt}/${maxAttempts}).`);
      } finally {
        clearTimeout(idleTimer);
        clearTimeout(totalTimer);
        await rm(partial, { force: true });
      }
      await sleep(2000 * attempt);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function writeState(path, value) {
  const temporary = path + '.next-' + process.pid;
  await writeFile(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
  try {
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function install(encoded, sudoUser, locked = false) {
  if (process.getuid?.() !== 0 || Number(process.versions.node.split('.')[0]) < 24) {
    throw Error('Use the constrained root installer with Node 24 or later.');
  }
  const request = validateRequest(encoded, sudoUser);
  const environment = {
    PATH: '/opt/node/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root', LANG: 'C.UTF-8',
    DEPLOY_TARGET: request.target, DEPLOY_BUILD_ID: String(request.runId),
    DEPLOY_PR_NUMBER: String(request.prNumber ?? 0), DEPLOY_LOCK_HELD: 'true', SUDO_USER: sudoUser,
  };
  if (!locked) {
    console.log('Deployment stage: lock-wait');
    await run('/usr/bin/flock', ['--wait', '60', `/run/lock/game-lobby-${request.target}.deploy.lock`,
      '/opt/node/bin/node', fileURLToPath(import.meta.url), '--locked', encoded], environment);
    return;
  }

  console.log('Deployment stage: lock-acquired');
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const stateDirectoryStat = await lstat(stateDirectory);
  if (!stateDirectoryStat.isDirectory() || stateDirectoryStat.uid !== 0 || (stateDirectoryStat.mode & 0o777) !== 0o700) {
    throw Error('Unsafe deployment state directory.');
  }
  const statePath = join(stateDirectory, request.target + '.json');
  const state = await readFile(statePath, 'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (state && (state.runId > request.runId || (state.runId === request.runId &&
      (state.commit !== request.commit || state.prNumber !== request.prNumber)))) {
    throw Error('This deployment was superseded by a newer workflow run.');
  }

  const base = bases[request.target];
  const currentPointer = join(base, 'current');
  const expectedPath = join(base, 'releases', releaseName(request.commit, request.runId));
  if (request.action === 'rollback') {
    const current = await realpath(currentPointer).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (current !== expectedPath) return;
    if (state?.runId !== request.runId) throw Error('Rollback requires the active workflow run to be recorded.');
    await run('/bin/bash', [join(directory, 'rollback.sh'), '--ci-first-release'], environment);
    const active = await realpath(currentPointer).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await writeState(statePath, {
      ...state, rolledBack: true, activeCommit: active ? rollbackDestinationCommit(active, base) : null,
    });
    return;
  }

  const work = await mkdtemp(join(tmpdir(), 'game-lobby-deploy-'));
  try {
    const zip = join(work, 'artifact.zip');
    await downloadArtifact(request, zip);
    console.log('Deployment stage: unpack-start');
    const identity = { target: request.target, commit: request.commit, runId: request.runId,
      ...(request.target === 'preview' ? { prNumber: request.prNumber } : {}) };
    await run('/usr/bin/python3', [join(directory, 'unpack-ci-artifact.py'), zip, work,
      Buffer.from(JSON.stringify(identity)).toString('base64')], environment);
    // Record the high-water mark before switching. A failed or interrupted run
    // can be rolled back, and an older queued run cannot replace it.
    await writeState(statePath, identity);
    console.log('Deployment stage: install-start');
    await run('/bin/bash', [join(directory, 'update.sh'), request.commit, join(work, 'aliyun.tar.gz')], environment);
    console.log('Deployment stage: active-complete');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const locked = process.argv[2] === '--locked';
    if (process.argv.length !== (locked ? 4 : 3)) throw Error('Invalid installer arguments.');
    await install(process.argv[locked ? 3 : 2], process.env.SUDO_USER, locked);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Deployment failed.');
    process.exitCode = 1;
  }
}
