
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache, hotKeys, stalenessWindow } from '../src/cache.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('写入后可读', () => {
  const c = createCache();
  c.set('k', 1);
  assert.equal(c.get('k'), 1);
});
test('过期读不到', () => {
  const cl = clock();
  const c = createCache({ ttlMs: 100, now: cl.now });
  c.set('k', 1);
  cl.tick(200);
  assert.equal(c.get('k'), null);
});
test('删除后读不到', () => {
  const c = createCache();
  c.set('k', 1);
  c.del('k');
  assert.equal(c.get('k'), null);
});
test('命中率统计', () => {
  const c = createCache();
  c.set('k', 1);
  c.get('k'); c.get('nope');
  assert.equal(c.stats().hits, 1);
  assert.equal(c.stats().misses, 1);
});
test('双删在写前后各一次', async () => {
  const c = createCache();
  c.set('k', 'old');
  await c.update('k', async () => { c.set('k', 'mid'); });
  assert.equal(c.get('k'), null);
});
test('getOrLoad 未命中回源', async () => {
  const c = createCache();
  assert.equal(await c.getOrLoad('k', async () => 42), 42);
});
test('getOrLoad 命中不回源', async () => {
  const c = createCache();
  c.set('k', 1);
  let called = 0;
  await c.getOrLoad('k', async () => { called++; return 2; });
  assert.equal(called, 0);
});

test('识别热点', () => {
  const r = hotKeys([{ k: 'a', n: 8 }, { k: 'b', n: 2 }], { share: 0.5 });
  assert.equal(r[0].k, 'a');
});
test('无热点返回空', () => {
  assert.deepEqual(hotKeys([{ k: 'a', n: 1 }, { k: 'b', n: 1 }], { share: 0.9 }), []);
});

test('陈旧窗口', () => {
  assert.equal(stalenessWindow(100, 150), 50);
});
test('写先于删则窗口为 0', () => {
  assert.equal(stalenessWindow(150, 100), 0);
});
