
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { predicates, indexUsable, canRewrite, cost } from '../src/sqlopt.mjs';

test('抽取等值谓词', () => {
  assert.equal(predicates("select * from t where a = 1")[0].column, 'a');
});
test('抽取多个谓词', () => {
  assert.equal(predicates("select * from t where a = 1 and b > 2").length, 2);
});
test('无谓词返回空', () => {
  assert.deepEqual(predicates('select 1'), []);
});
test('有索引可用', () => {
  assert.equal(indexUsable({ column: 'a', op: '=', value: '1' }, [{ name: 'i1', columns: ['a'] }]).usable, true);
});
test('无索引不可用', () => {
  assert.equal(indexUsable({ column: 'a', op: '=', value: '1' }, []).reason, 'no_index');
});
test('前导通配符用不上索引', () => {
  assert.equal(indexUsable({ column: 'a', op: 'like', value: "'%x'" }, [{ name: 'i', columns: ['a'] }]).reason, 'leading_wildcard');
});
test('不等号用不上索引', () => {
  assert.equal(indexUsable({ column: 'a', op: '!=', value: '1' }, [{ name: 'i', columns: ['a'] }]).reason, 'not_equal');
});
test('子查询可改写', () => {
  assert.equal(canRewrite('select * from t where a in (select b from u)').can, true);
});
test('not in 不可改写', () => {
  assert.equal(canRewrite('select * from t where a not in (select b from u)').reason, 'null_semantics');
});
test('带 limit 不可改写', () => {
  assert.equal(canRewrite('select * from t where a in (select b from u limit 1)').reason, 'limit_inside');
});
test('代价估算', () => {
  assert.equal(cost(1000).ms, 1);
});
test('行数乘单价', () => {
  assert.equal(cost(10, 0.01).ms, 0.1);
});
