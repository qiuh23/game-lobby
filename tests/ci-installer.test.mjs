import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  downloadArtifact, pruneReleases, releaseName, rollbackDestinationCommit, validateRequest,
} from '../scripts/deploy/ci-install.mjs';

const commit = 'a'.repeat(40);
const production = 'game-lobby-deploy';
const preview = 'game-lobby-preview-deploy';
const bytes = Buffer.from('checked artifact fixture');
const digest = data => createHash('sha256').update(data).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
const identity = { target: 'production', commit, runId: 120 };
const request = {
  ...identity, artifactSha256: digest(bytes),
  artifactUrl: 'https://productionresultssa12.blob.core.windows.net/result/fixture.zip?sig=private',
};
const script = name => fileURLToPath(new URL('../scripts/deploy/' + name, import.meta.url));

async function temporary(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lobby-installer-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function python(args) {
  const result = spawnSync('python3', args, { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
}

test('installer accepts only exact encoded identities and permitted target actions', () => {
  assert.deepEqual(validateRequest(encode(request), production), request);
  const previewRequest = { ...request, target: 'preview', prNumber: 3 };
  assert.deepEqual(validateRequest(encode(previewRequest), preview), previewRequest);
  assert.deepEqual(validateRequest(encode({ ...identity, action: 'rollback' }), production), { ...identity, action: 'rollback' });
  assert.throws(() => validateRequest(encode(request), preview), /not permitted/);
  assert.throws(() => validateRequest(encode(request), 'constructor'), /not permitted/);
  assert.throws(() => validateRequest(encode(request), 'root'), /not permitted/);
  assert.throws(() => validateRequest(encode({ ...previewRequest, prNumber: undefined }), preview), /pull-request/);
  for (const update of [{ target: 'other' }, { runId: '120' }, { commit: '0'.repeat(40) }, { action: 'delete' },
    { extraPath: '/tmp' }, { action: 'rollback' }, { artifactSha256: 'x'.repeat(64) },
    { artifactUrl: 'http://untrusted.example' }, { prNumber: 0 }]) {
    assert.throws(() => validateRequest(encode({ ...request, ...update }), production));
  }
  for (const encoded of ['broken!', 'YQ', encode(null), encode([]), encode('some text')]) {
    assert.throws(() => validateRequest(encoded, production));
  }
});

test('release directories bind commit and run and reject external rollback locations', () => {
  const base = '/var/www/game-lobby';
  assert.equal(releaseName(commit), commit);
  assert.equal(releaseName(commit, 120), commit + '-120');
  assert.equal(rollbackDestinationCommit(join(base, 'releases', releaseName(commit, 120)), base), commit);
  assert.equal(rollbackDestinationCommit(join(base, 'releases', '0'.repeat(40)), base), '0'.repeat(40));
  for (const run of ['0', '../10', '01', '9007199254740993', '-1']) assert.throws(() => releaseName(commit, run));
  assert.throws(() => releaseName('../release'));
  assert.throws(() => rollbackDestinationCommit(join('/tmp/releases', commit), base));
  assert.throws(() => rollbackDestinationCommit('/var/www/game-lobby/releases/../' + commit, base));
});

test('pruning retains current, previous, the newest spare and unrelated paths', async t => {
  const base = await temporary(t);
  const releaseRoot = join(base, 'releases');
  await mkdir(releaseRoot);
  const [current, previous, newest, old] = [101, 100, 99, 98].map(run => releaseName(commit, run));
  for (const [index, name] of [old, newest, previous, current].entries()) {
    const directory = join(releaseRoot, name);
    await mkdir(directory);
    await utimes(directory, 1_700_000_000 + index, 1_700_000_000 + index);
  }
  await mkdir(join(releaseRoot, 'unrelated'));
  await symlink(join(releaseRoot, current), join(base, 'current'));
  await symlink(join(releaseRoot, previous), join(base, 'previous'));
  await symlink(base, join(releaseRoot, 'b'.repeat(40)));
  await pruneReleases(base);
  assert.deepEqual((await readdir(releaseRoot)).sort(), [current, previous, newest, 'unrelated', 'b'.repeat(40)].sort());
  await rm(join(base, 'current'));
  await symlink(base, join(base, 'current'));
  await assert.rejects(pruneReleases(base), /rollback destination/);
});

test('downloader retries transient responses, checks SHA-256 and writes the full file', async t => {
  const zip = join(await temporary(t), 'artifact.zip');
  const logs = [], delays = [];
  const replies = [new Response('', { status: 503 }), new Response('', { status: 429 }), new Response(bytes)];
  await downloadArtifact(request, zip, {
    fetchImpl: async (url, options) => {
      assert.equal(url, request.artifactUrl);
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal);
      return replies.shift();
    },
    sleep: async ms => delays.push(ms),
    progress: line => logs.push(line),
  });
  assert.deepEqual(await readFile(zip), bytes);
  assert.deepEqual(delays, [2000, 4000]);
  assert.ok(logs.some(line => line.endsWith('reason=http-503')));
  assert.ok(logs.some(line => line.endsWith('reason=http-429')));
  assert.ok(logs.some(line => line === 'Deployment stage: download-verified bytes=' + bytes.length));
  assert.ok(logs.every(line => !line.includes('sig=')));
});

test('downloader refuses denied, oversized or corrupt blobs without retry', async t => {
  const zip = join(await temporary(t), 'artifact.zip');
  for (const [response, message] of [
    [new Response(null, { status: 403 }), /http-403/],
    [new Response(bytes, { headers: { 'content-length': String(64 * 1024 * 1024 + 1) } }), /size-limit/],
    [new Response('wrong bytes'), /sha256-mismatch/],
  ]) {
    await assert.rejects(downloadArtifact(request, zip, {
      fetchImpl: async () => response, sleep: async () => assert.fail('Unexpected retry'), progress: () => {},
    }), message);
    await assert.rejects(readFile(zip), { code: 'ENOENT' });
  }
});

test('downloader bounds stalled body reads and retries without leaking errors', async t => {
  const zip = join(await temporary(t), 'artifact.zip');
  let calls = 0;
  const events = [];
  await downloadArtifact(request, zip, {
    maxAttempts: 2, idleTimeoutMs: 35, attemptTimeoutMs: 1000,
    fetchImpl: async (_url, { signal }) => ++calls === 1
      ? new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(Error(request.artifactUrl)), { once: true });
        },
      }))
      : new Response(bytes),
    sleep: async () => {}, progress: line => events.push(line),
  });
  assert.equal(calls, 2);
  assert.ok(events.some(line => line.endsWith('reason=idle-timeout')));
  assert.ok(events.every(line => !line.includes('sig=')));
  assert.deepEqual(await readFile(zip), bytes);
});

