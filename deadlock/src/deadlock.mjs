// 死锁治理三件套：统一加锁顺序、锁等待超时、退避重试
// 仿真器用固定随机种子，同一份负载重放两次结果完全一致

// 确定性随机源：同一种子同一序列
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 1) 加锁顺序：按主键升序。所有事务用同一顺序，等待图不可能成环
export function lockOrder(keys) {
  return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function percentile(samples, p) {
  if (samples.length === 0) throw new RangeError('empty samples');
  const s = [...samples].sort((a, b) => a - b);
  const idx = (s.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

// 2) 锁等待超时：取正常事务耗时的 p99，比正常事务长、远小于用户耐心
//    不设会一直等；设了能快速失败并重试。短了误杀长事务，长了死锁拖得久
export function lockWaitTimeoutMs(normalDurationsMs, { p = 0.99 } = {}) {
  return Math.ceil(percentile(normalDurationsMs, p));
}

// 3) 重试退避：指数 + 半区间抖动，rand 由调用方传入，可复现
export function backoffMs(attempt, { baseMs = 20, factor = 2, capMs = 500, rand = Math.random } = {}) {
  const cap = Math.min(baseMs * factor ** attempt, capMs);
  return Math.floor(cap * (0.5 + 0.5 * rand()));
}

// 悲观 vs 乐观：同一冲突率各算一次平均耗时，按这两项排序取小者
// 悲观：无冲突也要付加锁开销，冲突时多等 waitMs
// 乐观：冲突要整个重来，期望尝试 1/(1-c) 次，每次失败再赔 retryMs 退避
export function compareStrategies({ conflictRate: c, txnMs, waitMs, retryMs, lockOverheadMs = 0 }) {
  const pessimisticMs = txnMs + lockOverheadMs + c * waitMs;
  const optimisticMs = txnMs / (1 - c) + (c / (1 - c)) * retryMs;
  return { pessimisticMs, optimisticMs, pick: pessimisticMs <= optimisticMs ? 'pessimistic' : 'optimistic' };
}

// 三个数一次给齐：加锁顺序、锁等待超时、重试退避参数
export function tuneDeadlockPolicy({ normalDurationsMs, conflictRate, txnMs, waitMs, retryMs, lockOverheadMs = 0 }) {
  const timeoutMs = lockWaitTimeoutMs(normalDurationsMs);
  const baseMs = Math.max(1, Math.round(percentile(normalDurationsMs, 0.5)));
  return {
    lockOrder: 'pk-asc',
    timeoutMs,
    backoff: { baseMs, factor: 2, capMs: timeoutMs },
    strategy: compareStrategies({ conflictRate, txnMs, waitMs, retryMs, lockOverheadMs }).pick,
  };
}

// 离散事件引擎：堆按 (时间, 序号) 排序，同刻事件按入队先后，完全确定
function createEngine() {
  const heap = [];
  let seq = 0;
  let now = 0;
  const less = (a, b) => a.at < b.at || (a.at === b.at && a.seq < b.seq);
  const swap = (i, j) => { const t = heap[i]; heap[i] = heap[j]; heap[j] = t; };
  const push = (at, fn) => {
    heap.push({ at, seq: seq++, fn });
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      swap(i, p); i = p;
    }
  };
  const pop = () => {
    if (heap.length === 0) return undefined;
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        swap(i, m); i = m;
      }
    }
    return top;
  };
  return {
    push,
    now: () => now,
    run() { let e; while ((e = pop())) { now = e.at; e.fn(); } },
  };
}

