// 经营看板：环比口径、口径版本、快照可复现
//
// 三个问题按发生顺序：
// 1. 基数为零被折成 0，再按日历月数求均值 —— 新渠道第一次产生收入的月份被当成零增长；
// 2. 指标口径中途改过但没有回溯历史 —— 切换月出现假陡降；
// 3. 快照只存算好的值 —— 明细后来被修正，快照与重算对不上。
//
// 所有函数都是纯函数；夹具数字固定，不读时钟、不读随机数。

import { createHash } from 'node:crypto';
import { aggregateMom, momTerm } from './kpi.mjs';

// ---------- 时间轴 ----------

// 看板窗口从 2025-01 到 2026-09。两次事故都落在窗口内：2025 年新渠道上线，2026 年口径切换。
export const PERIODS = (() => {
  const out = [];
  for (let y = 2025; y <= 2026; y++) {
    for (let m = 1; m <= 12; m++) {
      const p = `${y}-${String(m).padStart(2, '0')}`;
      if (p <= '2026-09') out.push(p);
    }
  }
  return out;
})();

export function periodIndex(period) {
  return PERIODS.indexOf(period);
}

export function windowPeriods(endPeriod, window = 3) {
  const end = periodIndex(endPeriod);
  if (end < 0) return [];
  return PERIODS.slice(Math.max(0, end - window + 1), end + 1);
}

// ---------- 财务结账周期 ----------

// 每月账期在次月 10 日结账（业务给定）。口径切换的时点由它决定，不由「改代码那天」决定。
export const FINANCE_CLOSE_DAY = 10;

export function financeCloseDate(period) {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1, 1));
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(FINANCE_CLOSE_DAY);
  return d.toISOString().slice(0, 10);
}

// 口径切换期 = 审批之后第一个「还没结账」的账期。已结账的账期保持旧口径，
// 要改只能整段重述，不能在一个账期里半旧半新。
export function cutoverPeriod(approvedAt) {
  for (const p of PERIODS) if (financeCloseDate(p) > approvedAt) return p;
  return null;
}

// ---------- 口径版本 ----------

export const BASIS = Object.freeze({ GROSS: 1, NET: 2 });

// 一条明细（账期 × 渠道）同时带毛收入与退款，两个口径都能从同一行算出；
// 区别只在「报表当时用的是哪个版本」。历史不回溯的意思是旧账期只有 v1 的成表值。
export function revenueOf(cell, basis) {
  if (!cell) return null;
  if (basis === BASIS.GROSS) return cell.gross;
  if (basis === BASIS.NET) return cell.gross - cell.refund;
  return null;
}

export function recordedBasis(period, cutover) {
  if (!cutover) return BASIS.GROSS;
  return period >= cutover ? BASIS.NET : BASIS.GROSS;
}

// ---------- 看板序列 ----------

// 把一条序列按窗口算环比。tagged=true 时把两期口径版本交给 momTerm：
// 版本不同判 basis_mismatch，不硬除。这就是「给每条数据打口径版本，按同一版本聚合」。
export function buildSeries(periods, values, { basisByPeriod = null, tagged = false } = {}) {
  return periods.map((period, i) => {
    const prior = i > 0 ? periods[i - 1] : null;
    const current = values[i] ?? null;
    const previous = i > 0 ? (values[i - 1] ?? null) : null;
    let sample;
    if (i === 0) {
      sample = { rate: null, comparable: false, reason: 'no_previous' };
    } else if (tagged) {
      sample = momTerm(current, previous, {
        currentBasis: basisByPeriod?.[i],
        previousBasis: basisByPeriod?.[i - 1],
      });
    } else {
      sample = momTerm(current, previous);
    }
    return { period, prior, current, previous, basis: basisByPeriod?.[i] ?? null, sample };
  });
}

export function windowOf(series, endPeriod, window = 3) {
  return windowPeriods(endPeriod, window)
    .map((p) => series.find((s) => s.period === p))
    .filter(Boolean);
}

export function boardReading({ series, endPeriod, window = 3, denominator = 'valid' }) {
  const samples = windowOf(series, endPeriod, window).map((s) => s.sample);
  return {
    endPeriod,
    windowPeriods: windowPeriods(endPeriod, window),
    samples,
    mean: aggregateMom(samples, { denominator }),
  };
}

// ---------- 夹具：渠道与明细 ----------