const createFixture = String.raw`
import hashlib, io, json, pathlib, sys, tarfile, zipfile
root, mode, metadata = sys.argv[1:]
root = pathlib.Path(root)
encoded = metadata.encode()
archive_path = root / "bundle.tar.gz"
def add(archive, name, data):
    item = tarfile.TarInfo(name)
    item.size = len(data)
    archive.addfile(item, io.BytesIO(data))
with tarfile.open(archive_path, "w:gz") as archive:
    add(archive, "public/index.html", b"lobby")
    add(archive, "release.json", encoded)
    deployment = json.loads(metadata)
    if mode == "metadata":
        deployment["runId"] += 1
    add(archive, "public/deployment.json", json.dumps(deployment).encode())
    if mode in ("traversal", "absolute", "unexpected", "duplicate"):
        path = {"traversal":"../outside", "absolute":"/outside", "unexpected":"server.env", "duplicate":"public/index.html"}[mode]
        add(archive, path, b"outside")
    if mode == "symlink":
        link = tarfile.TarInfo("public/unsafe")
        link.type = tarfile.SYMTYPE
        link.linkname = "/tmp/outside"
        archive.addfile(link)
data = archive_path.read_bytes()
hash_value = "0"*64 if mode == "digest" else hashlib.sha256(data).hexdigest()
with zipfile.ZipFile(root / "artifact.zip", "w") as archive:
    archive.writestr("aliyun.tar.gz", data)
    archive.writestr("aliyun.tar.gz.sha256", hash_value + "  aliyun.tar.gz\n")
    if mode == "extra":
        archive.writestr("extra.txt", "extra")
`;

test('tar extraction accepts static files and rejects traversal, absolute paths, links and extra roots', async t => {
  const root = await temporary(t);
  for (const mode of ['good', 'traversal', 'absolute', 'unexpected', 'duplicate', 'symlink']) {
    const fixture = join(root, mode);
    await mkdir(fixture);
    assert.equal(python(['-c', createFixture, fixture, mode, JSON.stringify(identity)]).status, 0);
    const output = join(fixture, 'release');
    await mkdir(output);
    const result = python([script('extract-release.py'), join(fixture, 'bundle.tar.gz'), output]);
    if (mode === 'good') {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(join(output, 'public/index.html'), 'utf8'), 'lobby');
      assert.deepEqual(JSON.parse(await readFile(join(output, 'release.json'), 'utf8')), identity);
    } else {
      assert.notEqual(result.status, 0, mode);
      assert.deepEqual(await readdir(output), []);
    }
  }
});

test('ZIP importer verifies member inventory, SHA-256 and embedded metadata', async t => {
  const root = await temporary(t);
  for (const [mode, pattern] of [['good', null], ['extra', /expected file paths/],
    ['digest', /SHA-256 mismatch/], ['metadata', /requested artifact/]]) {
    const fixture = join(root, mode);
    await mkdir(fixture);
    const previewRecord = { ...identity, target: 'preview', prNumber: 5 };
    assert.equal(python(['-c', createFixture, fixture, mode, JSON.stringify(previewRecord)]).status, 0);
    const output = join(fixture, 'output');
    await mkdir(output);
    const result = python([script('unpack-ci-artifact.py'), join(fixture, 'artifact.zip'), output, encode(previewRecord)]);
    if (!pattern) {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual((await readdir(output)).sort(), ['aliyun.tar.gz', 'aliyun.tar.gz.sha256']);
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, pattern);
    }
  }
});
