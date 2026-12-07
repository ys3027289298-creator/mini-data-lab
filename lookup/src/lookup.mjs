
// 字典映射：查找、缺失、多值、缓存
export function get(dict, key, fallback = null) {
  return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : fallback;
}

// 批量：一次查一批，缺失的单独列出，方便回源
export function batch(dict, keys) {
  const hit = {}, miss = [];
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(dict, k)) hit[k] = dict[k];
    else miss.push(k);
  }
  return { hit, miss };
}

// 多值：一个键对应多个值时要保留顺序，去重但不打乱
export function multi(dict, key) {
  const list = dict[key] ?? [];
  const seen = new Set();
  return list.filter((v) => (seen.has(v) ? false : (seen.add(v), true)));
}

// 命中率：命中数除以请求数，这个量低于阈值就该换缓存策略
export function hitRate(hits, total) {
  if (!total) return { rate: 0 };
  return { rate: Math.round((hits / total) * 1000) / 1000 };
}
