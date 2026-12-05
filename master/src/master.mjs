
// 主数据：唯一编码、来源优先级、冲突合并、失效
export function encode(sys, id) {
  if (!sys || !id) return { ok: false, reason: 'missing' };
  return { ok: true, code: `${sys}:${id}` };
}

// 来源优先级：同一实体从多个系统来，按来源的可信度取，不是按时间
export function pick(candidates, priority = {}) {
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const pa = priority[a.source] ?? 0;
    const pb = priority[b.source] ?? 0;
    if (pa !== pb) return pb - pa;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  })[0];
}

// 合并：非空字段优先，空的不覆盖已有的
export function merge(base, incoming) {
  const out = { ...base };
  const filled = [];
  for (const [k, v] of Object.entries(incoming ?? {})) {
    if (v === null || v === undefined || v === '') continue;
    if (out[k] !== v) { out[k] = v; filled.push(k); }
  }
  return { value: out, filled };
}

// 失效：主数据失效之后，引用它的业务数据要能查出来
export function orphan(refs, validCodes) {
  const set = new Set(validCodes);
  return refs.filter((r) => !set.has(r.code)).map((r) => r.id);
}
