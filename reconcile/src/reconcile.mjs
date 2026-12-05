
// 对账：双边匹配、差异分类、容差、汇总
export function match(left, right, key) {
  const r = new Map(right.map((x) => [x[key], x]));
  const l = new Map(left.map((x) => [x[key], x]));
  const matched = [], leftOnly = [], rightOnly = [];
  for (const [k, v] of l) {
    if (r.has(k)) matched.push({ key: k, left: v, right: r.get(k) });
    else leftOnly.push(k);
  }
  for (const k of r.keys()) if (!l.has(k)) rightOnly.push(k);
  return { matched, leftOnly, rightOnly };
}

// 差异：金额差在容差内算一致，超了要分类（金额不同、状态不同、都有）
export function diff(pair, { tolerance = 0.01 } = {}) {
  const out = [];
  const { left, right } = pair;
  for (const k of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (k === 'key') continue;
    const a = left[k], b = right[k];
    if (typeof a === 'number' && typeof b === 'number') {
      if (Math.abs(a - b) > tolerance) out.push({ field: k, left: a, right: b, delta: a - b });
    } else if (a !== b) out.push({ field: k, left: a, right: b });
  }
  return out;
}

// 汇总：结果要能按差异类型分组统计，方便定位是系统问题还是数据问题
export function summarize(result, options) {
  const byField = new Map();
  let clean = 0;
  for (const p of result.matched) {
    const d = diff(p, options);
    if (!d.length) { clean++; continue; }
    for (const x of d) {
      if (!byField.has(x.field)) byField.set(x.field, []);
      byField.get(x.field).push(p.key);
    }
  }
  return {
    matched: result.matched.length,
    clean,
    dirty: result.matched.length - clean,
    leftOnly: result.leftOnly.length,
    rightOnly: result.rightOnly.length,
    byField: [...byField.entries()].map(([f, keys]) => ({ field: f, count: keys.length, keys })),
  };
}

// 平衡：两边总额差应该等于双边独有的金额差，不等说明还有漏项
export function balanced(sumLeft, sumRight, leftOnlySum, rightOnlySum, { tolerance = 0.01 } = {}) {
  const expected = sumLeft - sumRight;
  const actual = leftOnlySum - rightOnlySum;
  return { ok: Math.abs(expected - actual) <= tolerance, expected, actual };
}