export const CHANNELS = ['brand', 'search', 'affiliate', 'social', 'partner', 'app_new'];

// 五个常规渠道从 2025-01 起按各自的月度环比增长（逐月取整，跨进程一致）。
export const CHANNEL_MODEL = Object.freeze({
  brand: { base: 2_600_000, growth: 0.045 },
  search: { base: 2_000_000, growth: 0.050 },
  affiliate: { base: 1_800_000, growth: 0.042 },
  social: { base: 1_500_000, growth: 0.055 },
  partner: { base: 900_000, growth: 0.048 },
});

export const REFUND_RATE = 0.18;

// 新渠道：2025-04 第一次产生收入，月环比 6%。经营会在 2025-05 的月度会上把它判成垫底并砍掉，
// 从 2025-07 起不再投放；砍之前按 6% 递推，07..09 三个月本应有的毛收入约 400 万。
export const NEW_CHANNEL = Object.freeze({
  name: 'app_new',
  launchPeriod: '2025-04',
  firstGross: 1_060_000,
  growth: 0.06,
  cancelledFrom: '2025-07',
});

// 2025-07 品牌渠道明细完整，2025-09 起恢复正常；2025-08 整月没有数据。
// 这是「只修零基数」反例的用武之地：它不进主账本，单独作为一条序列演示。
export const MISSING_MONTH = Object.freeze({ channel: 'brand', period: '2025-08' });

function recur(base, growth, steps) {
  let v = Math.round(base);
  for (let i = 0; i < steps; i++) v = Math.round(v * (1 + growth));
  return v;
}

// 不可变明细：每个 账期 × 渠道 一条，带毛收入与退款。
// 新渠道上线前记 0（渠道存在、没有收入）；砍掉之后没有记录（null）。
export function buildRawCells() {
  const cells = [];
  const launch = periodIndex(NEW_CHANNEL.launchPeriod);
  const cancel = periodIndex(NEW_CHANNEL.cancelledFrom);
  for (let i = 0; i < PERIODS.length; i++) {
    const period = PERIODS[i];
    for (const channel of Object.keys(CHANNEL_MODEL)) {
      const gross = recur(CHANNEL_MODEL[channel].base, CHANNEL_MODEL[channel].growth, i);
      cells.push({ period, channel, gross, refund: Math.round(gross * REFUND_RATE) });
    }
    if (period < NEW_CHANNEL.launchPeriod) {
      cells.push({ period, channel: NEW_CHANNEL.name, gross: 0, refund: 0 });
    } else if (i < cancel) {
      const gross = recur(NEW_CHANNEL.firstGross, NEW_CHANNEL.growth, i - launch);
      cells.push({ period, channel: NEW_CHANNEL.name, gross, refund: Math.round(gross * REFUND_RATE) });
    }
  }
  cells.sort((a, b) => compareStr(a.period, b.period) || compareStr(a.channel, b.channel));
  return cells;
}

function compareStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// 砍掉新渠道后，按砍之前最后观测到的环比外推到 07/08/09 三个月的毛收入。
// 这是「少了四百万营收」的来源：模型外推，不是明细里真实发生过的数。
export function lostQuarter({ from = NEW_CHANNEL.cancelledFrom, months = 3 } = {}) {
  const launch = periodIndex(NEW_CHANNEL.launchPeriod);
  const lastObserved = periodIndex(from) - 1;
  let v = recur(NEW_CHANNEL.firstGross, NEW_CHANNEL.growth, lastObserved - launch);
  const series = [];
  for (let i = 0; i < months; i++) {
    v = Math.round(v * (1 + NEW_CHANNEL.growth));
    series.push({ period: PERIODS[lastObserved + 1 + i], channel: NEW_CHANNEL.name, gross: v });
  }
  const grossTotal = series.reduce((a, x) => a + x.gross, 0);
  const netTotal = Math.round(grossTotal * (1 - REFUND_RATE));
  return { series, grossTotal, netTotal, assumedGrowth: NEW_CHANNEL.growth };
}

// ---------- 明细修正（append-only） ----------

// 2026-10-20 财务冲掉 2026-07 的一笔重复入账：毛收入 -680 万、退款 -122.4 万。
// 修正只追加、不改历史记录；快照能否复现就取决于有没有存到这个时间水位。
export const CORRECTIONS = Object.freeze([
  Object.freeze({
    id: 'R-2026-10-20-01',
    postedAt: '2026-10-20',
    period: '2026-07',
    channel: 'search',
    grossDelta: -6_800_000,
    refundDelta: -1_224_000,
    memo: '重复入账冲销（支付网关双侧落账）',
  }),
]);

