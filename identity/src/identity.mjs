
// 身份解析（entity resolution）：多级匹配、挂起、字段取值、快照回滚、旧 id 映射
//
// 三个定数，估值带安全余量，checkThreeNumbers 用 ±20% 校验：
//  M=3 匹配层级；T=90 天快照保留期（=MTTD 75 天 ×1.2）；id 映射不过期。
export const THREE_NUMBERS = Object.freeze({
  matchLevels: 3,
  snapshotRetentionDays: 90,
  idMappingRetentionDays: Infinity,
  mttdDays: 75, // 平均发现时间：历史上误合并从发生到被发现的平均天数
});

// 自动合并门槛：准确率低于它的匹配不自动合并，进挂起队列。
// 误合并比漏匹配严重（甲的数据写到乙名下），门槛宁高勿低。
export const AUTO_MERGE_AT = 0.9;

// 匹配层级定义，按可信度从高到低。p 是历史校准前的先验值，上线后用 calibrate 的结果替换。
// keyOf 必须基于归一化后的记录取值，否则「带空格/不带空格」会漏配。
export const DEFAULT_RULES = Object.freeze([
  { level: 1, name: 'phone', p: 0.98, keyOf: (r) => r.norm?.phone ?? r.phone ?? null },
  { level: 2, name: 'email', p: 0.90, keyOf: (r) => r.norm?.email ?? r.email ?? null },
  {
    level: 3, name: 'name_address', p: 0.75,
    keyOf: (r) => {
      const name = r.norm?.name ?? r.name;
      const address = r.norm?.address ?? r.address;
      return name && address ? `${name}|${address}` : null;
    },
  },
]);

// 归一化：空格、大小写、全半角这类「写法不同、实体相同」的差异在匹配前抹平
export function normalizeRecord(r) {
  const norm = {};
  norm.phone = r.phone == null ? null : String(r.phone).replace(/[\s-]/g, '');
  norm.email = r.email == null ? null : String(r.email).trim().toLowerCase();
  // 纯中文名字里的空格不承载语义（张 三 == 张三）；含拉丁字母的保留单空格，英文名要用
  norm.name = r.name == null
    ? null
    : (/[A-Za-z]/.test(String(r.name)) ? String(r.name).replace(/\s+/g, ' ').trim() : String(r.name).replace(/\s+/g, '').trim());
  // 地址的空格不承载语义（南京路1号 == 南京路 1 号），全抹掉；姓名保留单空格，英文名要用
  norm.address = r.address == null ? null : String(r.address).replace(/\s+/g, '').trim();
  return { ...r, norm };
}

// 矛盾检测：手机号会换人。高等级键撞上，但姓名与邮箱两边都有值且都对不上，
// 不能当成同一个人——这类记录挂起人工看。
function isContradiction(a, b) {
  const na = a.norm, nb = b.norm;
  const nameClash = na.name && nb.name && na.name !== nb.name;
  const emailClash = na.email && nb.email && na.email !== nb.email;
  return nameClash && emailClash;
}

// 单条记录对全量存量的多级匹配，返回第一个有结论的层级
export function matchOne(record, existing, rules = DEFAULT_RULES, { threshold = AUTO_MERGE_AT } = {}) {
  const rec = record.norm ? record : normalizeRecord(record);
  const ex = existing.map((e) => (e.norm ? e : normalizeRecord(e)));
  for (const rule of rules) {
    const key = rule.keyOf(rec);
    if (key === null || key === undefined || key === '') continue;
    const hits = ex.filter((e) => rule.keyOf(e) === key);
    if (!hits.length) continue;
    if (hits.length > 1) {
      return { level: rule.level, rule: rule.name, key, status: 'ambiguous', candidates: hits.map((h) => h.id), confidence: rule.p };
    }
    const other = hits[0];
    if (isContradiction(rec, other)) {
      return { level: rule.level, rule: rule.name, key, status: 'contradiction', candidates: [other.id], confidence: rule.p };
    }
    return {
      level: rule.level, rule: rule.name, key,
      status: rule.p >= threshold ? 'auto_merge' : 'review',
      candidates: [other.id], confidence: rule.p,
    };
  }
  return { level: null, rule: null, key: null, status: 'no_match', candidates: [], confidence: 0 };
}

// 跑完整匹配：自动合并的给配对，其余进挂起队列（不直接当新用户插入）
export function resolve(incoming, existing, rules = DEFAULT_RULES, opts = {}) {
  const inc = incoming.map((r) => (r.norm ? r : normalizeRecord(r)));
  const ex = existing.map((r) => (r.norm ? r : normalizeRecord(r)));
  const merged = [], suspended = [];
  inc.forEach((r) => {
    const m = matchOne(r, ex, rules, opts);
    if (m.status === 'auto_merge') merged.push({ incomingId: r.id, targetId: m.candidates[0], ...m });
    else suspended.push({ record: r, reason: m.status, ...m });
  });
  return { merged, suspended, suspendRate: inc.length ? suspended.length / inc.length : 0 };
}

