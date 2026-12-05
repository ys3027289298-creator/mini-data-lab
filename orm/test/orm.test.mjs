
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLoader, detectNPlusOne, nestingDepth, createAccessProbe } from '../src/orm.mjs';

const rows = [{ id: 1, n: 'a' }, { id: 2, n: 'b' }, { id: 3, n: 'c' }];
const mk = () => createLoader(async (ids) => rows.filter((r) => ids.includes(r.id)));

test('批量加载一次调用', async () => {
  const l = mk();
  const m = await l.loadMany([1, 2, 3]);
  assert.equal(m.get(2).n, 'b');
  assert.equal(l.stats().calls, 1);
});
test('缓存命中不再查询', async () => {
  const l = mk();
  await l.loadMany([1]);
  await l.loadMany([1]);
  assert.equal(l.stats().calls, 1);
});
test('部分命中只查缺的', async () => {
  const l = mk();
  await l.loadMany([1]);
  await l.loadMany([1, 2]);
  assert.equal(l.stats().calls, 2);
});
test('查不到记为 null', async () => {
  const l = mk();
  assert.equal(await l.load(99), null);
});
test('单条加载走缓存', async () => {
  const l = mk();
  await l.load(1);
  await l.load(1);
  assert.equal(l.stats().calls, 1);
});
test('reset 清空统计', async () => {
  const l = mk();
  await l.load(1);
  l.reset();
  assert.equal(l.stats().calls, 0);
});

test('重复模板被检测', () => {
  const r = detectNPlusOne(['select * from a where id=1', 'select * from a where id=2', 'select * from a where id=3']);
  assert.equal(r.length, 1);
  assert.equal(r[0].n, 3);
});
test('次数不够不报', () => {
  assert.deepEqual(detectNPlusOne(['a where id=1', 'a where id=2']), []);
});
test('阈值可调', () => {
  assert.equal(detectNPlusOne(['a 1', 'a 2'], { threshold: 2 }).length, 1);
});

test('嵌套深度', () => {
  assert.equal(nestingDepth('user.orders.items'), 3);
});
test('空路径深度为 0', () => {
  assert.equal(nestingDepth(''), 0);
});

const meta = { Order: 'ods_orders', Pay: 'ods_pay' };

test('埋点上报实体并映射到表', () => {
  const p = createAccessProbe(meta);
  p.track(['Order', 'Pay'], 100);
  assert.deepEqual(p.tables(), ['ods_orders', 'ods_pay']);
});

test('实体到表的映射由元数据定出', () => {
  const p = createAccessProbe(meta);
  p.track(['Order'], 1);
  p.track(['Ghost'], 2); // 元数据里没有
  assert.deepEqual(p.unmapped(), ['Ghost']);
  assert.deepEqual(p.tables(), ['ods_orders']);
});

test('记录最后访问时间且不回退', () => {
  const p = createAccessProbe(meta);
  p.track(['Order'], 100);
  p.track(['Order'], 50);
  assert.equal(p.lastRead('Order'), 100);
});

test('统计查询次数', () => {
  const p = createAccessProbe(meta);
  p.track(['Order', 'Pay'], 1);
  p.track(['Order'], 2);
  assert.deepEqual(p.stats(), { entities: 2, queries: 3 });
});
