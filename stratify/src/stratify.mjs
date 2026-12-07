
// 分层抽样：层大小、配额、按比例、余数分配
export function layers(rows, keyFn) {
  const out = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

// 配额：按比例分配，先取整再把余数按小数部分大的补
export function quota(sizes, n) {
  const total = [...sizes.values()].reduce((a, b) => a + b, 0);
  if (!total) return {};
  const raw = [...sizes.entries()].map(([k, v]) => ({ k, exact: (v / total) * n }));
  const base = raw.map((r) => ({ ...r, take: Math.floor(r.exact), frac: r.exact - Math.floor(r.exact) }));
  let left = n - base.reduce((a, b) => a + b.take, 0);
  const order = [...base].sort((a, b) => b.frac - a.frac);
  for (const o of order) {
    if (left <= 0) break;
    const hit = base.find((b) => b.k === o.k);
    if (hit.take < (sizes.get(hit.k) ?? 0)) { hit.take += 1; left -= 1; }
  }
  const out = {};
  for (const b of base) out[b.k] = b.take;
  return out;
}

// 校验：配额之和要等于目标数，且每层不超过层大小
export function verify(quotas, sizes, n) {
  const sum = Object.values(quotas).reduce((a, b) => a + b, 0);
  const over = Object.entries(quotas).filter(([k, v]) => v > (sizes.get(k) ?? 0));
  return { ok: sum === n && over.length === 0, sum, over: over.map(([k]) => k) };
}
