
// 归档：按查询形态定粒度、按状态归档、查询代价、归档成本、预演
const DAY = 86400000;
const DONE = ['completed', 'closed'];

export function shouldArchive(row, now, { hotDays = 90 } = {}) {
  const t = row.updatedAt ?? row.createdAt ?? 0;
  const age = now - t;
  // 已经搬走的不能再被选中，否则同一批数据会被归档两次
  if ((row.archivedAt ?? 0) > 0) return { archive: false, age, reason: 'archived' };
  return { archive: age > hotDays * DAY, age };
}

// 顺序：先归档「不会再被改」的，有进行中状态的不能动
export function pick(rows, now, { hotDays = 90 } = {}) {
  const movable = [];
  const blocked = [];
  for (const r of rows) {
    const { archive } = shouldArchive(r, now, { hotDays });
    if (!archive) continue;
    if (r.active || r.hasOpenRefs) blocked.push({ id: r.id, reason: r.active ? 'active' : 'has_refs' });
    else movable.push(r);
  }
  return { movable: movable.map((r) => r.id), blocked };
}

// 按状态归档：已完成的搬走，未完成的留主表，查询先按状态分流，不需要跨表合并
export function shouldArchiveByStatus(row, { done = DONE } = {}) {
  if ((row.archivedAt ?? 0) > 0) return { archive: false, status: row.status, reason: 'archived' };
  return { archive: done.includes(row.status), status: row.status };
}

export function pickByStatus(rows, { done = DONE } = {}) {
  const movable = [];
  const blocked = [];
  for (const r of rows) {
    if (!shouldArchiveByStatus(r, { done }).archive) continue;
    if (r.active || r.hasOpenRefs) blocked.push({ id: r.id, reason: r.active ? 'active' : 'has_refs' });
    else movable.push(r.id);
  }
  return { movable, blocked };
}

// 归档标记：第二次跑同一批数据时不再产生新的搬迁
export function markArchived(rows, ids, now = 1) {
  const moved = new Set(ids);
  return rows.map((r) => (moved.has(r.id) && !(r.archivedAt > 0) ? { ...r, archivedAt: now } : r));
}

// 跑一次归档；同一批数据连跑两次，第二次搬不动任何行，查询侧看到的行数不变
export function archivePass(rows, now, { done = DONE } = {}) {
  const { movable, blocked } = pickByStatus(rows, { done });
  return { moved: movable, blocked, rows: markArchived(rows, movable, now) };
}

// 边界穿越比例：查询跨度超过热区就要跨表，跨度分布决定值不值得按时间归档
export function crossingShare(spans, hotDays) {
  if (!spans.length) return 0;
  return spans.filter((s) => s > hotDays).length / spans.length;
}

// 粒度：取最小的热区天数，让跨边界查询占比不超过目标；跨度都很大时粒度会退化成查询跨度本身
export function chooseCutoff(spans, { target = 0.2 } = {}) {
  if (!spans.length) return { cutoff: 0, crossing: 0, target };
  const uniq = [...new Set(spans)].sort((a, b) => a - b);
  const cutoff = uniq.find((c) => crossingShare(spans, c) <= target) ?? uniq[uniq.length - 1];
  return { cutoff, crossing: crossingShare(spans, cutoff), target };
}

// 划不划算：看查询跨度会不会跨边界，而不是只看主表有多大；
// 大部分查询只查近期才划算，经常跨边界时归档反而添乱
export function worthArchiving(spans, { hotDays = 90, maxCrossing = 0.2 } = {}) {
  const share = crossingShare(spans, hotDays);
  return { share, worth: share <= maxCrossing, reason: share <= maxCrossing ? 'mostly_recent' : 'crosses_boundary' };
}

// 单表扫描：无索引是行数；有索引是「索引高度 + 命中 + 回表」，命中太多时规划器仍会退回全扫
export function scanCost(rows, { indexed = false, matched = 0, covering = false, indexHeight = 3 } = {}) {
  if (!(rows > 0)) return 0;
  if (!indexed) return rows;
  const hit = Math.min(Math.max(0, matched), rows);
  const idx = indexHeight + hit + (covering ? 0 : hit);
  return Math.min(rows, idx);
}

// 合并开销：主表和归档表的结果都要过一遍再归并，按两边命中行数计
export function mergeCost(mainMatched, archiveMatched, { factor = 2 } = {}) {
  return factor * (Math.max(0, mainMatched) + Math.max(0, archiveMatched));
}

