
// 数据画像：字段类型推断、基数、样例、敏感标记
export function inferType(values) {
  const vs = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (!vs.length) return 'unknown';
  if (vs.every((v) => typeof v === 'number')) return 'number';
  if (vs.every((v) => typeof v === 'boolean')) return 'boolean';
  if (vs.every((v) => /^\d{4}-\d{2}-\d{2}/.test(String(v)))) return 'date';
  return 'string';
}

// 基数：不同值个数，等于行数是主键候选，等于一是常量列
export function cardinality(values) {
  const vs = values.filter((v) => v !== null && v !== undefined);
  const s = new Set(vs);
  return { distinct: s.size, total: vs.length, isUnique: s.size === vs.length && vs.length > 0, isConstant: s.size === 1 };
}

// 敏感：手机号、身份证、邮箱要标记，脱敏后才能进分析库
export function sensitive(field, values) {
  const sample = values.find((v) => v !== null && v !== undefined);
  if (sample === undefined) return { sensitive: false };
  const s = String(sample);
  if (/^1[3-9]\d{9}$/.test(s)) return { sensitive: true, kind: 'phone' };
  if (/^\d{17}[\dXx]$/.test(s)) return { sensitive: true, kind: 'idcard' };
  if (/^[\w.+-]+@[\w-]+\.[\w.]+$/.test(s)) return { sensitive: true, kind: 'email' };
  return { sensitive: false };
}

// 画像：汇总成一张表，供数据目录展示
export function profile(field, values) {
  const c = cardinality(values);
  return { field, type: inferType(values), distinct: c.distinct, total: c.total, key: c.isUnique, constant: c.isConstant, sensitivity: sensitive(field, values) };
}

// ===== 用户画像标签 =====
//
// 三件事分开：行为标签（要历史，按天更新）、属性标签（注册即有，按事件更新）、
// 标签的对外用途分级（推荐可用、定价不可用）。
//
// 行为标签的权重 = 频次分 × 金额分 × 时间衰减。
// 频次分 x/(x+k)、金额分 a/(a+h) 都是饱和函数：买得越多、花得越多，边际加分越小，
// 防止一个大额订单把标签顶满。时间衰减取半衰期，最近一次购买离现在越远分越低。
// 三者相乘后低于门槛不打标签——只买过一次的人，频次分最多 half/(1+half)，
// 乘上另外两项必然低于门槛，从结构上被排除，而不是靠事后过滤。

const DAY_MS = 86400000;

// 三个可调数：半衰期 90 天（约一个季度）、频次半饱和 3 次、金额半饱和 200 元。
// 门槛 0.25 与频次半饱和一起保证「只买一次」永远打不上标签（见 tagWeight 注释）。
export const TAG_POLICY = Object.freeze({
  halfLifeDays: 90,
  frequencyHalf: 3,
  amountHalf: 200,
  minWeight: 0.25,
  behaviorRefreshHours: 24,
});

function toMs(at) {
  if (typeof at === 'number') return Number.isFinite(at) ? at : null;
  if (at === null || at === undefined || at === '') return null;
  const t = Date.parse(String(at));
  return Number.isNaN(t) ? null : t;
}

