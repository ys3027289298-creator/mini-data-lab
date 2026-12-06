
// 保留与删除治理：按类配置、级联取最长、生效范围显式、软删延迟清理、
// 干跑审批、执行监控、策略审批、备份保留与恢复演练、两种存法对照。

const DAY = 86400000;

// 保留策略：按天数、按层级、级联删除、干跑（旧接口，保留）
export function plan(records, policy, now) {
  const days = policy.days ?? 90;
  const cutoff = now - days * 86400000;
  const keep = [];
  const drop = [];
  for (const r of records) {
    // 被法规要求留存的不能按天删，优先级高于普通策略
    if ((policy.holdUntil ?? []).some((h) => h.id === r.id && h.until > now)) { keep.push(r); continue; }
    (r.at >= cutoff ? keep : drop).push(r);
  }
  return { keep, drop, cutoff };
}

// 层级：近期的保留全量，远期的只留汇总，不能一刀切删掉
export function tiered(ageDays, tiers) {
  const hit = [...tiers].sort((a, b) => a.upToDays - b.upToDays).find((t) => ageDays <= t.upToDays);
  return hit ?? { name: "drop", keepFields: [] };
}

// 级联：主记录被删时，关联的子记录也要清，否则留下孤儿
export function cascade(rootId, edges) {
  const out = new Set([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of edges) {
      if (out.has(e.parent) && !out.has(e.child)) { out.add(e.child); changed = true; }
    }
  }
  return [...out];
}

// 干跑：先算出会删多少，再决定要不要真的执行
export function dryRun(result) {
  return { wouldDelete: result.drop.length, wouldKeep: result.keep.length, safe: result.drop.length === 0 };
}

// ---- 策略表 ----
// 每类数据一行，期限由该类数据的法定或业务要求定出。不接受通配类型：
// 一条「* 保留 90 天」正是这次事故的写法——它让所有表共用一个期限。
// effectiveAt 与 scope 必须显式声明：前者是何时生效，后者是只影响新数据还是也覆盖已有数据。
// 缺任何一项都拒绝，不替使用者选默认。
export function decodePolicy(p) {
  if (!p || typeof p !== 'object') return { ok: false, reason: 'not_a_policy' };
  const { dataType, days, effectiveAt, scope, channel } = p;
  if (!dataType || dataType === '*') return { ok: false, reason: 'wildcard_or_missing_type' };
  if (!(typeof days === 'number' && days > 0)) return { ok: false, reason: 'bad_days' };
  if (!Number.isFinite(effectiveAt)) return { ok: false, reason: 'missing_effective_at' };
  if (scope !== 'new' && scope !== 'all') return { ok: false, reason: 'missing_scope' };
  if (channel !== 'primary' && channel !== 'backup') return { ok: false, reason: 'missing_channel' };
  return { ok: true, policy: { dataType, days, effectiveAt, scope, channel } };
}

// 当前生效的策略：同类里取 effectiveAt 最晚且不晚于 now 的一条。
// 没有就是没有，不回退到统一天数。
export function resolvePolicy(policies, dataType, now, channel = 'primary') {
  const rows = policies.filter((p) => p.dataType === dataType && p.channel === channel);
  if (!rows.length) return { ok: false, reason: 'no_policy', dataType, channel };
  const decoded = rows.map(decodePolicy);
  const bad = decoded.find((d) => !d.ok);
  if (bad) return { ok: false, reason: 'invalid_policy', detail: bad.reason, dataType, channel };
  const live = decoded.map((d) => d.policy).filter((p) => p.effectiveAt <= now);
  if (!live.length) return { ok: false, reason: 'not_effective_yet', dataType, channel };
  live.sort((a, b) => b.effectiveAt - a.effectiveAt);
  return { ok: true, policy: live[0] };
}

