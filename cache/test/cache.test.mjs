
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCache, hotKeys, stalenessWindow,
  createVersionRegistry, createWriteService, createVersionedCache,
  staleReadProbability, invalidationReport, recommendNullTtl, cacheKnobs,
  strategyProfiles, rankStrategies, replayHistory,
} from '../src/cache.mjs';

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

// ---- 按版本校验：写服务不感知缓存，漏删键也不会读到旧值 ----

test('版本号等于实体的写入次数', () => {
  const reg = createVersionRegistry();
  assert.equal(reg.get('e'), 0);
  assert.equal(reg.bump('e'), 1);
  assert.equal(reg.bump('e'), 2);
  assert.equal(reg.get('e'), 2);
  assert.equal(reg.bump('other'), 1); // 实体之间互不影响
});

test('写服务不碰缓存，读方靠版本校验仍拿到新值', async () => {
  const cl = clock();
  const db = new Map([['k', 'v1']]);
  const reg = createVersionRegistry();
  const writer = createWriteService(db, reg);
  const cache = createVersionedCache({ registry: reg, ttlMs: 1000, nullTtlMs: 50, now: cl.now });
  const load = async () => (db.has('k') ? db.get('k') : null);

  assert.equal(await cache.read('k', load), 'v1');
  writer.write('k', 'v2'); // 写服务不知道缓存存在，没有任何 del 调用
  cl.tick(10);             // 即使 TTL 远未到期
  assert.equal(await cache.read('k', load), 'v2'); // 版本落后 → 回源
});

test('版本一致时命中，只做一次内存比较不回源', async () => {
  const db = new Map([['k', 1]]);
  const reg = createVersionRegistry();
  const cache = createVersionedCache({ registry: reg });
  const load = async () => db.get('k');
  await cache.read('k', load);
  let calls = 0;
  const v = await cache.read('k', async () => { calls++; return load(); });
  assert.equal(v, 1);
  assert.equal(calls, 0);
  assert.equal(cache.stats().hits, 1);
});

test('缓存穿透：不存在也建缓存，空值用短过期', async () => {
  const cl = clock();
  const db = new Map();
  const reg = createVersionRegistry();
  const cache = createVersionedCache({ registry: reg, nullTtlMs: 50, ttlMs: 1000, now: cl.now });
  const load = async () => (db.has('ghost') ? db.get('ghost') : null);

  assert.equal(await cache.read('ghost', load), null);
  const entry = cache.peek('ghost');
  assert.equal(entry.isNull, true);
  assert.equal(entry.ttl, 50);
  let calls = 0;
  assert.equal(await cache.read('ghost', async () => { calls++; return load(); }), null);
  assert.equal(calls, 0); // 空值标记命中，没有每次都打库
});

test('空值标记在短过期后放行，新建的数据马上读得到', async () => {
  const cl = clock();
  const db = new Map();
  const reg = createVersionRegistry();
  const writer = createWriteService(db, reg);
  const cache = createVersionedCache({ registry: reg, nullTtlMs: 50, ttlMs: 1000, now: cl.now });
  const load = async () => (db.has('k') ? db.get('k') : null);

  await cache.read('k', load);            // 记录「不存在」
  writer.write('k', 'born');              // 实体从无到有
  cl.tick(51);                             // 空值标记已过期
  assert.equal(await cache.read('k', load), 'born');
});

test('回源失败不污染缓存', async () => {
  const reg = createVersionRegistry();
  const cache = createVersionedCache({ registry: reg });
  await assert.rejects(cache.read('k', async () => { throw new Error('db down'); }));
  assert.equal(cache.peek('k'), null);
});

test('读到旧值的概率等于漏失效键数除以总键数', () => {
  assert.equal(staleReadProbability(3, 100), 0.03);
  assert.equal(staleReadProbability(0, 100), 0);
  assert.equal(staleReadProbability(5, 0), 0); // 没有键就没有旧值
});

test('两种机制对照：主动失效按漏失率旧，版本校验恒为零', () => {
  const r = invalidationReport({ missedKeys: 5, totalKeys: 100 });
  assert.equal(r.activeInvalidation, 0.05);
  assert.equal(r.versionCheck, 0);
});

test('空值 TTL 取无→有典型间隔，结论误差不超过两成', () => {
  const ttl = recommendNullTtl(100);
  assert.ok(Math.abs(ttl - 100) <= 100 * 0.2);
  assert.equal(ttl, 100);
  const tight = recommendNullTtl(200, { factor: 0.9 });
  assert.ok(Math.abs(tight - 180) / 200 <= 0.2);
});

test('策略排序：主动失效漏键时版本校验胜出', () => {
  const ranked = rankStrategies(strategyProfiles({ missRate: 0.1 }));
  assert.equal(ranked[0].id, 'version_check');
  const a = ranked.find((p) => p.id === 'active_invalidation');
  const v = ranked.find((p) => p.id === 'version_check');
  assert.ok(v.score > a.score);
});

test('策略画像的触发方与版本位置', () => {
  const [active, version] = strategyProfiles();
  assert.equal(active.trigger, 'writer');
  assert.equal(active.versionLocation, null);
  assert.equal(version.trigger, 'reader');
  assert.equal(version.versionLocation, 'cache_value');
});

test('三个旋钮：失效触发方、版本位置、空值过期时间', () => {
  const knobs = cacheKnobs({ typicalNullGapMs: 200 });
  assert.equal(knobs.invalidationTrigger, 'reader');
  assert.equal(knobs.versionLocation, 'cache_value');
  assert.ok(Math.abs(knobs.nullTtlMs - 200) <= 200 * 0.2);
});

test('同一串读写重放两次给出同样的可见值', async () => {
  const ops = [
    { t: 1, op: 'write', key: 'a', value: 1 },
    { t: 2, op: 'read', key: 'a' },
    { t: 3, op: 'read', key: 'b' },      // 不存在 → 空值标记
    { t: 4, op: 'write', key: 'a', value: 2 },
    { t: 5, op: 'read', key: 'a' },      // 版本校验 → 新值
    { t: 60, op: 'read', key: 'b' },     // 空值标记过期，仍不存在
    { t: 70, op: 'write', key: 'b', value: 'x' },
    { t: 71, op: 'read', key: 'b' },     // 从无到有立刻可见
  ];
  const r1 = await replayHistory(ops);
  const r2 = await replayHistory(ops);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1, [
    { t: 2, key: 'a', visible: 1 },
    { t: 3, key: 'b', visible: null },
    { t: 5, key: 'a', visible: 2 },
    { t: 60, key: 'b', visible: null },
    { t: 71, key: 'b', visible: 'x' },
  ]);
});

test('反例：所有键都设很长 TTL，一次失败的写入会长期挂着旧值', async () => {
  const cl = clock();
  const db = new Map([['k', 'good']]);
  const reg = createVersionRegistry();
  // 长 TTL 但没有版本校验：只有 TTL 这一道防线
  const stale = createCache({ ttlMs: 10_000, now: cl.now });
  stale.set('k', 'poisoned'); // 一次失败写入回填了错误值
  cl.tick(5000);
  assert.equal(stale.get('k'), 'poisoned'); // 用户持续看到错误值

  // 同样的长 TTL 加版本校验：写一次版本就变，错误缓存立即被判旧
  const writer = createWriteService(db, reg);
  const safe = createVersionedCache({ registry: reg, ttlMs: 10_000, now: cl.now });
  await safe.read('k', async () => 'poisoned');
  writer.write('k', 'good');
  assert.equal(await safe.read('k', async () => db.get('k')), 'good');
});
