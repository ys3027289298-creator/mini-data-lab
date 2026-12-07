
// 分流：哈希分流、用户粘性、流量分配、排除
export function bucket(id, { salt = "", buckets = 100 } = {}) {
  let h = 0;
  for (const c of String(id) + salt) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % buckets;
}

// 分流：同一用户每次进来都要落到同一组，靠的是确定性的哈希
export function assign(id, config) {
  if (config.enabled === false) return { group: null, reason: "disabled" };
  const b = bucket(id, { salt: config.salt });
  let acc = 0;
  for (const g of config.groups ?? []) {
    acc += g.weight;
    if (b < acc) return { group: g.name, bucket: b };
  }
  return { group: null, reason: "no_match" };
}

// 排除：内部员工、爬虫等不该进实验，排除的名单在分流之前生效
export function excluded(id, list) {
  return { excluded: (list ?? []).includes(id) };
}

// 平衡：两组样本量差异太大说明分流有问题，差异的容忍度由检验定出
export function balanced(counts, { tolerance = 0.1 } = {}) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) return { ok: false, reason: "empty" };
  const n = Object.keys(counts).length || 1;
  const expected = total / n;
  const worst = Math.max(...Object.values(counts).map((c) => Math.abs(c - expected) / expected));
  return { ok: worst <= tolerance, worst };
}