// 某条记录该用哪条策略。
// scope=all：在生效时刻对所有已有数据同时生效；scope=new：只对之后产生的数据生效，
// 之前的数据继续按「产生时」的策略删。显式声明了就不会出现「以为改了、其实没改」。
export function policyForRecord(policies, record, now) {
  const type = record.type;
  const valid = policies
    .filter((p) => p.dataType === type && p.channel === 'primary')
    .map(decodePolicy)
    .filter((d) => d.ok)
    .map((d) => d.policy);
  // 生效时刻晚于数据产生时刻的 new 策略不看这条已有数据；
  // all 策略只要已经生效，就追溯覆盖已有数据。两类里取生效最晚的一条。
  const applicable = valid.filter((p) => (
    p.scope === 'all' ? p.effectiveAt <= now : p.effectiveAt <= record.at && p.effectiveAt <= now
  ));
  if (!applicable.length) return { ok: false, reason: 'no_policy', dataType: type, recordId: record.id };
  applicable.sort((a, b) => b.effectiveAt - a.effectiveAt);
  return { ok: true, policy: applicable[0], via: applicable[0].scope };
}

// 到期时刻。scope=all 从生效时刻起算，已有数据也获得完整的新期限；
// scope=new 从数据产生时刻起算。两种都返回明确的 deadline，不做隐式差一天。
export function retentionDeadline(policy, recordAt) {
  const start = policy.scope === 'all' ? Math.max(recordAt, policy.effectiveAt) : recordAt;
  return start + policy.days * DAY;
}

// ---- 级联 ----
// 级联删除不能只看主表：主记录到期时，若附件按另一条更长的期限保留，
// 先删主表会让附件失去归属、再删附件又违反其期限。取闭包里最长的期限，
// 整组一起等到那一刻。缺任何一类的策略就报错，绝不按主表的天数兜底。
// 求的是无向连通组：从子记录出发也必须把父记录算进来，否则换一个起点结论就变。
export function cascadeHorizon(rootId, edges, records, policies, now) {
  const byId = new Map(records.map((r) => [r.id, r]));
  if (!byId.has(rootId)) return { ok: false, reason: 'root_not_found', rootId };
  const closure = groupOf(rootId, edges);
  let maxDeadline = -Infinity;
  let limiting = null;
  const detail = [];
  for (const id of closure) {
    const rec = byId.get(id);
    if (!rec) return { ok: false, reason: 'dangling_edge', recordId: id };
    const res = policyForRecord(policies, rec, now);
    if (!res.ok) return { ok: false, reason: 'missing_policy', dataType: rec.type, recordId: id };
    const deadline = retentionDeadline(res.policy, rec.at);
    detail.push({ id, type: rec.type, days: res.policy.days, deadline, via: res.via });
    if (deadline > maxDeadline) { maxDeadline = deadline; limiting = id; }
  }
  return {
    ok: true,
    rootId,
    nodes: closure,
    maxDeadline,
    limitingRecord: limiting,
    deletable: now >= maxDeadline,
    detail,
  };
}

// 无向连通组：一条关联边在保留意义上是对称的，父子任意一端到期都要整组一起等。
function groupOf(id, edges) {
  const out = new Set([id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of edges) {
      if ((out.has(e.parent) && !out.has(e.child)) || (out.has(e.child) && !out.has(e.parent))) {
        out.add(e.parent);
        out.add(e.child);
        changed = true;
      }
    }
  }
  return [...out];
}

// 连通分量：把记录按无向关联边分成互不相干的组，每组只算一次。
function components(records, edges) {
  const byId = new Map(records.map((r) => [r.id, r]));
  const seen = new Set();
  const groups = [];
  for (const r of records) {
    if (seen.has(r.id)) continue;
    const members = groupOf(r.id, edges).filter((id) => byId.has(id));
    for (const id of members) seen.add(id);
    groups.push(members.map((id) => byId.get(id)));
  }
  return groups;
}

// ---- 逻辑删除 + 延迟清理 ----
// 物理删除删了就拿不回来；改成先标记，延迟窗口内数据仍在，只是应用层看不到。
// 窗口由最长的申诉期定出。
export function appealWindowDays(periods) {
  const days = periods.filter((p) => typeof p === 'number' && p > 0);
  if (!days.length) return { ok: false, reason: 'no_appeal_period' };
  return { ok: true, days: Math.max(...days) };
}

export function softDelete(records, ids, now) {
  const set = new Set(ids);
  return records.map((r) => (set.has(r.id) ? { ...r, deletedAt: now } : r));
}

