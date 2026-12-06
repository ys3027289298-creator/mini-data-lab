
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PERIODS,
  BASIS,
  CUTOVER,
  APPROVAL_DATE,
  FINANCE_CLOSE_DAY,
  financeCloseDate,
  cutoverPeriod,
  revenueOf,
  recordedBasis,
  buildRawCells,
  ledgerAsOf,
  validateCorrections,
  CORRECTIONS,
  monthlyRevenue,
  basisChangeReading,
  newChannelReviews,
  channelRanking,
  lostQuarter,
  NEW_CHANNEL,
  partialFixCounterexample,
  buildSeries,
  boardReading,
  windowPeriods,
  querySpec,
  snapshotStoreValue,
  snapshotStoreQuery,
  snapshotStoreDetail,
  replaySnapshot,
  relativeError,
  snapshotAudit,
  snapshotCost,
  chooseSnapshotStrategy,
  COST_ASSUMPTIONS,
  canonicalJson,
  fingerprint,
  buildResults,
  headline,
} from '../src/dashboard.mjs';

// ---------- 时间轴与结账周期 ----------

test('看板窗口 21 个账期，从 2025-01 到 2026-09', () => {
  assert.equal(PERIODS.length, 21);
  assert.equal(PERIODS[0], '2025-01');
  assert.equal(PERIODS[PERIODS.length - 1], '2026-09');
});

test('账期在次月 10 日结账', () => {
  assert.equal(financeCloseDate('2026-05'), '2026-06-10');
  assert.equal(financeCloseDate('2026-06'), '2026-07-10');
  assert.equal(FINANCE_CLOSE_DAY, 10);
});

test('口径切换由结账周期定出：6-18 批准，切到 6 月账期', () => {
  // 5 月账期 6-10 已结账，6 月账期 7-10 还未结账，所以 6 月是第一个可切换的账期
  assert.equal(cutoverPeriod(APPROVAL_DATE), '2026-06');
  assert.equal(CUTOVER, '2026-06');
});

test('结账日之前批准则切到当月之前的账期', () => {
  assert.equal(cutoverPeriod('2026-06-09'), '2026-05');
});

// ---------- 口径版本与收入 ----------

test('同一行明细两个口径都能算', () => {
  const cell = { gross: 100, refund: 18 };
  assert.equal(revenueOf(cell, BASIS.GROSS), 100);
  assert.equal(revenueOf(cell, BASIS.NET), 82);
});

test('缺行返回 null 而不是 0', () => {
  assert.equal(revenueOf(null, BASIS.GROSS), null);
});

test('记账口径：切换期前 v1、之后 v2', () => {
  assert.equal(recordedBasis('2026-05', CUTOVER), BASIS.GROSS);
  assert.equal(recordedBasis('2026-06', CUTOVER), BASIS.NET);
  assert.equal(recordedBasis('2026-07', CUTOVER), BASIS.NET);
});

// ---------- 明细与修正 ----------

test('明细每个账期 5~6 个渠道，新渠道上线前记 0、砍掉后无记录', () => {
  const cells = buildRawCells();
  const early = cells.filter((c) => c.period === '2025-01');
  assert.equal(early.length, 6); // 5 个常规 + 新渠道 0
  const jan = early.find((c) => c.channel === NEW_CHANNEL.name);
  assert.equal(jan.gross, 0);
  const after = cells.filter((c) => c.period === '2025-07');
  assert.equal(after.some((c) => c.channel === NEW_CHANNEL.name), false);
});

test('明细两次生成深相等（确定性）', () => {
  assert.equal(canonicalJson(buildRawCells()), canonicalJson(buildRawCells()));
});

test('修正记录校验通过', () => {
  const v = validateCorrections(buildRawCells(), CORRECTIONS);
  assert.equal(v.ok, true);
  assert.equal(v.count, 1);
});

test('修正 id 重复被判出', () => {
  const dup = [...CORRECTIONS, CORRECTIONS[0]];
  const v = validateCorrections(buildRawCells(), dup);
  assert.ok(v.issues.some((i) => i.kind === 'duplicate_id'));
});

test('修正指向不存在的明细格被判出', () => {
  const bad = [{ ...CORRECTIONS[0], period: '2025-03', channel: 'nope' }];
  const v = validateCorrections(buildRawCells(), bad);
  assert.ok(v.issues.some((i) => i.kind === 'unknown_cell'));
});

