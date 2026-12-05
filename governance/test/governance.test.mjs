import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRegistry,
  impact,
  noticeLeadTime,
  deprecatedAfterDays,
  lastRead,
  canDrop,
  classifyChange,
  planVersionedChange,
  emergencyChange,
  changeFlow,
} from '../src/governance.mjs';

// ---- 依赖记录：注册为主、日志兜底 ----

test('登记成功', () => {
  assert.equal(createRegistry().declare('svc-a', 'orders', 'amount').ok, true);
});
test('重复登记被拒', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  assert.equal(r.declare('svc-a', 'orders', 'amount').reason, 'already_declared');
});
test('登记信息不全被拒', () => {
  assert.equal(createRegistry().declare('svc-a', 'orders', '').reason, 'incomplete_declaration');
});
test('日志读取方可按字段聚合', () => {
  const r = createRegistry();
  r.observe('svc-a', 'orders', 'amount', 1);
  r.observe('svc-a', 'orders', 'amount', 2);
  r.observe('svc-b', 'orders', 'status', 3);
  assert.deepEqual(r.readers('orders', 'amount', 'observed'), ['svc-a']);
});
test('引用两个来源的并集', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  r.observe('svc-b', 'orders', 'amount', 1);
  assert.deepEqual(r.readers('orders', 'amount').sort(), ['svc-a', 'svc-b']);
});

test('覆盖率 = 已登记读取方 / 日志读取方', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  r.observe('svc-a', 'orders', 'amount', 1);
  r.observe('svc-b', 'orders', 'amount', 2);
  assert.equal(r.coverage('orders', 'amount').coverage, 0.5);
});
test('全部登记覆盖率为 1', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  r.observe('svc-a', 'orders', 'amount', 1);
  assert.equal(r.coverage('orders', 'amount').coverage, 1);
});
test('日志为空时覆盖率无定义', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  const c = r.coverage('orders', 'amount');
  assert.equal(c.defined, false);
  assert.equal(c.coverage, null);
});
test('只登记未观测的读取方单列出来', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  r.declare('svc-z', 'orders', 'amount');
  r.observe('svc-a', 'orders', 'amount', 1);
  assert.equal(r.coverage('orders', 'amount').registeredOnly, 1);
});

// ---- 影响面 ----

test('零影响可随便改', () => {
  assert.equal(impact(createRegistry(), 'orders', 'amount').zero, true);
});
test('有读取方影响非零', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  const i = impact(r, 'orders', 'amount');
  assert.equal(i.count, 1);
  assert.equal(i.zero, false);
});
test('日志独有的读取方标为未登记', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  r.observe('svc-b', 'orders', 'amount', 1);
  assert.deepEqual(impact(r, 'orders', 'amount').unregistered, ['svc-b']);
});
test('登记但观测不到的读取方标为 unobserved', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  r.observe('svc-b', 'orders', 'amount', 1);
  assert.deepEqual(impact(r, 'orders', 'amount').unobserved, ['svc-a']);
});

// ---- 通知提前量与废弃天数 ----

test('提前量取最长发布周期', () => {
  assert.equal(noticeLeadTime([7, 30, 14]).days, 30);
});
test('没有有效周期时拒绝', () => {
  assert.equal(noticeLeadTime([0, -1]).reason, 'no_periods');
});
test('月度业务两个月才可删', () => {
  assert.deepEqual(deprecatedAfterDays(30).days, 60);
});
test('周更业务两周才可删', () => {
  assert.equal(deprecatedAfterDays(7).days, 14);
});
test('非法周期被拒', () => {
  assert.equal(deprecatedAfterDays(0).reason, 'bad_cycle');
});

// ---- 废弃判定：连续 N 天没读才能删 ----

