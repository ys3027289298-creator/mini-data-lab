
// 预测：移动平均、季节、误差、区间
export function movingAverage(series, window = 3) {
  if (!series.length) return [];
  return series.map((_, i) => {
    const from = Math.max(0, i - window + 1);
    const slice = series.slice(from, i + 1);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  });
}

// 季节：周期相同的点做平均，周期由业务的规律定出
export function seasonal(series, period) {
  const buckets = new Map();
  series.forEach((v, i) => {
    const k = i % period;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(v);
  });
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => ({ index: k, mean: v.reduce((a, b) => a + b, 0) / v.length }));
}

// 误差：平均绝对百分比误差，实际值为零的点要跳过，否则会除零
export function mape(actual, predicted) {
  let sum = 0, n = 0;
  for (let i = 0; i < Math.min(actual.length, predicted.length); i++) {
    if (actual[i] === 0) continue;
    sum += Math.abs((actual[i] - predicted[i]) / actual[i]);
    n++;
  }
  return { mape: n ? sum / n : null, n };
}

// 区间：给点预测加一个范围，范围由历史误差定出
export function interval(point, errors, { k = 1.96 } = {}) {
  const e = errors.filter((x) => x !== null);
  if (!e.length) return { low: point, high: point, note: "no_history" };
  const mean = e.reduce((a, b) => a + b, 0) / e.length;
  const sd = Math.sqrt(e.reduce((a, b) => a + (b - mean) ** 2, 0) / e.length);
  return { low: point - k * sd, high: point + k * sd };
}

// ===== 基线去异常 =====
// 参与拟合的样本必须落在历史分布的正常区间内。边界由 1.5 倍四分位距定出：
// 倍数写死成命名常量而不是随手写的魔数，口径要全链路可追溯。
export const IQR_FACTOR = 1.5;

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// 正常区间：[Q1 - 1.5*IQR, Q3 + 1.5*IQR]，倍数不能随手写
export function normalRange(values, { factor = IQR_FACTOR } = {}) {
  const s = [...values].sort((a, b) => a - b);
  const q1 = quantile(s, 0.25);
  const q3 = quantile(s, 0.75);
  const iqr = q3 - q1;
  return { low: q1 - factor * iqr, high: q3 + factor * iqr, q1, q3, iqr, factor };
}

// 剔除：落在正常区间外的样本不参与拟合，返回保留项和剔除项及依据
// 取舍：剔得多则干净但样本少，所以保留数量和退化原因要一起返回
export function filterNormal(points, opts) {
  if (!points.length) return { kept: [], dropped: [], range: null, reason: 'empty' };
  const values = points.map((p) => p.value);
  const range = normalRange(values, opts);
  const kept = [], dropped = [];
  for (const p of points) {
    if (p.value < range.low || p.value > range.high) dropped.push(p);
    else kept.push(p);
  }
  return {
    kept,
    dropped,
    range,
    reason: kept.length ? null : 'all_dropped',
  };
}

// ===== 业务日历切分 =====
// 切分依据是运营的事先标记，标记必须早于预测时点，事后补的标记不接受，否则是拿结果改口径
export function splitByCalendar(points, marks, { now = () => Date.now() } = {}) {
  const markMap = new Map(marks.map((m) => [m.period, m]));
  const normal = [], promo = [], lateMarks = [];
  for (const p of points) {
    const m = markMap.get(p.period);
    if (m && m.markedAt <= now()) {
      promo.push({ ...p, node: m.node });
    } else if (m) {
      // 事后标记不用于切分，按普通点处理并留痕
      lateMarks.push(m);
      normal.push(p);
    } else {
      normal.push(p);
    }
  }
  return { normal, promo, lateMarks };
}

// ===== 同比基线 =====
// 同比基线：同一日历月（相位）的点放一组，先去异常再算平均同比
// 不能对全序列做一次全局 IQR：月份之间有季节性差异，且全局剔除后某些相位会只剩一个点，同比断档
export function phaseGroups(points, { period = 12 } = {}) {
  const groups = new Map();
  for (const p of points) {
    const phase = p.index % period;
    if (!groups.has(phase)) groups.set(phase, []);
    groups.get(phase).push(p);
  }
  return groups;
}

