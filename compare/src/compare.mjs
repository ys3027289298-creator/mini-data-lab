
// 对比：集合差异、口径对齐、漂移检测
//
// 相等的定义：两个对象相等当且仅当键集合相同、且每个键的值都相等。
// 比较单位是键，不是序列化后的整串文本——字段插入顺序不同不算变更。
// 三条口径：
// 1. 粒度：取两边键的并集逐个比，新增键、删除键都要报出来，只遍历一侧会漏；
// 2. 空与缺失：键是否存在用 hasOwn 判断，绝不做真值判断。0 和 '' 是实打实的值，
//    「有值 -> 空值」（changed）和「本来就没这个键」（added/removed）是两回事；
// 3. 类型归一：一边数字一边字符串、看着一样时，按字段的声明类型先归一化再比，
//    没有声明类型就保持严格比较，类型不同即变更。
// 取舍：严格比较准确但会把格式差异报成变更，所以归一化只在 schema 声明了类型时
// 生效；不能用「有没有值」替代相等判断，否则 0 和非零的差异会被一起吞掉。
export function diff(before, after, key, { types = {} } = {}) {
  const b = new Map(before.map((x) => [x[key], x]));
  const a = new Map(after.map((x) => [x[key], x]));
  const added = [...a.keys()].filter((k) => !b.has(k));
  const removed = [...b.keys()].filter((k) => !a.has(k));
  const changed = [];
  for (const [k, va] of a) {
    const vb = b.get(k);
    if (!vb) continue;
    // 并集 + 排序：任一侧的字段顺序都不影响输出，同一对版本比两次清单一致
    const fields = [...new Set([...Object.keys(vb), ...Object.keys(va)])]
      .filter((f) => f !== key)
      .sort();
    const details = [];
    for (const f of fields) {
      const inB = Object.prototype.hasOwnProperty.call(vb, f);
      const inA = Object.prototype.hasOwnProperty.call(va, f);
      if (inB && !inA) {
        details.push({ field: f, kind: 'removed', before: vb[f], after: undefined });
        continue;
      }
      if (!inB && inA) {
        // 值是 null 也算「键存在」：缺失键和空值在这里就分开了
        details.push({ field: f, kind: 'added', before: undefined, after: va[f] });
        continue;
      }
      const [x, y] = normalize(f, vb[f], va[f], types);
      if (!valueEqual(x, y)) {
        details.push({ field: f, kind: 'changed', before: vb[f], after: va[f] });
      }
    }
    if (details.length) changed.push({ key: k, fields: details.map((d) => d.field), details });
  }
  return { added, removed, changed };
}

// 归一化规则由字段的声明类型定出；未声明的字段原样返回，交给严格比较
function normalize(field, x, y, types) {
  switch (types[field]) {
    case 'number':
      return [Number(x), Number(y)];
    case 'string':
      return [String(x), String(y)];
    case 'boolean':
      return [boolOf(x), boolOf(y)];
    default:
      return [x, y];
  }
}

// 不用 Boolean(v)：'false' 会被转成 true，显式枚举可接受的写法
function boolOf(v) {
  if (v === true || v === 'true' || v === 1) return true;
  if (v === false || v === 'false' || v === 0) return false;
  return v;
}

// NaN !== NaN 会把两个 NaN 判成变更，归一化出 NaN 说明两边都不是合法数字，视为相等
function valueEqual(x, y) {
  return x === y || (Number.isNaN(x) && Number.isNaN(y));
}

// 口径：两边字段名不同但意思一样，要先映射再比，否则全是「变了」
export function align(row, mapping) {
  const out = {};
  for (const [from, to] of Object.entries(mapping)) {
    if (row[from] !== undefined) out[to] = row[from];
  }
  for (const [k, v] of Object.entries(row)) if (!(k in mapping)) out[k] = v;
  return out;
}

// 漂移：分布变了但总量没变，只看总量发现不了，要看分位
export function drift(before, after, q = [0.5, 0.9, 0.99]) {
  const pick = (arr, p) => {
    const s = [...arr].sort((a, b) => a - b);
    if (!s.length) return null;
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  };
  return q.map((p) => ({ q: p, before: pick(before, p), after: pick(after, p) }));
}

// 显著性：样本太少时差异可能只是噪声，要算一个粗略的门槛
export function significant(a, b, { minSamples = 30, relative = 0.05 } = {}) {
  if (a.length < minSamples || b.length < minSamples) return { significant: false, reason: 'too_few' };
  const ma = a.reduce((x, y) => x + y, 0) / a.length;
  const mb = b.reduce((x, y) => x + y, 0) / b.length;
  const base = Math.max(Math.abs(ma), 1e-9);
  const rel = Math.abs(mb - ma) / base;
  return { significant: rel >= relative, relative: rel };
}