test('修正按 postedAt 截止应用', () => {
  const raw = buildRawCells();
  const before = ledgerAsOf(raw, CORRECTIONS, '2026-08-31');
  const after = ledgerAsOf(raw, CORRECTIONS, '2026-11-20');
  const period = '2026-07';
  const pick = (cells) => cells.filter((c) => c.period === period).reduce((a, c) => a + c.gross, 0);
  assert.equal(pick(before) - pick(after), 6_800_000);
});

// ---------- 事故 1：新渠道基数与均值 ----------

test('新渠道 2025-04 第一次产生收入：环比不可比，不是增长 0', () => {
  const r = newChannelReviews();
  const apr = r.reviews['2025-04'];
  assert.equal(apr.samples[apr.samples.length - 1].reason, 'zero_base');
  assert.equal(apr.samples[apr.samples.length - 1].comparable, false);
  assert.equal(apr.valid.mean, null); // 没有有效样本
  assert.equal(apr.calendar.mean, 0); // 旧看板把空值画成 0
});

test('新渠道 2025-05 旧均值被拉到三分之一，新均值与真实 6% 吻合', () => {
  const r = newChannelReviews();
  const may = r.reviews['2025-05'];
  assert.equal(may.samples.length, 3);
  assert.equal(may.calendar.validSamples, 1);
  assert.equal(may.calendar.mean, 0.02); // 一个有效项 6%，被 3 个日历月一除
  assert.equal(may.valid.mean, 0.06);
  assert.ok(Math.abs(relativeError(may.calendar.mean, 0.06) - 0.6667) < 1e-3);
  assert.equal(relativeError(may.valid.mean, 0.06), 0);
});

test('新渠道 2025-06 仍在垫底（旧口径 4% vs 真实 6%）', () => {
  const r = newChannelReviews();
  const jun = r.reviews['2025-06'];
  assert.equal(jun.calendar.mean, 0.04);
  assert.equal(jun.valid.mean, 0.06);
});

test('2025-05 的月度会按旧均值把新渠道排最后，按新均值排第一', () => {
  const raw = buildRawCells();
  const old = channelRanking({ rawCells: raw, endPeriod: '2025-05', denominator: 'calendar' });
  const fixed = channelRanking({ rawCells: raw, endPeriod: '2025-05', denominator: 'valid' });
  assert.equal(old[old.length - 1].channel, NEW_CHANNEL.name);
  assert.equal(fixed[0].channel, NEW_CHANNEL.name);
});

test('2025-06 的排名也一样：旧口径垫底，新口径第一', () => {
  const raw = buildRawCells();
  const old = channelRanking({ rawCells: raw, endPeriod: '2025-06', denominator: 'calendar' });
  const fixed = channelRanking({ rawCells: raw, endPeriod: '2025-06', denominator: 'valid' });
  assert.equal(old[old.length - 1].channel, NEW_CHANNEL.name);
  assert.equal(fixed[0].channel, NEW_CHANNEL.name);
});

test('砍掉新渠道后 07..09 三个月少了约四百万毛收入', () => {
  const lost = lostQuarter();
  assert.equal(lost.series.length, 3);
  assert.deepEqual(lost.series.map((x) => x.period), ['2025-07', '2025-08', '2025-09']);
  // 外推 6% 得到的规模落在 4M 的 ±20% 内
  assert.ok(Math.abs(lost.grossTotal / 4_000_000 - 1) <= 0.2);
});

// ---------- 反例：只修零基数 ----------

test('只把零基数排除，缺失月仍把均值拉到三分之一', () => {
  const r = partialFixCounterexample();
  // 窗口 [07,08,09]：07→08 缺失、08→09 缺失基数、09→10 正常
  assert.equal(r.samples.filter((s) => s.comparable).length, 1);
  assert.ok(r.zeroBaseOnly.mean < r.valid.mean);
  // 只修零基线的均值离真实 4.5% 超过两成，按有效样本算才落回来
  assert.ok(relativeError(r.zeroBaseOnly.mean, r.trueGrowth) > 0.2);
  assert.ok(relativeError(r.valid.mean, r.trueGrowth) <= 0.2);
});

// ---------- 事故 2：口径切换 ----------

test('旧看板把两段口径接起来，切换月出现假陡降', () => {
  const b = basisChangeReading();
  const s = b.cutoverMonth.legacy;
  assert.equal(s.comparable, true); // 旧看板不知道版本不同，照除
  assert.ok(s.rate < -0.1);          // 看起来像崩了
});