// 权限：延迟期内只有法务能看；应用层看不到。到了物理清理的时刻才真正消失。
export function canView(record, { legal = false } = {}) {
  if (record.deletedAt === undefined) return true;
  return legal === true;
}

// 可物理清理的记录：标记满一个完整申诉窗口之后。
export function purgeEligible(records, { now, appealDays }) {
  if (!(appealDays > 0)) return { ok: false, reason: 'bad_appeal_window' };
  const out = records.filter((r) => r.deletedAt !== undefined && now - r.deletedAt >= appealDays * DAY);
  return { ok: true, ids: out.map((r) => r.id) };
}

// ---- 干跑与确认 ----
function fingerprint(obj) {
  const s = JSON.stringify(obj);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

// 只算不删：输出会删多少条、影响哪些表。没有审批就不执行。
// 传了 edges 就按整组算：整组等最长的那条到期，组里任何一条没到期，整组都不进待删集。
// 分组先求全图的连通分量再逐组算，不能沿记录顺序边走边算——
// 否则子记录排在父记录前面时，子记录会被当成独立一组提前删掉。
export function previewDeletion(records, policies, now, { edges = [] } = {}) {
  const byTable = {};
  const ids = [];
  const record = (r) => {
    byTable[r.type] = (byTable[r.type] ?? 0) + 1;
    ids.push(r.id);
  };
  const byId = new Map(records.map((r) => [r.id, r]));
  if (!edges.length) {
    for (const r of records) {
      const res = policyForRecord(policies, r, now);
      if (!res.ok) return { ok: false, reason: 'missing_policy', dataType: r.type, recordId: r.id };
      if (now >= retentionDeadline(res.policy, r.at)) record(r);
    }
    return finishReport(byTable, ids, policies);
  }
  for (const members of components(records, edges)) {
    // 组内任取一个 id 作根，cascadeHorizon 求的是无向闭包，结果与选谁无关
    const h = cascadeHorizon(members[0].id, edges, records, policies, now);
    if (!h.ok) return h;
    if (now >= h.maxDeadline) for (const id of h.nodes) record(byId.get(id));
  }
  return finishReport(byTable, ids, policies);
}

function finishReport(byTable, ids, policies) {
  const report = { ok: true, wouldDelete: ids.length, byTable, ids, tables: Object.keys(byTable), policies };
  report.fingerprint = fingerprint({ byTable, ids });
  report.requiresApproval = true;
  return report;
}

// 范围：一次清理只处理一个范围。父记录与附件同组时，
// 若只按父表到期就删，附件会被一起带走；调用方必须显式传入要处理的记录集，
// 这里不做「顺手多删」。超出范围的记录原样返回。
// 传 edges 时按整组判断：组内任一记录到期，整组进入待删集，不会留下孤儿。
export function previewSubset(records, inScope, policies, now, { edges = [] } = {}) {
  const allowed = new Set(inScope.map((r) => r.id));
  const target = records.filter((r) => allowed.has(r.id));
  const outside = records.filter((r) => !allowed.has(r.id));
  const report = previewDeletion(target, policies, now, { edges });
  if (!report.ok) return report;
  return { ...report, outsideScope: outside.map((r) => r.id) };
}

// 确认的人由数据归属方指定。审批绑定到这份报告的具体内容，
// 报告重算后内容变了（指纹变了），旧审批就失效。
export function confirmPreview(report, { approvedBy, designatedBy } = {}) {
  if (!report?.ok) return { ok: false, reason: 'bad_report' };
  if (!approvedBy) return { ok: false, reason: 'no_approver' };
  if (!designatedBy) return { ok: false, reason: 'no_designated_owner' };
  if (approvedBy !== designatedBy) return { ok: false, reason: 'not_designated' };
  return { ok: true, approvedBy, fingerprint: report.fingerprint };
}

// 真删：报告、审批、内容指纹三者都对上才执行，否则一条都不删。
// 执行前用报告里保存的同一份策略重算一遍，防止「审批时算 10 条、执行时删 30 条」。
// 重算必须用同一组 edges：用不同的级联口径重算会得到不同结论，直接判为过期报告。
export function executePreview(report, approval, records, now, policies = report?.policies, { edges = [] } = {}) {
  if (!report?.ok || !approval?.ok) return { ok: false, reason: 'not_approved', ids: [] };
  if (approval.fingerprint !== report.fingerprint) return { ok: false, reason: 'stale_approval', ids: [] };
  const recheck = previewDeletion(records, policies ?? [], now, { edges });
  if (!recheck.ok || recheck.fingerprint !== report.fingerprint) {
    return { ok: false, reason: 'report_changed', ids: [] };
  }
  return { ok: true, ids: [...report.ids] };
}

// ---- 监控 ----
// 每次执行记一条：删了多少、失败多少。按天汇总。
export function runMetric({ deleted = 0, failed = 0, day = 0, ms = 0 } = {}) {
  if (deleted < 0 || failed < 0) return { ok: false, reason: 'bad_counts' };
  return { ok: true, day, deleted, failed, ms };
}

export function dailyMetrics(runs) {
  const byDay = new Map();
  for (const r of runs) {
    const m = runMetric(r);
    if (!m.ok) continue;
    const cur = byDay.get(m.day) ?? { day: m.day, runs: 0, deleted: 0, failed: 0, ms: 0 };
    cur.runs++;
    cur.deleted += m.deleted;
    cur.failed += m.failed;
    cur.ms += m.ms;
    byDay.set(m.day, cur);
  }
  return [...byDay.values()].sort((a, b) => a.day - b.day);
}

// 阈值由「一次清理能容忍的偏差」定：期望删 expected 条时，允许偏差比例 tolerance。
// tolerance=0 就是不接受任何失败，阈值 0，失败 > 0 即告警。
export function alertThreshold(expected, { tolerance = 0 } = {}) {
  if (!(expected > 0)) return { ok: false, reason: 'bad_expected' };
  if (!(tolerance >= 0 && tolerance <= 1)) return { ok: false, reason: 'bad_tolerance' };
  return { ok: true, threshold: Math.floor(expected * tolerance) };
}

export function checkAlert(dayMetric, { expected, tolerance = 0 } = {}) {
  const t = alertThreshold(expected, { tolerance });
  if (!t.ok) return t;
  return {
    ok: true,
    alert: dayMetric.failed > t.threshold,
    failed: dayMetric.failed,
    threshold: t.threshold,
    deleted: dayMetric.deleted,
  };
}

// ---- 策略审批 ----
// 改策略要法务和数据归属方两方批准；审批记录本身是证据，长期保留。
export function proposePolicy(policy, { proposedBy, reason } = {}) {
  const d = decodePolicy(policy);
  if (!d.ok) return { ok: false, reason: d.reason };
  if (!proposedBy || !reason) return { ok: false, reason: 'proposer_and_reason_required' };
  return {
    ok: true,
    proposal: { policy: d.policy, proposedBy, reason, approvals: [], applied: false },
  };
}

export function approvePolicy(proposal, { role, by, owners = {} } = {}) {
  if (!proposal?.ok) return { ok: false, reason: 'bad_proposal' };
  if (role !== 'legal' && role !== 'owner') return { ok: false, reason: 'bad_role' };
  if (!by) return { ok: false, reason: 'no_approver' };
  if (role === 'owner') {
    const designated = owners[proposal.proposal.policy.dataType];
    if (!designated) return { ok: false, reason: 'no_data_owner' };
    if (by !== designated) return { ok: false, reason: 'not_data_owner' };
  }
  if (proposal.proposal.approvals.some((a) => a.role === role)) {
    return { ok: false, reason: 'duplicate_role' };
  }
  const approvals = [...proposal.proposal.approvals, { role, by }];
  return { ok: true, proposal: { ...proposal.proposal, approvals } };
}

// 两方都签了才能落表；审计记录不设保留期（它本身也是证据）。
export function applyPolicy(proposal, now) {
  if (!proposal?.ok) return { ok: false, reason: 'bad_proposal' };
  const roles = new Set(proposal.proposal.approvals.map((a) => a.role));
  if (!roles.has('legal')) return { ok: false, reason: 'legal_approval_missing' };
  if (!roles.has('owner')) return { ok: false, reason: 'owner_approval_missing' };
  return {
    ok: true,
    policy: proposal.proposal.policy,
    audit: {
      dataType: proposal.proposal.policy.dataType,
      days: proposal.proposal.policy.days,
      effectiveAt: proposal.proposal.policy.effectiveAt,
      scope: proposal.proposal.policy.scope,
      proposedBy: proposal.proposal.proposedBy,
      reason: proposal.proposal.reason,
      approvals: proposal.proposal.approvals,
      appliedAt: now,
      retention: 'permanent',
    },
  };
}

// ---- 备份 ----
// 备份的保留期和主库不同，但必须写在同一张策略表里（channel=backup），
// 否则删掉的数据还在备份里却没人知道。备份期短于主库期时，删掉的数据无法从备份恢复。
// 备份策略按该通道自己的生效规则挑，不借用主库那条。
export function backupCoverage(policies, dataType, now) {
  const primaryRows = policies
    .filter((p) => p.dataType === dataType && p.channel === 'primary')
    .map(decodePolicy)
    .filter((d) => d.ok && d.policy.effectiveAt <= now)
    .map((d) => d.policy)
    .sort((a, b) => b.effectiveAt - a.effectiveAt);
  const backupRows = policies
    .filter((p) => p.dataType === dataType && p.channel === 'backup')
    .map(decodePolicy)
    .filter((d) => d.ok && d.policy.effectiveAt <= now)
    .map((d) => d.policy)
    .sort((a, b) => b.effectiveAt - a.effectiveAt);
  if (!primaryRows.length) return { ok: false, reason: 'no_primary_policy', dataType };
  if (!backupRows.length) return { ok: false, reason: 'no_backup_policy', dataType };
  const gapDays = backupRows[0].days - primaryRows[0].days;
  return {
    ok: true,
    dataType,
    primaryDays: primaryRows[0].days,
    backupDays: backupRows[0].days,
    coversDeleted: gapDays >= 0,
    gapDays,
  };
}

// 恢复演练必须覆盖「被删数据」场景：从备份恢复后，被物理删掉的记录应当在还原集里。
export function restoreDrill({ deletedIds = [], restoredIds = [] } = {}) {
  const restored = new Set(restoredIds);
  const covered = deletedIds.filter((id) => restored.has(id));
  const missing = deletedIds.filter((id) => !restored.has(id));
  return {
    ok: missing.length === 0,
    deleted: deletedIds.length,
    covered: covered.length,
    missing,
    coverage: deletedIds.length ? covered.length / deletedIds.length : 1,
  };
}

// ---- 两种存法对照 ----
// 逻辑删除+延迟清理：恢复快（数据还在原表），但延迟窗口内占主库空间。
// 归档到冷存储：便宜，但恢复要拉冷存储。两条路按恢复速度与年存储成本各算一次。
export function strategyMetrics({ name, recoveryHours, annualCost, bytes } = {}) {
  if (!name) return { ok: false, reason: 'no_name' };
  if (!(recoveryHours >= 0)) return { ok: false, reason: 'bad_recovery' };
  if (!(annualCost >= 0)) return { ok: false, reason: 'bad_cost' };
  return { ok: true, name, recoveryHours, annualCost, bytes: bytes ?? null };
}

// 先按恢复速度的硬要求筛，再在可行解里取年存储成本最低的一条。
// 两个指标都不给权重就不打分——拍一个权重等于把选择藏起来。
export function compareStrategies(candidates, { maxRecoveryHours } = {}) {
  if (!(maxRecoveryHours >= 0)) return { ok: false, reason: 'recovery_requirement_required' };
  const rows = candidates.map(strategyMetrics);
  if (rows.some((r) => !r.ok)) return { ok: false, reason: 'bad_candidate' };
  const list = rows.map((r) => ({ ...r, feasible: r.recoveryHours <= maxRecoveryHours }));
  const feasible = list.filter((r) => r.feasible);
  if (!feasible.length) return { ok: false, reason: 'no_feasible_strategy', candidates: list };
  feasible.sort((a, b) => a.annualCost - b.annualCost || a.recoveryHours - b.recoveryHours);
  return {
    ok: true,
    chosen: feasible[0].name,
    maxRecoveryHours,
    candidates: list,
    rejectedByRecovery: list.filter((r) => !r.feasible).map((r) => r.name),
  };
}
