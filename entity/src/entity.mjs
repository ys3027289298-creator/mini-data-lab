
// 公司名模糊去重四件套：标准化、相似判据、别名表、合并方向
// 任何一样定错都会产生错合并；错合并比漏合并更难发现，漏了只是重复，错了是张冠李戴

// 标准化四步，顺序不能换：先去括号里的内容，再去通用后缀，再统一全半角，最后去空白
export function normalizeName(name) {
  let s = String(name ?? '');
  s = s.replace(/（[^）]*）|\([^)]*\)/g, ''); // 1 去括号里的内容，全半角括号都算
  const suffixes = ['有限责任公司', '股份有限公司', '有限公司', '公司']; // 2 去通用后缀，长的先匹配
  let hit = true;
  while (hit) {
    hit = false;
    for (const suf of suffixes) {
      if (s.endsWith(suf) && s.length > suf.length) { s = s.slice(0, -suf.length); hit = true; }
    }
  }
  s = s.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/　/g, ' '); // 3 全角转半角
  s = s.replace(/\s+/g, ''); // 4 去空白
  return s;
}

// 编辑距离
export function distance(a, b) {
  const s = String(a), t = String(b);
  const d = Array.from({ length: s.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= t.length; j++) d[0][j] = j;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
  }
  return d[s.length][t.length];
}

// 比例判据：差异比例 = 距离 / 较长那条的长度，低于 0.2 才算相似
export function byRatio(a, b, threshold = 0.2) {
  const len = Math.max(String(a).length, String(b).length);
  if (!len) return true;
  return distance(a, b) / len < threshold;
}

// 绝对差判据（出事的旧版）：阈值取两条长度差的绝对值
// 两个字的公司和十个字的公司长度差是八，阈值恰好也是八，两家无关的公司被判成一家
export function byAbsDiff(a, b) {
  return distance(a, b) <= Math.abs(String(a).length - String(b).length);
}

// 别名表：全称和简称怎么算都不相似，靠别名表归并
// 维护的判据是统一社会信用代码，代码唯一；每次维护留一条审计记录
export function createAliasTable(now = () => new Date().toISOString()) {
  const byName = new Map();
  const audit = [];
  return {
    add(alias, creditCode) {
      const key = normalizeName(alias);
      byName.set(key, creditCode);
      audit.push({ alias: key, creditCode, at: now() });
    },
    codeOf(name) { return byName.get(normalizeName(name)) ?? null; },
    get audit() { return audit.slice(); },
  };
}

// 完整度 = 非空字段数 / 总字段数，这个量高说明信息更全
export function completeness(rec, fields) {
  const fs = fields ?? Object.keys(rec).filter((k) => k !== 'id');
  if (!fs.length) return 0;
  return fs.filter((f) => rec[f] !== null && rec[f] !== undefined && rec[f] !== '').length / fs.length;
}

// 合并方向：以完整度高的为准，完整度相同按 id 定序，保证重放结果一样
// 旧版是后出现的覆盖先出现的，覆盖之后先出现那条的字段就丢了
export function mergeGroup(group, fields) {
  return group.slice().sort((a, b) =>
    completeness(b, fields) - completeness(a, fields) || String(a.id).localeCompare(String(b.id)))[0];
}

// 分组：并查集，结果与记录出现的顺序无关，同一批记录重放两次给同样的分组
// 贪心逐条归组会让分组顺序影响分组结果，重放对不上
export function groupRecords(records, { similar = byRatio, aliasTable = null } = {}) {
  const sorted = records.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const n = sorted.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); };
  const norm = sorted.map((r) => normalizeName(r.name));
  const code = sorted.map((r, i) => r.creditCode ?? (aliasTable ? aliasTable.codeOf(norm[i]) : null));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sameCode = code[i] && code[j] && code[i] === code[j];
      if (sameCode || similar(norm[i], norm[j])) union(i, j);
    }
  }
  const byRoot = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!byRoot.has(r)) byRoot.set(r, []);
    byRoot.get(r).push(sorted[i]);
  }
  return [...byRoot.values()].sort((g, h) => String(g[0].id).localeCompare(String(h[0].id)));
}

// 评估：按记录两两配对统计
// 误合并率 = 错合并的对数 / 所有被合并的对数；漏合并率 = 漏掉的对数 / 所有该合并的对数
export function evaluate(groups, truth) {
  const clusterOf = new Map();
  groups.forEach((g, gi) => g.forEach((r) => clusterOf.set(r.id, gi)));
  const ids = [...clusterOf.keys()].sort();
  let tp = 0, fp = 0, fn = 0;
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const samePred = clusterOf.get(ids[i]) === clusterOf.get(ids[j]);
      const sameTrue = truth[ids[i]] === truth[ids[j]];
      if (samePred && sameTrue) tp++;
      else if (samePred) fp++;
      else if (sameTrue) fn++;
    }
  }
  return {
    tp, fp, fn,
    falseMergeRate: tp + fp ? fp / (tp + fp) : 0,
    missedMergeRate: tp + fn ? fn / (tp + fn) : 0,
  };
}
