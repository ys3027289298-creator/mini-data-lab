
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, createIdGen, validateBits } from '../src/idgen.mjs';

test('位段可解回', () => {
  const g = createIdGen({ nodeId: 3, now: () => 1000 });
  const r = g.next();
  const d = decode(Number(r.id), { epoch: 0 });
  assert.equal(d.ms, 1000);
  assert.equal(d.node, 3);
});
test('同毫秒递增序列', () => {
  const g = createIdGen({ now: () => 1000 });
  const a = g.next(), b = g.next();
  assert.equal(b.seq, a.seq + 1);
});
test('跨毫秒序列归零', () => {
  let t = 1000;
  const g = createIdGen({ now: () => t });
  g.next();
  t = 2000;
  assert.equal(g.next().seq, 0);
});
test('id 单调递增', () => {
  let t = 1000;
  const g = createIdGen({ now: () => t });
  const a = BigInt(g.next().id);
  t = 1001;
  const b = BigInt(g.next().id);
  assert.ok(b > a);
});
test('时钟回拨被拒', () => {
  let t = 2000;
  const g = createIdGen({ now: () => t });
  g.next();
  t = 1000;
  assert.equal(g.next().reason, 'clock_backwards');
});
test('序列耗尽被拒', () => {
  const g = createIdGen({ seqBits: 1, now: () => 1000 });
  g.next(); g.next();
  assert.equal(g.next().reason, 'seq_exhausted');
});

test('节点号合法', () => {
  assert.equal(validateBits({ nodeBits: 10, seqBits: 12, nodeId: 5 }).ok, true);
});
test('节点号越界', () => {
  assert.ok(validateBits({ nodeBits: 2, seqBits: 12, nodeId: 9 }).issues.includes('node_out_of_range'));
});
test('位数超限', () => {
  assert.ok(validateBits({ nodeBits: 12, seqBits: 12, nodeId: 1 }).issues.includes('too_many_bits'));
});
