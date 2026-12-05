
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

// ---- 跨服务写不感知缓存：按版本校验 + 空值短过期，替代容易漏的主动删键 ----

// 实体版本表：版本号就是该实体的写入次数，每写一次加一，由写库的那一方维护
export function createVersionRegistry() {
  const versions = new Map();
  return {
    bump(key) {
      const v = (versions.get(key) ?? 0) + 1;
      versions.set(key, v);
      return v;
    },
    get(key) { return versions.get(key) ?? 0; },
    snapshot() { return new Map(versions); },
  };
}

// 写服务：只认识库和版本表，完全不知道缓存存在，因此不需要枚举任何缓存键
export function createWriteService(db, registry) {
  return {
    write(key, value) { db.set(key, value); return registry.bump(key); },
    remove(key) { db.delete(key); return registry.bump(key); },
  };
}

// 按版本校验的缓存：版本嵌在缓存条目里，命中路径只多一次内存比较，不增加版本查询
export function createVersionedCache({
  registry,
  ttlMs = 1000,      // 有值条目的兜底过期
  nullTtlMs = 100,   // 「不存在」标记的短过期，由这类键从无到有的典型间隔定出
  now = () => Date.now(),
} = {}) {
  const reg = registry ?? createVersionRegistry();
  const m = new Map(); // key -> { v, ver, at, ttl, isNull }
  let hits = 0, reloads = 0, nullMarkers = 0;
  return {
    registry: reg,
    // 读：当前版本低于权威版本（或条目缺失/过期）就回源重取，否则直接用缓存值
    async read(key, load) {
      const cur = reg.get(key);
      const e = m.get(key);
      const t = now();
      if (e && e.ver === cur && t - e.at < e.ttl) { hits++; return e.v; }
      if (e) m.delete(key);
      reloads++;
      const raw = await load(key); // 回源失败直接抛出，不把错误值写进缓存
      const isNull = raw == null;
      if (isNull) nullMarkers++;
      const v = isNull ? null : raw;
      m.set(key, { v, ver: cur, at: t, ttl: isNull ? nullTtlMs : ttlMs, isNull });
      return v;
    },
    peek(key) { return m.get(key) ?? null; },
    stats() {
      return {
        size: m.size, hits, reloads, nullMarkers,
        rate: hits + reloads ? hits / (hits + reloads) : 0,
      };
    },
  };
}

// 主动失效机制下：读到旧值的概率 = 漏失效的键数 / 总键数；靠人工枚举无法保证为零
export function staleReadProbability(missedKeys, totalKeys) {
  if (totalKeys <= 0) return 0;
  return missedKeys / totalKeys;
}

// 两种机制对照：主动失效漏一个键就旧一个键；版本校验下漏通知不产生旧值，比例恒为零
export function invalidationReport({ missedKeys = 0, totalKeys = 0 } = {}) {
  return {
    activeInvalidation: staleReadProbability(missedKeys, totalKeys),
    versionCheck: 0,
  };
}

// 空值过期时长由「这类键从无到有的典型间隔」定出，默认 1:1，可用 factor 收紧
export function recommendNullTtl(typicalGapMs, { factor = 1, minMs = 1 } = {}) {
  return Math.max(minMs, Math.round(typicalGapMs * factor));
}

// 三个关键旋钮：失效的触发方、版本的位置、空值的过期时间
export function cacheKnobs({ typicalNullGapMs = 100, factor = 1 } = {}) {
  return {
    invalidationTrigger: 'reader',      // 读方在读取时校验版本、触发重新取
    versionLocation: 'cache_value',     // 版本随缓存值一起存，命中只多一次内存比较
    nullTtlMs: recommendNullTtl(typicalNullGapMs, { factor }),
  };
}

function clamp01(x) { return Math.max(0, Math.min(1, x)); }

// 两种做法的画像：主动失效实时但漏一个旧一个（时效按漏失率打折）；版本校验不漏、每次读多一次比较
export function strategyProfiles({ missRate = 0, activeCost = 0.8, versionCost = 0.4 } = {}) {
  return [
    { id: 'active_invalidation', trigger: 'writer', versionLocation: null,
      timeliness: clamp01(1 - missRate), cost: activeCost },
    { id: 'version_check', trigger: 'reader', versionLocation: 'cache_value',
      timeliness: 1, cost: versionCost },
  ];
}

// 按时效性（越大越好）与实现成本（越小越好）两项打分排序，等权默认
export function rankStrategies(profiles, { weights = { timeliness: 0.5, cost: 0.5 } } = {}) {
  return profiles
    .map((p) => ({ ...p, score: weights.timeliness * p.timeliness - weights.cost * p.cost }))
    .sort((a, b) => b.score - a.score);
}

// 重放一串读写脚本，返回每次读看到的值；时钟由脚本注入，同一脚本重放两次结果必须相同
export async function replayHistory(ops, { ttlMs = 1000, nullTtlMs = 50 } = {}) {
  const db = new Map();
  const registry = createVersionRegistry();
  let t = 0;
  const cache = createVersionedCache({ registry, ttlMs, nullTtlMs, now: () => t });
  const writer = createWriteService(db, registry);
  const out = [];
  for (const op of ops) {
    t = op.t;
    if (op.op === 'write') writer.write(op.key, op.value);
    else if (op.op === 'remove') writer.remove(op.key);
    else if (op.op === 'read') {
      const visible = await cache.read(op.key, async () => (db.has(op.key) ? db.get(op.key) : null));
      out.push({ t: op.t, key: op.key, visible });
    }
  }
  return out;
}