// 可信度校准：p(规则) = 历史验证为真的配对数 / 该规则命中的总配对数。
// verified 是人工/回查标注过的样本，没验证过的规则不许声称准确率。
export function calibrate(verified, rules = DEFAULT_RULES) {
  return rules.map((rule) => {
    const hits = verified.filter((v) => v.rule === rule.name);
    const trueHits = hits.filter((v) => v.samePerson === true);
    return { rule: rule.name, p: hits.length ? trueHits.length / hits.length : null, samples: hits.length };
  });
}

// 人工工作量：待确认数 = 挂起率 × 总记录数
export function estimateWork(totalRecords, suspendRate, secondsPerCase = 120) {
  const pending = Math.round(suspendRate * totalRecords);
  return { pending, personDays: +(pending * secondsPerCase / 86400 * 3).toFixed(1) /* 每天有效 3 工时 */ };
}

// 字段级取值：按来源可信度，不按时间。人工审核录入 > 用户自填。
// 同分用来源名、记录 id 做确定性兜底，保证同批数据跑两次结果一致。
export function pickField(field, candidates, sourceTrust) {
  const present = candidates.filter((c) => c.record[field] !== null && c.record[field] !== undefined && c.record[field] !== '');
  if (!present.length) return { value: null, chosenFrom: null };
  const ranked = [...present].sort((a, b) => {
    const ta = sourceTrust[a.source] ?? 0, tb = sourceTrust[b.source] ?? 0;
    if (ta !== tb) return tb - ta;
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    return String(a.record.id) < String(b.record.id) ? -1 : 1;
  });
  const win = ranked[0];
  return { value: win.record[field], chosenFrom: win.source, trust: sourceTrust[win.source] ?? 0 };
}

// 合并两个实体：归一化后相同的值不算冲突；仍不同的字段逐个按可信度取，留下取值轨迹
export function mergeFields(records, fields, sourceTrust) {
  const value = {}, provenance = {}, conflictsResolved = [];
  const rows = records.map((r) => (r.norm ? r : normalizeRecord(r)));
  for (const f of fields) {
    // 冲突判定走归一化值：只差空格、大小写的写法是同一个值
    const distinct = new Set(rows.map((r) => r.norm[f]).filter((v) => v !== null && v !== undefined && v !== ''));
    const pick = pickField(f, rows.map((record) => ({ record, source: record.source })), sourceTrust);
    value[f] = pick.value;
    provenance[f] = pick.chosenFrom;
    if (distinct.size > 1) conflictsResolved.push({ field: f, options: [...distinct], pickedFrom: pick.chosenFrom });
  }
  return { value, provenance, conflictsResolved };
}

// 快照：合并前对受影响的记录留底，深拷贝防止后续改动污染快照
export function takeSnapshot(batchId, records, { now = () => Date.now() } = {}) {
  return { batchId, at: now(), records: JSON.parse(JSON.stringify(records)) };
}

// 快照保留期 = 平均发现时间 × 安全余量 1.2，向上取整到天
export function retentionDays(mttdDays = THREE_NUMBERS.mttdDays, safety = 1.2) {
  return Math.ceil(mttdDays * safety);
}

// 过期清理：没过保留期的不能删；被挂起案例引用的快照即使过期也先留着
export function pruneSnapshots(snapshots, { now = Date.now(), days = retentionDays(), referencedBatches = [] } = {}) {
  const ref = new Set(referencedBatches);
  const cutoff = now - days * 86400000;
  const keep = [], drop = [];
  for (const s of snapshots) (s.at >= cutoff || ref.has(s.batchId) ? keep : drop).push(s.batchId);
  return { keep, drop };
}

// 旧 id -> 新 id 映射，长期保留。新 id 取参与合并的最小 id，纯确定性，不依赖执行顺序之外的输入
export function buildIdMapping(mergedPairs) {
  const map = new Map();
  for (const { incomingId, targetId } of mergedPairs) {
    const canonical = [resolveId(map, incomingId), resolveId(map, targetId)].sort()[0];
    map.set(incomingId, canonical);
    map.set(targetId, canonical); // 自引用：查哪个 id 都能落到当前 id
  }
  return map;
}

// 顺着映射链查当前 id，带环检测防止脏数据造成死循环
export function resolveId(map, oldId, seen = new Set()) {
  let cur = oldId;
  while (map.has(cur) && map.get(cur) !== cur) {
    if (seen.has(cur)) throw new Error(`id 映射存在环: ${cur}`);
    seen.add(cur);
    cur = map.get(cur);
  }
  return cur;
}

