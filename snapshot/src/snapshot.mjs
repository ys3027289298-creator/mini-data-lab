
// 快照：创建、差异、恢复顺序、保留
export function create(id, state, { now = () => Date.now() } = {}) {
  return { id, at: now(), hash: hashOf(state), state: JSON.parse(JSON.stringify(state)) };
}

function hashOf(obj) {
  const s = JSON.stringify(obj);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

// 差异：两次快照之间改了哪些键，值相同的键不算变更
export function diff(a, b, keys) {
  const out = [];
  for (const k of keys) {
    const x = a.state?.[k], y = b.state?.[k];
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ key: k, from: x, to: y });
  }
  return out;
}

// 恢复：必须按时间正序应用，倒序会得到不一样的结果
export function restore(snapshots, { upto = null } = {}) {
  const sorted = [...snapshots].sort((a, b) => a.at - b.at);
  const chain = upto === null ? sorted : sorted.filter((s) => s.at <= upto);
  let state = {};
  for (const s of chain) state = { ...state, ...s.state };
  return { state, applied: chain.length };
}

// 保留：同一个键的旧快照可以丢，但被引用的不能丢
export function prune(snapshots, { keepPerKey = 3, referenced = [], keyOf = (s) => s.key ?? s.id } = {}) {
  const ref = new Set(referenced);
  // 用快照对象本身做集合元素，不能用 id：同一个键下的快照 id 可能重复，
  // 用 id 做集合会把整组都当成「已保留」。
  const keep = new Set();
  const groups = new Map();
  for (const s of [...snapshots].sort((a, b) => b.at - a.at)) {
    if (ref.has(s.id)) keep.add(s);
    const k = keyOf(s);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  for (const list of groups.values()) list.slice(0, keepPerKey).forEach((s) => keep.add(s));
  return {
    keep: snapshots.filter((s) => keep.has(s)).map((s) => s.id),
    drop: snapshots.filter((s) => !keep.has(s)).map((s) => s.id),
  };
}