// 同比增速只在「正常区间内的历史样本」上估计，一次性大额合同（去年 3 月那种 6 倍点）
// 被剔除后才不会把增速压出虚假的低点
export function yoyRates(kept, { period = 12 } = {}) {
  const rates = new Map();
  for (const [phase, pts] of phaseGroups(kept, { period })) {
    pts.sort((a, b) => a.index - b.index);
    const rs = [];
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1].value;
      if (prev !== 0) rs.push((pts[i].value - prev) / prev);
    }
    if (rs.length) rates.set(phase, rs.reduce((a, b) => a + b, 0) / rs.length);
  }
  return rates;
}

// 分相位去异常后再估计同比：每个日历月各自按 1.5IQR 定正常区间，返回各相位的清洗结果
export function cleanedPhaseRates(points, opts = {}) {
  const period = opts.period ?? 12;
  const cleaned = new Map();
  const dropped = [];
  for (const [phase, pts] of phaseGroups(points, { period })) {
    const r = filterNormal(pts, opts);
    cleaned.set(phase, r.kept);
    dropped.push(...r.dropped);
  }
  return { rates: yoyRates([...cleaned.values()].flat(), { period }), cleaned, dropped };
}

// 大促节点单独建模：同一节点的历史量做参照，不混进月度总量的同比
export function forecastPromo(target, promoHistory) {
  const same = promoHistory.filter((p) => p.node === target.node);
  if (!same.length) return { value: null, node: target.node, reason: 'no_promo_history' };
  const value = same.reduce((a, b) => a + b.value, 0) / same.length;
  return { value, node: target.node, basedOn: same.length };
}

// 预测一个目标月：大促月走节点模型，普通月走剔除异常后的同比
// history 是带 {period,index,value} 的点，marks 是运营事先标记
export function forecastOne(target, history, marks, opts = {}) {
  const { normal, promo, lateMarks } = splitByCalendar(history, marks, opts);
  const period = opts.period ?? 12;
  const targetMark = marks.find((m) => m.period === target.period && m.markedAt <= (opts.now ? opts.now() : Date.now()));
  if (targetMark) {
    return { period: target.period, ...forecastPromo({ node: targetMark.node }, promo), lateMarks };
  }
  // 正常区间由全部正常月份的分布定出（样本够大围栏才稳，单月只有一两个点时 IQR 会退化），
  // 同比增速再按日历月相位分组估计，季节性不互相串
  const { kept, dropped, range, reason } = filterNormal(normal, opts);
  if (reason === 'all_dropped' || reason === 'empty') {
    return { period: target.period, value: null, reason, dropped: dropped.map((p) => p.period), range, lateMarks };
  }
  const rates = yoyRates(kept, { period });
  // 全局同比兜底：某相位剔除后点数不够算不出相位同比时，用全部正常样本的平均增速，
  // 基线仍取该相位最近的正常点，季节量级不丢
  const allRates = [...rates.values()];
  const globalRate = allRates.length ? allRates.reduce((a, b) => a + b, 0) / allRates.length : 0;
  const phase = target.index % period;
  const rate = rates.get(phase) ?? globalRate;
  const last = kept.filter((p) => p.index % period === phase).sort((a, b) => b.index - a.index)[0];
  if (!last) {
    // 该相位一个正常点都没有，才退化为全部正常样本的绝对均值，并显式标注
    const fallback = kept.reduce((a, b) => a + b.value, 0) / kept.length;
    return { period: target.period, value: fallback, reason: 'phase_fallback', dropped: dropped.map((p) => p.period), range, lateMarks };
  }
  return {
    period: target.period,
    value: last.value * (1 + rate),
    rate,
    rateSource: rates.has(phase) ? 'phase' : 'global',
    base: { period: last.period, value: last.value },
    dropped: dropped.map((p) => p.period),
    range,
    lateMarks,
  };
}

