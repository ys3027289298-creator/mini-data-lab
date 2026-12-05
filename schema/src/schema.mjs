
// schema 演进：兼容性判定、迁移生成、版本链
export function compatibility(oldFields, newFields) {
  const oldMap = new Map(oldFields.map((f) => [f.name, f]));
  const newMap = new Map(newFields.map((f) => [f.name, f]));
  const breaking = [];
  const compatible = [];
  // 破坏性的排在前面，读的人一眼看到该不该停
  for (const [name, o] of oldMap) {
    const n = newMap.get(name);
    if (!n) { breaking.push({ field: name, kind: 'dropped', breaking: true }); continue; }
    if (n.type !== o.type) breaking.push({ field: name, kind: 'type_changed', breaking: true });
    if (o.nullable === false && n.nullable !== false) compatible.push({ field: name, kind: 'nullable_relaxed', breaking: false });
  }
  for (const [name, n] of newMap) {
    if (oldMap.has(name)) continue;
    if (n.required) breaking.push({ field: name, kind: 'added_required', breaking: true });
    else compatible.push({ field: name, kind: 'added_optional', breaking: false });
  }
  const issues = [...breaking, ...compatible];
  return { issues, breaking: issues.some((i) => i.breaking) };
}

// 三段式迁移：加字段 -> 双写 -> 删旧字段，直接改是 breaking
export function planMigration(from, to) {
  const c = compatibility(from, to);
  if (!c.breaking) return { steps: ['apply'], safe: true };
  const steps = [];
  for (const i of c.issues) {
    if (i.kind === 'added_required') steps.push(`add ${i.field} nullable`, `backfill ${i.field}`, `make ${i.field} required`);
    if (i.kind === 'dropped') steps.push(`stop reading ${i.field}`, `drop ${i.field}`);
    if (i.kind === 'type_changed') steps.push(`add ${i.field}_v2`, `dual write`, `migrate readers`, `drop ${i.field}`);
  }
  return { steps, safe: false };
}

// 版本链：按顺序应用，跳版本要拒绝
export function applyChain(current, target, versions) {
  if (target < current) return { ok: false, reason: 'downgrade' };
  const need = versions.filter((v) => v > current && v <= target).sort((a, b) => a - b);
  return { ok: true, applied: need };
}
