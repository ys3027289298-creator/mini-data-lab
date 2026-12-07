
// 模糊去重：编辑距离、阈值、分组、保留策略
export function distance(a, b) {
  const s = String(a), t = String(b);
  const d = Array.from({ length: s.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= t.length; j++) d[0][j] = j;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
  }
  return d[s.length][t.length];
}

// 相似：距离除以较长的那一条的长度，这个量越小越像
export function similar(a, b) {
  const len = Math.max(String(a).length, String(b).length);
  if (!len) return { ratio: 1, same: true };
  const ratio = 1 - distance(a, b) / len;
  return { ratio: Math.round(ratio * 100) / 100, same: ratio >= 0.8 };
}

// 分组：把相似的归到一起，每条只进一组
export function group(items, key = "text") {
  const out = [];
  for (const it of items) {
    const hit = out.find((g) => similar(g[0][key], it[key]).same);
    if (hit) hit.push(it);
    else out.push([it]);
  }
  return out;
}

// 保留：一组里留哪一条由完整度定出，最长的那条信息量最大
export function keep(groups, key = "text") {
  return groups.map((g) => g.slice().sort((a, b) => String(b[key]).length - String(a[key]).length)[0]);
}