// 悲观锁仿真：行锁 + 等待图成环检测 + 超时中断 + 退避重试
// remoteInside=false 表示远程调用先算好再进事务（缩短持锁），true 表示夹在事务里
export function simulatePessimistic({
  txns,
  seed = 1,
  ordered = true,
  timeoutMs = Infinity,
  baseMs = 20,
  factor = 2,
  capMs = 500,
  maxAttempts = 8,
  remoteMs = 0,
  remoteInside = false,
  lockCostMs = 0,
}) {
  const rand = mulberry32(seed);
  const eng = createEngine();
  const locks = new Map();   // key -> ownerId
  const waiters = new Map(); // key -> [txnId]，FIFO
  const waitFor = new Map(); // txnId -> 它在等的持有者
  const stats = {
    commits: 0, failures: 0, deadlocks: 0, timeouts: 0,
    retries: 0, attempts: 0, totalWaitMs: 0, totalHoldMs: 0, makespanMs: 0,
  };

  const state = txns.map((txn, id) => ({
    id,
    keys: ordered ? lockOrder(txn.keys) : [...txn.keys],
    workMs: txn.workMs + (remoteInside ? remoteMs : 0),
    // 远程调用挪到事务外：先算好再进事务，到达时间顺延但不占锁
    arriveMs: (txn.arriveMs ?? 0) + (remoteInside ? 0 : remoteMs),
    attempt: 0, idx: 0, held: [], waitingOn: null, waitStart: 0, token: 0, done: false,
  }));

  const wake = (k) => {
    const queue = waiters.get(k);
    if (!queue) return;
    while (queue.length > 0) {
      const id = queue.shift();
      const w = state[id];
      if (w.done || w.waitingOn !== k) continue; // 已超时/中止的占位项
      w.waitingOn = null;
      w.token++;
      waitFor.delete(id);
      stats.totalWaitMs += eng.now() - w.waitStart;
      eng.push(eng.now(), () => tryAcquire(w));
      return;
    }
  };

  const releaseAll = (s) => {
    for (const k of s.held) {
      if (locks.get(k) === s.id) locks.delete(k);
      wake(k);
    }
    s.held = [];
  };

  const abort = (s) => {
    if (s.waitingOn !== null) {
      const queue = waiters.get(s.waitingOn);
      if (queue) {
        const i = queue.indexOf(s.id);
        if (i >= 0) queue.splice(i, 1);
      }
      s.waitingOn = null;
      s.token++;
    }
    waitFor.delete(s.id);
    releaseAll(s);
    s.idx = 0;
    s.attempt++;
    if (s.attempt >= maxAttempts) { stats.failures++; s.done = true; return; }
    stats.retries++;
    const delay = backoffMs(s.attempt, { baseMs, factor, capMs, rand });
    eng.push(eng.now() + delay, () => { stats.attempts++; tryAcquire(s); });
  };

  // 沿等待边从持有者往回走，能走回自己就是环
  const formsCycle = (id) => {
    let cur = waitFor.get(id);
    while (cur !== undefined) {
      if (cur === id) return true;
      cur = waitFor.get(cur);
    }
    return false;
  };

  const tryAcquire = (s) => {
    if (s.done) return;
    if (s.idx >= s.keys.length) {
      stats.totalHoldMs += s.workMs;
      eng.push(eng.now() + s.workMs, () => {
        stats.commits++;
        releaseAll(s);
        s.done = true;
      });
      return;
    }
    const k = s.keys[s.idx];
    const owner = locks.get(k);
    if (owner === undefined || owner === s.id) {
      if (owner === undefined) locks.set(k, s.id);
      s.held.push(k);
      s.idx++;
      eng.push(eng.now() + lockCostMs, () => tryAcquire(s));
      return;
    }
    // 锁在别人手里：挂到等待队列，记等待边，安排超时
    s.waitingOn = k;
    s.waitStart = eng.now();
    waitFor.set(s.id, owner);
    let queue = waiters.get(k);
    if (!queue) waiters.set(k, (queue = []));
    queue.push(s.id);
    const token = ++s.token;
    if (timeoutMs < Infinity) {
      eng.push(eng.now() + timeoutMs, () => {
        if (!s.done && s.token === token && s.waitingOn === k) {
          stats.timeouts++;
          abort(s);
        }
      });
    }
    if (formsCycle(s.id)) {
      stats.deadlocks++;
      abort(s); // 牺牲请求方，与 InnoDB 杀受害者同理
    }
  };

  state.forEach((s) => eng.push(s.arriveMs, () => { stats.attempts++; tryAcquire(s); }));
  eng.run();
  stats.makespanMs = eng.now();
  return stats;
}

// 乐观锁仿真：不加锁，提交时比对版本号，变了就退避重试
export function simulateOptimistic({
  txns,
  seed = 1,
  baseMs = 20,
  factor = 2,
  capMs = 500,
  maxAttempts = 8,
}) {
  const rand = mulberry32(seed);
  const eng = createEngine();
  const version = new Map(); // key -> 版本号
  const stats = {
    commits: 0, failures: 0, conflicts: 0,
    retries: 0, attempts: 0, totalLatencyMs: 0, makespanMs: 0,
  };

  const runAttempt = (txn, attempt, startMs) => {
    stats.attempts++;
    const readVer = txn.keys.map((k) => version.get(k) ?? 0);
    eng.push(eng.now() + txn.workMs, () => {
      const ok = txn.keys.every((k, i) => (version.get(k) ?? 0) === readVer[i]);
      if (ok) {
        for (const k of txn.keys) version.set(k, (version.get(k) ?? 0) + 1);
        stats.commits++;
        stats.totalLatencyMs += eng.now() - startMs;
        return;
      }
      stats.conflicts++;
      if (attempt + 1 >= maxAttempts) { stats.failures++; return; }
      stats.retries++;
      const delay = backoffMs(attempt + 1, { baseMs, factor, capMs, rand });
      eng.push(eng.now() + delay, () => runAttempt(txn, attempt + 1, startMs));
    });
  };

  txns.forEach((txn) => {
    const arriveMs = txn.arriveMs ?? 0;
    eng.push(arriveMs, () => runAttempt(txn, 0, arriveMs));
  });
  eng.run();
  stats.makespanMs = eng.now();
  return stats;
}
