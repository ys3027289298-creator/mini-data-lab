import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  // 既有 rollup API（确认扩展未破坏）
  bucketOf, merge, alignWindow,
  // 新对账模型
  HOUR_MS, DAY_MS, DAY_3, FIXED_NOW_TS, INCIDENT_DAY_KEY,
  CANONICAL_TIME_FIELD, LEGACY_TIME_FIELD, BACKFILL_WINDOW_MS, BACKFILL_WINDOW_MINUTES,
  buildFixture, deriveBackfillWindow, runLegacyPipeline, runCorrectedPipeline,
  signatureTrace, keyMismatchBridge, aggregateBuckets, rollupHourToDay, mergeBucketTables,
  createHLL, buildResults, renderTextReport, stableStringify, dayKeyOf, hourKeyOf,
} from '../src/rollup.mjs';

const fx = buildFixture();
const legacy = runLegacyPipeline(fx);
const corrected = runCorrectedPipeline(fx);
const results = buildResults();

test('固定时间锚点：事故日是第三天 20261203，诊断时刻 2026-12-04T12:00Z', () => {
  assert.equal(new Date(FIXED_NOW_TS).toISOString(), '2026-12-04T12:00:00.000Z');
  assert.equal(new Date(DAY_3).toISOString(), '2026-12-03T00:00:00.000Z');
  assert.equal(INCIDENT_DAY_KEY, '20261203');
  assert.equal(dayKeyOf(DAY_3), '20261203');
  assert.equal(hourKeyOf(DAY_3 + 2 * HOUR_MS + 59 * 60000), '20261203T02');
});

test('夹具确定性：同一种子两次构建深相等，不依赖时钟/随机', () => {
  assert.deepEqual(buildFixture(), fx);
  assert.equal(fx.rows.length, 1030); // 16 锚点 + 3×338 背景
  assert.equal(fx.anchors.length, 16);
  assert.equal(fx.bulk.length, 1014);
  assert.equal(fx.regularRows.length, 1028);
  assert.deepEqual(fx.outlierRows.map((r) => r.visit_id).sort(), ['v_corr_26h', 'v_corr_30h']);
});

test('题述签名记录：02:59→03:10 跨小时，旧小时表归 02 桶、旧天表按 end 归第三天', () => {
  const t = signatureTrace(fx);
  assert.equal(t.startIso, '2026-12-03T02:59:00.000Z');
  assert.equal(t.endIso, '2026-12-03T03:10:00.000Z');
  assert.equal(t.startHourBucket, '20261203T02');
  assert.equal(t.endHourBucket, '20261203T03');
  assert.equal(t.hourMovedByEndKey, true);
  assert.equal(t.dayMovedByEndKey, false); // 11 分钟跨度不跨天
  assert.equal(t.legacyHourAssignedBucket, '20261203T02'); // 小时表按 start
  assert.equal(t.legacyDayAssignedKey, '20261203');        // 天表按 end → 第三天
  assert.equal(t.canonicalAssignedKey, '20261203');        // 统一字段后一致
});

test('结论一：所有层统一到 start_ts 后，小时 PV 之和恒等于天 PV', () => {
  assert.equal(CANONICAL_TIME_FIELD, 'start_ts');
  assert.equal(LEGACY_TIME_FIELD, 'end_ts');
  for (const d of corrected.dayChecks) {
    assert.equal(d.pvMatch, true, `${d.dayKey} PV 不守恒`);
    assert.equal(d.uvMatch, true, `${d.dayKey} UV 并集不守恒`);
    assert.equal(d.pvMatchesFullDetail, true);
    assert.equal(d.uvMatchesFullDetail, true);
  }
  // 用既有 rollup.bucketOf 验证归桶式子
  assert.equal(bucketOf(DAY_3 + 2 * HOUR_MS + 59 * 60000, HOUR_MS), DAY_3 + 2 * HOUR_MS);
});

