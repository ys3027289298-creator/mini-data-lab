
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPipeline, verifyCounts, mapRow } from '../src/etl.mjs';

const mkFetch = (n) => async (off, size) => Array.from({ length: Math.max(0, Math.min(size, n - off)) }, (_, i) => ({ id: off + i }));

test('处理一批', async () => {
  const p = createPipeline({ batchSize: 3 });
  const r = await p.run(mkFetch(3), (x) => x);
  assert.equal(r.processed, 3);
});
test('不足一批说明结束', async () => {
  const p = createPipeline({ batchSize: 5 });
  assert.equal((await p.run(mkFetch(3), (x) => x)).done, true);
});
test('空数据安全', async () => {
  const p = createPipeline();
  assert.equal((await p.run(async () => [], (x) => x)).done, true);
});
test('断点推进', async () => {
  const p = createPipeline({ batchSize: 2 });
  await p.run(mkFetch(2), (x) => x);
  assert.equal(p.checkpoint, 2);
});
test('转换失败跳行不阻塞', async () => {
  const p = createPipeline({ batchSize: 3 });
  const r = await p.run(mkFetch(3), (x) => { if (x.id === 1) throw new Error('bad'); return x; });
  assert.equal(r.emitted.length, 2);
  assert.equal(r.skipped, 1);
});
test('回退断点', async () => {
  const p = createPipeline({ batchSize: 2 });
  await p.run(mkFetch(2), (x) => x);
  assert.equal(p.rewind(0), true);
  assert.equal(p.checkpoint, 0);
});
test('非法回退被拒', async () => {
  const p = createPipeline();
  assert.equal(p.rewind(-1), false);
});

test('行数一致', () => {
  assert.equal(verifyCounts(10, 10).ok, true);
});
test('行数不一致给差值', () => {
  assert.equal(verifyCounts(10, 8).diff, -2);
});

test('字段映射', () => {
  const r = mapRow({ a: 1 }, { a: { from: 'a' } });
  assert.equal(r.row.a, 1);
});
test('缺字段给默认值', () => {
  const r = mapRow({}, { a: { default: 'x' } });
  assert.equal(r.row.a, 'x');
});
test('必填缺失被记录', () => {
  const r = mapRow({}, { a: { required: true } });
  assert.deepEqual(r.missing, ['a']);
});
test('缺失非必填给 null', () => {
  assert.equal(mapRow({}, { a: {} }).row.a, null);
});
