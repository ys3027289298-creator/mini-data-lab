
// 归一化：最小最大、z 分数、反向、边界处理
// 线上排序特征用的是「原值 / 共享分母」的比值口径：
// 分母取全量样本的最大值（极值口径）或 99 分位（分位口径），
// 不再按每个用户自己的历史最大值——新用户没有历史，分母为 0 就除不了。

// 分位数：线性插值，口径与 outlier 模块的 quantile 一致；空样本返回 null
export function percentile(values, q) {
  const vs = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!vs.length) return null;
  if (q <= 0) return vs[0];
  if (q >= 1) return vs[vs.length - 1];
  const pos = (vs.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return vs[lo];
  return vs[lo] + (vs[hi] - vs[lo]) * (pos - lo);
}

// 全量样本上的共享分母：全体用户共用同一个常数，离线算一次、线上直接复用。
// method='max' 是极值口径，区分度高，但一个极端离群值就会把分母拉大、把主体压到接近 0；
// method='quantile' 取 q 分位（默认 0.99），位置比最大值稳，不会被个别极端值带偏，
// 代价是高分段被压到上界、区分度低一些。
export function referenceDenominator(values, { method = 'quantile', q = 0.99 } = {}) {
  const vs = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!vs.length) return null;
  if (method === 'max') return Math.max(...vs);
  if (method === 'quantile') return percentile(vs, q);
  throw new Error(`未知分母口径: ${method}`);
}

// 比值归一：结果 = 原值 / 分母。非负特征在合理分母下本应落在 [0,1]。
// clamp 把分位口径下超过分位点的高端值夹到 1，避免比值越界；
// 缺失值默认保留 null——缺失不等于 0，旧管线把空值填 0 再除，
// 除出来的 0 在排序模型里是强负信号。missing:'zero' 仅用于复现旧管线。
export function ratioScale(values, denominator, { clamp = true, missing = 'keep' } = {}) {
  if (typeof denominator !== 'number' || !Number.isFinite(denominator) || denominator <= 0) {
    throw new Error('归一化分母必须是正数；新用户无历史时不能用 0 当分母');
  }
  return values.map((v) => {
    if (v === null || v === undefined) return missing === 'zero' ? 0 : null;
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    const r = v / denominator;
    return clamp ? Math.min(1, Math.max(0, r)) : r;
  });
}

// 一次算完一种口径：在同一份全量样本上定出共享分母，再归一整批值。
// 返回 denominator，方便把常数固化到特征配置里供线上复用。
export function normalizeByReference(values, options = {}) {
  const { method = 'quantile', q = 0.99, clamp = true, missing = 'keep' } = options;
  const denominator = referenceDenominator(values, { method, q });
  if (denominator === null) {
    return { method, q, denominator: null, values: values.map(() => null) };
  }
  return { method, q, denominator, values: ratioScale(values, denominator, { clamp, missing }) };
}

// 归一化结果的分布指标：用来说明两种口径的取舍。
// iqr 衡量主体区分度（越大说明主体在 [0,1] 上铺开得越开），
// atUpperBound 是被夹到/落在上界 1 的个数（分位口径会把顶端一小撮压成同一个值）。
function normalizedMetrics(inputs, outputs) {
  const pairs = inputs
    .map((v, i) => [v, outputs[i]])
    .filter(([v, o]) => typeof v === 'number' && Number.isFinite(v) && o !== null);
  const outs = pairs.map(([, o]) => o).sort((a, b) => a - b);
  if (!outs.length) return { n: 0, min: null, median: null, iqr: null, atUpperBound: 0 };
  const q = (p) => percentile(outs, p);
  return {
    n: outs.length,
    min: outs[0],
    median: q(0.5),
    p90: q(0.9),
    max: outs[outs.length - 1],
    iqr: q(0.75) - q(0.25),
    atUpperBound: outs.filter((o) => o >= 1 - 1e-12).length,
  };
}

// 两种做法各算一次：同一份全量样本，极值口径与 99 分位口径各归一一遍，
// 各自带分母和分布指标，直接对照「离群点带跑」与「分位稳但高端区分度低」。
export function compareNormalization(values, options = {}) {
  const { q = 0.99 } = options;
  const extremum = normalizeByReference(values, { ...options, method: 'max' });
  const quantile = normalizeByReference(values, { ...options, method: 'quantile', q });
  return {
    q,
    extremum: { ...extremum, metrics: normalizedMetrics(values, extremum.values) },
    quantile: { ...quantile, metrics: normalizedMetrics(values, quantile.values) },
  };
}

// 旧口径复现（事故根因之一，保留用于对照和回归）：分母 = 每个用户自己的历史最大值。
// 老用户的分母随自己的历史走；新用户 history 为空、分母为 0，除法不成立
// （reason='empty_history'），旧服务兜底成 0 进模型，就是那个强负信号。
export function normalizeByUserHistory(users, { clamp = true } = {}) {
  return users.map((u) => {
    const userId = u.userId ?? u.id ?? null;
    const history = (u.history ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const denominator = history.length ? Math.max(...history) : 0;
    if (denominator <= 0) {
      return { userId, denominator: 0, value: null, reason: 'empty_history' };
    }
    if (u.current === null || u.current === undefined) {
      return { userId, denominator, value: null, reason: 'missing_current' };
    }
    const raw = u.current / denominator;
    const value = clamp ? Math.min(1, Math.max(0, raw)) : raw;
    return { userId, denominator, value, reason: null };
  });
}

// 最小最大：把一批值线性映射到 [low, high]（默认 [0,1]）
export function minmax(values, { low = 0, high = 1 } = {}) {
  const vs = values.filter((v) => v !== null && v !== undefined);
  if (!vs.length) return values.map(() => null);
  const mn = Math.min(...vs);
  const mx = Math.max(...vs);
  // 全部相同时不能除零，统一给下界
  if (mx === mn) return values.map((v) => (v === null || v === undefined ? null : low));
  return values.map((v) => (v === null || v === undefined ? null : low + (v - mn) / (mx - mn) * (high - low)));
}

export function zscore(values) {
  const vs = values.filter((v) => v !== null && v !== undefined);
  if (!vs.length) return values.map(() => null);
  const m = vs.reduce((a, b) => a + b, 0) / vs.length;
  const sd = Math.sqrt(vs.reduce((a, b) => a + (b - m) ** 2, 0) / vs.length);
  if (sd === 0) return values.map((v) => (v === null || v === undefined ? null : 0));
  return values.map((v) => (v === null || v === undefined ? null : (v - m) / sd));
}

// 反向：有的指标越小越好，归一化之后要翻转，否则排序会反过来
export function invert(values) {
  return values.map((v) => (v === null || v === undefined ? null : 1 - v));
}

// 越界：归一化后的值必须落在区间内，浮点误差要夹住
export function clamp(values, low = 0, high = 1) {
  return values.map((v) => (v === null || v === undefined ? null : Math.min(high, Math.max(low, v))));
}
