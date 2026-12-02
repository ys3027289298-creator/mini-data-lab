
// 去重：滑动窗口、布隆近似、精确集合
export function createWindow({ windowMs, now = () => Date.now() } = {}) {
  const items = new Map();
  return {
    // 窗口内重复返回 false，过期后可以再次出现
    accept(key) {
      const t = now();
      for (const [k, at] of items) if (t - at >= windowMs) items.delete(k);
      if (items.has(key)) return false;
      items.set(key, t);
      return true;
    },
    get size() { return items.size; },
  };
}

// 布隆过滤器：只会误判存在，不会误判不存在
export function createBloom({ bits = 64, hashes = 3 } = {}) {
  const buf = new Uint8Array(bits);
  const idxOf = (s, i) => {
    let h = 0x811c9dc5 ^ (i * 0x9e3779b9);
    const str = String(s);
    for (let j = 0; j < str.length; j++) { h ^= str.charCodeAt(j); h = Math.imul(h, 16777619) >>> 0; }
    return h % bits;
  };
  return {
    add(key) { for (let i = 0; i < hashes; i++) buf[idxOf(key, i)] = 1; },
    has(key) { for (let i = 0; i < hashes; i++) if (!buf[idxOf(key, i)]) return false; return true; },
    get fill() { return buf.reduce((a, b) => a + b, 0) / bits; },
  };
}

// 精确集合去重，内存占用与元素数成正比
export function dedupeExact(items, keyOf = (x) => x) {
  const seen = new Set();
  const kept = [];
  const dropped = [];
  for (const it of items) {
    const k = keyOf(it);
    if (seen.has(k)) dropped.push(it);
    else { seen.add(k); kept.push(it); }
  }
  return { kept, dropped };
}

// 实体归并：判定条件、传递闭包、主记录与字段冲突
// 判定：手机号、openid、身份证任一相同即同一实体，即两侧标识集合有交集。
// 交集关系可传递（A 与 B 手机号同、B 与 C 身份证同 => A/B/C 同），
// 所以必须用并查集一次算完闭包，两两合并会漏掉间接关联的组。
// 姓名、生日这类低区分度字段只能进辅助打分，不能单独成键。

export const IDENTITY_KEYS = [
  { kind: 'phone', field: 'phone' },
  { kind: 'openid', field: 'openid' },
  { kind: 'idcard', field: 'idcard' },
];

const STRONG_KINDS = new Set(['phone', 'openid', 'idcard', 'unionid', 'email']);

function present(v) {
  return v !== null && v !== undefined && !(typeof v === 'string' && v.trim() === '');
}

// 标识归一：各入口写进来的格式差异（+86、空格、x 大小写）不归一就会漏合并；
// 格式不合法的值直接丢弃，脏值不能连边，否则会把不相干的人连成一片
export function normalizeId(kind, value) {
  if (!STRONG_KINDS.has(kind) || !present(value)) return null;
  const s = String(value).trim();
  if (kind === 'phone') {
    const digits = s.replace(/[-()\s]/g, '').replace(/^\+?86/, '');
    return /^1[3-9]\d{9}$/.test(digits) ? digits : null;
  }
  if (kind === 'idcard') {
    const up = s.toUpperCase();
    return /^\d{17}[\dX]$/.test(up) ? up : null;
  }
  if (kind === 'email') return s.toLowerCase();
  return s;
}

// 一条记录的可判定标识，带类型前缀，避免手机号和 openid 恰好同串时误连
export function identifiersOf(record, keys = IDENTITY_KEYS) {
  const out = [];
  for (const spec of keys) {
    const kind = spec.kind ?? spec;
    const value = normalizeId(kind, record?.[spec.field ?? kind]);
    if (value !== null) out.push(`${kind}:${value}`);
  }
  return out;
}

