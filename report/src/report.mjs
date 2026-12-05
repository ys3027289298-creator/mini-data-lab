
// 报表：维度组合、指标聚合、下钻、导出裁剪
export function dimensions(rows, keys) {
  const out = new Map();
  for (const r of rows) {
    const k = keys.map((x) => String(r[x] ?? '')).join('|');
    if (!out.has(k)) out.set(k, { key: k, rows: [] });
    out.get(k).rows.push(r);
  }
  return [...out.values()];
}

// 聚合：每个维度组合算一次，汇总行不能混在明细里
export function aggregate(rows, keys, metrics) {
  const groups = dimensions(rows, keys);
  const out = groups.map((g) => {
    const rec = {};
    keys.forEach((k) => { rec[k] = g.rows[0][k]; });
    for (const [name, fn] of Object.entries(metrics)) rec[name] = fn(g.rows);
    return rec;
  });
  const total = {};
  for (const [name, fn] of Object.entries(metrics)) total[name] = fn(rows);
  return { rows: out, total };
}

// 下钻：点某个维度值时给它加一层
export function drill(rows, key, value) {
  return rows.filter((r) => String(r[key]) === String(value));
}

// 导出：列太多会撑破表格，要按「用户选择的列」裁剪而不是全导出
export function pickColumns(rows, columns) {
  return rows.map((r) => {
    const o = {};
    for (const c of columns) if (c in r) o[c] = r[c];
    return o;
  });
}
