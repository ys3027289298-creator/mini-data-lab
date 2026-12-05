
// 数据字典：字段元数据、类型校验、变更记录、敏感标记
export function define(name, spec) {
  if (!name) return { ok: false, reason: 'no_name' };
  if (!spec.type) return { ok: false, reason: 'no_type' };
  return { ok: true, field: { name, type: spec.type, desc: spec.desc ?? '', sensitive: !!spec.sensitive, nullable: spec.nullable !== false } };
}

// 校验：按字典的类型检查值，可空字段允许 null
export function validate(field, value) {
  if (value === null || value === undefined) {
    return field.nullable ? { ok: true, nullValue: true } : { ok: false, reason: 'not_nullable' };
  }
  const t = field.type;
  const ok = t === 'string' ? typeof value === 'string'
    : t === 'number' ? typeof value === 'number' && Number.isFinite(value)
    : t === 'boolean' ? typeof value === 'boolean'
    : t === 'date' ? value instanceof Date || /^\d{4}-\d{2}-\d{2}/.test(String(value))
    : true;
  return ok ? { ok: true } : { ok: false, reason: 'type_mismatch', expect: t };
}

// 变更：字典的修改要留历史，否则下游不知道字段什么时候变的
export function diff(before, after) {
  const out = [];
  for (const k of ['type', 'nullable', 'sensitive', 'desc']) {
    if (JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k])) {
      out.push({ key: k, from: before?.[k], to: after?.[k] });
    }
  }
  return { changes: out, breaking: out.some((c) => c.key === 'type' || (c.key === 'nullable' && c.to === false)) };
}

// 敏感：标了敏感的字段在导出时要脱敏
export function sensitiveFields(fields) {
  return fields.filter((f) => f.sensitive).map((f) => f.name);
}