// ===== 每月 1 号的批任务 =====
// 幂等键是目标月份：同月重跑只覆盖一次；写完预测表再刷新缓存，看板读缓存但不会读到旧结果
export function createMonthlyJob({ writePrediction, cache, now = () => Date.now() } = {}) {
  const ran = new Set();
  return {
    async run(targets, history, marks = [], opts = {}) {
      const results = [];
      for (const t of targets) {
        if (ran.has(t.period)) { results.push({ period: t.period, skipped: 'idempotent' }); continue; }
        const r = forecastOne(t, history, marks, { ...opts, now });
        await writePrediction({ period: t.period, value: r.value, generatedAt: now(), detail: r });
        // 失效优先：先删旧缓存再写新值，看板下次拉取拿到的就是本次结果
        cache.del(`forecast:${t.period}`);
        cache.set(`forecast:${t.period}`, r);
        ran.add(t.period);
        results.push(r);
      }
      return results;
    },
    get done() { return ran.size; },
  };
}

// ===== 看板查询接口 =====
// 前端按月份拉一段区间画折线；缓存未命中才回源预测表，回源结果回填缓存
export function nextMonth(period) {
  const [y, m] = period.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

export function queryRange(cache, load, from, to) {
  const out = [];
  for (let period = from; period <= to; period = nextMonth(period)) {
    const key = `forecast:${period}`;
    let row = cache.get(key);
    if (row === null) {
      row = load(period);
      if (row !== null && row !== undefined) cache.set(key, row);
    }
    if (row !== null && row !== undefined) out.push(row);
  }
  return out;
}

// ===== 预测 vs 实际对比报表 =====
// 月底导出：按月对齐口径后算误差，再按业务日历分组汇总，大促月和普通月分开看
export function forecastVsActual(rows, marks) {
  const markMap = new Map(marks.map((m) => [m.period, m.node]));
  const detail = rows.map((r) => {
    const ape = r.actual === 0 ? null : Math.abs((r.actual - r.forecast) / r.actual);
    return {
      period: r.period,
      forecast: r.forecast,
      actual: r.actual,
      ape,
      node: markMap.get(r.period) ?? 'normal',
    };
  });
  const groups = new Map();
  for (const d of detail) {
    if (!groups.has(d.node)) groups.set(d.node, []);
    groups.get(d.node).push(d.ape);
  }
  const byNode = [...groups.entries()].map(([node, apes]) => {
    const valid = apes.filter((x) => x !== null);
    return { node, mape: valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null, n: valid.length };
  });
  const nodeMap = new Map(byNode.map((g) => [g.node, g]));
  const overall = mape(detail.map((d) => d.actual), detail.map((d) => d.forecast));
  return { detail, byNode, nodeMap, mape: overall.mape, n: overall.n };
}

// ===== 对照方案：稳健回归 =====
// 剔除异常之外的另一条路：Theil-Sen 斜率取所有点对斜率的中位数，单个 6 倍点撬不动中位数
export function robustLine(points) {
  const slopes = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const dx = points[j].index - points[i].index;
      if (dx !== 0) slopes.push((points[j].value - points[i].value) / dx);
    }
  }
  if (!slopes.length) return { slope: 0, intercept: points.length ? points[0].value : 0 };
  slopes.sort((a, b) => a - b);
  const slope = quantile(slopes, 0.5);
  // 截距取 y - slope*x 的中位数，同样抗异常
  const intercepts = points.map((p) => p.value - slope * p.index).sort((a, b) => a - b);
  return { slope, intercept: quantile(intercepts, 0.5) };
}

// ===== 反例：预测之后人工修数字 =====
// 人工修数绕过基线、不留口径依据，看板和报表对不上来源。只允许回到数据层重跑，不接受事后改值
export function rejectManualEdit(edit, { now = () => Date.now() } = {}) {
  if (typeof edit?.value !== 'number') return { ok: false, reason: 'bad_edit' };
  return {
    ok: false,
    reason: 'manual_override_forbidden',
    remedy: 'fix_baseline_and_rerun',
    at: now(),
    period: edit.period,
  };
}