// 按 postedAt 截止应用修正。asOf=null 表示全部应用。
export function ledgerAsOf(rawCells, corrections = CORRECTIONS, asOf = null) {
  const open = corrections.filter((c) => asOf === null || c.postedAt <= asOf);
  const out = rawCells.map((c) => ({ ...c }));
  for (const fix of open) {
    const target = out.find((c) => c.period === fix.period && c.channel === fix.channel);
    if (!target) continue;
    target.gross += fix.grossDelta;
    target.refund += fix.refundDelta;
  }
  return out;
}

// 修正记录的不变量：id 唯一、postedAt 单调、每条都指向真实存在的明细格。
export function validateCorrections(rawCells, corrections = CORRECTIONS) {
  const ids = new Set();
  const issues = [];
  let lastAt = '';
  for (const c of corrections) {
    if (ids.has(c.id)) issues.push({ kind: 'duplicate_id', id: c.id });
    ids.add(c.id);
    if (c.postedAt < lastAt) issues.push({ kind: 'out_of_order', id: c.id });
    lastAt = c.postedAt;
    if (!rawCells.some((r) => r.period === c.period && r.channel === c.channel)) {
      issues.push({ kind: 'unknown_cell', id: c.id, period: c.period, channel: c.channel });
    }
    if (!Number.isFinite(c.grossDelta) || !Number.isFinite(c.refundDelta)) {
      issues.push({ kind: 'bad_delta', id: c.id });
    }
  }
  return { ok: issues.length === 0, issues, count: corrections.length };
}

// ---------- 口径切换：三种做法 ----------

export const APPROVAL_DATE = '2026-06-18'; // 财务批准「退款从收入里扣掉」
export const CUTOVER = cutoverPeriod(APPROVAL_DATE); // 由结账周期定出，不是批准当天

// 汇总某口径下的月度收入。cells 为已经按 asOf 修正过的明细。
//   BASIS.GROSS / BASIS.NET   指定版本
//   'mixed'                   旧看板：切换期前毛收入、切换期后退款后收入（历史没回溯）
export function monthlyRevenue(cells, basis, { cutover = CUTOVER, restated = false, channel = null } = {}) {
  const out = {};
  for (const period of PERIODS) {
    const rows = cells.filter((c) => c.period === period && (channel === null || c.channel === channel));
    if (!rows.length) { out[period] = null; continue; }
    let sum = 0;
    let missingBasis = false;
    for (const row of rows) {
      const b = basis === 'mixed' ? recordedBasis(period, cutover) : basis;
      if (b === BASIS.NET && !restated && period < cutover) {
        // 没有回溯：旧账期没有 v2 成表值，不能把毛收入冒充成退款后收入
        missingBasis = true;
        break;
      }
      sum += revenueOf(row, b);
    }
    out[period] = missingBasis ? null : sum;
  }
  return out;
}

const MODES = ['legacy', 'coexist', 'restate'];

// 口径切换的看板读数，截止 2026-08：
//   legacy   历史没回溯，看板把两段口径直接接起来（事故现场，数据上没有版本标签）
//   coexist  每条数据带口径版本，只比较同一版本；切换月不参与均值
//   restate  切换时整段历史按新口径重算，前后连续
export function basisChangeReading({ rawCells = buildRawCells(), corrections = CORRECTIONS, endPeriod = '2026-08', denominator = 'valid' } = {}) {
  const cells = ledgerAsOf(rawCells, corrections, endPeriod);
  const modes = {};
  for (const mode of MODES) {
    let values;
    let tagged;
    let basisByPeriod;
    if (mode === 'legacy') {
      values = monthlyRevenue(cells, 'mixed', { restated: false });
      tagged = false;
      basisByPeriod = null;
    } else if (mode === 'coexist') {
      values = monthlyRevenue(cells, BASIS.NET, { restated: false });
      tagged = true;
      basisByPeriod = PERIODS.map((p) => recordedBasis(p, CUTOVER));
    } else {
      values = monthlyRevenue(cells, BASIS.NET, { restated: true });
      tagged = true;
      basisByPeriod = PERIODS.map(() => BASIS.NET);
    }
    const series = buildSeries(PERIODS, PERIODS.map((p) => values[p]), { basisByPeriod, tagged });
    modes[mode] = { series, reading: boardReading({ series, endPeriod, denominator }) };
  }
  // 真值：整段历史按 v2 重算，不含任何口径错配
  const truthSeries = buildSeries(
    PERIODS,
    PERIODS.map((p) => monthlyRevenue(cells, BASIS.NET, { restated: true })[p]),
    { tagged: true, basisByPeriod: PERIODS.map(() => BASIS.NET) },
  );
  const cutoverIndex = periodIndex(CUTOVER);
  const cutoverMonth = {
    legacy: modes.legacy.series[cutoverIndex].sample,
    coexist: modes.coexist.series[cutoverIndex].sample,
    restate: modes.restate.series[cutoverIndex].sample,
    truth: truthSeries[cutoverIndex].sample,
  };
  return { cutover: CUTOVER, endPeriod, modes, truth: boardReading({ series: truthSeries, endPeriod, denominator }), cutoverMonth, truthSeries };
}

