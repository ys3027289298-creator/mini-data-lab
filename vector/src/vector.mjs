
// 向量索引：量化、分桶、近邻搜索、召回率
export function dot(a, b) {
  if (!a?.length || a.length !== b?.length) return null;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function norm(a) {
  return Math.sqrt(dot(a, a));
}

export function cosine(a, b) {
  const d = dot(a, b);
  const na = norm(a), nb = norm(b);
  if (d === null || !na || !nb) return null;
  return d / (na * nb);
}

// 标量量化：把浮点压成 8 位整数，误差由范围定出
export function quantize(vec, { min = -1, max = 1 } = {}) {
  if (max <= min) return null;
  return vec.map((x) => Math.round(((x - min) / (max - min)) * 255));
}

export function dequantize(q, { min = -1, max = 1 } = {}) {
  return q.map((x) => (x / 255) * (max - min) + min);
}

// 暴力搜索：返回 topK，带分数
export function search(query, items, { topK = 3, metric = cosine } = {}) {
  const scored = [];
  for (const it of items) {
    const s = metric(query, it.vec);
    if (s !== null) scored.push({ id: it.id, score: s });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, topK);
}

// 召回率：近似结果与精确结果的重合度
export function recall(approx, exact) {
  if (!exact?.length) return 0;
  const set = new Set(exact.map((x) => x.id));
  return approx.filter((x) => set.has(x.id)).length / exact.length;
}