test('带版本并存：切换月判 basis_mismatch，不参与均值', () => {
  const b = basisChangeReading();
  assert.equal(b.cutoverMonth.coexist.reason, 'basis_mismatch');
  assert.equal(b.cutoverMonth.coexist.comparable, false);
});

test('回溯历史：切换月与真值一致', () => {
  const b = basisChangeReading();
  assert.equal(b.cutoverMonth.restate.comparable, true);
  assert.ok(b.cutoverMonth.restate.rate > 0);
  assert.ok(Math.abs(b.modes.restate.reading.mean.mean - b.truth.mean.mean) < 1e-9);
});

test('2026-08 三个月均值：旧做法误差远超两成，两种新做法都在两成内', () => {
  const b = basisChangeReading();
  const h = headline(buildResults()).basisRestatement;
  assert.ok(h.legacyError > 0.2);
  assert.ok(h.coexistError <= 0.2);
  assert.ok(h.restateError <= 0.2);
  assert.equal(h.coexistMean, b.modes.coexist.reading.mean.mean);
});

test('没有回溯时旧账期不产出 v2 值', () => {
  const cells = ledgerAsOf(buildRawCells(), CORRECTIONS, '2026-08-31');
  const net = monthlyRevenue(cells, BASIS.NET, { restated: false });
  assert.ok(Number.isFinite(net['2026-07']));
  // 切换期前的账期只有 v1 成表值，不能硬凑成 v2
  for (const p of ['2025-01', '2026-05']) {
    assert.equal(net[p], null, `${p} 没有回溯不应产出 v2 值`);
  }
});

test('整段重述后旧账期有 v2 值', () => {
  const cells = ledgerAsOf(buildRawCells(), CORRECTIONS, '2026-08-31');
  const net = monthlyRevenue(cells, BASIS.NET, { restated: true });
  assert.ok(Number.isFinite(net['2026-05']));
});

// ---------- 事故 3：快照可复现 ----------

test('存值的快照无法从明细复现，reproError 是 null 而不是 0', () => {
  const audit = snapshotAudit();
  assert.equal(audit.strategies.value.fromSource, false);
  assert.equal(audit.strategies.value.reproError, null);
});

test('存查询与存明细都能精确复现快照当天的数', () => {
  const audit = snapshotAudit();
  for (const kind of ['query', 'detail']) {
    assert.equal(audit.strategies[kind].fromSource, true);
    assert.equal(audit.strategies[kind].reproError, 0);
  }
});

test('快照之后有修正，今天的重算与快照值不一样，差额由修正解释', () => {
  const audit = snapshotAudit();
  const h = audit.headlineNumber;
  const delta = audit.laterCorrections.reduce((a, c) => a + c.grossDelta, 0);
  assert.equal(audit.laterCorrections.length, 1);
  assert.equal(delta, -6_800_000);
  // 修正落在 2026-07，影响 2026-08 的三个月均值，不影响 2026-08 当月值本身
  assert.notEqual(audit.headlineMean.snapshot, audit.headlineMean.now);
});

test('快照之后的修正只影响修正所在账期及之后，不穿越到更早的账期', () => {
  const audit = snapshotAudit();
  const idx = PERIODS.indexOf('2026-07');
  const beforeIdx = PERIODS.indexOf('2026-06');
  assert.deepEqual(
    audit.recomputedNow.values.slice(0, idx),
    audit.snapshotView.values.slice(0, idx),
  );
  assert.notEqual(audit.recomputedNow.values[idx], audit.snapshotView.values[idx]);
});

test('存查询按 watermark 重放，不会把之后才发生的修正算进去', () => {
  const snap = snapshotStoreQuery({ at: '2026-08-31', query: querySpec(), watermark: { correctionsUpTo: '2026-08-31', basisVersion: BASIS.NET } });
  const replay = replaySnapshot(snap, { rawCells: buildRawCells(), corrections: CORRECTIONS });
  assert.equal(replay.source, 'recomputed');
  assert.equal(replay.fromSource, true);
  // 重放得到的是快照当天的值，而不是今天的最新值
  const now = replaySnapshot(
    snapshotStoreQuery({ at: '2026-11-20', query: querySpec(), watermark: { correctionsUpTo: '2026-11-20', basisVersion: BASIS.NET } }),
  );
  assert.notDeepEqual(replay.values, now.values);
});

