import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  currentLobby, entryURL, lobbyURL, readInvitation, readPreference, savePreference, validateConfig,
} from '../lobby/routing.mjs';
import { projectLobbyConfig } from '../scripts/build.mjs';

const source = JSON.parse(await readFile(new URL('../lobby/config.json', import.meta.url), 'utf8'));
const cn = projectLobbyConfig(source, 'cn');
const global = projectLobbyConfig(source, 'global');

test('routing is owned by an exact edition, independent of stored preferences', () => {
  assert.equal(currentLobby(cn, cn.lobbies.aliyun.url + '?locale=zh'), 'aliyun');
  assert.equal(currentLobby(global, global.lobbies.cloudflare.url), 'cloudflare');
  assert.equal(currentLobby(cn, global.lobbies.cloudflare.url), null);
  assert.equal(currentLobby(global, cn.lobbies.aliyun.url), null);
  assert.equal(currentLobby(cn, cn.lobbies.aliyun.url + 'lobby/'), null);
  assert.equal(currentLobby(cn, 'http://127.0.0.1:4173/'), 'aliyun');
  assert.equal(currentLobby(global, 'http://[::1]:4174/'), 'cloudflare');
  const storage = { getItem() { assert.fail('Read storage'); }, setItem() { assert.fail('Wrote storage'); } };
  assert.equal(readPreference(storage), null);
  savePreference(storage, 'cloudflare');
  assert.equal(lobbyURL(cn, 'cloudflare'), null);
  assert.equal(entryURL(global, 'wizard', 'aliyun'), null);
  assert.equal(entryURL(cn, 'athlete', 'aliyun'), cn.entries.athlete.aliyun.origin + '/');
  assert.equal(entryURL(cn, 'missing', 'aliyun'), null);
});

test('invitations convert only validated fields into game-specific links', () => {
  const athlete = readInvitation('?game=athlete&room=a-abc234&watch=1&server=aliyun&next=https%3A%2F%2Fexample.test');
  assert.deepEqual(athlete, { game: 'athlete', room: 'ABC234', watch: true, server: 'aliyun' });
  const game = new URL(entryURL(cn, 'athlete', 'aliyun', athlete));
  assert.equal(game.origin, cn.entries.athlete.aliyun.origin);
  assert.equal(game.pathname, '/room/A-ABC234');
  assert.deepEqual([...game.searchParams], [['spectate', '1']]);
  const lobby = new URL(lobbyURL(cn, 'aliyun', athlete));
  assert.deepEqual([...lobby.searchParams], [['game', 'athlete'], ['room', 'A-ABC234'], ['watch', '1'], ['lobbyHop', '1']]);
  const wizard = readInvitation('?game=wizard&room=C-ABCD2345&watch=1&lobbyHop=1');
  assert.equal(new URL(entryURL(global, 'wizard', 'cloudflare', wizard)).search, '?room=C-ABCD2345&watch=1');
  assert.equal(new URL(entryURL(cn, 'catan', 'aliyun', readInvitation('?game=catan&room=A-ABC234&watch=0'))).search,
    '?room=A-ABC234');
  assert.equal(new URL(entryURL(cn, 'duel', 'aliyun', readInvitation('?game=duel&room=A-ABC234&watch=0'))).search,
    '?room=A-ABC234');
  assert.equal(new URL(entryURL(global, 'duel', 'cloudflare', readInvitation('?game=duel&room=C-XYZ789'))).search,
    '?room=C-XYZ789');
  assert.equal(new URL(entryURL(cn, 'wonders', 'aliyun', readInvitation('?game=wonders&room=A-ABC234&watch=0'))).search,
    '?room=A-ABC234');
  assert.equal(new URL(entryURL(global, 'wonders', 'cloudflare', readInvitation('?game=wonders&room=C-XYZ789'))).search,
    '?room=C-XYZ789');
  assert.equal(readInvitation('?unrelated=value'), null);
  assert.equal(entryURL(global, 'athlete', 'cloudflare', athlete), null);
  assert.equal(lobbyURL(global, 'cloudflare', athlete), null);
  assert.equal(entryURL(cn, 'wizard', 'aliyun', athlete), null);
  assert.equal(entryURL(cn, 'athlete', 'aliyun', { ...athlete, room: '../bad' }), null);
});

test('malformed or ambiguous invitations fail closed', () => {
  for (const search of [
    '?game=athlete&room=ABC234',
    '?game=athlete&room=A-ABC234&server=cloudflare',
    '?game=athlete&game=wizard&room=A-ABC234',
    '?game=athlete&room=A-ABC234&room=A-XYZ234',
    '?game=athlete&room=A-ABC234&watch=2',
    '?game=athlete&room=A-ABC234&lobbyHop=0',
    '?game=wizard&room=C-ABC234',
    '?game=catan&room=A-ABO234',
    '?game=catan&room=A-ABC234&watch=1',
    '?game=duel&room=A-ABO234',
    '?game=duel&room=A-ABC234&watch=1',
    '?game=wonders&room=A-ABO234',
    '?game=wonders&room=A-ABC234&watch=1',
    '?room=C-ABCD2345',
  ]) assert.throws(() => readInvitation(search), undefined, search);
});

test('config validation enforces HTTPS, edition, and unique entry origins', () => {
  assert.equal(validateConfig(cn), cn);
  assert.equal(validateConfig(global), global);
  assert.throws(() => validateConfig(source));
  assert.throws(() => projectLobbyConfig(source, 'preview'));
  for (const change of [
    config => { config.lobbies.aliyun.url += 'lobby/'; },
    config => { config.lobbies.aliyun.url = 'http://example.test/'; },
    config => { config.lobbies.aliyun.url += '?foreign=yes'; },
    config => { config.lobbies.cloudflare = global.lobbies.cloudflare; },
    config => { config.entries.wizard.cloudflare = global.entries.wizard.cloudflare; },
    config => { config.entries.wizard.aliyun.origin = 'http://wizard.example.test'; },
    config => { config.entries.wizard.aliyun.origin += '/lobby/'; },
    config => { config.entries.wizard.aliyun.origin = config.entries.athlete.aliyun.origin; },
    config => { delete config.entries.wizard; },
  ]) {
    const candidate = structuredClone(cn);
    change(candidate);
    assert.throws(() => validateConfig(candidate));
  }
});
