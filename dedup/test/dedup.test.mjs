
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWindow, createBloom, dedupeExact } from '../src/dedup.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('窗口内重复被拒', () => {
  const c = clock();
  const w = createWindow({ windowMs: 100, now: c.now });
  assert.equal(w.accept('a'), true);
  assert.equal(w.accept('a'), false);
});
test('窗口外可再次接受', () => {
  const c = clock();
  const w = createWindow({ windowMs: 100, now: c.now });
  w.accept('a');
  c.tick(200);
  assert.equal(w.accept('a'), true);
});
test('不同键互不影响', () => {
  const w = createWindow({ windowMs: 100 });
  w.accept('a');
  assert.equal(w.accept('b'), true);
});
test('过期项被清理', () => {
  const c = clock();
  const w = createWindow({ windowMs: 10, now: c.now });
  w.accept('a');
  c.tick(20);
  w.accept('b');
  assert.equal(w.size, 1);
});

test('加入后可查到', () => {
  const b = createBloom();
  b.add('x');
  assert.equal(b.has('x'), true);
});
test('未加入一般查不到', () => {
  const b = createBloom({ bits: 256, hashes: 3 });
  assert.equal(b.has('not-there'), false);
});
test('填充率随元素增', () => {
  const b = createBloom({ bits: 64 });
  const before = b.fill;
  b.add('a');
  assert.ok(b.fill > before);
});
test('初始填充率为 0', () => {
  assert.equal(createBloom().fill, 0);
});

test('精确去重', () => {
  const r = dedupeExact([1, 2, 2, 3]);
  assert.deepEqual(r.kept, [1, 2, 3]);
  assert.equal(r.dropped.length, 1);
});
test('按自定义键去重', () => {
  const r = dedupeExact([{ id: 1 }, { id: 1 }], (x) => x.id);
  assert.equal(r.kept.length, 1);
});
test('无重复全保留', () => {
  assert.equal(dedupeExact([1, 2, 3]).kept.length, 3);
});
