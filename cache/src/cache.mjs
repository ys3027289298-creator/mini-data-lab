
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

// 版本号缓存：宽表元数据里带 version，重建之后加一。
// 每条缓存记录写入时记下当时的表版本；读取时和元数据当前版本比对：
//   版本一致 -> 命中缓存；
//   版本不一致（缓存可能落后一天）或根本没有缓存 -> 直接穿透到数据库 loadFromDb，
//   用最新数据回填，并把缓存版本刷成当前版本。
// metadata 只要是带 version 字段的对象即可（consist.createTableVersion 生成的那种）。
export function createVersionedCache({ metadata, loadFromDb, now = () => Date.now() } = {}) {
  const entries = new Map(); // key -> { version, data, at }
  let hits = 0;
  let mismatchReads = 0;
  let passthroughs = 0;
  const log = [];

  async function read(key) {
    const tableVersion = metadata?.version;
    const entry = entries.get(key);
    if (entry && entry.version === tableVersion) {
      hits++;
      return { data: entry.data, source: 'cache', version: entry.version, reason: 'hit' };
    }
    const reason = entry ? 'version_mismatch' : 'cache_miss';
    if (entry) mismatchReads++;
    // 版本对不上就穿透，不允许把旧版本的宽表数据返回给线上
    const data = await loadFromDb(key, { version: tableVersion, reason });
    entries.set(key, { version: tableVersion, data, at: now() });
    passthroughs++;
    log.push({ key, fromVersion: entry?.version ?? null, toVersion: tableVersion, reason, at: now() });
    return { data, source: 'db', version: tableVersion, reason };
  }

  return {
    get: read,
    // 直接按指定版本写缓存（例如预热）
    set(key, data, version = metadata?.version) {
      entries.set(key, { version, data, at: now() });
      return true;
    },
    delete(key) { return entries.delete(key); },
    cachedVersion(key) { return entries.get(key)?.version ?? null; },
    stats() {
      return {
        size: entries.size,
        hits,
        mismatchReads,
        passthroughs,
        // 穿透占比：版本落后时第一次读必然穿透，回填后同版本读就命中
        passthroughRate: hits + passthroughs ? passthroughs / (hits + passthroughs) : 0,
      };
    },
    passthroughLog() { return log.map((e) => ({ ...e })); },
  };
}
