
// 合并集：并集、去重、冲突、优先级
export function union(a, b, key = "id") {
  const map = new Map();
  for (const x of a) map.set(x[key], x);
  for (const x of b) if (!map.has(x[key])) map.set(x[key], x);
  return [...map.values()];
}

// 冲突：同一个键在两边的值不同，要能报出来
export function conflicts(a, b, key = "id", fields = []) {
  const right = new Map(b.map((x) => [x[key], x]));
  const out = [];
  for (const x of a) {
    const y = right.get(x[key]);
    if (!y) continue;
    for (const f of fields) if (x[f] !== y[f]) out.push({ key: x[key], field: f, left: x[f], right: y[f] });
  }
  return out;
}

// 优先级：冲突时以哪边为准，由来源的优先级定出
export function prefer(a, b, key, side) {
  const map = new Map();
  for (const x of a) map.set(x[key], x);
  for (const x of b) {
    const cur = map.get(x[key]);
    if (!cur || side === "right") map.set(x[key], x);
  }
  return [...map.values()];
}

// 计数：并集的条数等于两边之和减交集，这是最基本的校验
export function verify(a, b, u, key) {
  const inter = a.filter((x) => b.some((y) => y[key] === x[key])).length;
  return { ok: u.length === a.length + b.length - inter, expect: a.length + b.length - inter };
}
