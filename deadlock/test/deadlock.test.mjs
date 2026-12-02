import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mulberry32,
  lockOrder,
  percentile,
  lockWaitTimeoutMs,
  backoffMs,
  compareStrategies,
  tuneDeadlockPolicy,
  simulatePessimistic,
  simulateOptimistic,
} from '../src/deadlock.mjs';

// 造一份并发负载：n 个事务，每个锁两行，行数和顺序都随种子变
function workload({ n = 24, rows = 6, seed = 7, workMs = 10 }) {
  const rand = mulberry32(seed);
  return Array.from({ length: n }, () => {
    const a = Math.floor(rand() * rows);
    const b = (a + 1 + Math.floor(rand() * (rows - 1))) % rows;
    return { keys: rand() < 0.5 ? [a, b] : [b, a], workMs };
  });
}

test('加锁序列按主键升序，且不改原数组', () => {
  const keys = [3, 1, 2];
  assert.deepEqual(lockOrder(keys), [1, 2, 3]);
  assert.deepEqual(keys, [3, 1, 2]);
  assert.deepEqual(lockOrder([2, 1]), [1, 2]);
});

test('锁等待超时取正常耗时的 p99', () => {
  const d = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(d, 0.5), 50.5);
  assert.equal(lockWaitTimeoutMs(d), 100); // p99=99.01 向上取整
  assert.ok(lockWaitTimeoutMs(d) > percentile(d, 0.5)); // 比正常事务长
});

test('退避确定可复现、有上限、随次数增长', () => {
  const seq = (s) => [0, 1, 2].map((a) => backoffMs(a, { baseMs: 20, rand: mulberry32(s) }));
  assert.deepEqual(seq(9), seq(9));
  assert.ok(backoffMs(0, { baseMs: 20, rand: () => 0 }) < backoffMs(2, { baseMs: 20, rand: () => 0 }));
  assert.ok(backoffMs(20, { baseMs: 20, capMs: 500, rand: () => 0.999 }) <= 500);
});

test('悲观乐观各算一次平均耗时，按两项排序取小', () => {
  const args = { txnMs: 10, waitMs: 6, retryMs: 30, lockOverheadMs: 2 };
  const low = compareStrategies({ ...args, conflictRate: 0.01 });
  assert.equal(low.pick, 'optimistic');   // 冲突少：重来便宜
  const high = compareStrategies({ ...args, conflictRate: 0.4 });
  assert.equal(high.pick, 'pessimistic'); // 冲突多：等待便宜
  assert.equal(low.pick, low.pessimisticMs <= low.optimisticMs ? 'pessimistic' : 'optimistic');
});

test('三个数一次给齐：顺序、超时、退避', () => {
  const durations = [10, 12, 11, 13, 12, 11, 10, 12, 11, 200];
  const p = tuneDeadlockPolicy({
    normalDurationsMs: durations, conflictRate: 0.01,
    txnMs: 12, waitMs: 6, retryMs: 30, lockOverheadMs: 2,
  });
  assert.equal(p.lockOrder, 'pk-asc');
  assert.equal(p.timeoutMs, lockWaitTimeoutMs(durations));
  assert.equal(p.backoff.capMs, p.timeoutMs);
  assert.ok(p.backoff.baseMs >= 1 && p.backoff.baseMs <= p.backoff.capMs);
  assert.equal(p.strategy, 'optimistic');
});

test('经典场景：两事务反序锁两行，不统一顺序必死锁', () => {
  const txns = [{ keys: [1, 2], workMs: 10 }, { keys: [2, 1], workMs: 10 }];
  const bad = simulatePessimistic({ txns, ordered: false, seed: 1 });
  assert.equal(bad.deadlocks, 1);
  assert.equal(bad.commits, 2); // 杀受害者后重试，最终都提交
  const good = simulatePessimistic({ txns, ordered: true, seed: 1 });
  assert.equal(good.deadlocks, 0);
  assert.equal(good.commits, 2);
});

test('只靠超时不统一顺序：死锁反复发生（活锁）；统一顺序才根治', () => {
  const txns = workload({ n: 16, rows: 3, seed: 4 });
  const opts = { seed: 6, timeoutMs: 25, baseMs: 1, capMs: 4 };
  const bad = simulatePessimistic({ txns, ordered: false, ...opts });
  assert.ok(bad.deadlocks > 0); // 超时只是把死锁变成失败重试，重试还会再死锁
  const good = simulatePessimistic({ txns, ordered: true, ...opts });
  assert.equal(good.deadlocks, 0);
});

test('远程调用挪到事务外：持锁时间和总耗时都下降', () => {
  const txns = workload({ n: 20, rows: 4, seed: 9 });
  const inside = simulatePessimistic({ txns, seed: 2, remoteMs: 50, remoteInside: true });
  const outside = simulatePessimistic({ txns, seed: 2, remoteMs: 50, remoteInside: false });
  assert.ok(outside.totalHoldMs < inside.totalHoldMs);
  assert.ok(outside.makespanMs <= inside.makespanMs);
  assert.equal(outside.commits, inside.commits);
});

test('同一段并发事务重放两次：结果一致且零死锁', () => {
  const txns = workload({ n: 24, rows: 4, seed: 3 });
  const opts = { ordered: true, timeoutMs: 100, seed: 8 };
  const a = simulatePessimistic({ txns, ...opts });
  const b = simulatePessimistic({ txns, ...opts });
  assert.deepEqual(a, b);
  assert.equal(a.deadlocks, 0);
  assert.equal(a.commits + a.failures, txns.length);
});

test('三个结论误差不超过两成', () => {
  // 结论一：统一顺序预测死锁为 0，实测 0
  const txns = workload({ n: 24, rows: 4, seed: 3 });
  const ord = simulatePessimistic({ txns, ordered: true, seed: 5 });
  assert.equal(ord.deadlocks, 0);

  // 结论二：p99 采样估计与分布真值（指数分布均值 50，p99=50·ln100）误差 ≤20%
  const rand = mulberry32(42);
  const samples = Array.from({ length: 4000 }, () => -Math.log(1 - rand()) * 50);
  const truth = 50 * Math.log(100);
  assert.ok(Math.abs(lockWaitTimeoutMs(samples) - truth) / truth <= 0.2);

  // 结论三：乐观锁平均尝试次数模型 1/(1-c) 与实测误差 ≤20%
  const optTxns = workload({ n: 30, rows: 4, seed: 11 });
  const opt = simulateOptimistic({ txns: optTxns, seed: 1 });
  assert.equal(opt.failures, 0);
  const c = opt.conflicts / opt.attempts;
  const measured = opt.attempts / optTxns.length;
  const model = 1 / (1 - c);
  assert.ok(Math.abs(measured - model) / model <= 0.2);
});

test('乐观锁仿真同样可重放', () => {
  const txns = workload({ n: 20, rows: 4, seed: 13 });
  const a = simulateOptimistic({ txns, seed: 3 });
  const b = simulateOptimistic({ txns, seed: 3 });
  assert.deepEqual(a, b);
  assert.equal(a.commits + a.failures, txns.length);
});
