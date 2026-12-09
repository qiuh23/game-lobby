import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { catanGeometry, renderCatan } from '../scripts/generate-catan-art.mjs';

const key = point => point.join(',');
const edgeKey = (a, b) => [key(a), key(b)].sort().join('|');

test('Catan illustration shares one closed 19-hex grid across all elements', () => {
  const { tiles, edges, outline, roads, buildings, ports } = catanGeometry();
  const vertices = new Set(tiles.flatMap(tile => tile.vertices.map(key)));
  const grid = new Map(edges.map(edge => [edgeKey(edge.a, edge.b), edge]));
  assert.equal(tiles.length, 19);
  assert.equal(new Set(tiles.map(tile => tile.q + ',' + tile.r)).size, 19);
  assert.ok(tiles.every(tile => tile.vertices.length === 6));
  assert.equal(vertices.size, 54);
  assert.equal(grid.size, 72);
  assert.equal(edges.filter(edge => edge.count === 1).length, 30);
  assert.equal(edges.filter(edge => edge.count === 2).length, 42);
  assert.equal(outline.length, 30);
  assert.equal(new Set(outline.map(key)).size, outline.length);
  for (const [index, point] of outline.entries()) {
    assert.equal(grid.get(edgeKey(point, outline[(index + 1) % outline.length])).count, 1);
  }
  assert.equal(roads.length, 7);
  assert.equal(new Set(roads.map(road => edgeKey(road.a, road.b))).size, roads.length);
  for (const road of roads) assert.ok(grid.has(edgeKey(road.a, road.b)));
  assert.equal(buildings.length, 3);
  for (const building of buildings) {
    assert.ok(vertices.has(key(building.anchor)));
    assert.ok(roads.some(road => road.color === building.color && [key(road.a), key(road.b)].includes(key(building.anchor))));
  }
  assert.equal(ports.length, 3);
  assert.equal(new Set(ports.map(port => port.edge.id)).size, ports.length);
  for (const port of ports) {
    assert.equal(grid.get(edgeKey(port.edge.a, port.edge.b)).count, 1);
    assert.deepEqual(port.midpoint, port.edge.a.map((value, index) => (value + port.edge.b[index]) / 2));
    assert.ok(Math.hypot(...port.outer) > Math.hypot(...port.midpoint));
  }
});

test('checked-in Catan SVG matches the renderer', async () => {
  assert.equal(await readFile(new URL('../lobby/art/catan.svg', import.meta.url), 'utf8'), renderCatan());
});