// ---------- 新渠道：基数与均值 ----------

// 新渠道在 2025-04/05/06 三次月度会上的读数。旧看板把不可比项画成 0、分母按日历月数；
// 新看板只按有效样本求均值。
export function newChannelReviews({ rawCells = buildRawCells(), reviews = ['2025-04', '2025-05', '2025-06'] } = {}) {
  const rows = rawCells.filter((c) => c.channel === NEW_CHANNEL.name);
  const values = PERIODS.map((p) => {
    const row = rows.find((c) => c.period === p);
    return row ? row.gross : null;
  });
  const series = buildSeries(PERIODS, values);
  const out = {};
  for (const review of reviews) {
    const terms = windowOf(series, review).map((s) => s.sample);
    out[review] = {
      window: windowPeriods(review),
      samples: terms,
      calendar: aggregateMom(terms, { denominator: 'calendar' }),
      valid: aggregateMom(terms, { denominator: 'valid' }),
    };
  }
  return { series, reviews: out };
}

// 同期全部渠道的排名：旧均值 vs 新均值。2025-05 的月度会按这张表决定砍谁。
export function channelRanking({ rawCells = buildRawCells(), endPeriod = '2025-05', denominator = 'valid' } = {}) {
  const rows = [];
  for (const channel of CHANNELS) {
    const values = PERIODS.map((p) => {
      const c = rawCells.find((x) => x.period === p && x.channel === channel);
      return c ? c.gross : null;
    });
    const reading = boardReading({ series: buildSeries(PERIODS, values), endPeriod, denominator });
    if (reading.mean.mean === null) continue;
    rows.push({
      channel,
      mean: reading.mean.mean,
      validSamples: reading.mean.validSamples,
      totalSamples: reading.mean.totalSamples,
    });
  }
  rows.sort((a, b) => b.mean - a.mean || compareStr(a.channel, b.channel));
  return rows.map((r, i) => ({ ...r, rank: i + 1 }));
}

// 只修零基数、仍把缺失月按 0 计的反例：品牌渠道 2025-08 缺数，窗口 [07,08,09] 的均值被拉低。
// 这条序列只在演示里出现，不进主账本。
export function partialFixCounterexample({ rawCells = buildRawCells(), endPeriod = '2025-09' } = {}) {
  const values = PERIODS.map((p) => {
    if (p === MISSING_MONTH.period) return null;
    const c = rawCells.find((x) => x.period === p && x.channel === MISSING_MONTH.channel);
    return c ? c.gross : null;
  });
  const series = buildSeries(PERIODS, values);
  const terms = windowOf(series, endPeriod).map((s) => s.sample);
  return {
    window: windowPeriods(endPeriod),
    samples: terms,
    calendar: aggregateMom(terms, { denominator: 'calendar' }),
    zeroBaseOnly: aggregateMom(terms, { denominator: 'zero_base_only' }),
    valid: aggregateMom(terms, { denominator: 'valid' }),
    trueGrowth: CHANNEL_MODEL[MISSING_MONTH.channel].growth,
  };
}

// ---------- 快照：存值、存查询、存明细 ----------

