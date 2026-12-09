import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { deploymentCandidate, REPOSITORY, selectArtifact } from '../scripts/deploy/ci-gate.mjs';
import {
  deploymentSettings, exactEntryOrigin, safeInvocationDiagnostics, validateArtifactUrl, validateRelease, verifyStaticSite,
} from '../scripts/deploy/ci-release.mjs';
import { retryCloudflare, transientFailure } from '../scripts/deploy/cloudflare-retry.mjs';
import { runCloudflareCommand } from '../scripts/deploy/cloudflare-command.mjs';
import { projectLobbyConfig, PUBLIC_FILES } from '../scripts/build.mjs';

const commit = 'a'.repeat(40);
const release = { target: 'production', commit, runId: 101 };
const preview = { ...release, target: 'preview', prNumber: 3 };
const repository = { full_name: REPOSITORY };
const fork = { full_name: 'somebody/game-lobby' };
const run = {
  id: release.runId, name: 'Checks', path: '.github/workflows/ci.yml', conclusion: 'success',
  status: 'completed', event: 'push', head_branch: 'main', head_sha: commit,
  repository, head_repository: repository,
};
const source = JSON.parse(await readFile(new URL('../lobby/config.json', import.meta.url), 'utf8'));

test('production accepts only a successful Checks push at current own main', () => {
  assert.deepEqual(deploymentCandidate(run, REPOSITORY, null, commit), release);
  for (const change of [
    { head_branch: 'other' }, { event: 'workflow_dispatch' }, { status: 'in_progress' },
    { conclusion: 'failure' }, { head_repository: fork }, { repository: fork }, { head_sha: '0'.repeat(40) },
    { path: '.github/workflows/other.yml' }, { name: 'Other' }, { id: -1 },
  ]) assert.equal(deploymentCandidate({ ...run, ...change }, REPOSITORY, null, commit), null);
  assert.equal(deploymentCandidate(run, REPOSITORY, null, 'b'.repeat(40)), null);
  assert.equal(deploymentCandidate(run, fork.full_name, null, commit), null);
});

test('preview requires the current open PR with a matching head and base', () => {
  const pr = { number: 3, state: 'open', base: { ref: 'main', repo: repository }, head: { sha: commit, repo: repository } };
  const prRun = { ...run, event: 'pull_request', head_branch: 'feature' };
  assert.deepEqual(deploymentCandidate(prRun, REPOSITORY, pr, commit), preview);
  assert.equal(deploymentCandidate(prRun, REPOSITORY, { ...pr, state: 'closed' }, commit), null);
  assert.equal(deploymentCandidate(prRun, REPOSITORY, { ...pr, base: { ...pr.base, ref: 'dev' } }, commit), null);
  assert.equal(deploymentCandidate(prRun, REPOSITORY, { ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }, commit), null);
  const forkPr = { ...pr, head: { sha: commit, repo: fork } };
  const forkRun = { ...prRun, head_repository: fork };
  assert.equal(deploymentCandidate(forkRun, REPOSITORY, forkPr, commit), null);
  assert.deepEqual(deploymentCandidate(forkRun, REPOSITORY, forkPr, commit, { allowForkPreview: true }), preview);
  assert.equal(deploymentCandidate(forkRun, REPOSITORY, pr, commit, { allowForkPreview: true }), null);
});

test('artifact selection binds name, run, SHA, both repositories and a unique digest', () => {
  const name = 'worker-' + commit;
  const digest = 'e'.repeat(64);
  const artifact = {
    name, id: 12, expired: false, digest: 'sha256:' + digest,
    workflow_run: { id: 101, head_sha: commit, repository_id: 90, head_repository_id: 90 },
  };
  const select = artifacts => selectArtifact(artifacts, name, 101, commit, 90);
  assert.deepEqual(select([artifact]), { id: 12, sha256: digest });
  assert.throws(() => select([artifact, { ...artifact, id: 13 }]));
  for (const change of [
    { expired: true }, { digest }, { id: 0 }, { name: 'other' },
    ...Object.entries({ id: 102, head_sha: 'b'.repeat(40), repository_id: 91, head_repository_id: 91 })
      .map(([key, value]) => ({ workflow_run: { ...artifact.workflow_run, [key]: value } })),
  ]) assert.throws(() => select([{ ...artifact, ...change }]));
  const forkArtifact = { ...artifact, workflow_run: { ...artifact.workflow_run, head_repository_id: 91 } };
  assert.deepEqual(selectArtifact([forkArtifact], name, 101, commit, 90, 91), { id: 12, sha256: digest });
});

