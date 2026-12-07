
// 缺失值填充：前值、均值、插值、不填充
export function forward(values) {
  const out = [];
  let last = null;
  for (const v of values) {
    if (v === null || v === undefined) out.push(last);
    else { out.push(v); last = v; }
  }
  return out;
}

// 均值：只用已有值算，不能把缺失当零拉低结果
export function mean(values) {
  const valid = values.filter((v) => v !== null && v !== undefined);
  if (!valid.length) return values.map(() => null);
  const m = valid.reduce((a, b) => a + b, 0) / valid.length;
  return values.map((v) => (v === null || v === undefined ? m : v));
}

// 插值：两端都有值时按位置线性插，端点缺失仍用前值或后值
export function linear(values) {
  const out = [...values];
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== null && out[i] !== undefined) continue;
    let l = i - 1;
    while (l >= 0 && (out[l] === null || out[l] === undefined)) l--;
    let r = i + 1;
    while (r < out.length && (out[r] === null || out[r] === undefined)) r++;
    if (l >= 0 && r < out.length) {
      out[i] = values[l] + (values[r] - values[l]) * ((i - l) / (r - l));
    } else if (l >= 0) out[i] = values[l];
    else if (r < out.length) out[i] = values[r];
  }
  return out;
}

// 标记：填充过的位置要能追溯，否则分不清真实值和估算值
export function mark(original, filled) {
  return filled.map((v, i) => ({
    value: v,
    imputed: (original[i] === null || original[i] === undefined) && v !== null && v !== undefined,
  }));
}

const DAY = 86400000;
const ZERO_ORIGINS = ['zero', 'not_open'];
const UNKNOWN_ORIGINS = ['missing', 'unknown'];

// 来由非空率：这个字段够全才值得读，空得太多的字段不能拿来分流
export function originRate(points, { field = 'origin' } = {}) {
  if (!points?.length) return 0;
  const n = points.filter((p) => p[field] !== null && p[field] !== undefined && p[field] !== '').length;
  return n / points.length;
}

// 读不读由非空率定出：达到阈值才按来由分流，否则退回把所有缺失当未知
export function readOrigin(points, { field = 'origin', minRate = 0.8 } = {}) {
  const rate = originRate(points, { field });
  return { usable: rate >= minRate, rate };
}

// 分流：真实的零原样保留，漏报才插值，其余来由标不可用
export function classify(origin, { zero = ZERO_ORIGINS, unknown = UNKNOWN_ORIGINS } = {}) {
  if (zero.includes(origin)) return 'zero';
  if (unknown.includes(origin)) return 'unknown';
  return 'unusable';
}

// 连续判定：缺失长度除以采集周期，结果超过阈值就放弃插值
export function gapRatio(missingMs, periodMs) {
  return periodMs > 0 ? missingMs / periodMs : Infinity;
}

// 阈值随采集周期变：日采放宽到一周，周采收紧到两期，没有统一值
export function gapLimit(periodMs, { daily = 7, weekly = 2 } = {}) {
  return periodMs > 0 && periodMs <= 2 * DAY ? daily : weekly;
}

// 连续缺口的结论：比例、阈值、是否放弃
export function gapCheck(missingMs, periodMs, opts = {}) {
  const limit = gapLimit(periodMs, opts);
  const ratio = gapRatio(missingMs, periodMs);
  return { tooLong: ratio > limit, ratio, limit };
}

// 缺口长度：按采集周期算，没有周期就判不出来，宁可不填
function spanMs(points, start, end, periodMs) {
  const a = points[start]?.t;
  const b = points[end]?.t;
  if (periodMs > 0 && typeof a === 'number' && typeof b === 'number') return b - a + periodMs;
  if (periodMs > 0) return (end - start + 1) * periodMs;
  return Infinity;
}

// 填充：按来由分流 + 连续缺口判定，每个结果都带方法和参数
export function impute(points, {
  field = 'origin',
  minRate = 0.8,
  periodMs,
  zero = ZERO_ORIGINS,
  unknown = UNKNOWN_ORIGINS,
  daily = 7,
  weekly = 2,
} = {}) {
  if (!points?.length) return [];
  const origin = readOrigin(points, { field, minRate });
  const out = new Array(points.length);
  const pending = [];
  const wait = [];

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const base = { t: p.t };
    if (p.value !== null && p.value !== undefined) {
      out[i] = { ...base, value: p.value, status: 'actual', method: 'observed', params: {} };
      continue;
    }
    if (!origin.usable) {
      // 判不出来是零还是漏报，就不能填，留在 pending 等上游把来由补齐
      out[i] = { ...base, value: null, status: 'pending', method: null, params: {} };
      wait.push(i);
      continue;
    }
    const kind = classify(p[field], { zero, unknown });
    if (kind === 'zero') {
      out[i] = { ...base, value: 0, status: 'zero', method: 'origin', params: { origin: p[field] } };
    } else if (kind === 'unusable') {
      out[i] = { ...base, value: null, status: 'unavailable', method: 'origin', params: { origin: p[field] } };
    } else {
      out[i] = { ...base, value: null, status: 'pending', method: null, params: {} };
      pending.push(i);
    }
  }

  // 缺失按连续的段处理：两端都得有真实值才有一线，否则不造趋势
  for (let k = 0; k < pending.length; ) {
    let e = k;
    while (e + 1 < pending.length && pending[e + 1] === pending[e] + 1) e++;
    const start = pending[k];
    const end = pending[e];
    const prev = start - 1;
    const next = end + 1;
    const leftOk = prev >= 0 && typeof out[prev].value === 'number';
    const rightOk = next < out.length && typeof out[next].value === 'number';

    if (!leftOk || !rightOk) {
      for (let i = start; i <= end; i++) {
        out[i] = { ...out[i], status: 'unavailable', method: 'no_bracket', params: { from: start, to: end } };
      }
    } else {
      const missingMs = spanMs(points, start, end, periodMs);
      const g = gapCheck(missingMs, periodMs, { daily, weekly });
      if (g.tooLong) {
        for (let i = start; i <= end; i++) {
          out[i] = { ...out[i], status: 'unavailable', method: 'gap', params: { ratio: g.ratio, limit: g.limit, periodMs } };
        }
      } else {
        const lv = out[prev].value, rv = out[next].value;
        for (let i = start; i <= end; i++) {
          const v = lv + (rv - lv) * ((i - prev) / (next - prev));
          out[i] = {
            ...out[i],
            value: v,
            status: 'imputed',
            method: 'linear',
            params: { from: prev, to: next, ratio: g.ratio, limit: g.limit, periodMs, originUsable: origin.usable },
          };
        }
      }
    }
    k = e + 1;
  }
  return out;
}

// 追溯：每种方法各处理了多少，事后要能说清每个数字怎么来的
export function audit(result) {
  const by = {};
  let imputed = 0;
  for (const r of result) {
    const m = r.method ?? 'none';
    by[m] = (by[m] ?? 0) + 1;
    if (r.status === 'imputed') imputed++;
  }
  return { total: result.length, imputed, by };
}
