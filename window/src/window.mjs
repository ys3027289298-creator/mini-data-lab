
// 窗口计算：滑动求和、排名、上期对比、分区
export function sum(rows, { partition, order, value, frame }) {
  const parts = new Map();
  for (const r of rows) {
    const k = r[partition];
    if (!parts.has(k)) parts.set(k, []);
    parts.get(k).push(r);
  }
  const out = [];
  for (const [k, list] of parts) {
    const sorted = [...list].sort((a, b) => a[order] - b[order]);
    for (let i = 0; i < sorted.length; i++) {
      const [lo, hi] = frame ?? [0, i];
      let s = 0;
      for (let j = Math.max(0, i - hi); j <= Math.min(sorted.length - 1, i - lo); j++) s += sorted[j][value];
      out.push({ ...sorted[i], winSum: s });
    }
  }
  return out.sort((a, b) => (a[partition] > b[partition] ? 1 : a[partition] < b[partition] ? -1 : a[order] - b[order]));
}

// 排名：并列用同一名次，下一名跳号
export function rank(rows, { partition, order, value, desc = true }) {
  const out = [];
  const parts = new Map();
  for (const r of rows) {
    const k = r[partition];
    if (!parts.has(k)) parts.set(k, []);
    parts.get(k).push(r);
  }
  for (const list of parts.values()) {
    const sorted = [...list].sort((a, b) => (desc ? b[value] - a[value] : a[value] - b[value]));
    let lastVal = null, lastRank = 0;
    sorted.forEach((r, i) => {
      const rk = r[value] === lastVal ? lastRank : i + 1;
      lastVal = r[value]; lastRank = rk;
      out.push({ ...r, rank: rk });
    });
  }
  return out;
}

// 上期：按排序取前一行，没有前一行时给 null 而不是零
export function lag(rows, { partition, order, value }) {
  const parts = new Map();
  for (const r of rows) {
    const k = r[partition];
    if (!parts.has(k)) parts.set(k, []);
    parts.get(k).push(r);
  }
  const out = [];
  for (const list of parts.values()) {
    const sorted = [...list].sort((a, b) => a[order] - b[order]);
    sorted.forEach((r, i) => out.push({ ...r, prev: i === 0 ? null : sorted[i - 1][value] }));
  }
  return out;
}

// 环：窗口帧不合法时不能算出负数长度的区间
export function validFrame(frame) {
  if (!Array.isArray(frame) || frame.length !== 2) return { ok: false, reason: 'bad_frame' };
  const [lo, hi] = frame;
  if (lo < 0 || hi < 0) return { ok: false, reason: 'negative' };
  if (lo > hi) return { ok: false, reason: 'reversed' };
  return { ok: true };
}
