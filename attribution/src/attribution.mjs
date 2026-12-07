
// 归因：末次、首次、线性、去重
export function lastTouch(path) {
  return path.length ? path[path.length - 1] : null;
}

export function firstTouch(path) {
  return path.length ? path[0] : null;
}

// 线性：按触点数量均分，重复触点只算一次
export function linear(path, amount = 1) {
  const uniq = [...new Set(path)];
  if (!uniq.length) return { credits: {}, total: 0 };
  const each = amount / uniq.length;
  const credits = {};
  for (const c of uniq) credits[c] = each;
  return { credits, total: uniq.length * each };
}

// 去重：同一次会话里重复曝光同一渠道不该重复计功
export function dedupeBySession(path, sessionOf) {
  const seen = new Set();
  return path.filter((c) => {
    const k = `${sessionOf(c)}|${c.channel}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
