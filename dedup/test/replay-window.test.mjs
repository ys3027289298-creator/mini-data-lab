
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REPLAY_DEDUP_CALIBRATION,
  REPLAY_DEDUP_WINDOW_MS,
  createReplayDedupWindow,
  planReplayDedupWindow,
} from '../src/dedup.mjs';

function clock() {
  let t = 0;
  return { now: () => t, set: (v) => { t = v; }, advance: (ms) => { t += ms; } };
}

test('窗口由最大重放 horizon 规划且放大不超过两成', () => {
  const plan = planReplayDedupWindow({
    maxReplayHorizonMs: 330_000,
    safetyMargin: 0.05,
    roundToMs: 30_000,
  });
  assert.equal(plan.windowMs, 360_000);
  assert.equal(REPLAY_DEDUP_WINDOW_MS, 360_000);
  assert.equal(REPLAY_DEDUP_CALIBRATION.maxReplayHorizonMs, 330_000);
  assert.ok(plan.toleranceError > 0);
  assert.ok(plan.toleranceError <= 0.2);
  assert.equal(plan.withinTwoPct, true);
  assert.ok(Math.abs(plan.toleranceError - (360_000 / 330_000 - 1)) < 1e-12);
});

test('规划器拒绝超过两成的取整放大', () => {
  assert.throws(
    () => planReplayDedupWindow({ maxReplayHorizonMs: 100, roundToMs: 1000 }),
    /超过两成/,
  );
  assert.throws(() => planReplayDedupWindow({ maxReplayHorizonMs: 0 }), /正数/);
});

test('重放窗口内同一变更键被识别为重复', () => {
  const c = clock();
  const w = createReplayDedupWindow({ windowMs: 360_000, now: c.now });
  assert.equal(w.accept('orders:1@coord-1', 0), true);
  c.advance(329_999);
  assert.equal(w.accept('orders:1@coord-1', c.now()), false);
  assert.equal(w.has('orders:1@coord-1', c.now()), true);
  assert.equal(w.stats.hits, 1);
});

test('到达 TTL 边界后键过期，可作为新的重放周期再次接受', () => {
  const c = clock();
  const w = createReplayDedupWindow({ windowMs: 10_000, now: c.now });
  w.accept('k', 0);
  c.advance(9_999);
  assert.equal(w.accept('k', c.now()), false);
  c.advance(1); // t=10000，expiresAt=10000，按 <= 过期
  assert.equal(w.has('k', c.now()), false);
  assert.equal(w.accept('k', c.now()), true);
  assert.equal(w.stats.expiredReaccepted, 1);
});

test('不同键互不影响且 purge 清理全部过期项', () => {
  const c = clock();
  const w = createReplayDedupWindow({ windowMs: 100, now: c.now });
  w.accept('a', 0);
  w.accept('b', 10);
  c.advance(110); // 逻辑时钟到 110：a 的 expiresAt=100、b 的 expiresAt=110 均按 <= 过期
  assert.equal(w.purge(c.now()), 2);
  assert.equal(w.size, 0);
});

test('大量键下 accept 保持 O(1) 账本语义且统计正确', () => {
  const w = createReplayDedupWindow({ windowMs: 60_000 });
  const n = 5_000;
  for (let i = 0; i < n; i += 1) assert.equal(w.accept(`k${i}`, 0), true);
  for (let i = 0; i < n; i += 1) assert.equal(w.accept(`k${i}`, 1_000), false);
  assert.equal(w.size, n);
  assert.equal(w.stats.misses, n);
  assert.equal(w.stats.hits, n);
});