test('origins, credentials, release metadata and download delivery are target-bound', () => {
  assert.deepEqual(deploymentSettings('production', undefined, {}), {
    workerName: 'game-lobby', cloudflareOrigin: 'https://game-lobby.qiuh23.workers.dev',
    aliyunOrigin: 'https://magical-athlete-online.cn', username: 'game-lobby-deploy',
  });
  assert.equal(deploymentSettings('preview', undefined, {}).aliyunOrigin, 'http://115.29.188.62:8088');
  const override = { ALIYUN_PREVIEW_ORIGIN: 'http://192.0.2.1:8088' };
  const settings = deploymentSettings('preview', undefined, override);
  assert.equal(settings.aliyunOrigin, override.ALIYUN_PREVIEW_ORIGIN);
  assert.equal(settings.username, 'game-lobby-preview-deploy');
  assert.equal(settings.workerName, 'game-lobby-preview');
  assert.throws(() => deploymentSettings('preview', undefined, { ALIYUN_PREVIEW_ORIGIN: 'https://magical-athlete-online.cn' }));
  assert.throws(() => deploymentSettings('unrecognized'));
  for (const origin of ['http://example.test', 'https://example.test/', 'https://u@example.test',
    'https://example.test/#', 'https://example.test/?a=1', 'https://*.example.test']) {
    assert.throws(() => exactEntryOrigin(origin), undefined, origin);
  }
  assert.equal(validateRelease(preview, preview), preview);
  assert.equal(validateRelease(release, release), release);
  for (const change of [{ target: 'preview' }, { runId: '101' }, { commit: '0'.repeat(40) }, { prNumber: 0 }]) {
    assert.throws(() => validateRelease({ ...release, ...change }, release));
  }
  assert.throws(() => validateRelease({ ...preview, prNumber: 4 }, preview));
  const url = 'https://productionresultssa12.blob.core.windows.net/results/asset.zip?sig=redacted';
  assert.equal(validateArtifactUrl(url), url);
  for (const input of [url.replace('https:', 'http:'), url.replace('.net/', '.net:444/'),
    url.replace('.net/', '.net.example.test/'), url.replace('://', '://user@'), url + '#',
    'https://example.test/path', undefined]) assert.throws(() => validateArtifactUrl(input));
});

test('Cloud Assistant diagnostics retain only bounded fixed installer markers', () => {
  const log = [
    'Deployment stage: lock-acquired',
    'Deployment stage: download-failed attempt=1 bytes=0 reason=idle-timeout',
    'Deployment stage: download-verified bytes=123',
    'Deployment stage: install-start https://example.test/?sig=secret',
    'creds and related paths',
    'Deployment stage: download-start attempt=9',
  ];
  assert.deepEqual(safeInvocationDiagnostics({ Output: Buffer.from(log.join('\r\n')).toString('base64') }), log.slice(0, 3));
  assert.deepEqual(safeInvocationDiagnostics({ Output: 42 }), []);
  assert.equal(safeInvocationDiagnostics({ Output: Buffer.from(Array(18).fill(log[0]).join('\n')).toString('base64') }).length, 12);
});

function mockSite(origin, edition, record = release, change = value => value) {
  const requests = [];
  const settings = {
    '/deployment.json': [200, record],
    '/build-info.json': [200, { revision: record.commit }],
    '/config.json': [200, projectLobbyConfig(source, edition)],
    '/release.json': [404, 'Not found'],
  };
  const fetchImpl = async (href, options) => {
    const url = new URL(href);
    assert.equal(url.origin, origin);
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal);
    requests.push(url.pathname + url.search);
    const [status, body] = settings[url.pathname] ?? [200, 'public asset'];
    const fields = {
      status, body,
      headers: { 'cache-control': 'no-store', 'content-type': url.pathname.endsWith('.mjs') ? 'text/javascript; charset=utf-8' : 'text/html' },
    };
    const response = change(fields, url.pathname);
    return new Response(typeof response.body === 'string' ? response.body : JSON.stringify(response.body), response);
  };
  return { requests, fetchImpl, attempts: 1 };
}

test('static verification checks both editions and every named public resource', async () => {
  const { aliyunOrigin, cloudflareOrigin } = deploymentSettings('production', undefined, {});
  for (const [origin, edition] of [[aliyunOrigin, 'cn'], [cloudflareOrigin, 'global']]) {
    const mock = mockSite(origin, edition);
    assert.deepEqual(await verifyStaticSite(origin, edition, release, mock), { origin, edition, commit });
    assert.deepEqual(new Set(mock.requests), new Set([
      '/deployment.json?run=101', '/build-info.json', '/config.json', '/release.json',
      ...PUBLIC_FILES.map(file => file === 'index.html' ? '/' : '/' + file),
    ]));
  }
  const previewOrigin = deploymentSettings('preview', undefined, {}).aliyunOrigin;
  await verifyStaticSite(previewOrigin, 'cn', preview, mockSite(previewOrigin, 'cn', preview));
});

