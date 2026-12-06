
// 保留策略：按天数、按层级、级联删除、干跑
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
