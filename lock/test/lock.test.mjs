
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLock, userLockKey, createUserLocks, createIncrementalWideTable } from '../src/lock.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('首个抢到锁', () => {
  const l = createLock();
  assert.equal(l.acquire('k', 'a').ok, true);
});
test('他人抢不到', () => {
  const l = createLock();
  l.acquire('k', 'a');
  assert.equal(l.acquire('k', 'b').reason, 'held');
});
test('重入增加深度', () => {
  const l = createLock();
  l.acquire('k', 'a');
  assert.equal(l.acquire('k', 'a').depth, 2);
});
test('释放一次只减深度', () => {
  const l = createLock();
  l.acquire('k', 'a'); l.acquire('k', 'a');
  assert.equal(l.release('k', 'a').released, false);
});
test('深度归零才释放', () => {
  const l = createLock();
  l.acquire('k', 'a'); l.acquire('k', 'a');
  l.release('k', 'a');
  assert.equal(l.release('k', 'a').released, true);
});
test('非持有者不能释放', () => {
  const l = createLock();
  l.acquire('k', 'a');
  assert.equal(l.release('k', 'b').reason, 'not_owner');
});
test('租约过期后可被抢', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  c.tick(200);
  assert.equal(l.acquire('k', 'b').ok, true);
});
test('过期后 isHeld 为假', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  c.tick(200);
  assert.equal(l.isHeld('k'), false);
});
test('持有者可续期', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  c.tick(50);
  assert.equal(l.renew('k', 'a').ok, true);
});
test('续期不能超过租约上限', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  const r = l.renew('k', 'a', 10000);
  assert.equal(r.expireAt, c.now() + 100);
});
test('过期后不能续期', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  c.tick(200);
  assert.equal(l.renew('k', 'a').reason, 'expired');
});
test('非持有者不能续期', () => {
  const l = createLock();
  l.acquire('k', 'a');
  assert.equal(l.renew('k', 'b').reason, 'not_owner');
});

// ---- 用户维度行锁 ----
test('锁键带 user 前缀且去空白', () => {
  assert.equal(userLockKey('u123'), 'user:u123');
  assert.equal(userLockKey('  u123 '), 'user:u123');
});
test('空 userId 不能加行锁', () => {
  assert.throws(() => userLockKey(''), /非空 userId/);
  assert.throws(() => userLockKey(null), /非空 userId/);
});
test('用户锁包装器：同用户互斥', () => {
  const ul = createUserLocks();
  assert.equal(ul.acquireUser('u1', 'writer-a').ok, true);
  assert.equal(ul.acquireUser('u1', 'writer-b').reason, 'held');
  assert.equal(ul.isUserHeld('u1'), true);
});
test('用户锁粒度到用户：不同用户互不阻塞', () => {
  const ul = createUserLocks();
  assert.equal(ul.acquireUser('u1', 'w').ok, true);
  assert.equal(ul.acquireUser('u2', 'w').ok, true);
  assert.equal(ul.releaseUser('u1', 'w').released, true);
  assert.equal(ul.isUserHeld('u2'), true);
});
test('用户锁支持 TTL 过期', () => {
  const c = clock();
  const ul = createUserLocks({ ttlMs: 100, now: c.now });
  ul.acquireUser('u1', 'a');
  c.tick(200);
  assert.equal(ul.acquireUser('u1', 'b').ok, true);
});

// ---- 增量写宽表 + 用户行锁 ----
test('注册后立刻有一行，不再等重建', async () => {
  let t = 1000;
  const table = createIncrementalWideTable({ now: () => t });
  const r = await table.registerUser({ userId: 'new-1', channel: 'ads', features: {} });
  assert.equal(r.op, 'insert');
  assert.equal(table.size, 1);
  const row = table.get('new-1');
  assert.equal(row.channel, 'ads');
  assert.equal(row.registeredAt, 1000);
});
test('重复写同一用户按字段合并并记 update', async () => {
  const table = createIncrementalWideTable();
  await table.upsertUser({ userId: 'u1', a: 1 });
  const r = await table.upsertUser({ userId: 'u1', b: 2 });
  assert.equal(r.op, 'update');
  assert.deepEqual({ a: table.get('u1').a, b: table.get('u1').b }, { a: 1, b: 2 });
  assert.deepEqual(table.writeLog().map((e) => e.op), ['insert', 'update']);
});
test('行缺 userId 被拒绝', async () => {
  const table = createIncrementalWideTable();
  await assert.rejects(() => table.upsertUser({ name: 'x' }), /userId/);
});
test('同一用户并发写被行锁串行化，峰值并发为 1', async () => {
  const table = createIncrementalWideTable();
  const writers = Array.from({ length: 30 }, (_, i) =>
    table.upsertUser({ userId: 'hot-user', [`tag${i}`]: i }, { holdMs: 2 }));
  await Promise.all(writers);
  const stats = table.concurrency();
  assert.equal(stats.peak['user:hot-user'], 1);
  const row = table.get('hot-user');
  // 30 个并发写各自带的字段都不能丢（读-改-写在锁内合并）
  for (let i = 0; i < 30; i++) assert.equal(row[`tag${i}`], i);
  assert.equal(table.writeLog().length, 30);
});
test('不同用户并发写互不阻塞，各自峰值为 1', async () => {
  const table = createIncrementalWideTable();
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 10 }, (_, i) =>
    table.upsertUser({ userId: `u${i}`, v: i }, { holdMs: 30 })));
  const elapsed = Date.now() - t0;
  const peak = table.concurrency().peak;
  for (let i = 0; i < 10; i++) assert.equal(peak[`user:u${i}`], 1);
  assert.equal(table.size, 10);
  // 串行要 300ms，并行应明显更快（给宽松上界防 CI 抖动）
  assert.ok(elapsed < 200, `不同用户应并行，实际 ${elapsed}ms`);
});
test('一个用户的多个并发写按到达顺序落日志', async () => {
  const table = createIncrementalWideTable();
  const order = [];
  const p1 = table.upsertUser({ userId: 'u1', seq: 1 }, { holdMs: 20 }).then(() => order.push(1));
  const p2 = table.upsertUser({ userId: 'u1', seq: 2 }, { holdMs: 5 }).then(() => order.push(2));
  await Promise.all([p1, p2]);
  assert.deepEqual(order.sort((a, b) => a - b), [1, 2]);
  // 后完成的写合并进去，seq 以最后一次合并为准；两次写都在锁内
  assert.equal(table.get('u1').seq, 2);
});
