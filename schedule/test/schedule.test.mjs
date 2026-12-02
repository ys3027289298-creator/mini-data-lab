
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashJoin } from '../../join/src/join.mjs';
import {
  civilParts,
  dateKeyOf,
  parseDateKey,
  weekdayOfKey,
  addDaysKey,
  eachCivilDay,
  zonedCivilToEpoch,
  zoneOffsetMs,
  businessDateKey,
  naturalDateKey,
  partitionKeyCompare,
  createSchedulePolicy,
  isScheduledDate,
  scheduledRunEpoch,
  planSchedule,
  classifyGapDates,
  incidentFixture,
  cadenceTradeoff,
  chooseCadenceBySla,
  simulateTimeTrigger,
  simulateReadyTrigger,
  compareTriggerModels,
  modelComparisonFixture,
} from '../src/schedule.mjs';

// ---------- 显式时区与民用日历 ----------

test('日期键解析与格式化往返', () => {
  assert.deepEqual(parseDateKey('2026-03-06'), { year: 2026, month: 3, day: 6 });
  assert.equal(dateKeyOf({ year: 2026, month: 3, day: 6 }), '2026-03-06');
  assert.throws(() => parseDateKey('2026/03/06'), /非法日期键/);
});

test('星期编号：事故窗口 2026-03-06 是周五、07 周六、08 周日、09 周一', () => {
  assert.equal(weekdayOfKey('2026-03-06'), 5);
  assert.equal(weekdayOfKey('2026-03-07'), 6);
  assert.equal(weekdayOfKey('2026-03-08'), 0);
  assert.equal(weekdayOfKey('2026-03-09'), 1);
});

