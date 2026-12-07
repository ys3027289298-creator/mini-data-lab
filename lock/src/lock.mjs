
// 分布式锁：租约、续期、看门狗、可重入
// 用户维度行锁：增量写宽表时，并发写按 userId 加锁，粒度到用户行——
// 同一用户的写串行（读-改-写不丢更新），不同用户互不阻塞。
export function createLock({ ttlMs = 1000, now = () => Date.now() } = {}) {
  const holders = new Map();
  return {
    // 抢锁：谁先到谁拿，已持有者可以重入
    acquire(key, owner) {
      const cur = holders.get(key);
      const t = now();
      if (cur && cur.expireAt > t && cur.owner !== owner) {
        return { ok: false, reason: 'held', owner: cur.owner, left: cur.expireAt - t };
      }
      const depth = cur && cur.owner === owner && cur.expireAt > t ? cur.depth + 1 : 1;
      holders.set(key, { owner, expireAt: t + ttlMs, depth });
      return { ok: true, depth };
    },
    // 释放要按重入深度减，减到 0 才真释放
    release(key, owner) {
      const cur = holders.get(key);
      if (!cur || cur.owner !== owner) return { ok: false, reason: 'not_owner' };
      cur.depth--;
      if (cur.depth <= 0) { holders.delete(key); return { ok: true, released: true }; }
      return { ok: true, released: false, depth: cur.depth };
    },
    // 续期：只有持有者能续，续期时长不能超过租约
    renew(key, owner, extraMs = ttlMs) {
      const cur = holders.get(key);
      if (!cur || cur.owner !== owner) return { ok: false, reason: 'not_owner' };
      if (cur.expireAt <= now()) return { ok: false, reason: 'expired' };
      cur.expireAt = now() + Math.min(extraMs, ttlMs);
      return { ok: true, expireAt: cur.expireAt };
    },
    // 过期自动失效，别人可以抢
    isHeld(key) {
      const cur = holders.get(key);
      return !!cur && cur.expireAt > now();
    },
    get(key) { return holders.get(key) ?? null; },
  };
}

// 用户行锁的键：统一 user: 前缀，锁粒度明确落在用户维度；空 id 直接拒绝
export function userLockKey(userId) {
  if (userId === null || userId === undefined || String(userId).trim() === '') {
    throw new Error('用户维度行锁需要非空 userId');
  }
  return `user:${String(userId).trim()}`;
}

// 在租约锁上包一层用户口径：抢的是 user:<id> 这一行的锁，
// TTL、续期、重入深度、持有者校验全部沿用 createLock，
// 对应多实例部署时数据库行锁 / 分布式锁的用法。
export function createUserLocks(options = {}) {
  const lock = createLock(options);
  return {
    acquireUser(userId, owner) { return lock.acquire(userLockKey(userId), owner); },
    releaseUser(userId, owner) { return lock.release(userLockKey(userId), owner); },
    renewUser(userId, owner, extraMs) { return lock.renew(userLockKey(userId), owner, extraMs); },
    isUserHeld(userId) { return lock.isHeld(userLockKey(userId)); },
    keyOf: userLockKey,
    lock,
  };
}

// 增量写宽表：新用户注册后立刻 upsert 一行，不再等每天一次的全量重建
// （旧链路新用户最长 24 小时才进宽表，期间特征全空）。
// 并发写用「每用户一条 Promise 链」做进程内行锁：同一用户的写临界区串行，
// 不同用户的链互不等待。生产环境对应的是数据库行锁（FOR UPDATE / 唯一键 upsert）。
export function createIncrementalWideTable({ now = () => Date.now() } = {}) {
  const rows = new Map();      // userId(String) -> 行
  const log = [];              // 写入日志
  const chains = new Map();    // userKey -> 该用户排队链的尾节点
  const active = new Map();    // userKey -> 临界区内写数
  const peak = new Map();      // userKey -> 峰值并发（行锁保证同一用户恒为 1）

  function withUserRowLock(userId, task) {
    const key = userLockKey(userId);
    const prev = chains.get(key) ?? Promise.resolve();
    // 链上每个任务在前一个任务结束后才执行；任务失败也不断掉链
    const run = prev.then(async () => {
      const n = (active.get(key) ?? 0) + 1;
      active.set(key, n);
      peak.set(key, Math.max(peak.get(key) ?? 0, n));
      try {
        return await task();
      } finally {
        active.set(key, n - 1);
      }
    });
    const tail = run.then(() => undefined, () => undefined);
    chains.set(key, tail);
    // 没有后续排队时把链清掉，下次写从空链开始
    tail.finally(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  }

  async function upsertUser(row, { owner = 'wide-table-writer', holdMs = 0 } = {}) {
    const userId = row?.userId ?? row?.id;
    if (userId === null || userId === undefined) {
      throw new Error('宽表行必须带 userId 或 id');
    }
    return withUserRowLock(userId, async () => {
      if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs));
      const key = String(userId);
      const existing = rows.get(key);
      const ts = now();
      // 读-改-写整体在用户行锁内：并发更新按字段合并，不会互相覆盖丢字段
      const next = existing
        ? { ...existing, ...row, userId: existing.userId, updatedAt: ts }
        : { ...row, userId: key, createdAt: ts, updatedAt: ts };
      rows.set(key, next);
      const entry = { at: ts, userId: key, op: existing ? 'update' : 'insert', owner };
      log.push(entry);
      return { ok: true, op: entry.op, userId: key, row: next, lockKey: userLockKey(userId) };
    });
  }

  return {
    // 注册即写：注册流程里直接落占位行，行为特征之后随事件增量补
    registerUser(user, options) {
      return upsertUser({ ...user, registeredAt: now() }, options);
    },
    upsertUser,
    get(userId) { return rows.get(String(userId)) ?? null; },
    get size() { return rows.size; },
    writeLog() { return log.map((e) => ({ ...e })); },
    concurrency() {
      return { active: Object.fromEntries(active), peak: Object.fromEntries(peak) };
    },
    reset() {
      rows.clear();
      log.length = 0;
      chains.clear();
      active.clear();
      peak.clear();
    },
  };
}
