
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

// L2 归一化：内积索引下模长直接参与排序，长文档会被系统性排前，入库前必须先归一化
export function normalize(vec) {
  const n = norm(vec);
  if (!n) return null;
  return vec.map((x) => x / n);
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
// 同分时按 id 定序，保证同一批查询重放两次拿到同样的近邻集合
export function search(query, items, { topK = 3, metric = cosine } = {}) {
  const scored = [];
  for (const it of items) {
    const s = metric(query, it.vec);
    if (s !== null) scored.push({ id: it.id, score: s });
  }
  return scored.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id))).slice(0, topK);
}

// 换模型后的验证顺序是固定的：先验维度与索引一致，再验归一化，最后验切分匹配模型窗口
export function verifyOrder({ indexDim, modelDim, normalized, chunkSize, window, effective = 0.8 }) {
  const expect = targetChunkSize({ window, effective });
  return [
    { step: 'dimension', pass: indexDim === modelDim, actual: indexDim, expect: modelDim },
    { step: 'normalization', pass: normalized === true, actual: normalized, expect: true },
    { step: 'chunking', pass: chunkSize === expect, actual: chunkSize, expect },
  ];
}

// 归因：三项单独改动的差值之和应接近总差值，差得多说明还有第四个因素没找到
export function attributeGain(totalDelta, stepDeltas, { tolerance = 0.2 } = {}) {
  const sum = stepDeltas.reduce((a, b) => a + b, 0);
  const residual = totalDelta - sum;
  const accounted = Math.abs(residual) <= Math.abs(totalDelta) * tolerance;
  return { totalDelta, sum, residual, accounted };
}

// 单查询耗时：暴力检索扫全表，代价与条目数成正比
export function scanCost({ n }) {
  return n;
}

// 近似索引：先按哈希分桶，只搜查询所在桶，快但有召回损失
export function createBucketIndex(items, { buckets = 8 } = {}) {
  if (!(buckets > 0)) return null;
  const map = new Map();
  for (const it of items) {
    const b = hashBucket(it.vec, buckets);
    if (!map.has(b)) map.set(b, []);
    map.get(b).push(it);
  }
  return {
    buckets,
    // 命中桶里所有条目都要算距离，耗时由桶的基础大小定出
    cost: Math.ceil(items.length / buckets),
    search(query, { topK = 3, metric = cosine } = {}) {
      const b = hashBucket(query, buckets);
      return search(query, map.get(b) ?? [], { topK, metric });
    },
  };
}

function hashBucket(vec, buckets) {
  let h = 0x811c9dc5;
  for (let i = 0; i < vec.length; i++) { h ^= Math.round(vec[i] * 1e6); h = Math.imul(h, 16777619) >>> 0; }
  return h % buckets;
}

// 两种索引各算一次单查询耗时与召回率，按这两项排序选一个：
// 召回率不低于 minRecall 时取更快的近似索引，否则退回暴力检索
export function chooseIndex(query, items, { topK = 3, buckets = 8, metric = cosine, minRecall = 0.9 } = {}) {
  const exact = search(query, items, { topK, metric });
  const index = createBucketIndex(items, { buckets });
  const approx = index.search(query, { topK, metric });
  const brute = { approx: exact, exact, recall: 1, cost: scanCost({ n: items.length }) };
  const ann = { approx, exact, recall: recall(approx, exact), cost: index.cost };
  return ann.recall >= minRecall && ann.cost < brute.cost ? ann : brute;
}

const DEFAULT_CONNECTIVES = ['而且', '并且', '但是', '因为', '所以', '虽然', '不过', '此外', '因此', '然后', '如果', '即使'];

// 切分：有界重叠，片段长度与模型窗口成正比
export function chunk(text, { size = 500, overlap = Math.floor(size * 0.2) } = {}) {
  if (!(size > 0)) return [];
  const chars = [...text];
  const step = Math.max(1, size - Math.max(0, overlap));
  const out = [];
  for (let i = 0; i < chars.length; i += step) {
    const piece = chars.slice(i, i + size).join('');
    if (piece) out.push(piece);
    if (i + size >= chars.length) break;
  }
  return out;
}

// 软边界：能断在标点的位置，切分点子序列
export function softBoundaries(text) {
  const out = [];
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) if (/[。！？；，、\n.!?;,]/.test(chars[i])) out.push(i + 1);
  return out;
}

// 查询长度自适应切分：短查询离长片段天然偏远，要配短片段；长查询才用满窗口
export function adaptiveChunk(text, query, { window = 1000, effective = 0.8 } = {}) {
  const qlen = [...(query ?? '')].length || 1;
  const long = Math.round(window * effective);
  const share = Math.min(1, Math.max(0.1, qlen / window));
  const size = Math.max(1, Math.round(long * share));
  return chunk(text, { size });
}

// 切分大小由「模型窗口乘有效比例」定出，比例落在 0.7..0.9
export function targetChunkSize({ window = 1000, effective = 0.8 } = {}) {
  const ratio = Math.min(0.9, Math.max(0.7, effective));
  return Math.max(1, Math.round(window * ratio));
}

// 片段越大越完整但越容易混主题，越小越单一但上下文断裂
export function planChunks(text, { window = 1000, effective = 0.8 } = {}) {
  const ratio = Math.min(0.9, Math.max(0.7, effective));
  const size = targetChunkSize({ window, effective });
  const pieces = chunk(text, { size });
  const mixed = pieces.filter((p) => DEFAULT_CONNECTIVES.filter((c) => p.includes(c)).length >= 2).length;
  return { size, ratio, pieces, mixed };
}

// 召回率：近似结果与精确结果的重合度
export function recall(approx, exact) {
  if (!exact?.length) return 0;
  const set = new Set(exact.map((x) => x.id));
  return approx.filter((x) => set.has(x.id)).length / exact.length;
}
