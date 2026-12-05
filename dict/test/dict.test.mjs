
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { define, validate, diff, sensitiveFields } from '../src/dict.mjs';
import {
  generateDictionary,
  dictionaryFingerprint,
  canonicalJson,
  compareDictionary,
  rankDictionaryApproaches,
} from '../src/dict.mjs';

test('正常定义', () => {
  assert.equal(define('a', { type: 'string' }).ok, true);
});
test('缺名被拒', () => {
  assert.equal(define('', { type: 'string' }).reason, 'no_name');
});
test('缺类型被拒', () => {
  assert.equal(define('a', {}).reason, 'no_type');
});
test('默认可空', () => {
  assert.equal(define('a', { type: 'string' }).field.nullable, true);
});
test('字符串校验', () => {
  assert.equal(validate({ type: 'string' }, 'x').ok, true);
});
test('数字校验', () => {
  assert.equal(validate({ type: 'number' }, 1).ok, true);
});
test('类型不符被拒', () => {
  assert.equal(validate({ type: 'number' }, 'x').reason, 'type_mismatch');
});
test('可空字段允许 null', () => {
  assert.equal(validate({ type: 'string', nullable: true }, null).ok, true);
});
test('不可空字段拒绝 null', () => {
  assert.equal(validate({ type: 'string', nullable: false }, null).reason, 'not_nullable');
});
test('日期格式校验', () => {
  assert.equal(validate({ type: 'date' }, '2026-01-05').ok, true);
});
test('类型变更是破坏性的', () => {
  assert.equal(diff({ type: 'string' }, { type: 'number' }).breaking, true);
});
test('描述变更不破坏', () => {
  assert.equal(diff({ type: 'string', desc: 'a' }, { type: 'string', desc: 'b' }).breaking, false);
});
test('筛选敏感字段', () => {
  assert.deepEqual(sensitiveFields([{ name: 'a', sensitive: true }, { name: 'b' }]), ['a']);
});

// ---- 从实际结构生成 ----

const actual = [
  { name: 'id', type: 'int', nullable: false, desc: '主键' },
  { name: 'amount', type: 'string', desc: '金额（0612 由 int 改 string）' },
];

test('生成的字典字段顺序稳定（按名字）', () => {
  assert.deepEqual(generateDictionary([...actual].reverse()).dictionary.fields.map((f) => f.name), ['amount', 'id']);
});
test('结构字段取实际结构而不是注解', () => {
  const d = generateDictionary(actual).dictionary;
  const amount = d.fields.find((f) => f.name === 'amount');
  assert.equal(amount.type, 'string');
  assert.equal(amount.nullable, true);
});
test('同一份结构生成两次字节相同', () => {
  const a = JSON.stringify(generateDictionary(actual));
  const b = JSON.stringify(generateDictionary([...actual].reverse()));
  assert.equal(a, b);
});
test('结构指纹两次一致', () => {
  const a = dictionaryFingerprint(generateDictionary(actual).dictionary);
  const b = dictionaryFingerprint(generateDictionary([...actual].reverse()).dictionary);
  assert.equal(a, b);
  assert.equal(a.length, 64);
});
test('改描述不影响结构指纹', () => {
  const changed = [{ ...actual[0], name: 'id', desc: '换了句说明' }, actual[1]];
  const a = dictionaryFingerprint(generateDictionary(actual).dictionary);
  const b = dictionaryFingerprint(generateDictionary(changed).dictionary);
  assert.equal(a, b);
});
test('规范 JSON 递归排序对象键', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
});
test('手写字典与实际结构不一致会被判漂移', () => {
  const handwritten = {
    version: 1,
    fields: [
      { name: 'id', type: 'int', nullable: false },
      { name: 'amount', type: 'int', nullable: true },
      { name: 'legacy', type: 'string', nullable: true },
    ],
  };
  const r = compareDictionary(handwritten, actual);
  assert.equal(r.inSync, false);
  assert.deepEqual(r.staleInDoc, ['legacy']);
  const amountChange = r.changed.find((c) => c.field === 'amount' && c.key === 'type');
  assert.equal(amountChange.doc, 'int');
  assert.equal(amountChange.actual, 'string');
});
test('一致时 inSync 为真', () => {
  const r = compareDictionary(generateDictionary(actual).dictionary, actual);
  assert.equal(r.inSync, true);
  assert.equal(r.drift, false);
});
test('比较结果带上实际结构指纹', () => {
  const r = compareDictionary({ fields: [] }, actual);
  assert.equal(r.fingerprint.length, 64);
});

// ---- 两种字典形态按维护成本与聚合能力排序 ----

test('聚合能力优先，选集中式服务', () => {
  const ranked = rankDictionaryApproaches();
  assert.equal(ranked[0].id, 'centralized_service');
  assert.equal(ranked[1].id, 'per_table_comments');
});
test('排序可复现', () => {
  const a = rankDictionaryApproaches().map((x) => x.id);
  const b = rankDictionaryApproaches().map((x) => x.id);
  assert.deepEqual(a, b);
});