test('结论二：回补窗口 W=6h=360min，由常规流最大迟到 5h40m 向上对齐小时定出', () => {
  const w = deriveBackfillWindow(fx.regularRows);
  assert.equal(w.maxLagVisitId, 'v_late_max_5h40m');
  assert.equal(w.rawMaxLagMs, 20_400_000);   // 5h40m
  assert.equal(w.rawMaxLagMinutes, 340);
  assert.equal(w.windowMs, 21_600_000);       // 6h 对齐
  assert.equal(w.windowMinutes, 360);
  assert.equal(w.windowHours, 6);
  assert.equal(BACKFILL_WINDOW_MS, 6 * HOUR_MS);
  assert.equal(BACKFILL_WINDOW_MINUTES, 360);
});

test('回补路由守恒：1028 行进窗口回补，2 条 26h/30h 超窗记录进修正表，无静默丢失', () => {
  assert.deepEqual(corrected.coverage, {
    totalRows: 1030, backfillRows: 1028, correctionRows: 2, accounted: 1030,
    noSilentDrop: true, uniqueVisitIds: true,
  });
  assert.deepEqual(corrected.corrections.map((c) => c.visit_id), ['v_corr_26h', 'v_corr_30h']);
  const c26 = corrected.corrections.find((c) => c.visit_id === 'v_corr_26h');
  const c30 = corrected.corrections.find((c) => c.visit_id === 'v_corr_30h');
  assert.equal(c26.lagHours, 26);
  assert.equal(c26.flag, 'BEYOND_BACKFILL_WINDOW');
  assert.equal(c26.canonicalDayKey, '20261203');
  assert.equal(c30.lagHours, 30);
  assert.equal(c30.canonicalDayKey, '20261202');
});

test('修复后三天权威汇总锁定：PV 338/343/349，UV 96/100/100', () => {
  const byDay = new Map(corrected.authoritativeDay.map((d) => [d.bucketKey, d]));
  assert.equal(byDay.get('20261201').pv, 338);
  assert.equal(byDay.get('20261201').uv, 96);
  assert.equal(byDay.get('20261202').pv, 343);
  assert.equal(byDay.get('20261202').uv, 100);
  assert.equal(byDay.get('20261203').pv, 349);
  assert.equal(byDay.get('20261203').uv, 100);
  const d3hours = corrected.authoritativeHour.filter((h) => h.bucketKey.startsWith('20261203'));
  assert.equal(d3hours.length, 24);
  assert.equal(d3hours.reduce((s, h) => s + h.pv, 0), 349);
});

test('结论三：去重在最高层并集——D3 精确 UV=100，朴素Σ小时UV=322 虚增 222', () => {
  const i = corrected.incident;
  assert.equal(i.uvAuthoritativeUnion, 100);
  assert.equal(i.uvExactFromDetail, 100);
  assert.equal(i.naiveSumOfHourUv, 322);
  assert.equal(i.uvOvercount, 222);
  // 区间顶层去重 108（96 个背景用户 + 12 个锚点用户），三天 UV 相加 296 虚增 188
  assert.equal(i.rangeUvExact, 108);
  assert.equal(i.sumOfDayUv, 296);
  assert.equal(i.dayUvCrossLayerOvercount, 188);
});

test('同一用户 u_1001 当天 3 次访问落在 3 个小时桶：分层相加计 3、顶层并集计 1', () => {
  const visits = fx.rows.filter((r) => r.user_id === 'u_1001' && dayKeyOf(r.start_ts) === INCIDENT_DAY_KEY);
  assert.equal(visits.length, 3);
  const hours = new Set(visits.map((r) => hourKeyOf(r.start_ts)));
  assert.deepEqual([...hours].sort(), ['20261203T02', '20261203T04', '20261203T21']);
  const h02 = corrected.authoritativeHour.find((h) => h.bucketKey === '20261203T02');
  assert.ok(h02.users.includes('u_1001'));
  const d3 = corrected.authoritativeDay.find((d) => d.bucketKey === '20261203');
  assert.equal(d3.users.filter((u) => u === 'u_1001').length, 1);
});

test('同小时重复 u_1002 两条：小时桶 PV=2 但 UV=1', () => {
  const h10 = corrected.authoritativeHour.find((h) => h.bucketKey === '20261203T10');
  assert.ok(h10.pv >= 2);
  assert.equal(h10.users.filter((u) => u === 'u_1002').length, 1);
});

