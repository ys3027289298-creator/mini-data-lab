
// 分箱：等宽、等频、边界归属、标签
export function equalWidth(values, bins) {
  const vs = values.filter((v) => v !== null && v !== undefined);
  if (!vs.length) return { edges: [], assign: () => null };
  const mn = Math.min(...vs);
  const mx = Math.max(...vs);
  const w = (mx - mn) / bins || 1;
  const edges = Array.from({ length: bins + 1 }, (_, i) => mn + w * i);
  return { edges, assign: (v) => Math.min(bins - 1, Math.max(0, Math.floor((v - mn) / w))) };
}

// 等频：每个箱里的数量尽量一样，边界取分位点
export function equalFreq(values, bins) {
  const s = [...values].filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
  if (!s.length) return { edges: [], assign: () => null };
  const edges = Array.from({ length: bins + 1 }, (_, i) => {
    const pos = (s.length - 1) * (i / bins);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
  });
  return { edges, assign: (v) => {
    for (let i = 0; i < bins; i++) if (v <= edges[i + 1]) return i;
    return bins - 1;
  } };
}

// 边界：左闭右开，最后一个箱右闭，否则最大值会掉出去
export function label(index, edges) {
  if (index < 0 || index >= edges.length - 1) return null;
  const right = index === edges.length - 2 ? "]" : ")";
  return `[${edges[index]}, ${edges[index + 1]}${right}`;
}

// 计数：每个箱的数量，用来检查等频是否真的等频
export function counts(values, binner, bins) {
  const out = new Array(bins).fill(0);
  for (const v of values) {
    if (v === null || v === undefined) continue;
    out[binner(v)]++;
  }
  return out;
}
