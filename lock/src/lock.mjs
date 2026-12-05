
// 分布式锁：租约、续期、看门狗、可重入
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