test('旧管线复现看板对不上：D3 小时面板 343 vs 旧天表(end) 350，差 +7', () => {
  assert.deepEqual(legacy.incident, {
    dayKey: '20261203',
    hourPanelPvStartKey: 343,
    naiveHourUvSum: 316,
    legacyDayPvEndKey: 350,
    legacyDayUvEndKey: 101,
    unifiedDayPvStartKey: 343, // 键统一后天由小时上卷，与小时面板严格相等
    unifiedDayUvUnion: 96,
    gapDayEndMinusHourStart: 7,
    uvOvercountNaiveVsUnion: 220,
  });
});

test('差异桥接恒等：+7 = 2 条跨午夜键错配 + 5 条旧小时封口漏收', () => {
  const b = keyMismatchBridge(fx, legacy);
  assert.equal(b.hourPanelPv, 343);
  assert.equal(b.dayCardPv, 350);
  assert.equal(b.signedGapDayMinusHour, 7);
  assert.equal(b.identityCheck, true);
  assert.equal(b.onlyInHour.length, 0);
  const ids = b.onlyInDay.map((x) => x.visit_id).sort();
  assert.deepEqual(ids, [
    'v_bulk_00757', 'v_bulk_00939',
    'v_late_2h', 'v_late_5h', 'v_late_max_5h40m',
    'v_midnight_1', 'v_midnight_2',
  ]);
  const midnight = b.onlyInDay.filter((x) => x.tag === 'cross-midnight');
  assert.equal(midnight.length, 2);
  assert.ok(midnight.every((x) => x.reasons.some((r) => r.includes('start 键不在 D3'))));
});

test('旧小时封口丢失 11 行（含 4 条常规迟到锚点与 4 条背景行 + 2 超窗）', () => {
  assert.equal(legacy.hourDropped.length, 11);
  assert.deepEqual([...legacy.hourDropped].sort(), [
    'v_bulk_00122', 'v_bulk_00515', 'v_bulk_00546', 'v_bulk_00757', 'v_bulk_00939',
    'v_corr_26h', 'v_corr_30h',
    'v_late_2h', 'v_late_3h30', 'v_late_5h', 'v_late_max_5h40m',
  ]);
  // 45 分钟那条在 09:15 首封前到达，未被丢
  assert.ok(!legacy.hourDropped.includes('v_late_45m'));
  // 旧天表日封更晚（次日 00:30），只丢两条超窗记录
  assert.deepEqual([...legacy.dayDropped].sort(), ['v_corr_26h', 'v_corr_30h']);
  // 被小时封口漏掉的窗口内记录，在修复管线中全部回补进权威表
  const recoveredIds = new Set(corrected.backfillRows.map((r) => r.visit_id));
  for (const id of ['v_late_2h', 'v_late_3h30', 'v_late_5h', 'v_late_max_5h40m', 'v_bulk_00122']) {
    assert.ok(recoveredIds.has(id), `${id} 应被回补`);
  }
});

test('增量合并等价于全量聚合：两个分片各自聚合后 merge 与一次聚合深相等', () => {
  const half = Math.floor(fx.rows.length / 2);
  const strip = (t) => t.map(({ bucketKey, pv, uv, users }) => ({ bucketKey, pv, uv, users }));
  const a = aggregateBuckets(fx.rows.slice(0, half), CANONICAL_TIME_FIELD, HOUR_MS);
  const b = aggregateBuckets(fx.rows.slice(half), CANONICAL_TIME_FIELD, HOUR_MS);
  const merged = mergeBucketTables(a, b, HOUR_MS);
  const full = strip(aggregateBuckets(fx.rows, CANONICAL_TIME_FIELD, HOUR_MS));
  assert.deepEqual(strip(merged), full);
  // 小时上卷天与直接按天聚合一致
  const rolled = rollupHourToDay(aggregateBuckets(fx.rows, CANONICAL_TIME_FIELD, HOUR_MS));
  const direct = aggregateBuckets(fx.rows, CANONICAL_TIME_FIELD, DAY_MS);
  assert.deepEqual(rolled.map((d) => ({ bucketKey: d.bucketKey, pv: d.pv, uv: d.uv, users: d.users })),
    direct.map((d) => ({ bucketKey: d.bucketKey, pv: d.pv, uv: d.uv, users: d.users })));
});

