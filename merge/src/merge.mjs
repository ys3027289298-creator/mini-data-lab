
// 数据合并：按主键覆盖、字段级合并、冲突标记
export function upsert(target, incoming, key) {
  const idx = new Map(target.map((r, i) => [r[key], i]));
  const added = [], updated = [];
  for (const r of incoming) {
    const i = idx.get(r[key]);
    if (i === undefined) { target.push({ ...r }); idx.set(r[key], target.length - 1); added.push(r[key]); }
    else { target[i] = { ...target[i], ...r }; updated.push(r[key]); }
  }
  return { added, updated, total: target.length };
}

// 字段级合并：只在来源更新的字段才覆盖，靠时间戳判断
export function mergeByField(base, incoming, fieldTime) {
  const out = { ...base };
  const changed = [];
  for (const [k, v] of Object.entries(incoming)) {
    const tb = fieldTime(base, k), ti = fieldTime(incoming, k);
    if (ti >= tb && out[k] !== v) { out[k] = v; changed.push(k); }
  }
  return { value: out, changed };
}

// 冲突：同一个键在两边都有但值不同，要留下两边给人工判断
export function conflicts(left, right, key, fields) {
  const r = new Map(right.map((x) => [x[key], x]));
  const out = [];
  for (const l of left) {
    const rr = r.get(l[key]);
    if (!rr) continue;
    const diff = fields.filter((f) => l[f] !== rr[f]);
    if (diff.length) out.push({ key: l[key], fields: diff, left: l, right: rr });
  }
  return out;
}

// 去重：同一主键出现多次，按「最后一条赢」或「第一条赢」由策略定
export function dedupe(rows, key, policy = 'last') {
  const seen = new Map();
  for (const r of rows) {
    if (policy === 'last' || !seen.has(r[key])) seen.set(r[key], r);
  }
  return [...seen.values()];
}