// 看板查询的规范描述：口径、窗口、截止期、是否重述。快照存它，不存结果。
export function querySpec({ endPeriod = '2026-08', window = 3, basis = BASIS.NET } = {}) {
  return { endPeriod, window, basis, restated: true };
}

export function snapshotStoreValue(view) {
  return { kind: 'value', at: view.at, values: view.values, mean: view.mean };
}

// 存查询时同时存「计算所依赖的版本号」：修正截止水位与口径版本。
export function snapshotStoreQuery({ at, query, watermark }) {
  return { kind: 'query', at, query, watermark };
}

// 存明细：保留修正前的原始明细与当时的修正清单，复现时按同一水位重放。
export function snapshotStoreDetail({ at, rawCells, corrections }) {
  return {
    kind: 'detail',
    at,
    cells: rawCells.map((c) => ({ ...c })),
    corrections: corrections.map((c) => ({ ...c })),
  };
}

function recomputeView(cells, query, { withSeries = false } = {}) {
  const values = PERIODS.map((p) => monthlyRevenue(cells, query.basis, { restated: query.restated })[p]);
  const series = buildSeries(PERIODS, values, {
    tagged: true,
    basisByPeriod: PERIODS.map(() => query.basis),
  });
  const reading = boardReading({ series, endPeriod: query.endPeriod, window: query.window, denominator: 'valid' });
  const out = { values, mean: reading.mean };
  return withSeries ? { ...out, series } : out;
}

export function replaySnapshot(snapshot, { rawCells = buildRawCells(), corrections = CORRECTIONS } = {}) {
  if (snapshot.kind === 'value') {
    return { values: snapshot.values, mean: snapshot.mean, source: 'stored', fromSource: false };
  }
  if (snapshot.kind === 'detail') {
    const cells = ledgerAsOf(snapshot.cells, snapshot.corrections, snapshot.at);
    return { ...recomputeView(cells, snapshot.query ?? querySpec()), source: 'recomputed', fromSource: true };
  }
  if (snapshot.kind === 'query') {
    const cells = ledgerAsOf(rawCells, corrections, snapshot.watermark.correctionsUpTo);
    return { ...recomputeView(cells, snapshot.query), source: 'recomputed', fromSource: true };
  }
  throw new Error(`unknown snapshot kind: ${snapshot.kind}`);
}

// 相对误差：|快照值 − 明细重算值| / |明细重算值|。重算值为 0 时只有两边都为 0 才算一致。
// 不可复现（没有源数据可重算）返回 null，调用方必须先判 null 再比。
export function relativeError(stored, recomputed) {
  if (stored === recomputed) return 0;
  if (recomputed === null || recomputed === undefined) return null;
  if (recomputed === 0) return Infinity;
  return Math.abs(stored - recomputed) / Math.abs(recomputed);
}

// 一次审计：2026-08-31 的快照，2026-11-20 用最新明细重算。
// 审计关心的是「快照当天看到的那张表」能不能从明细复现，而不是今天的数字变没变。
export function snapshotAudit({ rawCells = buildRawCells(), corrections = CORRECTIONS } = {}) {
  const at = '2026-08-31';
  const auditAt = '2026-11-20';
  // 审计时用最新明细对同一张表（同截止期、同窗口）重算，差异只可能来自明细修正。
  const query = querySpec();
  const snapshotCells = ledgerAsOf(rawCells, corrections, at);
  const snapshotView = recomputeView(snapshotCells, query);
  const nowView = recomputeView(ledgerAsOf(rawCells, corrections, auditAt), query);

  const watermark = { correctionsUpTo: at, basisVersion: BASIS.NET };
  const snapshots = {
    value: snapshotStoreValue({ at, values: snapshotView.values, mean: snapshotView.mean }),
    query: snapshotStoreQuery({ at, query, watermark }),
    detail: snapshotStoreDetail({ at, rawCells, corrections: corrections.filter((c) => c.postedAt <= at) }),
  };

  const strategies = {};
  const latestView = recomputeView(ledgerAsOf(rawCells, corrections, null), query);
  for (const kind of ['value', 'query', 'detail']) {
    const replay = replaySnapshot(snapshots[kind], { rawCells, corrections });
    // 复现误差逐单元格比较，不拿单个头条数代表整张表。
    // value 快照没有存版本水位：只能拿今天的明细重算，对不上的程度单独记在 naiveReplayError。
    const naive = kind === 'value'
      ? maxCellError(replay.values, latestView.values)
      : null;
    strategies[kind] = {
      fromSource: replay.fromSource,
      reproError: replay.fromSource ? maxCellError(replay.values, snapshotView.values) : null,
      naiveReplayError: naive,
      naiveReplayMeanError: kind === 'value' ? relativeError(replay.mean.mean, latestView.mean.mean) : null,
      byteSize: byteLength(snapshots[kind]),
    };
  }

  const laterCorrections = corrections.filter((c) => c.postedAt > at);
  const meanSnapshot = snapshotView.mean.mean;
  const meanNow = nowView.mean.mean;
  const period = query.endPeriod;
  const snapshotNumber = snapshotView.values[periodIndex(period)];
  const nowNumber = nowView.values[periodIndex(period)];
  const correctionDelta = laterCorrections.reduce((a, c) => a + c.grossDelta, 0);

  return {
    at,
    auditAt,
    query,
    watermark,
    snapshotView: { values: snapshotView.values, mean: snapshotView.mean },
    recomputedNow: { values: nowView.values, mean: nowView.mean },
    strategies,
    laterCorrections,
    headlineNumber: { period, snapshotNumber, nowNumber, correctionDelta },
    headlineMean: { snapshot: meanSnapshot, now: meanNow, error: relativeError(meanSnapshot, meanNow) },
    snapshotCanBeRebuilt: {
      value: false,
      query: true,
      detail: true,
    },
  };
}

