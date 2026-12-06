
// 空值语义：IN、NOT IN、内连接在 NULL 上走三值逻辑，与直觉不同
// 改写前先确认列的可空性，可空列的过滤要显式处理空值

const isNull = (v) => v === null || v === undefined;

// IN：命中只看相等，NULL 既不命中也不报错
export function inMatch(value, keys) {
  if (isNull(value)) return false;
  return keys.some((k) => !isNull(k) && k === value);
}

// NOT IN：只要列表里有一个 NULL，结果整体为 UNKNOWN，等价于一行都不返回
export function notInMatch(value, keys) {
  if (isNull(value)) return false;
  if (keys.some(isNull)) return false;
  return !keys.includes(value);
}

// 内连接：连接键为 NULL 的行在两侧都被丢弃，不会出现在结果里
export function innerJoin(left, right, keyOf = (r) => r.key) {
  const map = new Map();
  for (const r of right) {
    const k = keyOf(r);
    if (isNull(k)) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  const out = [];
  for (const l of left) {
    const k = keyOf(l);
    if (isNull(k)) continue;
    for (const r of map.get(k) ?? []) out.push({ left: l, right: r });
  }
  return out;
}

// 可空性检查：连接列可空时 IN 改连接并不安全，必须先显式过滤
export function rewriteSafety({ leftNullable, rightNullable } = {}) {
  if (leftNullable || rightNullable) {
    return { safe: false, reason: 'nullable_join_key', fix: '连接前对两列加 is not null' };
  }
  return { safe: true, reason: 'not_null' };
}

// 统计被空值丢掉的行：改写前后行数对不上时先查这里
export function droppedNulls(rows, keyOf = (r) => r.key) {
  const dropped = rows.filter((r) => isNull(keyOf(r)));
  return { dropped: dropped.length, kept: rows.length - dropped.length };
}

// 显式归一：可空列过滤统一落成「相等且非空」，避免各处口径不一
export function explicitKey(value) {
  return isNull(value) ? { matched: false, reason: 'null_filtered' } : { matched: true, key: value };
}
