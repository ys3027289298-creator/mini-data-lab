
// 交叉表：分组、聚合、行列小计、稀疏
export function cross(rows, keyFn) {
  const out = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    const cur = out.get(k) ?? { key: k, count: 0, sum: 0 };
    cur.count += 1;
    cur.sum += r.value ?? 0;
    out.set(k, cur);
  }
  return [...out.values()].sort((a, b) => a.key.localeCompare(b.key));
}

// 小计：行小计加上列小计必须等于总计，不等就说明有遗漏
export function subtotal(table) {
  const total = table.reduce((a, r) => a + r.sum, 0);
  const counts = table.reduce((a, r) => a + r.count, 0);
  return { total, counts };
}

export function check(table, expected) {
  const s = subtotal(table);
  return { ok: s.total === expected, diff: s.total - expected };
}

// 稀疏：没有数据的格子要补零，否则表格会错位
export function dense(table, columns) {
  return table.map((r) => {
    const cells = {};
    for (const c of columns) cells[c] = r.cells?.[c] ?? 0;
    return { ...r, cells };
  });
}
