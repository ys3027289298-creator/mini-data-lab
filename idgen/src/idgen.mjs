
// 分布式 ID：雪花算法、时钟回拨、位数分配、单调、历史号段
// 用 BigInt 拆：普通位运算是 32 位的，超过 2^31 会被截断
export function decode(id, { epoch = 0, nodeBits = 10, seqBits = 12 } = {}) {
  const n = BigInt(id);
  const seqMask = BigInt((1 << seqBits) - 1);
  const seq = Number(n & seqMask);
  const node = Number((n >> BigInt(seqBits)) & BigInt((1 << nodeBits) - 1));
  const ms = Number((n >> BigInt(seqBits + nodeBits)) + BigInt(epoch));
  return { ms, node, seq };
}

// 单毫秒容量 = 2^seqBits；位数要按峰值（突发）每毫秒需求量定，按平均 QPS 定会定少
export function capacity(seqBits) {
  return 1 << seqBits;
}

// 给定峰值每毫秒需求，反推至少需要多少位序列
export function requiredSeqBits(peakPerMs) {
  if (peakPerMs <= 1) return 1;
  return Math.ceil(Math.log2(peakPerMs));
}

export function createIdGen({
  epoch = 0,
  nodeBits = 10,
  seqBits = 12,
  nodeId = 1,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // 回拨差值超过该阈值就拒绝，避免无界等待；差值内则等待差值
  maxBackwardMs = 5000,
  // 历史号段边界：值或 getter。生成的 id 必须 >= 它。
  // 迁移是分批的、边界会变，getter 每次现读，不能写成代码常量
  minId,
} = {}) {
  let lastMs = -1;
  let seq = 0;
  const maxSeq = (1 << seqBits) - 1;
  const readFloor = () => (typeof minId === 'function' ? minId() : minId);
  return {
    async next() {
      let t = now();
      // 时钟回拨：当前时间 < 上次生成时间，就等待差值；等完仍在过去或差值超阈值则拒绝
      if (t < lastMs) {
        const behind = lastMs - t;
        if (behind > maxBackwardMs) {
          return { ok: false, reason: 'clock_backwards', behind };
        }
        await sleep(behind);
        t = now();
        if (t < lastMs) {
          return { ok: false, reason: 'clock_backwards', behind: lastMs - t };
        }
      }
      if (t === lastMs) {
        // 同毫秒序列回绕会撞上同毫秒已发的号，耗尽必须拒绝而不是归零重来
        if (seq >= maxSeq) { return { ok: false, reason: 'seq_exhausted' }; }
        seq++;
      } else { lastMs = t; seq = 0; }
      const id = BigInt((t - epoch)) * BigInt(1 << (nodeBits + seqBits))
        + BigInt(nodeId << seqBits) + BigInt(seq);
      // 历史号段：边界随迁移批次变化，每次现读配置
      const floor = readFloor();
      if (floor !== undefined && id < BigInt(floor)) {
        return { ok: false, reason: 'below_reserved_segment', minId: BigInt(floor).toString() };
      }
      return { ok: true, id: id.toString(), ms: t, seq };
    },
    get last() { return lastMs; },
  };
}

// 中心化号段模式：一次网络调用领一段 [lo, hi)，段内本地发号；不依赖时钟，
// 代价是每段一次网络 RTT（摊到每个号为 1/step 次），分配器宕机且本段耗尽时不可用
export function createSegmentGen({ allocate, step = 1000 }) {
  let lo = 0n;
  let hi = 0n;
  let rounds = 0;
  return {
    async next() {
      if (lo >= hi) {
        const seg = await allocate(step);
        lo = BigInt(seg.lo);
        hi = BigInt(seg.hi);
        rounds++;
        if (lo >= hi) return { ok: false, reason: 'empty_segment' };
      }
      return { ok: true, id: (lo++).toString() };
    },
    get segmentRounds() { return rounds; },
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
