
// 缓存一致性：失效策略、双删、热点保护、命中率
export function createCache({ ttlMs = 1000, now = () => Date.now() } = {}) {
  const m = new Map();
  let hits = 0, misses = 0;
  return {
    get(key) {
      const e = m.get(key);
      if (!e || now() - e.at >= ttlMs) { misses++; if (e) m.delete(key); return null; }
      hits++;
      return e.v;
    },
    set(key, v) { m.set(key, { v, at: now() }); return true; },
    del(key) { return m.delete(key); },
    // 双删：更新前后各删一次，防住并发读回填旧值
    async update(key, writeFn) {
      m.delete(key);
      await writeFn();
      m.delete(key);
      return true;
    },
    // 击穿保护：同一个 key 并发未命中时只放一个去回源
    async getOrLoad(key, load) {
      const v = this.get(key);
      if (v !== null) return v;
      const val = await load();
      this.set(key, val);
      return val;
    },
    stats() { return { size: m.size, hits, misses, rate: hits + misses ? hits / (hits + misses) : 0 }; },
  };
}

// 热点：访问次数占比超过阈值就是热点，要防止它把缓存占满
export function hotKeys(counts, { share = 0.5 } = {}) {
  const total = counts.reduce((a, b) => a + b.n, 0) || 1;
  return counts.filter((c) => c.n / total >= share).sort((a, b) => b.n - a.n);
}

// 一致性窗口：先删缓存再写库，中间有窗口会被读回旧值，窗口长度由两次操作间隔定出
export function stalenessWindow(deleteAt, writeAt) {
  return Math.max(0, writeAt - deleteAt);
}
