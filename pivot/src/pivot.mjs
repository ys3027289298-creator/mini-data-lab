
// 透视：行列映射、缺失填零、小计、总量
export function build(rows, { rowKey, colKey, valueKey, agg = 'sum' } = {}) {
  const cells = new Map();
  const rowSet = new Set(), colSet = new Set();
  for (const r of rows) {
    const rk = r[rowKey], ck = r[colKey];
    rowSet.add(rk); colSet.add(ck);
    const id = `${rk}\u0000${ck}`;
    const cur = cells.get(id);
    const v = Number(r[valueKey]) || 0;
    if (cur === undefined) cells.set(id, v);
    else cells.set(id, agg === 'max' ? Math.max(cur, v) : agg === 'min' ? Math.min(cur, v) : agg === 'count' ? cur + 1 : cur + v);
  }
  const rowsOut = [...rowSet].sort().map((rk) => {
    const cellsOut = {};
    let total = 0;
    for (const ck of [...colSet].sort()) {
      const v = cells.get(`${rk}\u0000${ck}`);
      cellsOut[ck] = v === undefined ? null : v;
      if (v !== undefined) total += v;
    }
    return { key: rk, cells: cellsOut, total };
  });
  const colTotals = {};
  for (const ck of [...colSet].sort()) {
    let s = 0;
    for (const rk of rowSet) {
      const v = cells.get(`${rk}\u0000${ck}`);
      if (v !== undefined) s += v;
    }
    colTotals[ck] = s;
  }
  return { rows: rowsOut, columns: [...colSet].sort(), colTotals, grand: rowsOut.reduce((a, r) => a + r.total, 0) };
}

// 缺失：没有数据的格子要显示为空而不是零，零和没有是两回事
export function isMissing(v) {
  return v === null || v === undefined;
}

// 排序：按行小计或按列名，导出时顺序要稳定
export function sortRows(result, { by = 'key', desc = false } = {}) {
  const sorted = [...result.rows].sort((a, b) => {
    const x = by === 'total' ? a.total : a.key;
    const y = by === 'total' ? b.total : b.key;
    return x > y ? 1 : x < y ? -1 : 0;
  });
  // 返回整个结果对象而不是行数组，调用方还要用列名和合计
  return { ...result, rows: desc ? sorted.reverse() : sorted };
}
