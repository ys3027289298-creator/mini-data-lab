
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bfs, shortestPath, hasCycle, degrees } from '../src/graph.mjs';

const g = { a: ['b', 'c'], b: ['d'], c: ['d'], d: [] };

test('BFS 覆盖可达节点', () => {
  assert.equal(bfs(g, 'a').length, 4);
});
test('深度限制生效', () => {
  assert.equal(bfs(g, 'a', { maxDepth: 1 }).length, 3);
});
test('不重复访问', () => {
  const nodes = bfs(g, 'a').map((x) => x.node);
  assert.equal(new Set(nodes).size, nodes.length);
});
test('记录层级', () => {
  const m = bfs(g, 'a');
  assert.equal(m.find((x) => x.node === 'a').depth, 0);
  assert.equal(m.find((x) => x.node === 'd').depth, 2);
});

test('最短路', () => {
  assert.deepEqual(shortestPath(g, 'a', 'd'), ['a', 'b', 'd']);
});
test('自己到自己', () => {
  assert.deepEqual(shortestPath(g, 'a', 'a'), ['a']);
});
test('不可达返回 null', () => {
  assert.equal(shortestPath({ a: [] }, 'a', 'z'), null);
});

test('有环被告出', () => {
  assert.equal(hasCycle({ a: ['b'], b: ['a'] }), true);
});
test('无环返回 false', () => {
  assert.equal(hasCycle(g), false);
});
test('自环是环', () => {
  assert.equal(hasCycle({ a: ['a'] }), true);
});

test('出度统计', () => {
  assert.equal(degrees(g).out.get('a'), 2);
});
test('入度统计', () => {
  assert.equal(degrees(g).in.get('d'), 2);
});
