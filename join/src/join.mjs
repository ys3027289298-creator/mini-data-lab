
// 连接算法：嵌套循环、哈希连接、代价估算、选择
export function hashJoin(left, right, keyOf) {
  const map = new Map();
  for (const l of left) {
    const k = keyOf(l);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(l);
  }
  const out = [];
  for (const r of right) {
    const k = keyOf(r);
    for (const l of map.get(k) ?? []) out.push({ left: l, right: r });
  }
  return out;
}

// 嵌套循环：小表驱动大表，循环次数是两表行数乘积
export function nestedLoopCost(leftRows, rightRows) {
  return leftRows * rightRows;
}

// 哈希连接代价：建表加探测，与行数线性相关
export function hashJoinCost(leftRows, rightRows) {
  return leftRows + rightRows;
}

// 选择：小表且无索引时哈希更快，极小表嵌套循环开销更低
export function chooseJoin({ leftRows, rightRows, hasIndex }) {
  if (leftRows * rightRows < 100) return { plan: 'nested_loop', cost: nestedLoopCost(leftRows, rightRows) };
  if (hasIndex) return { plan: 'index_nested_loop', cost: leftRows + rightRows };
  const h = hashJoinCost(leftRows, rightRows);
  const n = nestedLoopCost(leftRows, rightRows);
  return h < n ? { plan: 'hash', cost: h } : { plan: 'nested_loop', cost: n };
}

// 扇出：一对多连接会让结果行数暴涨，超过阈值要拆分
export function fanout(leftRows, avgMatches, { maxRows = 1e6 } = {}) {
  const out = leftRows * avgMatches;
  return { rows: out, tooBig: out > maxRows };
}