// 查询耗时 = 主表扫描 + 归档表扫描 + 合并开销
export function queryCost({
  kind = 'single',
  main = {},
  archive = {},
  spanDays = null,
  hotDays = 90,
  status = 'any',
  mergeFactor = 2,
} = {}) {
  const m = { rows: 0, matched: 0, indexed: false, covering: false, ...main };
  const a = { rows: 0, matched: 0, indexed: false, covering: false, ...archive };
  const scan = (t, matched = t.matched) => scanCost(t.rows, { ...t, matched });

  if (kind === 'single') {
    // 归档前的基线：所有行都在一张表里，没有第二张表和合并
    const cost = scanCost(m.rows, { ...m, matched: m.matched });
    return { kind, scans: { main: cost, archive: 0 }, merge: 0, total: cost };
  }
  if (kind === 'time') {
    const crosses = spanDays === null ? true : spanDays > hotDays;
    if (!crosses) {
      const cost = scan(m);
      return { kind, crosses, scans: { main: cost, archive: 0 }, merge: 0, total: cost };
    }
    const mainScan = scan(m);
    const archiveScanCost = scan(a);
    const merge = mergeCost(m.matched, a.matched, { factor: mergeFactor });
    return { kind, crosses, scans: { main: mainScan, archive: archiveScanCost }, merge, total: mainScan + archiveScanCost + merge };
  }
  // 状态：先按状态分流，只扫一边；即使两边都查也不需要合并
  const scans = { main: 0, archive: 0 };
  if (status !== 'done') scans.main = scan(m);
  if (status !== 'open') scans.archive = scan(a);
  return { kind: 'status', status, scans, merge: 0, total: scans.main + scans.archive };
}

// 索引建法：状态选择性低时普通索引几乎不省事，按状态变更时间分区只扫老分区
export function indexPlan({ rows, movable, indexHeight = 3, partitionRows = null, maintainPerRow = 0 } = {}) {
  if (!(rows > 0)) return { kind: 'none', cost: 0, selectivity: 0, ranked: [] };
  const sel = Math.min(1, Math.max(0, movable / rows));
  const statusIndex = scanCost(rows, { indexed: true, matched: movable, indexHeight }) + maintainPerRow * rows;
  const partition = partitionRows === null ? rows : Math.max(0, partitionRows);
  const ranked = [
    { kind: 'status_index', cost: statusIndex },
    { kind: 'state_time_partition', cost: partition },
  ].sort((a, b) => a.cost - b.cost || (a.kind < b.kind ? -1 : 1));
  return { kind: ranked[0].kind, cost: ranked[0].cost, selectivity: sel, ranked };
}

// 归档任务怎么扫：状态选择性低时索引帮不上忙，按状态变更时间分区才能只扫老分区
export function archiveScan({ rows, movable, indexed = false, prunedRows = null } = {}) {
  if (prunedRows !== null) return { plan: 'partition_prune', cost: Math.max(0, prunedRows) };
  const idx = scanCost(rows, { indexed, matched: movable });
  return idx < rows ? { plan: 'status_index', cost: idx } : { plan: 'seq_scan', cost: rows };
}

// 归档成本 = 扫描全表 + 搬迁 + 建索引；按状态扫描的代价会随选择性下降逼近全表
export function archiveCost({ rows, movable, perRow = 1, rebuildIndexes = 0, indexRows = 0, scan = null } = {}) {
  const s = scan ?? archiveScan({ rows, movable });
  const move = Math.max(0, movable) * perRow;
  const rebuild = rebuildIndexes * Math.max(0, indexRows) * perRow;
  return { scan: s.plan, scanCost: s.cost, move, rebuild, total: s.cost + move + rebuild };
}

// 回迁：搬回去还要在新表上重建索引，成本通常高于当初归档
export function rollbackCost({ moved, rows = 0, indexes = 1, perRow = 1 } = {}) {
  const move = Math.max(0, moved) * perRow;
  const restored = Math.max(0, moved) + Math.max(0, rows);
  const rebuild = indexes * restored * perRow;
  return { move, rebuild, total: move + rebuild };
}

// 预演：同一批数据在归档前后各跑一次，比较耗时变化；变化在容差内才算没有退化
export function rehearse({ before, after }, { tolerance = 0.2 } = {}) {
  const base = Math.max(Math.abs(before), 1e-9);
  const ratio = (after - before) / base;
  return {
    before,
    after,
    ratio,
    improved: ratio < -tolerance,
    regressed: ratio > tolerance,
    within: Math.abs(ratio) <= tolerance,
  };
}

// 两种做法各算一次查询耗时和归档成本再排序；查询是常态成本，优先比，归档成本用于打平
export function compareStrategies(time, status) {
  const list = [time, status].map((s) => ({ ...s }));
  list.sort((x, y) => x.queryCost - y.queryCost || x.archiveCost - y.archiveCost);
  return { chosen: list[0].name, ranked: list };
}

// 可查性：归档之后原始查询会查不到，要有统一的查询入口把两边合起来
export function query(plan, { hotWanted, coldWanted }) {
  const out = [];
  if (hotWanted || plan.both) out.push('hot');
  if (coldWanted || plan.both) out.push('cold');
  return { sources: out, cost: out.length };
}

// 回收：归档存储也有成本，超过保留期的要能删掉
export function reclaimable(rows, now, { keepYears = 3 } = {}) {
  const limit = now - keepYears * 365 * DAY;
  return rows.filter((r) => (r.archivedAt ?? 0) > 0 && (r.archivedAt ?? 0) < limit).map((r) => r.id);
}

// 体积：归档前要估压缩后的体积，按「压缩比」算
export function estimateSize(bytes, { ratio = 0.25 } = {}) {
  return { before: bytes, after: Math.round(bytes * ratio), saved: Math.round(bytes * (1 - ratio)) };
}