function maxCellError(a, b) {
  let max = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const e = relativeError(a[i] ?? null, b[i] ?? null);
    if (e === null) return null;
    if (e > max) max = e;
  }
  return max;
}

function byteLength(value) {
  return Buffer.byteLength(canonicalJson(value), 'utf8');
}

// ---------- 存储成本与可复现性 ----------

// 成本参数全部显式，便于换算真实台账。默认：一年 365 天、保留 3 年、
// 21 个账期 × 6 个渠道，每个数字连字段名约 64 字节；查询规范 900 字节；修正一年 24 条各 160 字节。
export const COST_ASSUMPTIONS = Object.freeze({
  daysPerYear: 365,
  retentionYears: 3,
  periods: PERIODS.length,
  channels: CHANNELS.length,
  bytesPerCell: 64,
  queryBytes: 900,
  correctionBytes: 160,
  correctionsPerYear: 24,
});

export function snapshotCost({ strategy, assumptions = COST_ASSUMPTIONS } = {}) {
  const snapshots = assumptions.daysPerYear * assumptions.retentionYears;
  const cells = assumptions.periods * assumptions.channels;
  const ledgerBytes = cells * assumptions.retentionYears * assumptions.bytesPerCell;
  if (strategy === 'value') {
    // 每天一份算好的表：随快照数线性增长，明细是否保留不计入这条路线
    return { strategy, snapshots, bytes: snapshots * cells * assumptions.bytesPerCell, storesDetail: false };
  }
  if (strategy === 'query') {
    // 明细与修正记录按 append-only 保留（审计本来就要留），快照只多存查询规范与水位
    const corrections = assumptions.correctionsPerYear * assumptions.retentionYears * assumptions.correctionBytes;
    return { strategy, snapshots, bytes: snapshots * assumptions.queryBytes + corrections, storesDetail: true };
  }
  if (strategy === 'detail') {
    // 每份快照都存整份明细：存储量 = 快照数 × 账本大小
    return { strategy, snapshots, bytes: snapshots * ledgerBytes, storesDetail: true };
  }
  throw new Error(`unknown strategy: ${strategy}`);
}

// 可复现性优先、存储其次：复现误差必须 ≤ 20% 才能入选，再选存储最小的。
// reproError=null 表示「没有源数据、无法复现」，一律不入选；不能把 null 当成 0。
export function chooseSnapshotStrategy({ audit, assumptions = COST_ASSUMPTIONS } = {}) {
  const rows = ['value', 'query', 'detail'].map((strategy) => {
    const reproError = audit.strategies[strategy].reproError;
    return {
      strategy,
      reproError,
      reproducible: reproError !== null && reproError <= 0.2,
      bytes: snapshotCost({ strategy, assumptions }).bytes,
    };
  });
  const eligible = rows.filter((r) => r.reproducible);
  eligible.sort((a, b) => a.bytes - b.bytes || a.reproError - b.reproError);
  return { rows, winner: eligible[0]?.strategy ?? null };
}

