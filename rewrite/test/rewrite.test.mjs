
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inKeys, joinRows, equivalent, gate, withinTolerance, risks } from '../src/rewrite.mjs';

test('IN 子查询自动去重', () => {
  assert.deepEqual(inKeys([{ key: 1 }, { key: 1 }, { key: 2 }]), [1, 2]);
});

test('IN 的键集合不含 NULL', () => {
  assert.deepEqual(inKeys([{ key: 1 }, { key: null }, { key: undefined }]), [1]);
});

test('连接对一对多右表产生扇出', () => {
  const left = [{ key: 1, v: 'a' }];
  const right = [{ key: 1 }, { key: 1 }, { key: 2 }];
  assert.equal(joinRows(left, right).length, 2);
});

test('完全一致的两个结果集等价', () => {
  const rows = [{ id: 1, amt: 10 }, { id: 2, amt: 20 }];
  assert.equal(equivalent(rows, rows.map((r) => ({ ...r })), 'id').equal, true);
});

test('缺行判为不等价', () => {
  const r = equivalent([{ id: 1 }, { id: 2 }], [{ id: 1 }], 'id');
  assert.equal(r.equal, false);
  assert.deepEqual(r.missing, [2]);
});

test('同行值变了判为不等价', () => {
  const r = equivalent([{ id: 1, amt: 10 }], [{ id: 1, amt: 9 }], 'id');
  assert.deepEqual(r.changed[0].fields, ['amt']);
});

test('同键重复次数不同也算不等价，按键集合比较会把它藏掉', () => {
  const r = equivalent([{ id: 1, amt: 5 }], [{ id: 1, amt: 5 }, { id: 1, amt: 5 }], 'id');
  assert.equal(r.equal, false);
  assert.deepEqual(r.duplicated, [1]);
});

test('门禁拦住不等价改写', () => {
  const before = [{ id: 1, amt: 100 }];
  const after = [{ id: 1, amt: 90 }];
  assert.equal(gate(before, after, 'id').pass, false);
});

test('一成误差在两成口径内', () => {
  assert.equal(withinTolerance(90, 100).ok, true);
});

test('超过两成误差不通过', () => {
  assert.equal(withinTolerance(70, 100).ok, false);
});

test('风险扫描识别 NOT IN 与 LIMIT', () => {
  const codes = risks('select * from t where a not in (select b from u limit 1)').map((r) => r.code);
  assert.deepEqual(codes, ['not_in_null', 'limit_inside']);
});

test('风险扫描识别扇出与可空键', () => {
  const codes = risks('select * from t where a in (select b from u)', { oneToMany: true, nullableKeys: true })
    .map((r) => r.code);
  assert.deepEqual(codes, ['fanout', 'nullable_key']);
});

test('端到端：裸连接被拦，先去重再连接通过', () => {
  const dim = [{ key: 1 }, { key: 1 }, { key: 2 }];
  const fact = [{ id: 'x', key: 1, amt: 5 }];
  const bad = joinRows(fact, dim).map((r) => ({ id: r.id, amt: r.amt }));
  assert.equal(gate([{ id: 'x', amt: 5 }], bad, 'id').pass, false);
  const distinctDim = inKeys(dim).map((key) => ({ key }));
  const good = joinRows(fact, distinctDim).map((r) => ({ id: r.id, amt: r.amt }));
  assert.equal(gate([{ id: 'x', amt: 5 }], good, 'id').pass, true);
});
