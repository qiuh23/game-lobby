import { appendFile, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateConfig } from '../../lobby/routing.mjs';
import { GLOBAL_HEADERS, PUBLIC_FILES, SITE_FILES } from '../build.mjs';
import { verifyBuildInfo } from '../build-info.mjs';
import { COMMIT_PATTERN, REPOSITORY } from './ci-gate.mjs';
import { downloadArtifact, validateArtifactUrl } from './ci-install.mjs';
import { retryCloudflare, WORKER_VERSION } from './cloudflare-retry.mjs';

export { validateArtifactUrl };
const entryConfiguration = JSON.parse(readFileSync(new URL('../../deploy/entries.json', import.meta.url), 'utf8'));
const workerFiles = [...SITE_FILES, '_headers'];
const statuses = new Set(['Failed', 'Timeout', 'Cancelled', 'Stopped', 'Terminated', 'Invalid', 'PartialFailed']);
const positive = value => Number.isSafeInteger(value) && value > 0;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function exactEntryOrigin(value, { allowInsecureHttp = false } = {}) {
  const url = new URL(value);
  if (typeof value !== 'string' || url.origin !== value || url.hostname.includes('*') ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && allowInsecureHttp === true))) {
    throw Error('Deployment entries require exact HTTPS origins or explicit preview HTTP opt-in.');
  }
  return value;
}

export function deploymentSettings(target, entries = entryConfiguration, env = process.env) {
  if (!['production', 'preview'].includes(target)) throw Error('Unknown deployment target.');
  const preview = target === 'preview';
  const entry = entries[target];
  if (typeof entry?.allowInsecureHttp !== 'boolean') throw Error('Missing deployment entry configuration.');
  const cloudflareOrigin = exactEntryOrigin(entry.cloudflareOrigin);
  const aliyunOrigin = exactEntryOrigin(preview && env.ALIYUN_PREVIEW_ORIGIN ? env.ALIYUN_PREVIEW_ORIGIN : entry.aliyunOrigin, {
    allowInsecureHttp: preview && (Boolean(env.ALIYUN_PREVIEW_ORIGIN) || entry.allowInsecureHttp),
  });
  const other = entries[preview ? 'production' : 'preview'];
  const otherOrigins = [other?.cloudflareOrigin, other?.aliyunOrigin, ...(!preview ? [env.ALIYUN_PREVIEW_ORIGIN] : [])];
  if (cloudflareOrigin === aliyunOrigin || otherOrigins.includes(aliyunOrigin) || otherOrigins.includes(cloudflareOrigin)) {
    throw Error('Production and preview deployment origins must be distinct.');
  }
  return {
    workerName: preview ? 'game-lobby-preview' : 'game-lobby',
    cloudflareOrigin, aliyunOrigin,
    username: preview ? 'game-lobby-preview-deploy' : 'game-lobby-deploy',
  };
}

export function validateRelease(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !['production', 'preview'].includes(value.target) || !COMMIT_PATTERN.test(value.commit ?? '') || !positive(value.runId) ||
      value.target !== expected?.target || value.commit !== expected.commit || value.runId !== expected.runId ||
      (value.target === 'preview' ? !positive(value.prNumber) || value.prNumber !== expected.prNumber :
        Object.hasOwn(value, 'prNumber'))) {
    throw Error('Artifact deployment identity does not match the verified Checks run.');
  }
  return value;
}

function validateRecord(release) {
  validateRelease(release, release);
  if (release.repository !== REPOSITORY || !positive(release.repositoryId)) throw Error('Invalid trusted release repository.');
  for (const kind of ['aliyun', 'worker']) {
    if (!positive(release[kind]?.id) || !/^[a-f0-9]{64}$/.test(release[kind]?.sha256 ?? '')) {
      throw Error('Invalid trusted artifact record.');
    }
  }
}

