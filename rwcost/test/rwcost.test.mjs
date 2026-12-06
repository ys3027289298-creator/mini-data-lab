
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weightedGain, breakEvenRatio, diskReads, chooseIndex, trafficProfile } from '../src/rwcost.mjs';

test('读多写少时索引净收益为正', () => {
  const r = weightedGain({ reads: 10000, writes: 100, readSaveMs: 0.1, writeExtraMs: 2 });
  assert.equal(r.worthIt, true);
});

test('读写比接近且写放大高时净收益为负', () => {
  const r = weightedGain({ reads: 100, writes: 90, readSaveMs: 0.1, writeExtraMs: 2 });
  assert.equal(r.worthIt, false);
  assert.ok(r.gain < 0);
});

test('盈亏平衡读写比按单次代价相除', () => {
  assert.equal(breakEvenRatio({ readSaveMs: 0.1, writeExtraMs: 2 }), 20);
});

test('普通索引的磁盘读包含回表', () => {
  assert.equal(diskReads({ indexHeight: 3, matched: 100 }), 203);
});

test('覆盖索引不回表', () => {
  assert.equal(diskReads({ indexHeight: 3, matched: 100, covering: true, extraIndexPages: 5 }), 108);
});

test('回表代价高于索引增肥时选覆盖索引', () => {
  assert.equal(chooseIndex({ indexHeight: 3, matched: 100, extraIndexPages: 5 }).plan, 'covering');
});

test('索引增肥超过回表代价时选普通索引', () => {
  assert.equal(chooseIndex({ indexHeight: 3, matched: 2, extraIndexPages: 100 }).plan, 'plain');
});

test('读写接近的表判为 balanced', () => {
  assert.equal(trafficProfile(100, 90).kind, 'balanced');
});

test('高读写比判为 read_heavy，纯写表判 write_heavy', () => {
  assert.equal(trafficProfile(5000, 10).kind, 'read_heavy');
  assert.equal(trafficProfile(10, 5000).kind, 'write_heavy');
});

test('零写入表按只读处理，比值为无穷', () => {
  assert.equal(trafficProfile(100, 0).kind, 'read_only');
});