test('日期平移跨月末与年末', () => {
  assert.equal(addDaysKey('2026-02-27', 2), '2026-03-01'); // 2026 平年
  assert.equal(addDaysKey('2024-02-28', 1), '2024-02-29'); // 2024 闰年
  assert.equal(addDaysKey('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysKey('2026-03-01', -1), '2026-02-28');
});

test('枚举区间含两端且按日连续', () => {
  assert.deepEqual(eachCivilDay('2026-03-06', '2026-03-09'),
    ['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09']);
});

test('时区偏移：上海 UTC+8、东京 UTC+9、纽约夏令时/冬令时', () => {
  const sh = zonedCivilToEpoch('2026-03-07', { hour: 2, minute: 0 }, 'Asia/Shanghai');
  assert.equal(sh, Date.UTC(2026, 2, 6, 18, 0)); // 周六 02:00 CST = 周五 18:00 UTC
  assert.equal(zoneOffsetMs(sh, 'Asia/Shanghai'), 8 * 3600_000);
  const tk = civilParts(sh, 'Asia/Tokyo');
  assert.equal(dateKeyOf(tk), '2026-03-07');
  assert.equal(`${tk.hour}:${tk.minute}`, '3:0'); // 同一时刻东京是周六 03:00
  // 纽约 7 月夏令时 UTC-4，1 月冬令时 UTC-5
  const nyJul = zonedCivilToEpoch('2026-07-01', { hour: 12 }, 'America/New_York');
  assert.equal(nyJul, Date.UTC(2026, 6, 1, 16, 0));
  const nyJan = zonedCivilToEpoch('2026-01-15', { hour: 12 }, 'America/New_York');
  assert.equal(nyJan, Date.UTC(2026, 0, 15, 17, 0));
});

test('未显式传时区直接报错，不允许依赖服务器本地时区', () => {
  assert.throws(() => civilParts(Date.now()), /IANA 时区/);
  assert.throws(() => businessDateKey(Date.now()), /IANA 时区/);
  assert.throws(() => createSchedulePolicy({ mode: 'daily' }), /IANA 时区/);
});

test('即使改动 process.env.TZ，显式时区结果不变', () => {
  const old = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const ts = zonedCivilToEpoch('2026-03-07', { hour: 1, minute: 30 }, 'Asia/Shanghai');
    assert.equal(businessDateKey(ts, { timeZone: 'Asia/Shanghai', cutoffHour: 2 }), '2026-03-06');
    assert.equal(naturalDateKey(ts, { timeZone: 'Asia/Shanghai' }), '2026-03-07');
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

// ---------- 营业日切分（凌晨两点算前一天） ----------

test('营业日 cutoff=2：01:59 归前一天，02:00 起归当天', () => {
  const at = (day, h, m) => zonedCivilToEpoch(`2026-03-${day}`, { hour: h, minute: m }, 'Asia/Shanghai');
  assert.equal(businessDateKey(at('07', 0, 0), { timeZone: 'Asia/Shanghai', cutoffHour: 2 }), '2026-03-06');
  assert.equal(businessDateKey(at('07', 1, 30), { timeZone: 'Asia/Shanghai', cutoffHour: 2 }), '2026-03-06');
  assert.equal(businessDateKey(at('07', 1, 59), { timeZone: 'Asia/Shanghai', cutoffHour: 2 }), '2026-03-06');
  assert.equal(businessDateKey(at('07', 2, 0), { timeZone: 'Asia/Shanghai', cutoffHour: 2 }), '2026-03-07');
  assert.equal(businessDateKey(at('07', 2, 1), { timeZone: 'Asia/Shanghai', cutoffHour: 2 }), '2026-03-07');
});

test('事故边界事件：周六凌晨 01:30 上海属周五营业日，东京自然日历已是周六', () => {
  const fx = incidentFixture();
  const cmp = partitionKeyCompare(fx.boundaryEvents, {
    businessZone: fx.businessZone,
    serverZone: fx.newServerZone,
    cutoffHour: fx.cutoffHour,
  });
  const byId = Object.fromEntries(cmp.map((c) => [c.id, c]));
  assert.equal(byId['e-002'].bizDate, '2026-03-06');
  assert.equal(byId['e-002'].naturalDate, '2026-03-07');
  assert.equal(byId['e-002'].aligned, false);
  assert.equal(byId['e-003'].aligned, false); // 01:59 同样错位
  assert.equal(byId['e-004'].bizDate, '2026-03-07'); // 02:00 起两边都是周六
  assert.equal(byId['e-004'].aligned, true);
  const misaligned = cmp.filter((c) => !c.aligned);
  assert.deepEqual(misaligned.map((c) => c.id), ['e-001', 'e-002', 'e-003']);
});

// ---------- 调度策略与计划 ----------

test('旧策略 weekdays 在事故窗口只排 6 天，周末两天不排；新策略 daily 排满 8 天', () => {
  const oldPolicy = createSchedulePolicy({ timeZone: 'Asia/Tokyo', mode: 'weekdays', workdays: [1, 2, 3, 4, 5] });
  const newPolicy = createSchedulePolicy({ timeZone: 'Asia/Shanghai', mode: 'daily' });
  const fx = incidentFixture();
  const oldPlan = planSchedule({ from: fx.window.from, to: fx.window.to, policy: oldPolicy });
  const newPlan = planSchedule({ from: fx.window.from, to: fx.window.to, policy: newPolicy });
  assert.deepEqual(oldPlan.map((p) => p.bizDate),
    ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-09']);
  assert.equal(oldPlan.length, 6);
  assert.equal(newPlan.length, 8);
  assert.ok(newPlan.some((p) => p.bizDate === '2026-03-07'));
  assert.ok(newPlan.some((p) => p.bizDate === '2026-03-08'));
  assert.equal(isScheduledDate('2026-03-07', oldPolicy), false);
  assert.equal(isScheduledDate('2026-03-07', newPolicy), true);
});

test('计划触发时刻按显式时区解释：周五营业日在上海 03:30（次日）触发', () => {
  const policy = createSchedulePolicy({ timeZone: 'Asia/Shanghai', mode: 'daily', runHour: 3, runMinute: 30 });
  const runAt = scheduledRunEpoch('2026-03-06', policy); // 周五营业日 -> 周六 03:30 上海
  assert.equal(runAt, zonedCivilToEpoch('2026-03-07', { hour: 3, minute: 30 }, 'Asia/Shanghai'));
  assert.equal(runAt, Date.UTC(2026, 2, 6, 19, 30));
});

// ---------- 缺口归因：2 + 1 = 3 ----------

test('事故缺口归因：跳过 2 天（周六日）+ 时区边界 1 天（周五）= 3 天', () => {
  const fx = incidentFixture();
  const gaps = ['2026-03-06', '2026-03-07', '2026-03-08']; // 与实例表缺口一致（见 backfill 测试）
  const r = classifyGapDates(gaps, {
    businessZone: fx.businessZone,
    scheduleZone: fx.newServerZone,
    oldMode: fx.oldPolicy.mode,
    workdays: fx.oldPolicy.workdays,
    cutoffHour: fx.cutoffHour,
  });
  assert.equal(r.policySkipped.length, 2);
  assert.deepEqual(r.policySkipped.map((x) => x.bizDate).sort(), ['2026-03-07', '2026-03-08']);
  assert.equal(r.tzBoundary.length, 1);
  assert.equal(r.tzBoundary[0].bizDate, '2026-03-06');
  assert.equal(r.tzBoundary[0].observedKey, '2026-03-07'); // 周五营业日结束在东京已是周六
  assert.equal(r.tzBoundary[0].observedWeekdayName, 'Sat');
  assert.equal(r.skippedDays, 2);
  assert.equal(r.boundaryDays, 1);
  assert.equal(r.total, 3);
  assert.equal(r.expectedGapDays, 3);
  assert.match(r.formula, /2.*1.*= 3/);
});

test('归因公式对两个周末同样成立：4 天跳过 + 2 天边界 = 6 天', () => {
  const gaps = ['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-13', '2026-03-14', '2026-03-15'];
  const r = classifyGapDates(gaps, { businessZone: 'Asia/Shanghai', scheduleZone: 'Asia/Tokyo' });
  assert.equal(r.skippedDays, 4);
  assert.equal(r.boundaryDays, 2);
  assert.equal(r.expectedGapDays, 6);
  assert.deepEqual(r.tzBoundary.map((x) => x.bizDate), ['2026-03-06', '2026-03-13']);
});

test('时区一致且策略为每日时，不产生边界归因', () => {
  const r = classifyGapDates(['2026-03-07', '2026-03-08'], {
    businessZone: 'Asia/Shanghai', scheduleZone: 'Asia/Shanghai', oldMode: 'daily',
  });
  assert.equal(r.policySkipped.length, 0);
  assert.equal(r.tzBoundary.length, 0);
});

// ---------- 颗粒度取舍 ----------

test('颗粒度 tradeoff：每天 1 次两周 14 次，每天 24 次 336 次、资源 24 倍', () => {
  const daily = cadenceTradeoff({ days: 14, runsPerDay: 1 });
  assert.equal(daily.executions, 14);
  assert.equal(daily.resourceIndex, 1);
  assert.equal(daily.worstWaitHours, 24);
  const hourly = cadenceTradeoff({ days: 14, runsPerDay: 24 });
  assert.equal(hourly.executions, 336);
  assert.equal(hourly.resourceIndex, 24);
  assert.equal(hourly.computeMinutes, 2688);
});

test('按下游 SLA 选最疏可行颗粒：SLA 6h 选每天 4 次；SLA 5h 选每天 6 次', () => {
  assert.equal(chooseCadenceBySla({ slaHours: 6 }).chosen.runsPerDay, 4);
  assert.equal(chooseCadenceBySla({ slaHours: 5 }).chosen.runsPerDay, 6);
  assert.equal(chooseCadenceBySla({ slaHours: 1 }).chosen.runsPerDay, 24);
  assert.equal(chooseCadenceBySla({ slaHours: 48 }).chosen.runsPerDay, 1);
});

// ---------- 两种触发模型对比（确定性仿真） ----------

test('时间触发模型：14 次调度、3 次空跑（2 次迟到未齐 + 1 次无源数据），平均延迟 61.91 分钟', () => {
  const { days } = modelComparisonFixture();
  const m = simulateTimeTrigger(days);
  assert.equal(m.executions, 14);
  assert.equal(m.emptyRuns, 3);
  assert.deepEqual(m.emptyReasons, { 'not-ready-by-trigger': 2, 'no-source-data': 1 });
  assert.equal(m.processedDates, 11);
  assert.equal(m.latencyMin.mean, 61.91);
  assert.equal(m.latencyMin.max, 85);
  assert.equal(m.latencyMin.min, 40);
});

test('数据就绪触发模型：0 空跑、13 个营业日处理、1 天无源（告警而非空跑），平均延迟 19.77 分钟', () => {
  const { days } = modelComparisonFixture();
  const m = simulateReadyTrigger(days);
  assert.equal(m.emptyRuns, 0);
  assert.equal(m.processedDates, 13);
  assert.equal(m.noDataDates, 1);
  assert.equal(m.latencyMin.mean, 19.77);
  assert.equal(m.latencyMin.max, 22);
  assert.equal(m.latencyMin.min, 18);
  // 延迟 = 10 分钟静默 + 8 分钟运行 + 0~4 分钟轮询等待
  for (const r of m.runsDetail.filter((x) => x.kind === 'done')) {
    assert.ok(r.latencyMin >= 18 && r.latencyMin <= 22);
  }
});

test('对比排序：就绪模型两项都更优，Pareto 占优且胜出，结论对权重不敏感', () => {
  const { days } = modelComparisonFixture();
  const cmp = compareTriggerModels(days);
  assert.equal(cmp.winner, 'data-ready-triggered');
  assert.equal(cmp.paretoDominant, 'data-ready-triggered');
  assert.equal(cmp.ranking[0].model, 'data-ready-triggered');
  assert.ok(cmp.ranking[0].score < cmp.ranking[1].score);
  // 即使把空跑权重调到极低，延迟差距仍然让就绪模型胜出
  const cmp2 = compareTriggerModels(days, { emptyRunWeightMinutes: 0.01 });
  assert.equal(cmp2.winner, 'data-ready-triggered');
});

test('仿真确定性：同一份源数据跑两次，指标与明细完全一致', () => {
  const { days } = modelComparisonFixture();
  const a = compareTriggerModels(days);
  const b = compareTriggerModels(days);
  assert.deepEqual(a.time.runsDetail, b.time.runsDetail);
  assert.deepEqual(a.ready.runsDetail, b.ready.runsDetail);
  assert.equal(a.time.latencyMin.mean, b.time.latencyMin.mean);
});

test('受控小例：数据在触发前就绪则时间模型无空跑，延迟含等待到触发的时间', () => {
  const days = [{ bizDate: '2026-05-04', hasData: true, rows: 10, readyAt: zonedCivilToEpoch('2026-05-05', { hour: 2, minute: 0 }, 'Asia/Shanghai') }];
  const m = simulateTimeTrigger(days, { runHour: 3, runMinute: 30, runMinutes: 8 });
  assert.equal(m.emptyRuns, 0);
  assert.equal(m.processedDates, 1);
  // 02:00 就绪 -> 03:30 触发 + 8 分钟运行 = 98 分钟
  assert.equal(m.latencyMin.mean, 98);
});

// ---------- 与 join 模块联动：日期口径不一致会让 hashJoin 错位 ----------

test('join 错位反例：营业日口径 vs 服务器自然日口径，边界事件 join 不上/错连', () => {
  const fx = incidentFixture();
  const bizAgg = new Map();
  const natAggBuggy = new Map();
  for (const e of fx.boundaryEvents) {
    const bk = businessDateKey(e.ts, { timeZone: 'Asia/Shanghai', cutoffHour: 2 });
    const nk = naturalDateKey(e.ts, { timeZone: 'Asia/Tokyo' });
    bizAgg.set(bk, (bizAgg.get(bk) ?? 0) + e.amount);
    natAggBuggy.set(nk, (natAggBuggy.get(nk) ?? 0) + e.amount);
  }
  const bizRows = [...bizAgg.entries()].map(([date, sum]) => ({ date, bizSum: sum }));
  const natRowsBuggy = [...natAggBuggy.entries()].map(([date, sum]) => ({ date, natSum: sum }));
  const bad = hashJoin(bizRows, natRowsBuggy, (r) => r.date);
  // 错误口径下只有 2026-03-07 键相撞：营业日周六切片 78 错连自然日周六总额 180；周五营业日 102 无匹配
  assert.equal(bad.length, 1);
  assert.equal(bad[0].left.date, '2026-03-07');
  assert.equal(bad[0].left.bizSum, 78);
  assert.equal(bad[0].right.natSum, 180);

  // 修复：两侧统一营业日口径后，两个日期都正确匹配且金额相等
  const natAggFixed = new Map();
  for (const e of fx.boundaryEvents) {
    const bk = businessDateKey(e.ts, { timeZone: 'Asia/Shanghai', cutoffHour: 2 });
    natAggFixed.set(bk, (natAggFixed.get(bk) ?? 0) + e.amount);
  }
  const natRowsFixed = [...natAggFixed.entries()].map(([date, natSum]) => ({ date, natSum }));
  const good = hashJoin(bizRows, natRowsFixed, (r) => r.date);
  assert.equal(good.length, 2);
  assert.ok(good.every((j) => j.left.bizSum === j.right.natSum));
  assert.deepEqual(good.map((j) => j.left.date), ['2026-03-06', '2026-03-07']);
});