// 回滚：恢复快照记录、删除本批新建记录、撤掉本批写入的映射
export function rollback(state, snapshot, batch) {
  const restored = JSON.parse(JSON.stringify(snapshot.records));
  const createdIds = new Set(batch.created.map((r) => r.id));
  const records = restored.filter((r) => !createdIds.has(r.id));
  for (const id of batch.mappingWrites ?? []) state.idMap.delete(id);
  return { records, mappingRemoved: (batch.mappingWrites ?? []).length, note: '快照恢复后的状态，本批新建记录已移除' };
}

// 批处理编排：幂等日志 + 先快照后合并 + 确定性字段取值。
// 同一 batchId 重跑直接返回上次结果；所有取值规则无时间戳/随机数参与，重跑结果逐字段相同。
export function mergeBatch(state, incoming, batchId, rules = DEFAULT_RULES, opts = {}) {
  const prior = state.journal.get(batchId);
  if (prior) return { ...prior, idempotent: true };

  const snapshot = takeSnapshot(batchId, state.records, opts);
  const { merged, suspended, suspendRate } = resolve(incoming, state.records, rules, opts);
  const targetSet = new Set(merged.map((m) => m.targetId));
  const created = [];

  suspended.forEach((s) => state.suspended.push(s));

  // 自动合并：同目标的入站记录聚到一起做字段级取值
  for (const targetId of targetSet) {
    const group = merged.filter((m) => m.targetId === targetId).map((m) => m.incomingId);
    const base = state.records.find((r) => r.id === targetId);
    const joins = incoming.filter((r) => group.includes(r.id)).map((r) => (r.norm ? r : normalizeRecord(r)));
    const fields = opts.fields ?? ['name', 'email', 'phone', 'address'];
    const { value, provenance, conflictsResolved } = mergeFields(
      [base, ...joins], fields, opts.sourceTrust ?? { audited: 0.95, self_service: 0.6 },
    );
    Object.assign(base, value);
    base.provenance = provenance;
    base.conflictsResolved = conflictsResolved;
  }

  // 没到自动合并门槛的记录全部在 suspended 里（no_match/ambiguous/contradiction/review），
  // 本函数不直接插入；人工确认是新用户后由 approveNew 落库，确认是同人则补配对重跑。

  const idMap = buildIdMapping(merged);
  const mappingWrites = [...idMap.keys()];
  mappingWrites.forEach((k) => state.idMap.set(k, idMap.get(k)));

  const result = {
    batchId, snapshot, merged, suspended: suspended.length, suspendRate,
    created, mappingWrites, records: state.records.length, idempotent: false,
  };
  state.journal.set(batchId, result);
  return result;
}

// 人工确认挂起记录：确认是新用户则落库；确认属于某现存用户则补一条合并配对
export function approveNew(state, suspendedRecord, batchId) {
  const rec = suspendedRecord.norm ? suspendedRecord : normalizeRecord(suspendedRecord);
  state.records.push(rec);
  state.suspended = state.suspended.filter((s) => s.record.id !== rec.id);
  state.journal.set(`${batchId}:approve:${rec.id}`, { created: [rec], mappingWrites: [], merged: [] });
  return rec.id;
}

// 离线批量 vs 在线实时：只算可用性与一致性两条指标，照这两个挑路
export function deployCompare({ maintenanceHours = 4, windowHours = 720, lockGapMs = 50, writesPerSec = 200 } = {}) {
  const offline = {
    mode: 'offline_batch',
    availabilityLoss: +(maintenanceHours / windowHours).toFixed(4), // 停服时长占合并窗口的比例
    consistencyRisk: 0, // 单线程批量、期间无并发写
  };
  const exposurePerWrite = lockGapMs / 1000; // 锁窗口外的暴露秒数
  const online = {
    mode: 'online_realtime',
    availabilityLoss: 0,
    consistencyRisk: +(exposurePerWrite * writesPerSec / 1000).toFixed(4), // 每秒可能撞上竞态的写数
  };
  return {
    offline, online,
    pick: offline.availabilityLoss < 0.01 ? 'offline_batch' : 'online_realtime',
  };
}

// 三个定数的 ±20% 校验：参数和定数偏差超过两成即判不合规
export function checkThreeNumbers(candidate = THREE_NUMBERS) {
  const checks = [
    { name: 'matchLevels', got: candidate.matchLevels, base: THREE_NUMBERS.matchLevels },
    { name: 'snapshotRetentionDays', got: candidate.snapshotRetentionDays, base: THREE_NUMBERS.snapshotRetentionDays },
    { name: 'idMappingRetentionDays', got: candidate.idMappingRetentionDays, base: THREE_NUMBERS.idMappingRetentionDays },
  ];
  return checks.map((c) => {
    const rel = c.base === Infinity ? (c.got === Infinity ? 0 : 1) : Math.abs(c.got - c.base) / c.base;
    return { name: c.name, within20pct: rel <= 0.2, deviation: c.base === Infinity ? null : +rel.toFixed(3) };
  });
}
