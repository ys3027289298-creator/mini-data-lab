
// 时序：降采样、聚合窗口、乱序写入、保留期
export function downsample(points, bucketMs) {
  if (!(bucketMs > 0)) return [];
  const m = new Map();
  for (const p of points) {
    const k = Math.floor(p.t / bucketMs) * bucketMs;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(p.v);
  }
  return [...m.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, vs]) => ({ t, avg: vs.reduce((a, b) => a + b, 0) / vs.length, n: vs.length, max: Math.max(...vs) }));
}

// 乱序写入：超出窗口的迟到数据要么丢弃要么另存，不能插进已关闭的窗口
export function acceptLate(point, watermark, { latenessMs = 1000 } = {}) {
  if (point.t >= watermark - latenessMs) return { ok: true };
  return { ok: false, reason: 'too_late' };
}

// 保留期：按分辨率分层，老数据降精度
export function tier(ageMs, { hotMs = 3600000, warmMs = 86400000 } = {}) {
  if (ageMs < hotMs) return 'raw';
  if (ageMs < warmMs) return 'minute';
  return 'hour';
}

// 插值：两个采样点之间按时间线性补
export function interpolate(a, b, t) {
  if (b.t === a.t) return a.v;
  const r = (t - a.t) / (b.t - a.t);
  return a.v + (b.v - a.v) * Math.min(1, Math.max(0, r));
}
