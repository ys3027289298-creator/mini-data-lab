
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, pick, merge, orphan } from '../src/master.mjs';

test('编码带系统前缀', () => {
  assert.equal(encode('erp', '1').code, 'erp:1');
});
test('缺参数被拒', () => {
  assert.equal(encode('', '1').reason, 'missing');
});
test('按来源优先级取', () => {
  const c = [{ source: 'a', v: 1 }, { source: 'b', v: 2 }];
  assert.equal(pick(c, { a: 1, b: 9 }).source, 'b');
});
test('同优先级按更新时间', () => {
  const c = [{ source: 'a', updatedAt: 1 }, { source: 'a', updatedAt: 2 }];
  assert.equal(pick(c).updatedAt, 2);
});
test('空列表返回 null', () => {
  assert.equal(pick([]), null);
});
test('非空字段覆盖', () => {
  assert.equal(merge({ a: 1 }, { a: 2 }).value.a, 2);
});
test('空字段不覆盖', () => {
  assert.equal(merge({ a: 1 }, { a: '' }).value.a, 1);
});
test('null 不覆盖', () => {
  assert.equal(merge({ a: 1 }, { a: null }).value.a, 1);
});
test('新增字段补上', () => {
  assert.equal(merge({}, { b: 2 }).value.b, 2);
});
test('记录填充的字段', () => {
  assert.deepEqual(merge({}, { b: 2 }).filled, ['b']);
});
test('失效引用被找出', () => {
  assert.deepEqual(orphan([{ id: 1, code: 'x' }, { id: 2, code: 'y' }], ['x']), [2]);
});
test('全部有效返回空', () => {
  assert.deepEqual(orphan([{ id: 1, code: 'x' }], ['x']), []);
});