test('仍在读的字段不能删', () => {
  const log = [{ reader: 'svc-a', table: 'orders', field: 'amount', at: 55 }];
  const r = canDrop(log, 'orders', 'amount', { asOfDay: 60, thresholdDays: 60 });
  assert.equal(r.drop, false);
  assert.equal(r.reason, 'recently_read');
});
test('超过窗口没读可以删', () => {
  const log = [{ reader: 'svc-a', table: 'orders', field: 'amount', at: 0 }];
  const r = canDrop(log, 'orders', 'amount', { asOfDay: 60, thresholdDays: 60 });
  assert.equal(r.drop, true);
  assert.equal(r.daysSince, 60);
});
test('从未读到不能自动判可删', () => {
  assert.equal(canDrop([], 'orders', 'amount', { asOfDay: 60, thresholdDays: 60 }).reason, 'never_observed');
});
test('最后读取日取最大值', () => {
  const log = [
    { reader: 'svc-a', table: 'orders', field: 'amount', at: 3 },
    { reader: 'svc-b', table: 'orders', field: 'amount', at: 9 },
  ];
  assert.equal(lastRead(log, 'orders', 'amount').lastDay, 9);
});

// ---- 类型变更 = 不兼容 ----

test('整数改字符串按不兼容处理', () => {
  const v = classifyChange({ kind: 'type_change', field: 'amount' });
  assert.equal(v.breaking, true);
  assert.equal(v.versioned, true);
});
test('加可选字段兼容', () => {
  assert.equal(classifyChange({ kind: 'add_optional' }).breaking, false);
});
test('未知变更类型按不兼容处理', () => {
  assert.equal(classifyChange({ kind: 'rename' }).breaking, true);
});

// ---- 版本化：加新字段，旧字段标废 ----

test('版本化加新字段而不是改旧字段', () => {
  const p = planVersionedChange({ kind: 'type_change', field: 'amount' }, { cycleDays: 30 });
  assert.equal(p.to, 'amount_v2');
  assert.equal(p.steps[0], 'add amount_v2');
  assert.ok(p.steps.includes('deprecate amount'));
});
test('删旧字段的天数进计划', () => {
  const p = planVersionedChange({ kind: 'type_change', field: 'amount' }, { cycleDays: 30 });
  assert.equal(p.deprecatedAfterDays, 60);
});

// ---- 紧急通道 ----

test('紧急通道要理由和工单', () => {
  assert.equal(emergencyChange({}).reason, 'urgency_reason_required');
  assert.equal(emergencyChange({ reason: '线上故障' }).reason, 'ticket_required');
});
test('紧急通道事后必须补通知和记录', () => {
  const e = emergencyChange({ reason: '线上故障', ticket: 'INC-1' });
  assert.ok(e.followUps.includes('notify all declared readers'));
  assert.ok(e.followUps.includes('record in change log'));
});

// ---- 变更流程 ----

test('零影响走免通知路径', () => {
  const r = createRegistry();
  const out = changeFlow({ registry: r, table: 'orders', field: 'amount', change: { kind: 'drop', field: 'amount' } });
  assert.equal(out.path, 'free_change');
  assert.deepEqual(out.steps, []);
});
test('有影响必须先通知再记录', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  const out = changeFlow({ registry: r, table: 'orders', field: 'amount', change: { kind: 'add_optional', field: 'amount' }, releasePeriods: [7, 14] });
  assert.equal(out.path, 'notified_change');
  assert.match(out.steps[0], /notify 1 reader/);
  assert.equal(out.leadTimeDays, 14);
  assert.equal(out.steps[1], 'record in change log');
});
test('没有下游发布周期就不给通知提前量', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  assert.equal(changeFlow({ registry: r, table: 'orders', field: 'amount', change: { kind: 'add_optional' } }).reason, 'no_release_periods');
});
test('不兼容变更走版本化步骤', () => {
  const r = createRegistry();
  r.declare('svc-a', 'orders', 'amount');
  const out = changeFlow({ registry: r, table: 'orders', field: 'amount', change: { kind: 'type_change', field: 'amount' }, releasePeriods: [30], cycleDays: 30 });
  assert.ok(out.steps.includes('add amount_v2'));
  assert.equal(out.breaking, true);
});
test('零影响不需要发布周期也能放行', () => {
  assert.equal(changeFlow({ registry: createRegistry(), table: 'orders', field: 'x', change: { kind: 'drop' } }).path, 'free_change');
});
test('没有登记表不能走流程', () => {
  assert.equal(changeFlow({}).reason, 'no_registry');
});