function cmpStr(a, b) {
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export function frequencyScore(count, half = TAG_POLICY.frequencyHalf) {
  if (!(count >= 0) || !(half > 0)) return 0;
  return count / (count + half);
}

export function amountScore(amount, half = TAG_POLICY.amountHalf) {
  if (!(amount >= 0) || !(half > 0)) return 0;
  return amount / (amount + half);
}

// 时间衰减：距今 0 天为 1，halfLifeDays 天后为 0.5。未来时间按 0 天算，不放大权重。
export function timeDecay(ageDays, halfLifeDays = TAG_POLICY.halfLifeDays) {
  if (!(ageDays >= 0) || !(halfLifeDays > 0)) return 0;
  return 0.5 ** (ageDays / halfLifeDays);
}

// 单个用户对单个大类标签的权重。
// 频次分上限：count=1 时 1/(1+3)=0.25，金额分与衰减都 <1，所以 weight<0.25=门槛；
// 买过一次的人无论金额多大都不会被打标，买过两次且金额/新鲜度足够才可能过线。
export function tagWeight({ count = 0, amount = 0, lastAt, now, policy = TAG_POLICY } = {}) {
  const lastMs = toMs(lastAt);
  const nowMs = toMs(now);
  if (lastMs === null || nowMs === null) {
    return { frequency: frequencyScore(count, policy.frequencyHalf), amount: amountScore(amount, policy.amountHalf), decay: 0, weight: 0, tagged: false, reason: 'bad_time' };
  }
  const ageDays = Math.max(0, (nowMs - lastMs) / DAY_MS);
  const frequency = frequencyScore(count, policy.frequencyHalf);
  const amountPart = amountScore(amount, policy.amountHalf);
  const decay = timeDecay(ageDays, policy.halfLifeDays);
  const weight = frequency * amountPart * decay;
  return { frequency, amount: amountPart, decay, weight, tagged: weight >= policy.minWeight };
}

// ===== 类目归并：一个末级类目只能属于一个大类 =====
//
// 归并表一行是「末级类目 -> 大类」。判据有两条，缺一不可：
//  1. 每个末级类目恰好一行（重复行、零行都算违规）；
//  2. 该行的大类唯一（同一末级类目出现两个大类就是事故里的母婴/玩具双算）。
// 树结构单独校验父指针：多父、自环、断链、环都不能进入聚合。

export function validateCategoryTree(nodes = []) {
  const ids = new Set((nodes ?? []).filter((n) => n && n.id).map((n) => n.id));
  const issues = [];
  const parentOf = new Map();
  for (const n of nodes ?? []) {
    if (!n || !n.id) { issues.push({ kind: 'missing_id' }); continue; }
    const ps = Array.isArray(n.parents) ? n.parents : (n.parent === null || n.parent === undefined ? [] : [n.parent]);
    if (ps.length > 1) issues.push({ kind: 'multiple_parents', id: n.id, parents: ps.map(String) });
    for (const p of ps) if (p === n.id) issues.push({ kind: 'self_parent', id: n.id });
    if (ps.length >= 1) parentOf.set(n.id, ps[0]);
  }
  for (const [id, p] of parentOf) {
    if (!ids.has(p)) issues.push({ kind: 'missing_parent', id, parent: String(p) });
  }
  for (const id of ids) {
    const seen = new Set();
    let cur = id;
    while (parentOf.has(cur)) {
      if (seen.has(cur)) { issues.push({ kind: 'cycle', id }); break; }
      seen.add(cur);
      cur = parentOf.get(cur);
    }
  }
  return { ok: issues.length === 0, issues };
}

export function validateMergeTable(rows = []) {
  const byLeaf = new Map();
  const issues = [];
  for (const r of rows ?? []) {
    const leaf = r?.leaf ?? r?.category;
    const top = r?.top ?? r?.parentTop;
    if (!leaf || !top) { issues.push({ kind: 'missing_field', leaf: leaf ?? null, top: top ?? null }); continue; }
    if (!byLeaf.has(leaf)) byLeaf.set(leaf, []);
    byLeaf.get(leaf).push({ top });
  }
  for (const [leaf, list] of byLeaf) {
    const tops = [...new Set(list.map((x) => x.top))].sort(cmpStr);
    if (tops.length > 1) issues.push({ kind: 'multiple_tops', leaf, tops });
    if (list.length > 1) issues.push({ kind: 'duplicate_assignment', leaf, rows: list.length });
  }
  issues.sort((a, b) => cmpStr(a.leaf ?? '', b.leaf ?? '') || cmpStr(a.kind, b.kind));
  return { ok: issues.length === 0, issues, leafCount: byLeaf.size };
}

// 合并两项校验；只有全部通过才允许进入聚合。
export function validateCategoryMapping({ tree = [], merge = [] } = {}) {
  const treeResult = validateCategoryTree(tree);
  const mergeResult = validateMergeTable(merge);
  return { ok: treeResult.ok && mergeResult.ok, tree: treeResult, merge: mergeResult };
}

// 把归并表解析成 leaf -> top 的单值映射。多父的末级类目进 ambiguous，不猜、不任选一边。
export function resolveLeafTops(rows = []) {
  const valid = validateMergeTable(rows);
  const map = new Map();
  const ambiguous = [];
  const byLeaf = new Map();
  for (const r of rows ?? []) {
    const leaf = r?.leaf ?? r?.category;
    const top = r?.top ?? r?.parentTop;
    if (!leaf || !top) continue;
    if (!byLeaf.has(leaf)) byLeaf.set(leaf, new Set());
    byLeaf.get(leaf).add(top);
  }
  for (const [leaf, tops] of byLeaf) {
    if (tops.size === 1) map.set(leaf, [...tops][0]);
    else ambiguous.push(leaf);
  }
  ambiguous.sort(cmpStr);
  return { ok: valid.ok, map, ambiguous, issues: valid.issues };
}

// 按大类汇总。safe 模式只算映射唯一的末级类目，歧义类目进 unmapped（不双算）；
// strict 模式要求归并表完全合法，否则直接拒绝；legacy 仅用于复现事故里的双算基线。
export function rollupByTop(events = [], mergeRows = [], { mode = 'safe' } = {}) {
  if (!['safe', 'strict', 'legacy'].includes(mode)) throw new TypeError(`unknown mode: ${mode}`);
  const resolved = resolveLeafTops(mergeRows);
  if (mode === 'strict' && !resolved.ok) throw new Error(`invalid merge table: ${JSON.stringify(resolved.issues)}`);

  const totals = new Map();
  const unmapped = new Map();
  const add = (top, amount, count) => {
    if (!totals.has(top)) totals.set(top, { top, amount: 0, count: 0 });
    const t = totals.get(top);
    t.amount += amount;
    t.count += count;
  };
  let inputAmount = 0;

  for (const e of events ?? []) {
    const leaf = e?.leaf ?? e?.category;
    const amount = Number.isFinite(e?.amount) ? e.amount : 0;
    const count = Number.isFinite(e?.count) ? e.count : 1;
    inputAmount += amount;
    if (mode === 'legacy') {
      // 旧逻辑：一行映射算一次，同一 leaf 归到两个大类就会在两边各加一次
      for (const r of mergeRows ?? []) {
        const l = r?.leaf ?? r?.category;
        if (l === leaf) add(r?.top ?? r?.parentTop, amount, count);
      }
      continue;
    }
    const top = resolved.map.get(leaf);
    if (!top) {
      if (!unmapped.has(leaf)) unmapped.set(leaf, { leaf, amount: 0, count: 0 });
      const u = unmapped.get(leaf);
      u.amount += amount;
      u.count += count;
      continue;
    }
    add(top, amount, count);
  }

  const topTotals = [...totals.values()].sort((a, b) => cmpStr(a.top, b.top));
  const topAmount = topTotals.reduce((s, t) => s + t.amount, 0);
  // 双算的判据：大类合计超过「实际映射到唯一大类的输入金额」，而不是超过全部输入
  // （未映射的类目本来就不该入账，不能拿它当分母）。
  const mappedInputAmount = inputAmount - [...unmapped.values()].reduce((s, u) => s + u.amount, 0);
  return {
    mode,
    totals: topTotals,
    inputAmount,
    topAmount,
    // 双算时 topAmount 大于 mappedInputAmount；安全模式恒为 0
    inflation: mappedInputAmount ? (topAmount - mappedInputAmount) / mappedInputAmount : 0,
    unmapped: [...unmapped.values()].sort((a, b) => cmpStr(a.leaf, b.leaf)),
    valid: resolved.ok,
    issues: resolved.issues,
  };
}

// ===== 行为标签计算 =====
//
// 输入是购买事件流，输出每个用户每个大类的权重与是否达标。
// 归属只走 resolveLeafTops 的唯一映射；歧义类目不参与，记进 unmapped，不静默双算。
export function computeBehaviorTags(events = [], {
  now,
  mergeRows = [],
  policy = TAG_POLICY,
  userIdOf = (e) => e?.userId,
  leafOf = (e) => e?.leaf ?? e?.category,
  amountOf = (e) => e?.amount,
  atOf = (e) => e?.at,
} = {}) {
  const resolved = resolveLeafTops(mergeRows);
  const groups = new Map();
  const unmapped = new Map();

  for (const e of events ?? []) {
    const userId = userIdOf(e);
    const leaf = leafOf(e);
    const top = resolved.map.get(leaf);
    const amount = Number.isFinite(amountOf(e)) ? amountOf(e) : 0;
    if (!top) {
      if (!unmapped.has(leaf)) unmapped.set(leaf, { leaf, count: 0, amount: 0 });
      const u = unmapped.get(leaf);
      u.count += 1;
      u.amount += amount;
      continue;
    }
    const key = `${userId}\u0000${top}`;
    if (!groups.has(key)) groups.set(key, { userId, tag: top, count: 0, amount: 0, lastAt: null, lastMs: null });
    const g = groups.get(key);
    g.count += 1;
    g.amount += amount;
    const atMs = toMs(atOf(e));
    if (atMs !== null && (g.lastMs === null || atMs > g.lastMs)) { g.lastMs = atMs; g.lastAt = atOf(e); }
  }

  const users = new Map();
  const excluded = [];
  for (const g of groups.values()) {
    const w = tagWeight({ count: g.count, amount: g.amount, lastAt: g.lastAt ?? now, now, policy });
    const record = { tag: g.tag, weight: w.weight, count: g.count, amount: g.amount, lastAt: g.lastAt };
    if (!w.tagged) { excluded.push({ userId: g.userId, ...record, reason: 'below_min_weight' }); continue; }
    if (!users.has(g.userId)) users.set(g.userId, []);
    users.get(g.userId).push(record);
  }

  const orderedUsers = [...users.entries()]
    .sort((a, b) => cmpStr(a[0], b[0]))
    .map(([userId, tags]) => ({ userId, tags: tags.sort((a, b) => cmpStr(a.tag, b.tag)) }));
  excluded.sort((a, b) => cmpStr(a.userId, b.userId) || cmpStr(a.tag, b.tag));
  const unmappedList = [...unmapped.values()].sort((a, b) => cmpStr(a.leaf, b.leaf));

  return { users: orderedUsers, excluded, unmapped: unmappedList, valid: resolved.ok, policy, issues: resolved.issues };
}

// ===== 属性标签与两部分存储 =====

// 属性标签在注册/资料变更时产生，不依赖购买历史。新用户没有行为标签，但一定有这一部分。
export function computeAttributeTags(event = {}) {
  const tags = [];
  const add = (name, kind) => tags.push({ name, kind, source: 'registration' });
  if (event.channel) add(`渠道:${event.channel}`, 'channel');
  if (event.region) add(`地区:${event.region}`, 'region');
  if (event.ageBand) add(`年龄段:${event.ageBand}`, 'age');
  tags.sort((a, b) => cmpStr(a.name, b.name));
  return { tags, updatedAt: event.at ?? null };
}

function sortTags(tags = []) {
  return [...tags].sort((a, b) => cmpStr(a.name ?? a.tag ?? '', b.name ?? b.tag ?? ''));
}

// 画像主体：attributes 与 behavior 分开存放、各自带更新时间和节奏。
// 新用户 behavior.tags 为空，但 attributes.tags 照常输出，不会整张画像为空。
export function buildProfile({ userId, attributeEvent, behaviorTags = [], behaviorUpdatedAt = null, attributeUpdatedAt = null } = {}) {
  const attr = computeAttributeTags(attributeEvent ?? {});
  return {
    userId,
    attributes: {
      tags: attr.tags,
      updatedAt: attributeUpdatedAt ?? attr.updatedAt,
      cadence: 'event',
    },
    behavior: {
      tags: sortTags(behaviorTags),
      updatedAt: behaviorUpdatedAt,
      cadence: 'daily',
      refreshHours: TAG_POLICY.behaviorRefreshHours,
    },
  };
}

// 行为标签是否到期：按天更新，默认 24 小时；从未更新过也算到期。
export function behaviorRefreshDue(profile, now, policy = TAG_POLICY) {
  const updated = toMs(profile?.behavior?.updatedAt);
  const nowMs = toMs(now);
  if (updated === null || nowMs === null) return { due: true, reason: 'never_updated' };
  const ageHours = Math.max(0, (nowMs - updated) / 3600000);
  return { due: ageHours >= policy.behaviorRefreshHours, ageHours, dueAtHours: policy.behaviorRefreshHours };
}

// 属性事件：只动 attributes，behavior 的 tags 与更新时间原样保留。
export function applyAttributeEvent(profile, event = {}) {
  if (!profile) throw new TypeError('profile required');
  const attr = computeAttributeTags(event);
  const byName = new Map((profile.attributes?.tags ?? []).map((t) => [t.name ?? t.tag, t]));
  for (const t of attr.tags) byName.set(t.name, t);
  return {
    ...profile,
    attributes: {
      tags: sortTags([...byName.values()]),
      updatedAt: attr.updatedAt ?? profile.attributes?.updatedAt ?? null,
      cadence: 'event',
    },
    behavior: { ...profile.behavior },
  };
}

// 按天重算行为标签：整块替换 behavior 的 tags，attributes 不动。
export function applyBehaviorUpdate(profile, tags = [], at = null) {
  if (!profile) throw new TypeError('profile required');
  return {
    ...profile,
    behavior: {
      ...profile.behavior,
      tags: sortTags(tags),
      updatedAt: at ?? profile.behavior?.updatedAt ?? null,
      cadence: 'daily',
      refreshHours: TAG_POLICY.behaviorRefreshHours,
    },
  };
}

// ===== 对外用途分级 =====
//
// 分级依据只有一条：标签是否影响用户权益。影响权益的标签（健康、孕期、儿童、
// 收入、年龄、价格敏感等）标为 restricted：推荐可以用，定价不可以。
// 普通兴趣偏好标为 standard，两类用途都允许。判断按标签的 kind / 显式标记，不靠名字猜。

export const RIGHTS_AFFECTING_KINDS = Object.freeze([
  'health', 'pregnancy', 'children', 'income', 'financial_distress', 'age', 'vulnerability', 'price_sensitivity', 'precise_location',
]);

export function tagAffectsUserRights(tag) {
  if (!tag) return false;
  if (tag.affectsUserRights === true) return true;
  if (tag.affectsUserRights === false) return false;
  return RIGHTS_AFFECTING_KINDS.includes(tag.kind);
}

export function gradeTag(tag) {
  const affects = tagAffectsUserRights(tag);
  return {
    name: tag?.name ?? tag?.tag ?? null,
    tier: affects ? 'restricted' : 'standard',
    affectsUserRights: affects,
    basis: 'affects_user_rights',
  };
}

// 推荐用途对两类标签都开放；定价用途只对不影响权益的标签开放。
export function purposeAllowed(tag, purpose) {
  const g = gradeTag(tag);
  if (purpose === 'recommendation') return { allowed: true, ...g, purpose };
  if (purpose === 'pricing') {
    return g.affectsUserRights
      ? { allowed: false, reason: 'affects_user_rights', ...g, purpose }
      : { allowed: true, ...g, purpose };
  }
  return { allowed: false, reason: 'unknown_purpose', ...g, purpose };
}

// 按用途导出：被拒的标签进 denied 并给出理由，不静默丢弃。
export function exportTagsForPurpose(tags = [], purpose) {
  const allowed = [];
  const denied = [];
  for (const t of sortTags(tags)) {
    const r = purposeAllowed(t, purpose);
    if (r.allowed) allowed.push(t);
    else denied.push({ name: r.name, reason: r.reason, tier: r.tier });
  }
  return { purpose, allowed, denied, ok: ['recommendation', 'pricing'].includes(purpose) };
}

// ===== 规则引擎 vs 模型预估 =====
//
// 两种打标方式各算一次准确率与可解释性，加权求和后排序；同分依次按准确率、
// 可解释性、名字定序，保证同一份输入两次排序结果一致。

export function scoreApproach({ name, accuracy, interpretability } = {}) {
  if (!name || !(accuracy >= 0 && accuracy <= 1) || !(interpretability >= 0 && interpretability <= 1)) {
    throw new TypeError('approach needs name and 0..1 accuracy/interpretability');
  }
  return { name, accuracy, interpretability };
}

export function rankApproaches(approaches = [], { accuracyWeight = 1, interpretabilityWeight = 1 } = {}) {
  const aw = Number.isFinite(accuracyWeight) && accuracyWeight >= 0 ? accuracyWeight : 1;
  const iw = Number.isFinite(interpretabilityWeight) && interpretabilityWeight >= 0 ? interpretabilityWeight : 1;
  return approaches
    .filter((a) => a && a.name && a.accuracy >= 0 && a.accuracy <= 1 && a.interpretability >= 0 && a.interpretability <= 1)
    .map((a) => ({ ...a, score: a.accuracy * aw + a.interpretability * iw }))
    .sort((a, b) => b.score - a.score || b.accuracy - a.accuracy || b.interpretability - a.interpretability || cmpStr(a.name, b.name));
}

export function chooseApproach(approaches, weights) {
  const ranked = rankApproaches(approaches, weights);
  return ranked.length ? ranked[0] : null;
}
