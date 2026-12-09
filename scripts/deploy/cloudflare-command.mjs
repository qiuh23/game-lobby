import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDeployment } from './ci-gate.mjs';
import { retryCloudflare, transientFailure, WORKER_VERSION } from './cloudflare-retry.mjs';

async function checkReleaseIsCurrent() {
  const release = JSON.parse(await readFile(process.env.RELEASE_RECORD, 'utf8'));
  const current = await resolveDeployment(release.repository, release.runId, process.env.GITHUB_TOKEN, {
    allowForkPreview: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
      process.env.GITHUB_REF === 'refs/heads/main' && process.env.ALLOW_FORK_PREVIEW === 'true',
    actor: process.env.GITHUB_ACTOR,
  });
  if (!current || ['target', 'commit', 'prNumber'].some(key => current[key] !== release[key]) ||
      ['aliyun', 'worker'].some(key => current[key].id !== release[key].id ||
        current[key].sha256 !== release[key].sha256)) {
    throw Error('The checked build was superseded before publication.');
  }
}

export async function runCloudflareCommand(action, {
  directory = process.env.WRANGLER_TOOL_DIR,
  previous = process.env.PREVIOUS_WORKER_VERSION,
  checkCurrent = checkReleaseIsCurrent,
  execute = args => spawnSync(process.execPath, [resolve(directory, 'node_modules/wrangler/bin/wrangler.js'), ...args], {
    cwd: directory, env: process.env, encoding: 'utf8', timeout: 240_000, maxBuffer: 4 * 1024 * 1024,
  }),
  sleep,
} = {}) {
  if (!['deploy', 'rollback'].includes(action)) throw Error('Unsupported fixed Worker operation.');
  if (action === 'rollback' && !WORKER_VERSION.test(previous ?? '')) throw Error('Missing exact previous Worker version.');
  const args = action === 'deploy' ? ['deploy', '--config', 'wrangler.json'] :
    ['rollback', previous, '--yes', '--config', 'wrangler.json', '--message', 'Paired deployment failed'];
  const result = await retryCloudflare(async () => {
    const result = execute(args);
    const output = String(result.stdout ?? '') + String(result.stderr ?? '');
    if (output) process.stdout.write(output);
    if (result.status === 0) return { status: 200 };
    if (transientFailure(output) || transientFailure(result.error?.code ?? '')) return { status: 503 };
    throw Error('Fixed Worker command failed.');
  }, {
    sleep,
    beforeAttempt: action === 'deploy' ? checkCurrent : undefined,
    onRetry: attempt => console.log(`Cloudflare temporary failure; retry ${attempt}/3 with the same checked artifact.`),
  });
  if (result.status !== 200) throw Error('Cloudflare is unavailable after bounded retries.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCloudflareCommand(process.argv[2]);
}
