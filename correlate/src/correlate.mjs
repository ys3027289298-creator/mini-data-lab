
// 相关性：皮尔逊、去均值、空值成对剔除、判定强弱
export function pearson(xs, ys) {
  const pairs = [];
  for (let i = 0; i < Math.min(xs.length, ys.length); i++) {
    const a = xs[i], b = ys[i];
    if (a === null || a === undefined || b === null || b === undefined) continue;
    pairs.push([a, b]);
  }
  if (pairs.length < 2) return { r: null, n: pairs.length };
  const mx = pairs.reduce((s, p) => s + p[0], 0) / pairs.length;
  const my = pairs.reduce((s, p) => s + p[1], 0) / pairs.length;
  let num = 0, dx = 0, dy = 0;
  for (const [a, b] of pairs) {
    num += (a - mx) * (b - my);
    dx += (a - mx) ** 2;
    dy += (b - my) ** 2;
  }
  // 任一侧方差为零时相关系数没有定义，不能给零
  if (dx === 0 || dy === 0) return { r: null, n: pairs.length, reason: "zero_variance" };
  return { r: num / Math.sqrt(dx * dy), n: pairs.length };
}

// 强弱：只看绝对值，正负表示方向
export function strength(r) {
  if (r === null) return "undefined";
  const a = Math.abs(r);
  if (a >= 0.7) return "strong";
  if (a >= 0.4) return "moderate";
  if (a >= 0.2) return "weak";
  return "none";
}

// 样本量：样本太少时相关系数不可信
export function reliable(n, { min = 30 } = {}) {
  return { ok: n >= min, n, min };
}
