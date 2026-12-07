
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache, hotKeys, stalenessWindow, createVersionedCache } from '../src/cache.mjs';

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

// ---- 版本号缓存：版本对不上直接穿透数据库 ----
function versionedHarness(initialVersion = 1) {
  const metadata = { version: initialVersion };
  const db = new Map();
  const loadCalls = [];
  const cache = createVersionedCache({
    metadata,
    now: (() => { let t = 0; return () => ++t * 1000; })(),
    loadFromDb: async (key) => {
      loadCalls.push(key);
      return db.get(key) ?? null;
    },
  });
  return { metadata, db, loadCalls, cache };
}

test('无缓存首次读穿透数据库并回填', async () => {
  const h = versionedHarness(1);
  h.db.set('u1', { v: 'row-v1' });
  const r = await h.cache.get('u1');
  assert.equal(r.source, 'db');
  assert.equal(r.reason, 'cache_miss');
  assert.equal(r.version, 1);
  assert.deepEqual(r.data, { v: 'row-v1' });
  assert.deepEqual(h.loadCalls, ['u1']);
  assert.equal(h.cache.cachedVersion('u1'), 1);
});
test('同版本第二次读命中缓存，不再回源', async () => {
  const h = versionedHarness(1);
  h.db.set('u1', { v: 'row' });
  await h.cache.get('u1');
  const r2 = await h.cache.get('u1');
  assert.equal(r2.source, 'cache');
  assert.equal(r2.reason, 'hit');
  assert.equal(h.loadCalls.length, 1);
  assert.equal(h.cache.stats().hits, 1);
});
test('重建后版本加一，旧缓存版本对不上 -> 穿透并刷新', async () => {
  const h = versionedHarness(1);
  h.db.set('u1', { v: 'old-table' });
  await h.cache.get('u1'); // v1 回填
  // 当天宽表重建完成，元数据版本 +1，库里是新表数据
  h.metadata.version = 2;
  h.db.set('u1', { v: 'new-table' });
  const r = await h.cache.get('u1');
  assert.equal(r.source, 'db');
  assert.equal(r.reason, 'version_mismatch');
  assert.equal(r.version, 2);
  assert.deepEqual(r.data, { v: 'new-table' });
  assert.equal(h.cache.cachedVersion('u1'), 2);
  assert.equal(h.cache.stats().mismatchReads, 1);
  assert.equal(h.cache.stats().passthroughs, 2);
  // 刷新后再读命中 v2
  const r2 = await h.cache.get('u1');
  assert.equal(r2.source, 'cache');
  assert.deepEqual(r2.data, { v: 'new-table' });
  assert.equal(h.loadCalls.length, 2);
});
test('缓存停在昨天版本、元数据今天版本，多个 key 各自穿透', async () => {
  const h = versionedHarness(1);
  h.cache.set('u1', { v: 'yesterday' }, 1);
  h.cache.set('u2', { v: 'yesterday' }, 1);
  h.metadata.version = 2;
  h.db.set('u1', { v: 'today-1' });
  h.db.set('u2', { v: 'today-2' });
  const [a, b] = await Promise.all([h.cache.get('u1'), h.cache.get('u2')]);
  assert.equal(a.reason, 'version_mismatch');
  assert.equal(b.reason, 'version_mismatch');
  assert.deepEqual(h.cache.passthroughLog().map((e) => e.toVersion), [2, 2]);
});
test('数据库没有该用户时穿透得到 null，不返回旧缓存', async () => {
  const h = versionedHarness(1);
  h.cache.set('ghost', { v: 'stale' }, 1);
  h.metadata.version = 2;
  const r = await h.cache.get('ghost');
  assert.equal(r.source, 'db');
  assert.equal(r.data, null);
});
