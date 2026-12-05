
// 归档：冷热分层、归档顺序、可查性、回收
export function shouldArchive(row, now, { hotDays = 90 } = {}) {
  const t = row.updatedAt ?? row.createdAt ?? 0;
  const age = now - t;
  return { archive: age > hotDays * 86400000, age };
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

// 可查性：归档之后原始查询会查不到，要有统一的查询入口把两边合起来
export function query(plan, { hotWanted, coldWanted }) {
  const out = [];
  if (hotWanted || plan.both) out.push('hot');
  if (coldWanted || plan.both) out.push('cold');
  return { sources: out, cost: out.length };
}

// 回收：归档存储也有成本，超过保留期的要能删掉
export function reclaimable(rows, now, { keepYears = 3 } = {}) {
  const limit = now - keepYears * 365 * 86400000;
  return rows.filter((r) => (r.archivedAt ?? 0) > 0 && (r.archivedAt ?? 0) < limit).map((r) => r.id);
}

// 体积：归档前要估压缩后的体积，按「压缩比」算
export function estimateSize(bytes, { ratio = 0.25 } = {}) {
  return { before: bytes, after: Math.round(bytes * ratio), saved: Math.round(bytes * (1 - ratio)) };
}