function cmpId(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function toMs(at) {
  if (typeof at === 'number') return Number.isFinite(at) ? at : -Infinity;
  if (!present(at)) return -Infinity;
  const t = Date.parse(String(at));
  return Number.isNaN(t) ? -Infinity : t;
}

function findRoot(parent, x) {
  while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
  return x;
}

function unite(parent, a, b) {
  const ra = findRoot(parent, a), rb = findRoot(parent, b);
  if (ra === rb) return;
  if (ra < rb) parent[rb] = ra;
  else parent[ra] = rb;
}

// 字段冲突：只从非空值里挑，规则必须确定
// latest：更新时间最新优先；trust：来源可信度优先
// 两项都比不出时按记录 id 升序，保证同一批数据重复清洗结果一致
export function resolveField(versions, { field, rule = 'latest', trust = {} } = {}) {
  if (rule !== 'latest' && rule !== 'trust') throw new TypeError(`unknown rule: ${rule}`);
  const choices = versions.filter((v) => present(v.value));
  if (!choices.length) return { field, value: undefined, rule, conflict: false, choices: [] };
  const rankTrust = (v) => trust[v.source] ?? 0;
  const less = (a, b) => {
    // 缺失时间与无法解析都当作最旧，两者相减会得到 NaN，这里归零后走下一项
    const dt = (toMs(b.at) - toMs(a.at)) || 0;
    const dz = (rankTrust(b) - rankTrust(a)) || 0;
    const first = rule === 'trust' ? dz : dt;
    const second = rule === 'trust' ? dt : dz;
    if (first) return first;
    if (second) return second;
    return cmpId(a.id, b.id);
  };
  const sorted = choices.slice().sort(less);
  const top = sorted[0];
  return {
    field,
    value: top.value,
    chosenFrom: top.id,
    rule,
    conflict: new Set(choices.map((v) => v.value)).size > 1,
    choices: sorted.map((v) => ({ id: v.id, value: v.value, at: v.at, source: v.source })),
  };
}

// 并查集求传递闭包后，一组生成一个实体：
// 主记录取创建时间最早的一条（同时间按 id 升序），保证二次清洗主记录不变；
// 其余字段按 fieldRules/defaultRule 取值，冲突写进 conflicts 供审计
export function resolveIdentities(records, {
  keys = IDENTITY_KEYS,
  idOf = (r) => r?.id,
  createdAtOf = (r) => r?.createdAt,
  updatedAtOf = (r) => r?.updatedAt,
  trust = {},
  defaultRule = 'latest',
  fieldRules = {},
  auxFields = ['name', 'birthday'],
} = {}) {
  const warnings = [];
  const usable = [];
  for (const spec of keys) {
    const kind = spec.kind ?? spec;
    if (!STRONG_KINDS.has(kind)) {
      warnings.push({ kind, field: spec.field ?? kind, reason: 'weak_key_ignored' });
      continue;
    }
    usable.push({ kind, field: spec.field ?? kind });
  }

  const n = records.length;
  const rid = (i) => idOf(records[i]) ?? i;
  const parent = Array.from({ length: n }, (_, i) => i);
  const owner = new Map();
  for (let i = 0; i < n; i++) {
    for (const key of identifiersOf(records[i], usable)) {
      const j = owner.get(key);
      if (j === undefined) owner.set(key, i);
      else unite(parent, i, j);
    }
  }

  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const root = findRoot(parent, i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(i);
  }

  const clusters = [];
  for (const members of groups.values()) {
    members.sort((i, j) => cmpId(rid(i), rid(j)) || i - j);

    // 创建时间最早的当主记录；全部缺失时按 id
    const canonTime = (i) => {
      const t = toMs(createdAtOf(records[i]));
      return t === -Infinity ? Infinity : t;
    };
    let canon = members[0];
    for (const i of members) {
      const ti = canonTime(i), tc = canonTime(canon);
      if (ti < tc || (ti === tc && cmpId(rid(i), rid(canon)) < 0)) canon = i;
    }
    const canonicalId = rid(canon);

    // 除 id 和时间戳外的字段走冲突规则
    const fields = new Set();
    for (const i of members) for (const k of Object.keys(records[i] ?? {})) fields.add(k);
    const merged = {};
    const conflicts = {};
    for (const field of [...fields].sort()) {
      if (field === 'id' || field === 'createdAt' || field === 'updatedAt') continue;
      const versions = members.map((i) => ({
        id: rid(i),
        value: records[i][field],
        at: updatedAtOf(records[i]),
        source: records[i].source,
      }));
      const res = resolveField(versions, { field, rule: fieldRules[field] ?? defaultRule, trust });
      if (res.value !== undefined) merged[field] = res.value;
      if (res.conflict) conflicts[field] = { value: res.value, chosenFrom: res.chosenFrom, choices: res.choices };
    }
    merged.id = canonicalId;

    const created = members.map((i) => createdAtOf(records[i])).filter(present);
    if (created.length) merged.createdAt = created.reduce((a, b) => (toMs(a) <= toMs(b) ? a : b));
    const updated = members.map((i) => updatedAtOf(records[i])).filter(present);
    if (updated.length) merged.updatedAt = updated.reduce((a, b) => (toMs(a) >= toMs(b) ? a : b));

    // 标识取并集：一条记录留下的手机号、openid、身份证都要保留下来供后续判定
    const idSets = new Map();
    for (const spec of usable) {
      if (!idSets.has(spec.kind)) idSets.set(spec.kind, new Set());
      const bucket = idSets.get(spec.kind);
      for (const i of members) {
        const v = normalizeId(spec.kind, records[i][spec.field]);
        if (v !== null) bucket.add(v);
      }
    }
    const identifiers = {};
    const reviewReasons = [];
    for (const [kind, bucket] of idSets) {
      if (!bucket.size) continue;
      identifiers[kind] = [...bucket].sort(cmpId);
      // 同一实体出现两个身份证或手机号，要么数据错、要么一家人共用，进人工复核
      if (bucket.size > 1) reviewReasons.push(`identifier_conflict:${kind}`);
    }
    for (const field of auxFields) {
      const vals = new Set(members.filter((i) => present(records[i][field])).map((i) => String(records[i][field])));
      if (vals.size > 1) reviewReasons.push(`aux_conflict:${field}`);
    }

    clusters.push({
      id: canonicalId,
      ids: members.map(rid),
      identifiers,
      record: merged,
      conflicts,
      review: reviewReasons.length > 0,
      reviewReasons: reviewReasons.sort(),
    });
  }
  clusters.sort((a, b) => cmpId(a.id, b.id));
  return { clusters, warnings };
}

// 辅助加权：只给候选对打分，不决定合并
// strong 为强标识命中数，aux 为姓名/生日等低区分度字段一致数
export function matchSignals(a, b, { keys = IDENTITY_KEYS, auxFields = ['name', 'birthday'] } = {}) {
  const left = new Set(identifiersOf(a, keys));
  const hits = identifiersOf(b, keys).filter((k) => left.has(k));
  let aux = 0;
  for (const f of auxFields) {
    if (present(a?.[f]) && present(b?.[f]) && String(a[f]) === String(b[f])) aux++;
  }
  return { strong: hits.length, identifiers: hits, aux, score: hits.length * 2 + aux };
}
