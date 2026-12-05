
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { define, validate, diff, sensitiveFields } from '../src/dict.mjs';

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
