
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inferType, cardinality, sensitive, profile } from '../src/profile.mjs';

test('推断数字', () => {
  assert.equal(inferType([1, 2, 3]), 'number');
});
test('推断日期', () => {
  assert.equal(inferType(['2026-01-01']), 'date');
});
test('推断字符串', () => {
  assert.equal(inferType(['a', 'b']), 'string');
});
test('全空为 unknown', () => {
  assert.equal(inferType([null, '']), 'unknown');
});
test('空数组为 unknown', () => {
  assert.equal(inferType([]), 'unknown');
});

test('基数统计', () => {
  assert.equal(cardinality([1, 1, 2]).distinct, 2);
});
test('全不同是唯一', () => {
  assert.equal(cardinality([1, 2, 3]).isUnique, true);
});
test('全部相同是常量', () => {
  assert.equal(cardinality([1, 1, 1]).isConstant, true);
});

test('手机号敏感', () => {
  assert.equal(sensitive('p', ['13812345678']).kind, 'phone');
});
test('身份证敏感', () => {
  assert.equal(sensitive('i', ['110101199001011234']).kind, 'idcard');
});
test('邮箱敏感', () => {
  assert.equal(sensitive('e', ['a@b.com']).kind, 'email');
});
test('普通值不敏感', () => {
  assert.equal(sensitive('n', ['hello']).sensitive, false);
});

test('画像汇总', () => {
  const p = profile('id', [1, 2, 3]);
  assert.equal(p.type, 'number');
  assert.equal(p.key, true);
});
test('常量列标记', () => {
  assert.equal(profile('c', ['x', 'x']).constant, true);
});
