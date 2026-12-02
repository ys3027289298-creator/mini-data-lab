
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decode,
  createIdGen,
  createSegmentGen,
  validateBits,
  capacity,
  requiredSeqBits,
} from '../src/idgen.mjs';

test('位段可解回', async () => {
  const g = createIdGen({ nodeId: 3, now: () => 1000 });
  const r = await g.next();
  const d = decode(Number(r.id), { epoch: 0 });
  assert.equal(d.ms, 1000);
  assert.equal(d.node, 3);
});
test('同毫秒递增序列', async () => {
  const g = createIdGen({ now: () => 1000 });
  const a = await g.next(), b = await g.next();
  assert.equal(b.seq, a.seq + 1);
});
test('跨毫秒序列归零', async () => {
  let t = 1000;
  const g = createIdGen({ now: () => t });
  await g.next();
  t = 2000;
  assert.equal((await g.next()).seq, 0);
});
test('id 单调递增', async () => {
  let t = 1000;
  const g = createIdGen({ now: () => t });
  const a = BigInt((await g.next()).id);
  t = 1001;
  const b = BigInt((await g.next()).id);
  assert.ok(b > a);
});
test('时钟回拨差值在阈值内：等待差值后继续发号且不重复', async () => {
  let t = 2000;
  let slept = 0;
  const g = createIdGen({
    now: () => t,
    sleep: async (ms) => { slept += ms; t += ms; },
    maxBackwardMs: 1000,
  });
  const before = BigInt((await g.next()).id);
  t = 1000; // 回拨 1000ms，恰好等于阈值
  const r = await g.next();
  assert.equal(r.ok, true);
  assert.equal(slept, 1000); // 等待的判据就是差值 lastMs - now
  assert.equal(t, 2000);
  assert.ok(BigInt(r.id) >= before);
});
test('时钟回拨超过阈值被拒', async () => {
  let t = 2000;
  const g = createIdGen({ now: () => t, sleep: async () => {}, maxBackwardMs: 100 });
  await g.next();
  t = 1000;
  const r = await g.next();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'clock_backwards');
  assert.equal(r.behind, 1000);
});
test('等待结束时钟仍落后被拒', async () => {
  let t = 2000;
  const g = createIdGen({
    now: () => t,
    sleep: async () => {}, // 不推进假时钟
    maxBackwardMs: 5000,
  });
  await g.next();
  t = 1500;
  const r = await g.next();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'clock_backwards');
});
test('序列耗尽被拒（不归零重来）', async () => {
  const g = createIdGen({ seqBits: 1, now: () => 1000 });
  await g.next(); await g.next();
  assert.equal((await g.next()).reason, 'seq_exhausted');
});

test('历史号段边界：低于边界的新 id 被拒', async () => {
  // t=1000、seqBits=12 时首 id = 1000 << 22 ≈ 4.19e9
  const g = createIdGen({ now: () => 1000, minId: 1_000_000_000_000n });
  assert.equal((await g.next()).reason, 'below_reserved_segment');
});
test('历史号段边界可用 getter 动态调整，适配分批迁移', async () => {
  let floor = 1_000_000_000_000n;
  const g = createIdGen({ now: () => 1000, minId: () => floor });
  assert.equal((await g.next()).ok, false);
  floor = 0n; // 下一批迁移完成，边界下移
  assert.equal((await g.next()).ok, true);
});

test('容量与所需位数：容量=2^位数，按峰值每毫秒需求反推', () => {
  assert.equal(capacity(12), 4096);
  assert.equal(capacity(24), 1 << 24);
  assert.equal(requiredSeqBits(4096), 12);
  assert.equal(requiredSeqBits(5000), 13); // 不是整数次幂时向上取整
});
test('同一批请求重放两遍，全部编号不重复', async () => {
  let t = 1000;
  const g = createIdGen({ seqBits: 12, now: () => t });
  const batch = async () => {
    const ids = [];
    for (let i = 0; i < 30; i++) {
      if (i % 10 === 0) t++; // 制造跨毫秒，覆盖序列归零路径
      ids.push((await g.next()).id);
    }
    return ids;
  };
  const first = await batch();
  const replay = await batch(); // 重放同一批生成请求
  const all = [...first, ...replay];
  assert.equal(new Set(all).size, all.length);
});

test('号段模式：段内不产生网络调用，重放不重复', async () => {
  let calls = 0;
  let cursor = 0n;
  const allocator = async (step) => {
    calls++;
    const lo = cursor;
    cursor += BigInt(step);
    return { lo, hi: cursor };
  };
  const g = createSegmentGen({ allocate: allocator, step: 10 });
  const take = async (n) => {
    const ids = [];
    for (let i = 0; i < n; i++) ids.push((await g.next()).id);
    return ids;
  };
  const first = await take(15);
  const callsAfterFirst = calls;
  assert.ok(callsAfterFirst >= 2); // 15 个号、每段 10 个，只领两次
  const replay = await take(15);
  assert.equal(new Set([...first, ...replay]).size, 30);
  // 重放期间继续领新段，不会回到已用区间
  assert.ok(calls > callsAfterFirst);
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
