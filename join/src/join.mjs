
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

// 重复判定：结果行数 = 左表行数 × 右表平均匹配数；平均数大于一说明右表有重复。
// 重复是否正常由「业务上该键是否唯一」决定：应唯一却有重复是脏数据，要去重；
// 业务上本就一对多（如订单明细）是正常重复，要聚合或取一条。
export function detectDuplicates(rows, keyOf) {
  const count = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  const dupKeys = [...count.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  const avgMatches = rows.length === 0 ? 0 : rows.length / count.size;
  return { dupKeys, avgMatches, uniqueKeys: count.size };
}

// 取最新一条：先在有效记录里过滤（过滤条件要和业务状态机一致，已删除的不算），
// 再按版本取每条键的最新记录。版本相同按原顺序取先出现的，保证同一份数据
// 跑两次结果一样——「去重」必须定义「保留哪一条」，否则结果不确定。
export function latestPerKey(rows, keyOf, { versionOf, isValid = () => true } = {}) {
  const best = new Map();
  for (const r of rows) {
    if (!isValid(r)) continue;
    const k = keyOf(r);
    const cur = best.get(k);
    if (!cur || versionOf(r) > versionOf(cur)) best.set(k, r);
  }
  return [...best.values()];
}

// 连接条件必须包含所有分区键（如租户 id）：只按业务 id 连接会把跨租户的
// 同 id 记录连到一起，单租户环境测不出来。keysOf 返回的数组整体构成连接键。
export function compositeKeyOf(...keyOfs) {
  // 用分隔符拼接，避免 ['ab','c'] 与 ['a','bc'] 撞键
  return (row) => keyOfs.map((f) => f(row)).join('');
}

// 先聚合再连接：右表先按连接键收敛成每键一条，结果行数恒等于左表有匹配的行数，
// 确定但多一次聚合；直接连接再过滤省掉聚合，但一对多时行数会翻倍。
export function joinOneToOne(left, right, keyOf, { versionOf, isValid } = {}) {
  const deduped = latestPerKey(right, keyOf, { versionOf, isValid });
  return hashJoin(left, deduped, keyOf);
}

// 在数据库里连接还是应用层拼装：各算一次查询耗时与传输量，按两项排序选。
// 数据库连接一次完成但难调优；应用层可控但传输量大。
export function chooseJoinSide({ dbJoin, appJoin }) {
  const score = (p) => p.queryMs + p.transferBytes / 1e6;
  return score(dbJoin) <= score(appJoin) ? 'database' : 'application';
}