// ---------- 结果汇总 ----------

// 规范化 JSON：键递归排序，保证同一份明细两次序列化逐字节相同。
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function fingerprint(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function computeResults() {
  const rawCells = buildRawCells();
  const audit = snapshotAudit({ rawCells });
  const choice = chooseSnapshotStrategy({ audit });
  const newChannel = newChannelReviews({ rawCells });
  const basis = basisChangeReading({ rawCells });

  return {
    fixture: {
      periods: PERIODS,
      channels: CHANNELS,
      refundRate: REFUND_RATE,
      approvalDate: APPROVAL_DATE,
      cutover: CUTOVER,
      cutoverRule: {
        closeDay: FINANCE_CLOSE_DAY,
        '2026-05': financeCloseDate('2026-05'),
        '2026-06': financeCloseDate('2026-06'),
      },
      corrections: CORRECTIONS,
      missingMonth: MISSING_MONTH,
      newChannel: NEW_CHANNEL,
    },
    correctionsValid: validateCorrections(rawCells, CORRECTIONS),
    newChannel: {
      reviews: newChannel.reviews,
      atMay: {
        old: channelRanking({ rawCells, endPeriod: '2025-05', denominator: 'calendar' }),
        fixed: channelRanking({ rawCells, endPeriod: '2025-05', denominator: 'valid' }),
      },
      atJune: {
        old: channelRanking({ rawCells, endPeriod: '2025-06', denominator: 'calendar' }),
        fixed: channelRanking({ rawCells, endPeriod: '2025-06', denominator: 'valid' }),
      },
    },
    lostQuarter: lostQuarter(),
    basisChange: basis,
    partialFix: partialFixCounterexample({ rawCells }),
    snapshot: audit,
    snapshotChoice: choice,
    cost: {
      assumptions: COST_ASSUMPTIONS,
      value: snapshotCost({ strategy: 'value' }),
      query: snapshotCost({ strategy: 'query' }),
      detail: snapshotCost({ strategy: 'detail' }),
    },
  };
}

export function buildResults() {
  const results = computeResults();
  const again = computeResults();
  results.deterministic = canonicalJson(results) === canonicalJson(again);
  results.fingerprint = fingerprint({
    fixture: results.fixture,
    newChannel: results.newChannel,
    lostQuarter: results.lostQuarter,
    basisChange: results.basisChange,
    partialFix: results.partialFix,
    snapshot: results.snapshot,
    snapshotChoice: results.snapshotChoice,
  });
  return results;
}

// 三个头条结论 + 修复后误差（必须 ≤ 20%）。
export function headline(results) {
  const may = results.newChannel.reviews['2025-05'];
  const truthMoM = results.fixture.newChannel.growth;
  const basis = results.basisChange;
  const audit = results.snapshot;
  return {
    zeroBase: {
      period: '2025-05',
      oldMean: may.calendar.mean,
      fixedMean: may.valid.mean,
      trueGrowth: truthMoM,
      oldError: relativeError(may.calendar.mean, truthMoM),
      fixedError: relativeError(may.valid.mean, truthMoM),
    },
    basisRestatement: {
      cutover: basis.cutover,
      legacyMean: basis.modes.legacy.reading.mean.mean,
      coexistMean: basis.modes.coexist.reading.mean.mean,
      restateMean: basis.modes.restate.reading.mean.mean,
      truthMean: basis.truth.mean.mean,
      legacyError: relativeError(basis.modes.legacy.reading.mean.mean, basis.truth.mean.mean),
      coexistError: relativeError(basis.modes.coexist.reading.mean.mean, basis.truth.mean.mean),
      restateError: relativeError(basis.modes.restate.reading.mean.mean, basis.truth.mean.mean),
    },
    snapshot: {
      valueReproError: audit.strategies.value.reproError,
      valueNaiveReplayMeanError: audit.strategies.value.naiveReplayMeanError,
      queryReproError: audit.strategies.query.reproError,
      detailReproError: audit.strategies.detail.reproError,
      winner: results.snapshotChoice.winner,
      valueBytes: results.cost.value.bytes,
      queryBytes: results.cost.query.bytes,
      detailBytes: results.cost.detail.bytes,
    },
    lostQuarter: { grossTotal: results.lostQuarter.grossTotal, netTotal: results.lostQuarter.netTotal },
  };
}
