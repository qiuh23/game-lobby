import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildLobby, GLOBAL_HEADERS, PUBLIC_FILES, SITE_FILES } from '../scripts/build.mjs';
import { sourceRevision, verifyBuildInfo } from '../scripts/build-info.mjs';
import { validateConfig } from '../lobby/routing.mjs';

const root = new URL('../', import.meta.url);
const read = name => readFile(new URL(name, root), 'utf8');

test('build projects only each edition and includes all referenced public assets', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'lobby-resources-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const cnDir = join(temporary, 'cn');
  const globalDir = join(temporary, 'global');
  await buildLobby({ cnDir, globalDir });
  const html = await read('lobby/index.html');
  const referenced = [...html.matchAll(/\b(?:src|href)="\.\/([^"]*)"/g)].map(([, path]) => path || 'index.html');
  const source = JSON.parse(await read('lobby/config.json'));
  for (const [directory, edition, server] of [[cnDir, 'cn', 'aliyun'], [globalDir, 'global', 'cloudflare']]) {
    const raw = await readFile(join(directory, 'config.json'), 'utf8');
    assert.ok(raw.endsWith('\n'));
    const config = validateConfig(JSON.parse(raw));
    assert.deepEqual(config, {
      version: 2, siteEdition: edition,
      lobbies: { [server]: source.lobbies[server] },
      entries: Object.fromEntries(Object.entries(source.entries).map(([key, value]) => [key, { [server]: value[server] }])),
    });
    const expected = [...PUBLIC_FILES, 'config.json', 'build-info.json', ...(edition === 'global' ? ['_headers'] : [])];
    const files = (await readdir(directory)).filter(name => name !== 'art')
      .concat((await readdir(join(directory, 'art'))).map(name => 'art/' + name));
    assert.deepEqual(files.sort(), expected.sort());
    for (const file of new Set([...PUBLIC_FILES, ...referenced])) {
      assert.equal(await readFile(join(directory, file), 'utf8'), await read('lobby/' + file));
    }
    await assert.rejects(readFile(join(directory, 'art/README.md')), { code: 'ENOENT' });
    assert.deepEqual(await verifyBuildInfo(directory, sourceRevision()), { revision: sourceRevision() });
    await assert.rejects(verifyBuildInfo(directory, (sourceRevision() === 'a'.repeat(40) ? 'b' : 'a').repeat(40)),
      /differs/);
  }
  assert.equal(await readFile(join(globalDir, '_headers'), 'utf8'), GLOBAL_HEADERS);
  await writeFile(join(globalDir, 'stale-file.txt'), 'stale');
  await buildLobby({ cn: false, globalDir });
  await assert.rejects(readFile(join(globalDir, 'stale-file.txt')), { code: 'ENOENT' });
  await assert.rejects(buildLobby({ cnDir: globalDir, globalDir }), /separate/);
});

test('both Nginx templates enforce the static allowlist and security headers', async () => {
  for (const [filename, name] of [['nginx-lobby.conf.template', 'game-lobby'], ['nginx-lobby-preview.conf.template', 'game-lobby-preview']]) {
    const template = await read('deploy/' + filename);
    assert.doesNotMatch(template, /\bproxy_pass\b/);
    assert.match(template, /server_tokens off;/);
    assert.match(template, /access_log off;/);
    assert.match(template, /error_log \/var\/log\/nginx\/error\.log warn;/);
    assert.match(template, new RegExp('root /var/www/' + name + '/current/public;'));
    assert.match(template, /location = \/ \{ try_files \/index\.html =404; \}/);
    assert.match(template, /location \/ \{ return 404; \}/);
    assert.match(template, /text\/javascript js mjs;/);
    assert.match(template, /add_header X-Content-Type-Options "nosniff" always;/);
    assert.match(template, /add_header Referrer-Policy "no-referrer" always;/);
    assert.match(template, /add_header Cache-Control "no-store" always;/);
    assert.match(template, /add_header Content-Security-Policy "default-src 'self';.*base-uri 'none'; form-action 'none'" always;/);
    const regex = new RegExp(template.match(/location ~ (\^\S+\$) \{/)[1]);
    for (const file of SITE_FILES) assert.match('/' + file, regex);
    for (const path of ['/api/health', '/socket.io/', '/server.env', '/release.json', '/.ready',
      '/art/README.md', '/art/other.svg', '/../server.env', '/_headers', '/lobby/index.html']) assert.doesNotMatch(path, regex);
    if (name === 'game-lobby') {
      assert.match(template, /location \^~ \/\.well-known\/acme-challenge\/\s*\{\s*root \/var\/lib\/letsencrypt;\s*try_files \$uri =404;/);
      assert.match(template, /return 301 https:\/\/__APEX_DOMAIN__\$request_uri;/);
      assert.match(template, /listen 443 ssl;/);
      assert.match(template, /ssl_protocols TLSv1\.2 TLSv1\.3;/);
    } else {
      assert.match(template, /listen \$\{PREVIEW_PORT\};/);
      assert.match(template, /server_name \$\{PUBLIC_IP\};/);
      assert.match(template, /if \(\$host != "\$\{PUBLIC_IP\}"\) \{ return 421; \}/);
    }
  }
});
