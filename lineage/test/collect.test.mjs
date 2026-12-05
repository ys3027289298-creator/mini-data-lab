
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSql, parseSqlLineage, fieldCoverage,
  chooseCollector, withinTolerance, createReadTracker, pruneDeprecated,
} from '../src/collect.mjs';

test('规范化不受注释空白大小写影响', () => {
  const a = normalizeSql('SELECT  a\nFROM t -- hi');
  const b = normalizeSql('select a from t');
  assert.equal(a, b);
});

test('insert 的血缘边', () => {
  const r = parseSqlLineage('INSERT INTO dwd_orders SELECT a.id, b.amt FROM ods_orders a JOIN ods_pay b ON a.id = b.id');
  assert.equal(r.target, 'dwd_orders');
  assert.deepEqual(r.sources, ['ods_orders', 'ods_pay']);
  assert.deepEqual(r.edges, [
    { from: 'ods_orders', to: 'dwd_orders' },
    { from: 'ods_pay', to: 'dwd_orders' },
  ]);
});

test('字段级读取归到来源表', () => {
  const r = parseSqlLineage('insert into r select a.id, a.name from users a');
  assert.deepEqual(r.fields, ['a.id', 'a.name']);
});

test('单来源裸字段归该表', () => {
  const r = parseSqlLineage('insert into r select id, name from users');
  assert.deepEqual(r.fields, ['users.id', 'users.name']);
});

test('同一份 SQL 重放两次给同样的边', () => {
  const sql = 'INSERT INTO r SELECT x.a, y.b FROM s1 x JOIN s2 y ON x.id = y.id';
  assert.deepEqual(parseSqlLineage(sql), parseSqlLineage(sql));
});

test('格式不同但语义相同的 SQL 给同样的边', () => {
  const a = parseSqlLineage('insert into r select a from s');
  const b = parseSqlLineage('  INSERT  INTO r\nSELECT a FROM s -- 备注');
  assert.deepEqual(a.edges, b.edges);
  assert.deepEqual(a.fields, b.fields);
});

test('纯查询没有目标表则无边', () => {
  const r = parseSqlLineage('select * from t');
  assert.deepEqual(r.edges, []);
  assert.equal(r.target, null);
});

test('覆盖率 = 有血缘字段数 / 总字段数', () => {
  assert.equal(fieldCoverage(90, 100), 0.9);
  assert.equal(fieldCoverage(0, 0), 0);
  assert.equal(fieldCoverage(120, 100), 1);
});

test('两种采集方式按覆盖率与成本排序取第一', () => {
  const { pick, ranked } = chooseCollector([
    { name: 'sql_text', coverage: 0.8, cost: 0.2 },
    { name: 'engine_meta', coverage: 0.95, cost: 0.6 },
  ]);
  assert.equal(pick, 'engine_meta');
  assert.equal(ranked.length, 2);
});

test('覆盖率相同取成本低的', () => {
  const { pick } = chooseCollector([
    { name: 'a', coverage: 0.9, cost: 0.5 },
    { name: 'b', coverage: 0.9, cost: 0.1 },
  ]);
  assert.equal(pick, 'b');
});

test('结论误差两成以内算通过', () => {
  assert.equal(withinTolerance(115, 100), true);
  assert.equal(withinTolerance(81, 100), true);
  assert.equal(withinTolerance(79, 100), false);
  assert.equal(withinTolerance(0, 0), true);
});

test('记录最后读取时间', () => {
  const t = createReadTracker();
  t.record('f1', 100);
  t.record('f1', 50); // 旧时间不回退
  assert.equal(t.lastRead('f1'), 100);
  assert.equal(t.lastRead('f2'), null);
});

test('超过判定时长未读算废弃', () => {
  const t = createReadTracker();
  t.record('fresh', 950);
  t.record('stale', 100);
  assert.deepEqual(t.deprecated(1000, 500), ['stale']);
});

test('清理废弃字段连同下游', () => {
  const edges = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'x', to: 'y' },
  ];
  const r = pruneDeprecated(edges, ['a']);
  assert.deepEqual(r.kept, [{ from: 'x', to: 'y' }]);
  assert.deepEqual(r.removed, ['a', 'b', 'c']);
});
