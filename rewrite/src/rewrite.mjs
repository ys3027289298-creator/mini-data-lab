
// 查询改写：子查询改连接的去重差异、等价性验证、改写门禁
// 改写前后的行集合与每行的值都必须一致，差集为空才算通过

// IN 子查询自带去重：返回去重后的键，NULL 不参与命中
export function inKeys(rows, keyOf = (r) => r.key) {
  return [...new Set(rows.map(keyOf).filter((k) => k !== null && k !== undefined))];
}

// 连接不去重：右表键重复时左表行被放大，这正是 IN 改写后汇总行数变多的根源
export function joinRows(left, right, keyOf = (r) => r.key) {
  const map = new Map();
  for (const r of right) {
    const k = keyOf(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  const out = [];
  for (const l of left) {
    for (const r of map.get(keyOf(l)) ?? []) out.push({ ...l, matched: r });
  }
  return out;
}

// 等价性：同一批数据跑两遍，缺行、多行、重复次数、值变了都算不等价
// 必须按多重集比较，否则连接扇出的重复行会被按键去重藏掉，汇总就悄悄放大
export function equivalent(before, after, key) {
  const tally = (arr) => {
    const m = new Map();
    for (const x of arr) m.set(x[key], (m.get(x[key]) ?? 0) + 1);
    return m;
  };
  const b = tally(before);
  const a = tally(after);
  const missing = [...b.keys()].filter((k) => !a.has(k));
  const extra = [...a.keys()].filter((k) => !b.has(k));
  const duplicated = [...a.keys()].filter((k) => a.get(k) !== (b.get(k) ?? 0));
  const changed = [];
  const bFirst = new Map(before.map((x) => [x[key], x]));
  const aFirst = new Map(after.map((x) => [x[key], x]));
  for (const [k, vb] of bFirst) {
    const va = aFirst.get(k);
    if (!va) continue;
    const fields = Object.keys(vb).filter((f) => vb[f] !== va[f]);
    if (fields.length) changed.push({ key: k, fields });
  }
  return {
    equal: missing.length === 0 && extra.length === 0 && duplicated.length === 0 && changed.length === 0,
    missing, extra, duplicated, changed,
  };
}

// 流程门禁：验证做进发布流程，差集不为空直接拦住，不靠人偶尔想起来
export function gate(before, after, key) {
  const r = equivalent(before, after, key);
  return { pass: r.equal, ...r };
}

// 汇总口径：报表数字允许的相对误差上限，默认两成；但行集合仍必须完全一致
export function withinTolerance(actual, expected, tol = 0.2) {
  if (expected === 0) return { ok: actual === 0, diff: 0 };
  const rel = Math.abs(actual - expected) / Math.abs(expected);
  return { ok: rel <= tol, diff: rel };
}

// 风险扫描：改写前先过一遍这几个语义坑
export function risks(sql, { oneToMany = false, nullableKeys = false } = {}) {
  const s = String(sql ?? '');
  const out = [];
  if (/not\s+in/i.test(s)) out.push({ code: 'not_in_null', hint: 'NOT IN 子查询含 NULL 时结果整体为空' });
  if (/limit/i.test(s)) out.push({ code: 'limit_inside', hint: '子查询带 LIMIT 不能直接改连接' });
  if (oneToMany) out.push({ code: 'fanout', hint: '一对多连接放大行数，IN 会自动去重' });
  if (nullableKeys) out.push({ code: 'nullable_key', hint: '可空列内连接丢行，需显式 is not null' });
  return out;
}
