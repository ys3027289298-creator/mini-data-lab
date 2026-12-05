
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickReplica, needsPrimary, failover, staleness } from '../src/replica.mjs';

const now = 10000;
const reps = [
  { id: 'r1', up: true, lastSync: 9500 },
  { id: 'r2', up: true, lastSync: 9900 },
  { id: 'r3', up: false, lastSync: 9999 },
];

test('选延迟最小的健康从库', () => {
  assert.equal(pickReplica(reps, { now }).id, 'r2');
});
test('全部挂掉返回 null', () => {
  assert.equal(pickReplica([{ id: 'x', up: false, lastSync: 0 }], { now }), null);
});
test('延迟过大被排除', () => {
  const r = pickReplica([{ id: 'slow', up: true, lastSync: 0 }], { now, maxLag: 100 });
  assert.equal(r, null);
});

test('刚写完要走主库', () => {
  assert.equal(needsPrimary({ justWrote: true, now: 1000, writeAt: 900 }), true);
});
test('写太久了可走从库', () => {
  assert.equal(needsPrimary({ justWrote: true, now: 2000, writeAt: 1000 }), false);
});
test('没写走从库', () => {
  assert.equal(needsPrimary({ justWrote: false }), false);
});

test('主库正常不动', () => {
  assert.equal(failover({ primaryUp: true, replicas: reps, now }).action, 'none');
});
test('主库挂掉提升最同步的', () => {
  const r = failover({ primaryUp: false, replicas: reps, now });
  assert.equal(r.action, 'promote');
  assert.equal(r.id, 'r2');
});
test('无从库可用', () => {
  const r = failover({ primaryUp: false, replicas: [{ id: 'x', up: false, lastSync: 0 }], now });
  assert.equal(r.action, 'unavailable');
});

test('陈旧度计算', () => {
  const s = staleness(2000, 1000, 10);
  assert.equal(s.lagSec, 1);
  assert.equal(s.probablyStale, 10);
});
test('同步及时不陈旧', () => {
  assert.equal(staleness(1000, 1000, 5).lagSec, 0);
});

// ---------------- 复制容量：速率上限由延迟预算反推 ----------------
import { replicationCapacity, replayLagMs, rateCapFromLag } from '../src/replica.mjs';

test('写入能力扣掉读流量', () => {
  const c = replicationCapacity({ applyRowsPerSec: 1800, readReserve: 0.5 });
  assert.equal(c.writeRowsPerSec, 900);
});

test('一个延迟窗口的积压上限', () => {
  const c = replicationCapacity({ applyRowsPerSec: 1800, readReserve: 0.5, lagBudgetMs: 2000 });
  assert.equal(c.maxRowsInWindow, 1800);
});

test('单批重放在延迟预算内', () => {
  const c = replicationCapacity({ applyRowsPerSec: 1800, readReserve: 0.5, lagBudgetMs: 2000 });
  const r = replayLagMs(1800, c);
  assert.equal(r.withinBudget, true);
});

test('超窗口的批会被判超预算', () => {
  const c = replicationCapacity({ applyRowsPerSec: 1800, readReserve: 0.5, lagBudgetMs: 2000 });
  assert.equal(replayLagMs(3600, c).withinBudget, false);
});

test('非法参数返回 null', () => {
  assert.equal(replicationCapacity({ applyRowsPerSec: 0 }), null);
  assert.equal(replicationCapacity({ applyRowsPerSec: 1800, readReserve: 1 }), null);
});

test('速率上限 = 写入能力', () => {
  assert.equal(rateCapFromLag({ applyRowsPerSec: 1800, readReserve: 0.5 }), 900);
});

test('读保护比例越高，能用来越快', () => {
  const a = rateCapFromLag({ applyRowsPerSec: 1800, readReserve: 0.2 });
  const b = rateCapFromLag({ applyRowsPerSec: 1800, readReserve: 0.5 });
  assert.ok(a > b);
});
