
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dot, norm, cosine, quantize, dequantize, search, recall } from '../src/vector.mjs';

test('点积', () => {
  assert.equal(dot([1, 2], [3, 4]), 11);
});
test('维度不符返回 null', () => {
  assert.equal(dot([1], [1, 2]), null);
});
test('模长', () => {
  assert.equal(norm([3, 4]), 5);
});
test('同向余弦 1', () => {
  assert.ok(Math.abs(cosine([1, 0], [5, 0]) - 1) < 1e-9);
});
test('正交余弦 0', () => {
  assert.equal(cosine([1, 0], [0, 1]), 0);
});
test('零向量返回 null', () => {
  assert.equal(cosine([0, 0], [1, 0]), null);
});

test('量化在 0..255', () => {
  const q = quantize([-1, 0, 1]);
  assert.deepEqual(q, [0, 128, 255]);
});
test('反量化接近原值', () => {
  const d = dequantize(quantize([0.5]));
  assert.ok(Math.abs(d[0] - 0.5) < 0.01);
});
test('范围非法返回 null', () => {
  assert.equal(quantize([0], { min: 1, max: 1 }), null);
});

const items = [
  { id: 'a', vec: [1, 0] },
  { id: 'b', vec: [0.9, 0.1] },
  { id: 'c', vec: [0, 1] },
];
test('搜索返回最近的', () => {
  const r = search([1, 0], items, { topK: 1 });
  assert.equal(r[0].id, 'a');
});
test('topK 限制数量', () => {
  assert.equal(search([1, 0], items, { topK: 2 }).length, 2);
});
test('按分数降序', () => {
  const r = search([1, 0], items, { topK: 3 });
  assert.ok(r[0].score >= r[1].score);
});

test('完全重合召回率 1', () => {
  assert.equal(recall([{ id: 1 }, { id: 2 }], [{ id: 1 }, { id: 2 }]), 1);
});
test('部分重合', () => {
  assert.equal(recall([{ id: 1 }], [{ id: 1 }, { id: 2 }]), 0.5);
});
test('精确结果为空返回 0', () => {
  assert.equal(recall([{ id: 1 }], []), 0);
});
