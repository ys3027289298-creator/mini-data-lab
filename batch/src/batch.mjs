
// 批量写入：分批、幂等、失败隔离、大小上限
export function createBatcher({ batchSize = 100, maxBytes = 1_000_000 } = {}) {
  const buf = [];
  let bytes = 0;
  return {
    add(row, size = 100) {
      if (buf.length >= batchSize || bytes + size > maxBytes) {
        return { ok: false, reason: 'full', shouldFlush: true };
      }
      buf.push(row);
      bytes += size;
      return { ok: true, n: buf.length };
    },
    flush() {
      const out = buf.splice(0);
      bytes = 0;
      return out;
    },
    get size() { return buf.length; },
  };
}

// 批量失败：一条坏数据不该让整批回滚，要逐条重试或跳过
export function insertWithFallback(batch, insertOne, batchInsert) {
  // 整批插入要真的跑，否则 try 永远不会抛错
  if (batchInsert) {
    try { batchInsert(batch); return { ok: true, inserted: batch.length, mode: 'batch' }; }
    catch { /* 落到逐条 */ }
  }
  const failed = [];
  let ok = 0;
  for (const r of batch) {
    try { insertOne(r); ok++; }
    catch (e) { failed.push({ row: r, error: e.message }); }
  }
  return { ok: failed.length === 0, inserted: ok, failed: failed.length, mode: 'row', details: failed };
}

// 幂等键：批量重放要能识别已写入的，否则会重复
export function keyOf(row, fields) {
  return fields.map((f) => String(row[f] ?? '')).join('|');
}

export function dedupeRows(rows, fields) {
  const seen = new Set();
  const kept = [], dup = [];
  for (const r of rows) {
    const k = keyOf(r, fields);
    if (seen.has(k)) dup.push(r);
    else { seen.add(k); kept.push(r); }
  }
  return { kept, dup };
}