test('HLL 可合并近似：D3 估计误差 <2%，奇偶拆分合并后寄存器与单 HLL 完全一致', () => {
  const t = results.dedupTradeoff.fixtureIncidentDay;
  assert.equal(t.exactUv, 100);
  assert.equal(t.hllP12Estimate, 99);
  assert.ok(t.hllErrorPct < 2, `HLL 误差 ${t.hllErrorPct}% 过大`);
  assert.equal(t.hllMergeRegistersIdentical, true);
  // 合成 100 个 key 的 HLL 也应接近精确
  const h = createHLL({ p: 12 });
  for (let i = 0; i < 100; i += 1) h.add(`synthetic_user_${i}`);
  assert.ok(Math.abs(h.estimate() - 100) / 100 < 0.05);
});

test('±20% 稳健性：窗口带覆盖实测最大值，带内路由守恒、真离群通道稳定', () => {
  const s = results.sensitivity;
  assert.deepEqual(s.backfillWindow.band20pctMinutes, [288, 432]);
  assert.equal(s.backfillWindow.pointMinutes, 360);
  assert.equal(s.backfillWindow.rawMaxWithinBand, true);
  assert.equal(s.backfillWindow.within20pct, true);
  assert.deepEqual(s.backfillWindow.measurementPerturbationIntegerHourBand, [5, 7]);
  assert.equal(s.backfillWindow.conservationHoldsEverywhere, true);
  assert.equal(s.backfillWindow.trueOutlierLaneStable, true);
  assert.deepEqual(s.dedupLevel.uvBand20pct, [80, 120]);
  assert.equal(s.bucketingField.robust, true);
});

test('做法对照：预聚合多层在默认权重与全部 0.3..0.9 权重下胜出，查询快 600 倍以上', () => {
  const a = results.architecture;
  assert.equal(a.winner, 'preagg-multi-layer');
  assert.ok(a.scoresAtDefaultWeight.preagg > a.scoresAtDefaultWeight.adhoc);
  assert.ok(a.latencySpeedup > 100);
  assert.equal(a.dailyWork.workReductionFactor, 80000);
  assert.ok(a.crossoverLatencyWeight > 0 && a.crossoverLatencyWeight < 0.2);
  for (const w of a.weightRobustness) assert.equal(w.winner, 'preagg-multi-layer');
  assert.match(a.recommendation, /预聚合/);
});

test('确定性契约：buildResults 两次深相等，重放摘要一致且指纹为 8 位十六进制', () => {
  assert.deepEqual(buildResults(), results);
  const p1 = stableStringify(runCorrectedPipeline(fx).authoritativeDay);
  const p2 = stableStringify(runCorrectedPipeline(fx).authoritativeDay);
  assert.equal(p1, p2);
  assert.equal(results.replay.identical, true);
  assert.match(results.replay.fingerprint, /^[0-9a-f]{8}$/);
  const replay = JSON.parse(results.replay.canonicalJson);
  assert.equal(replay.windowMs, BACKFILL_WINDOW_MS);
  assert.equal(replay.canonicalDay.length, 3);
  assert.deepEqual(replay.corrections, ['v_corr_26h', 'v_corr_30h']);
  assert.ok(renderTextReport(results).includes('三个结论'));
});

test('既有 rollup 原语与新模型共存：merge 集合并集语义不变', () => {
  const m = merge(
    { bucket: 0, count: 1, sum: 1, min: 1, max: 1, distinct: ['a', 'b'] },
    { bucket: 0, count: 1, sum: 2, min: 1, max: 2, distinct: ['b', 'c'] });
  assert.equal(m.count, 2);
  assert.equal(m.distinct, 3);
  assert.equal(alignWindow(1500, 3500, 1000).buckets, 3);
});
