
// 去重：滑动窗口、布隆近似、精确集合
export function createWindow({ windowMs, now = () => Date.now() } = {}) {
  const items = new Map();
  return {
    // 窗口内重复返回 false，过期后可以再次出现
    accept(key) {
      const t = now();
      for (const [k, at] of items) if (t - at >= windowMs) items.delete(k);
      if (items.has(key)) return false;
      items.set(key, t);
      return true;
    },
    get size() { return items.size; },
  };
}

// 布隆过滤器：只会误判存在，不会误判不存在
export function createBloom({ bits = 64, hashes = 3 } = {}) {
  const buf = new Uint8Array(bits);
  const idxOf = (s, i) => {
    let h = 0x811c9dc5 ^ (i * 0x9e3779b9);
    const str = String(s);
    for (let j = 0; j < str.length; j++) { h ^= str.charCodeAt(j); h = Math.imul(h, 16777619) >>> 0; }
    return h % bits;
  };
  return {
    add(key) { for (let i = 0; i < hashes; i++) buf[idxOf(key, i)] = 1; },
    has(key) { for (let i = 0; i < hashes; i++) if (!buf[idxOf(key, i)]) return false; return true; },
    get fill() { return buf.reduce((a, b) => a + b, 0) / bits; },
  };
}

// 精确集合去重，内存占用与元素数成正比
export function dedupeExact(items, keyOf = (x) => x) {
  const seen = new Set();
  const kept = [];
  const dropped = [];
  for (const it of items) {
    const k = keyOf(it);
    if (seen.has(k)) dropped.push(it);
    else { seen.add(k); kept.push(it); }
  }
  return { kept, dropped };
}
