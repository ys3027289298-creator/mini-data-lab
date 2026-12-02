
// 分布式 ID：雪花算法、时钟回拨、位数分配、单调
// 用 BigInt 拆：普通位运算是 32 位的，超过 2^31 会被截断
export function decode(id, { epoch = 0, nodeBits = 10, seqBits = 12 } = {}) {
  const n = BigInt(id);
  const seqMask = BigInt((1 << seqBits) - 1);
  const seq = Number(n & seqMask);
  const node = Number((n >> BigInt(seqBits)) & BigInt((1 << nodeBits) - 1));
  const ms = Number((n >> BigInt(seqBits + nodeBits)) + BigInt(epoch));
  return { ms, node, seq };
}

export function createIdGen({ epoch = 0, nodeBits = 10, seqBits = 12, nodeId = 1, now = () => Date.now() } = {}) {
  let lastMs = -1;
  let seq = 0;
  const maxSeq = (1 << seqBits) - 1;
  return {
    next() {
      const t = now();
      // 时钟回拨：不能生成更小的 id，只能等或者拒绝
      if (t < lastMs) return { ok: false, reason: 'clock_backwards', behind: lastMs - t };
      if (t === lastMs) {
        if (seq >= maxSeq) { return { ok: false, reason: 'seq_exhausted' }; }
        seq++;
      } else { lastMs = t; seq = 0; }
      const id = BigInt((t - epoch)) * BigInt(1 << (nodeBits + seqBits))
        + BigInt(nodeId << seqBits) + BigInt(seq);
      return { ok: true, id: id.toString(), ms: t, seq };
    },
    get last() { return lastMs; },
  };
}

// 位宽：超出上限的节点数或序列会溢出，拼接前要校验
export function validateBits({ nodeBits, seqBits, nodeId }) {
  const maxNode = (1 << nodeBits) - 1;
  const issues = [];
  if (nodeId < 0 || nodeId > maxNode) issues.push('node_out_of_range');
  if (nodeBits + seqBits > 22) issues.push('too_many_bits'); // 留给毫秒的位数
  return { ok: issues.length === 0, issues, maxNode };
}