test('static verification rejects bad MIME, cache, status and artifact identity', async () => {
  const origin = deploymentSettings('production', undefined, {}).cloudflareOrigin;
  for (const [path, update, message] of [
    ['/app.mjs', response => { response.headers['content-type'] = 'application/octet-stream'; }, /Content-Type/],
    ['/routing.mjs', response => { response.headers['content-type'] = 'text/html'; }, /Content-Type/],
    ['/', response => { response.headers['cache-control'] = 'max-age=120'; }, /no-store/],
    ['/config.json', response => { delete response.headers['cache-control']; }, /no-store/],
    ['/build-info.json', response => { response.body.revision = 'b'.repeat(40); }, /build-info/],
    ['/deployment.json', response => { response.body = { ...release, runId: 99 }; }, /deployment/],
    ['/config.json', response => { response.body = projectLobbyConfig(source, 'cn'); }, /config/],
    ['/config.json', response => { response.body = structuredClone(response.body); response.body.lobbies.cloudflare.url = 'https://other.test/'; }, /config/],
    ['/release.json', response => { response.status = 200; }, /release/],
    ['/art/catan.svg', response => { response.status = 404; }, /catan/],
  ]) {
    const mock = mockSite(origin, 'global', release, (response, name) => {
      if (name === path) update(response);
      return response;
    });
    await assert.rejects(verifyStaticSite(origin, 'global', release, mock), message);
  }
});

test('static verification retries a temporary publication failure', async () => {
  const origin = deploymentSettings('production', undefined, {}).cloudflareOrigin;
  let count = 0;
  const mock = mockSite(origin, 'global', release, (response, name) => {
    if (name === '/' && count++ === 0) response.status = 503;
    return response;
  });
  const delays = [];
  await verifyStaticSite(origin, 'global', release, { ...mock, attempts: 2, sleep: async delay => delays.push(delay) });
  assert.deepEqual(delays, [2000]);
});

test('Cloudflare retries only bounded transient responses and network errors', async () => {
  const sleeps = [], attempts = [], responses = [
    new Response(null, { status: 429, headers: { 'retry-after': '100' } }),
    new TypeError('fetch failed'),
    new Response(null, { status: 503 }),
    new Response(null, { status: 200 }),
  ];
  const response = await retryCloudflare(async () => {
    const result = responses.shift();
    if (result instanceof Error) throw result;
    return result;
  }, { beforeAttempt: async attempt => attempts.push(attempt), sleep: async ms => sleeps.push(ms) });
  assert.equal(response.status, 200);
  assert.deepEqual(attempts, [0, 1, 2, 3]);
  assert.deepEqual(sleeps, [30_000, 4000, 8000]);
  assert.equal((await retryCloudflare(async () => ({ status: 403 }), { sleep: () => assert.fail('Retried') })).status, 403);
  assert.equal(transientFailure('upstream 529'), true);
  assert.equal(transientFailure('permission denied (403)'), false);
});

test('Wrangler commands only deploy static assets or roll back to an exact UUID', async () => {
  const executions = [];
  let checks = 0;
  const execute = args => {
    executions.push(args);
    return executions.length === 1 ? { status: 1, error: { code: 'ETIMEDOUT' } } : { status: 0 };
  };
  await runCloudflareCommand('deploy', {
    execute, sleep: async () => {}, checkCurrent: async () => { checks++; },
  });
  const deploymentArgs = ['deploy', '--config', 'wrangler.json'];
  assert.deepEqual(executions, [deploymentArgs, deploymentArgs]);
  assert.equal(checks, 2);
  const version = '01234567-0123-4567-89ab-0123456789ab';
  await runCloudflareCommand('rollback', { previous: version, execute });
  assert.deepEqual(executions.at(-1), ['rollback', version, '--yes', '--config', 'wrangler.json', '--message', 'Paired deployment failed']);
  await assert.rejects(runCloudflareCommand('rollback', { previous: '-'.repeat(36), execute }), /version/);
  await assert.rejects(runCloudflareCommand('delete', { execute }), /Unsupported/);
  await assert.rejects(runCloudflareCommand('deploy', {
    checkCurrent: async () => { throw Error('superseded'); },
    execute: () => assert.fail('Executed superseded deployment'),
  }), /superseded/);
});