test('存明细复现同样得到快照当天的值', () => {
  const audit = snapshotAudit();
  const snap = snapshotStoreDetail({
    at: '2026-08-31',
    rawCells: buildRawCells(),
    corrections: CORRECTIONS.filter((c) => c.postedAt <= '2026-08-31'),
  });
  const replay = replaySnapshot(snap, { rawCells: buildRawCells(), corrections: CORRECTIONS });
  assert.equal(replay.fromSource, true);
  assert.equal(maxDiff(replay.values, audit.snapshotView.values), 0);
});

function maxDiff(a, b) {
  return Math.max(...a.map((v, i) => Math.abs((v ?? 0) - (b[i] ?? 0))));
}

// ---------- 成本与选择 ----------

test('存查询比存值多花不了多少，比存明细省得多', () => {
  const value = snapshotCost({ strategy: 'value' });
  const query = snapshotCost({ strategy: 'query' });
  const detail = snapshotCost({ strategy: 'detail' });
  assert.ok(query.bytes < detail.bytes);
  assert.ok(query.bytes > 0);
  // 存值虽然便宜，但不可复现，所以不是候选
  assert.equal(snapshotCost({ strategy: 'value' }).storesDetail, false);
  assert.equal(query.storesDetail, true);
});

test('选择结果：可复现的候选里存储最小的胜出', () => {
  const audit = snapshotAudit();
  const choice = chooseSnapshotStrategy({ audit });
  const eligible = choice.rows.filter((r) => r.reproducible);
  assert.equal(choice.winner, 'query');
  assert.ok(eligible.every((r) => r.reproError !== null && r.reproError <= 0.2));
  const winner = eligible.find((r) => r.strategy === choice.winner);
  assert.ok(eligible.every((r) => r.bytes >= winner.bytes));
});

test('不可复现的路线不会被选上，即便它存储最小', () => {
  const audit = snapshotAudit();
  const choice = chooseSnapshotStrategy({ audit });
  const valueRow = choice.rows.find((r) => r.strategy === 'value');
  assert.equal(valueRow.reproducible, false);
  assert.equal(choice.winner, 'query');
});

// ---------- 头条结论的误差 ----------

test('三个结论的修复后误差都在两成以内', () => {
  const h = headline(buildResults());
  assert.ok(h.zeroBase.fixedError <= 0.2);
  assert.ok(h.basisRestatement.coexistError <= 0.2);
  assert.ok(h.basisRestatement.restateError <= 0.2);
  assert.ok(h.snapshot.queryReproError <= 0.2);
  assert.ok(h.snapshot.detailReproError <= 0.2);
});

test('旧做法在两个故事上都超出两成，修复后才落回来', () => {
  const h = headline(buildResults());
  assert.ok(h.zeroBase.oldError > 0.2);
  assert.ok(h.basisRestatement.legacyError > 0.2);
  assert.equal(h.snapshot.valueReproError, null);
});

// ---------- 同一份明细重算两次给同样的看板 ----------

test('同一份明细重算两次，看板序列逐字节相同', () => {
  const a = basisChangeReading();
  const b = basisChangeReading();
  assert.equal(canonicalJson(a.modes.restate.series), canonicalJson(b.modes.restate.series));
  assert.equal(fingerprint(a.modes.restate.series), fingerprint(b.modes.restate.series));
});

test('buildResults 两次自检为真，指纹稳定', () => {
  const r1 = buildResults();
  const r2 = buildResults();
  assert.equal(r1.deterministic, true);
  assert.equal(r1.fingerprint, r2.fingerprint);
});

test('看板读数按有效样本求均值，没有有效样本时为 null', () => {
  const series = buildSeries(['2025-01', '2025-02', '2025-03'], [0, 10, 11]);
  const reading = boardReading({ series, endPeriod: '2025-03' });
  assert.equal(reading.mean.validSamples, 1); // 只有 02->03 可比
  assert.equal(reading.mean.mean, 0.1);
  const empty = boardReading({ series: buildSeries(['2025-01'], [5]), endPeriod: '2025-01' });
  assert.equal(empty.mean.mean, null);
});

test('窗口边界：截止期在最早账期时窗口只有一期', () => {
  assert.deepEqual(windowPeriods('2025-01'), ['2025-01']);
  assert.deepEqual(windowPeriods('2025-02'), ['2025-01', '2025-02']);
});
