
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dot, norm, cosine, normalize, quantize, dequantize, search, scanCost,
  createBucketIndex, chooseIndex, chunk, softBoundaries, adaptiveChunk,
  planChunks, targetChunkSize, verifyOrder, attributeGain, recall,
} from '../src/vector.mjs';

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
test('归一化后模长为 1', () => {
  const n = normalize([3, 4]);
  assert.ok(Math.abs(norm(n) - 1) < 1e-9);
  assert.deepEqual(n.map((x) => Math.round(x * 100) / 100), [0.6, 0.8]);
});
test('归一化保留方向', () => {
  assert.equal(dot(normalize([3, 4]), normalize([6, 8])), 1);
});
test('零向量归一化返回 null', () => {
  assert.equal(normalize([0, 0]), null);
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

test('暴力检索耗时与条目数成正比', () => {
  assert.equal(scanCost({ n: 100 }), 100);
});

test('分桶索引单查询耗时是 1/桶数', () => {
  const items = Array.from({ length: 80 }, (_, i) => ({ id: i, vec: [i % 4, 1] }));
  const idx = createBucketIndex(items, { buckets: 8 });
  assert.equal(idx.cost, 10);
});
test('分桶数非法返回 null', () => {
  assert.equal(createBucketIndex([], { buckets: 0 }), null);
});

const annItems = [
  { id: 'a', vec: [1, 0] },
  { id: 'b', vec: [0.9, 0.1] },
  { id: 'c', vec: [0, 1] },
  { id: 'd', vec: [0.2, 0.9] },
  { id: 'e', vec: [1, 1] },
  { id: 'f', vec: [-1, 0] },
  { id: 'g', vec: [0.5, 0.5] },
  { id: 'h', vec: [0, -1] },
];
test('索引选择按召回优先、耗时次之', () => {
  const picked = chooseIndex([1, 0], annItems, { topK: 1, buckets: 2 });
  assert.ok(picked.cost <= scanCost({ n: annItems.length }));
  assert.ok(picked.recall >= 0);
  if (picked.recall === 1) assert.ok(picked.cost < annItems.length);
});
test('只有一个桶时近似退化为全扫，选暴力', () => {
  const picked = chooseIndex([1, 0], annItems, { topK: 1, buckets: 1 });
  assert.equal(picked.cost, annItems.length);
  assert.equal(picked.recall, 1);
});
test('同一批查询重放两次近邻集合相同', () => {
  const a = search([1, 0], annItems, { topK: 3 }).map((x) => x.id).sort();
  const b = search([1, 0], annItems, { topK: 3 }).map((x) => x.id).sort();
  assert.deepEqual(a, b);
});

test('切分按大小切', () => {
  const text = 'x'.repeat(1000);
  assert.equal(chunk(text, { size: 500, overlap: 0 }).length, 2);
  assert.equal(chunk(text, { size: 500, overlap: 0 })[0].length, 500);
});
test('重叠切分片段数更多', () => {
  const text = 'x'.repeat(1000);
  const noOverlap = chunk(text, { size: 500, overlap: 0 }).length;
  const withOverlap = chunk(text, { size: 500, overlap: 100 }).length;
  assert.ok(withOverlap > noOverlap);
});
test('非法尺寸返回空', () => {
  assert.deepEqual(chunk('abc', { size: 0 }), []);
});
test('软边界落在标点后', () => {
  assert.deepEqual(softBoundaries('你好。世界！'), [3, 6]);
});
test('切分大小由窗口乘有效比例并夹在 0.7..0.9', () => {
  const p = planChunks('x'.repeat(5000), { window: 1000, effective: 0.8 });
  assert.equal(p.size, 800);
  assert.equal(p.ratio, 0.8);
  const clamped = planChunks('x'.repeat(5000), { window: 1000, effective: 0.95 });
  assert.equal(clamped.ratio, 0.9);
  const low = planChunks('x'.repeat(5000), { window: 1000, effective: 0.1 });
  assert.equal(low.ratio, 0.7);
});
test('短查询用更短片段', () => {
  const text = 'x'.repeat(2000);
  const shortQ = adaptiveChunk(text, '短', { window: 1000, effective: 0.8 }).length;
  const longQ = adaptiveChunk(text, 'y'.repeat(1000), { window: 1000, effective: 0.8 }).length;
  assert.ok(shortQ > longQ);
});

test('换模型验证顺序：维度 → 归一化 → 切分', () => {
  const order = verifyOrder({ indexDim: 1024, modelDim: 768, normalized: false, chunkSize: 500, window: 1000 });
  assert.deepEqual(order.map((s) => s.step), ['dimension', 'normalization', 'chunking']);
  assert.equal(order[0].pass, false);
  assert.equal(order[1].pass, false);
  assert.equal(order[2].pass, false);
});
test('三项都对齐时全过', () => {
  const order = verifyOrder({ indexDim: 1024, modelDim: 1024, normalized: true, chunkSize: 800, window: 1000 });
  assert.ok(order.every((s) => s.pass));
});
test('切分目标值取自窗口乘有效比例', () => {
  assert.equal(targetChunkSize({ window: 1024, effective: 0.8 }), 819);
});
test('三项差值之和接近总差值', () => {
  const r = attributeGain(0.18, [0.11, 0.05, 0.01]);
  assert.ok(Math.abs(r.residual - 0.01) < 1e-9);
  assert.equal(r.accounted, true);
});
test('差得太多说明有第四个因素', () => {
  const r = attributeGain(0.18, [0.11, 0.05, 0.01], { tolerance: 0.05 });
  assert.equal(r.accounted, false);
});
