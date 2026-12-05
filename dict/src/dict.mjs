// 数据字典：字段元数据、类型校验、变更记录、敏感标记、从实际结构生成
import { createHash } from 'node:crypto';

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

// ---- 从实际结构生成 ----
// 词典只该是表结构的一份投影：字段名、类型、可空、默认值。
// 手写的词典一定会和实际结构漂移，所以入口只接受实际结构，不读文档。

const STRUCTURAL_KEYS = ['name', 'type', 'nullable', 'default'];

// 规范序列化：对象键递归排序，数组保持调用方排好的顺序。
// 不写生成时间、不写随机 id，保证同一份结构两次生成字节相同。
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonical(value[k]);
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonical(value));
}

// 不用 localeCompare：不同机器的 locale 可能给出不同顺序，生成结果就不再可复现
function byName(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// 描述和敏感标记是治理注解，不是结构事实，不进结构指纹；
// 否则改一句说明也会被当成结构漂移
function structural(field) {
  const entry = { name: field.name, type: field.type, nullable: field.nullable !== false };
  if (field.default !== undefined) entry.default = field.default;
  return entry;
}

export function generateDictionary(fields) {
  if (!Array.isArray(fields)) return { ok: false, reason: 'fields_not_array' };
  const entries = fields.map(structural).sort(byName);
  return { ok: true, dictionary: { version: 1, source: 'schema', fields: entries } };
}

export function dictionaryFingerprint(dictionary) {
  return createHash('sha256').update(canonicalJson(dictionary)).digest('hex');
}

// 手写字典与实际结构对比：表里有字典没有、字典有表里没有、类型或可空变了，都算漂移
export function compareDictionary(dictionary, fields) {
  const actual = generateDictionary(fields);
  if (!actual.ok) return actual;
  const docFields = dictionary?.fields ?? [];
  const docMap = new Map(docFields.map((f) => [f.name, f]));
  const actualMap = new Map(actual.dictionary.fields.map((f) => [f.name, f]));
  const missingInDoc = [];
  const staleInDoc = [];
  const changed = [];
  for (const [name, a] of actualMap) {
    const d = docMap.get(name);
    if (!d) { missingInDoc.push(name); continue; }
    const dStruct = structural(d);
    for (const k of STRUCTURAL_KEYS) {
      if (JSON.stringify(dStruct[k]) !== JSON.stringify(a[k])) {
        changed.push({ field: name, key: k, doc: dStruct[k], actual: a[k] });
      }
    }
  }
  for (const name of docMap.keys()) {
    if (!actualMap.has(name)) staleInDoc.push(name);
  }
  const driftCount = missingInDoc.length + staleInDoc.length + changed.length;
  return {
    ok: true,
    inSync: driftCount === 0,
    drift: driftCount > 0,
    missingInDoc,
    staleInDoc,
    changed,
    fingerprint: dictionaryFingerprint(actual.dictionary),
  };
}

// ---- 集中式服务 vs 各表自带注释 ----
// 维护成本 1 最低、5 最高；聚合能力 1 最低、5 最高。
// 治理要做跨表影响分析，聚合能力优先，维护成本次之；同分按 id 排序保证可复现。

export const DICTIONARY_APPROACHES = [
  { id: 'centralized_service', label: '集中式字典服务', maintenanceCost: 3, aggregation: 5 },
  { id: 'per_table_comments', label: '各表自带注释', maintenanceCost: 2, aggregation: 2 },
];

export function rankDictionaryApproaches(items = DICTIONARY_APPROACHES) {
  return [...items].sort((a, b) =>
    b.aggregation - a.aggregation ||
    a.maintenanceCost - b.maintenanceCost ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