async function output(name, value) {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function mask(value) {
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::add-mask::${value}`);
}

function githubArtifact(artifact, options = {}) {
  if (!positive(artifact?.id) || !process.env.GITHUB_TOKEN) throw Error('Missing trusted artifact ID or GitHub token.');
  return fetch(`https://api.github.com/repos/${REPOSITORY}/actions/artifacts/${artifact.id}${options.zip ? '/zip' : ''}`, {
    method: options.method,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
}

async function artifactUrl(artifact) {
  const response = await githubArtifact(artifact, { zip: true });
  if (response.status !== 302) throw Error(`Could not obtain temporary artifact URL (${response.status}).`);
  const url = validateArtifactUrl(response.headers.get('location'));
  mask(url);
  return url;
}

async function downloadWorker(release) {
  const directory = resolve(process.env.WORKER_ARTIFACT_DIR);
  await mkdir(directory, { mode: 0o700 });
  const temporary = await mkdtemp(resolve(directory, '.download-'));
  try {
    const zip = resolve(temporary, 'worker.zip');
    await downloadArtifact({ artifactUrl: await artifactUrl(release.worker), artifactSha256: release.worker.sha256 }, zip);
    const paths = ['release.json', ...workerFiles.map(file => 'assets/' + file)];
    execFileSync('python3', [fileURLToPath(new URL('./unpack-ci-artifact.py', import.meta.url)), '--worker',
      zip, directory, JSON.stringify(paths)], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  } catch {
    throw Error('Worker artifact download, digest verification or unpacking failed.');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function aliyun(command, args) {
  const region = process.env.ALIYUN_REGION_ID;
  try {
    return JSON.parse(execFileSync('aliyun', ['ecs', command, '--region', region, '--RegionId', region, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45_000, maxBuffer: 2 * 1024 * 1024,
    }));
  } catch {
    throw Error(`Aliyun ${command} failed. Inspect the Cloud Assistant console privately.`);
  }
}

export function safeInvocationDiagnostics(row) {
  if (typeof row?.Output !== 'string' || row.Output.length > 3_000_000) return [];
  return Buffer.from(row.Output, 'base64').toString('utf8').split(/\r?\n/).filter(line =>
    /^Deployment stage: (?:lock-wait|lock-acquired|unpack-start|install-start|active-complete|download-start attempt=[1-3]|download-progress attempt=[1-3] bytes=[0-9]+|download-verified bytes=[0-9]+|download-failed attempt=[1-3] bytes=[0-9]+ reason=(?:network|idle-timeout|attempt-timeout|size-limit|sha256-mismatch|http-[0-9]{3}))$/.test(line)).slice(-12);
}

export async function invokeAliyun(release, action = 'install') {
  if (!['install', 'rollback'].includes(action)) throw Error('Unsupported Aliyun operation.');
  validateRelease(release, release);
  const settings = deploymentSettings(release.target);
  const instance = process.env.ALIYUN_INSTANCE_ID;
  if (!/^cn-[a-z0-9-]+$/.test(process.env.ALIYUN_REGION_ID ?? '') || !/^i-[a-z0-9]+$/.test(instance ?? '')) {
    throw Error('Missing fixed Alibaba deployment region or instance.');
  }
  const payload = {
    target: release.target, commit: release.commit, runId: release.runId,
    ...(release.target === 'preview' ? { prNumber: release.prNumber } : {}),
  };
  if (action === 'rollback') payload.action = 'rollback';
  else {
    payload.artifactUrl = await artifactUrl(release.aliyun);
    payload.artifactSha256 = release.aliyun.sha256;
  }
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
  const command = Buffer.from(`#!/bin/bash\nexec sudo -- /usr/local/sbin/game-lobby-ci-install '${encoded}'\n`).toString('base64');
  mask(encoded);
  mask(command);
  const started = aliyun('RunCommand', [
    '--InstanceId.1', instance, '--Name', `game-lobby-${release.target}-${action}-${release.runId}`,
    '--Type', 'RunShellScript', '--Username', settings.username, '--WorkingDir', '/tmp', '--Timeout', '900',
    '--KeepCommand', 'false', '--RepeatMode', 'Once', '--ContentEncoding', 'Base64', '--CommandContent', command,
  ]);
  const invocation = started.InvokeId;
  if (typeof invocation !== 'string' || !/^t-[A-Za-z0-9-]+$/.test(invocation)) {
    throw Error('Cloud Assistant did not return a valid invocation ID.');
  }
  console.log(`Waiting for Aliyun ${release.target} ${action} invocation ${invocation}.`);
  const deadline = Date.now() + 920_000;
  while (Date.now() < deadline) {
    await wait(5000);
    const result = aliyun('DescribeInvocationResults', ['--InvokeId', invocation, '--InstanceId', instance, '--ContentEncoding', 'Base64']);
    const row = result.Invocation?.InvocationResults?.InvocationResult?.[0] ?? result.InvocationResults?.InvocationResult?.[0];
    if (!row) continue;
    if (row.InvocationStatus === 'Success' && row.ExitCode === 0) return;
    if (statuses.has(row.InvocationStatus) || row.InvocationStatus === 'Success') {
      for (const line of safeInvocationDiagnostics(row)) console.log(line);
      throw Error(`Aliyun ${action} failed. Inspect invocation ${invocation} privately.`);
    }
  }
  throw Error(`Aliyun ${action} timed out. Inspect invocation ${invocation} privately.`);
}

async function prepare(release) {
  const directory = resolve(process.env.WORKER_ARTIFACT_DIR);
  const tool = resolve(process.env.WRANGLER_TOOL_DIR);
  const assets = resolve(directory, 'assets');
  const read = async file => JSON.parse(await readFile(resolve(directory, file), 'utf8'));
  for (const [path, expected] of [[directory, ['assets', 'release.json']],
    [assets, [...workerFiles.filter(file => !file.includes('/')), 'art']],
    [resolve(assets, 'art'), workerFiles.filter(file => file.startsWith('art/')).map(file => file.slice(4))]]) {
    if (!(await lstat(path)).isDirectory()) throw Error('Unsafe Worker artifact directory.');
    const actual = await readdir(path);
    if (actual.length !== expected.length || actual.some(file => !expected.includes(file))) throw Error('Unexpected Worker artifact files.');
  }
  for (const path of ['release.json', ...workerFiles.map(file => 'assets/' + file)]) {
    if (!(await lstat(resolve(directory, path))).isFile()) throw Error('Worker artifact must contain regular files.');
  }
  validateRelease(await read('release.json'), release);
  validateRelease(await read('assets/deployment.json'), release);
  await verifyBuildInfo(assets, release.commit);
  if ((await readFile(resolve(assets, '_headers'), 'utf8')) !== GLOBAL_HEADERS) throw Error('Unexpected Worker header policy.');

  const settings = deploymentSettings(release.target);
  const config = validateConfig(await read('assets/config.json'));
  if (config.siteEdition !== 'global') throw Error('Worker artifact must contain the global lobby.');
  if (release.target === 'preview') {
    config.lobbies.cloudflare.url = settings.cloudflareOrigin + '/';
    await writeFile(resolve(assets, 'config.json'), JSON.stringify(validateConfig(config), null, 2) + '\n');
  } else if (config.lobbies.cloudflare.url !== settings.cloudflareOrigin + '/') {
    throw Error('Production Worker config has an unexpected lobby origin.');
  }

  const source = JSON.parse(await readFile(new URL('../../wrangler.jsonc', import.meta.url), 'utf8'));
  const fixed = {
    name: settings.workerName,
    compatibility_date: source.compatibility_date,
    workers_dev: source.workers_dev,
    observability: source.observability,
    assets: { html_handling: source.assets.html_handling, not_found_handling: source.assets.not_found_handling, directory: assets },
  };
  await mkdir(tool, { mode: 0o700 });
  for (const file of ['package.json', 'package-lock.json']) {
    await copyFile(new URL('../../' + file, import.meta.url), resolve(tool, file));
  }
  await writeFile(resolve(tool, 'wrangler.json'), JSON.stringify(fixed, null, 2) + '\n');
}

async function previous(release) {
  const { workerName } = deploymentSettings(release.target);
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!/^[a-f0-9]{32}$/i.test(account ?? '') || !token) throw Error('Missing scoped Cloudflare credentials.');
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${workerName}/deployments`;
  const response = await retryCloudflare(() => fetch(url, {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(20_000),
  }));
  if (response.status === 404) {
    await response.body?.cancel();
    await output('version', '');
    return;
  }
  if (!response.ok) throw Error(`Cannot record the previous Cloudflare deployment (${response.status}).`);
  const body = await response.json();
  const versions = body.result?.deployments?.[0]?.versions;
  if (body.success !== true || !Array.isArray(versions) || versions.length !== 1 || versions[0].percentage !== 100 ||
      !WORKER_VERSION.test(versions[0].version_id ?? '')) {
    throw Error('Expected one full-traffic Cloudflare version for automatic rollback.');
  }
  await output('version', versions[0].version_id);
}

export async function verifyStaticSite(origin, edition, release, {
  fetchImpl = fetch, attempts = 8, sleep = wait,
} = {}) {
  exactEntryOrigin(origin, { allowInsecureHttp: release.target === 'preview' && edition === 'cn' });
  validateRelease(release, release);
  if (!['global', 'cn'].includes(edition) || !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 10) {
    throw Error('Invalid static verification options.');
  }
  const server = edition === 'cn' ? 'aliyun' : 'cloudflare';
  const resources = [
    [`/deployment.json?run=${release.runId}`, 200, async response => validateRelease(await response.json(), release)],
    ['/build-info.json', 200, async response => {
      if ((await response.json())?.revision !== release.commit) throw Error('Source revision differs from the release.');
    }],
    ['/config.json', 200, async response => {
      const config = validateConfig(await response.json());
      if (config.siteEdition !== edition || (release.target === 'production' && config.lobbies[server].url !== origin + '/')) {
        throw Error('Deployed lobby edition or origin differs from the release.');
      }
    }],
    ...PUBLIC_FILES.map(file => [file === 'index.html' ? '/' : '/' + file, 200]),
    ['/release.json', 404],
  ];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const results = await Promise.allSettled(resources.map(async ([path, status, validate]) => {
        const response = await fetchImpl(origin + path, {
          cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
        }).catch(() => { throw Error(`Request failed for ${path}.`); });
        try {
          if (response.status !== status) throw Error(`Unexpected HTTP ${response.status} for ${path}.`);
          if (path.endsWith('.mjs') && !/javascript/i.test(response.headers.get('content-type') ?? '')) {
            throw Error(`Incorrect JavaScript Content-Type for ${path}.`);
          }
          if (['/', '/config.json'].includes(path) &&
              !response.headers.get('cache-control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store')) {
            throw Error(`Missing Cache-Control no-store for ${path}.`);
          }
          if (validate) {
            try {
              await validate(response);
            } catch {
              throw Error(`Invalid release or lobby data at ${path}.`);
            }
          }
        } finally {
          if (!response.bodyUsed) await response.body?.cancel();
        }
      }));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      return { origin, edition, commit: release.commit };
    } catch (error) {
      if (attempt === attempts) throw error;
      await sleep(Math.min(10_000, 2000 * attempt));
    }
  }
}

async function verify(release) {
  const settings = deploymentSettings(release.target);
  const results = await Promise.allSettled([
    verifyStaticSite(settings.cloudflareOrigin, 'global', release),
    verifyStaticSite(settings.aliyunOrigin, 'cn', release),
  ]);
  const failures = results.flatMap((result, index) => result.status === 'rejected' ?
    [`${index === 0 ? 'Global' : 'CN'}: ${result.reason.message}`] : []);
  if (failures.length) throw Error(failures.join('\n'));
  const summary = `### Verified ${release.target} lobby\n\n- Global: ${settings.cloudflareOrigin}\n- CN: ${settings.aliyunOrigin}\n- Commit: \`${release.commit}\`\n- Checks run: ${release.runId}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(`Verified both static sites for ${release.commit}.`);
}

async function cleanup(release) {
  for (const artifact of [release.aliyun, release.worker]) {
    const response = await githubArtifact(artifact, { method: 'DELETE' });
    if (![204, 404].includes(response.status)) throw Error(`Could not remove a consumed build artifact (${response.status}).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const release = JSON.parse(await readFile(process.env.RELEASE_RECORD, 'utf8'));
  validateRecord(release);
  const action = process.argv[2];
  const commands = { 'download-worker': downloadWorker, prepare, previous, install: invokeAliyun,
    rollback: record => invokeAliyun(record, 'rollback'), verify, cleanup };
  if (!Object.hasOwn(commands, action)) throw Error('Unknown deployment command.');
  await commands[action](release);
}
