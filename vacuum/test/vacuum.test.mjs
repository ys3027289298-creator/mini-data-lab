
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fragmentation, shouldVacuum, estimateBlockMs, planBatches } from '../src/vacuum.mjs';

test('碎片率', () => {
  assert.equal(fragmentation(20, 100), 0.2);
});
test('零行返回 -1', () => {
  assert.equal(fragmentation(1, 0), -1);
});

test('碎片高且量大才整理', () => {
  assert.equal(shouldVacuum(5000, 10000).ok, true);
});
test('碎片低不整理', () => {
  assert.equal(shouldVacuum(100, 10000).ok, false);
});
test('死行太少不整理', () => {
  assert.equal(shouldVacuum(50, 100, { minDeadRows: 1000 }).reason, 'too_few');
});
test('阈值可调', () => {
  assert.equal(shouldVacuum(3000, 10000, { fragThreshold: 0.5 }).ok, false);
});

test('阻塞时间与行数成正比', () => {
  assert.equal(estimateBlockMs(1000, { rowsPerMs: 10 }), 100);
});
test('非法参数返回 -1', () => {
  assert.equal(estimateBlockMs(-1), -1);
});

test('分批覆盖全部行', () => {
  const b = planBatches(2500, { maxMsPerBatch: 100, rowsPerMs: 10 });
  assert.equal(b.reduce((a, x) => a + x.size, 0), 2500);
});
test('每批不超上限', () => {
  const b = planBatches(2500, { maxMsPerBatch: 100, rowsPerMs: 10 });
  assert.ok(b.every((x) => estimateBlockMs(x.size) <= 100));
});
test('零行返回空', () => {
  assert.deepEqual(planBatches(0), []);
});
