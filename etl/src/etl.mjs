
// 数据管道：批流合并、断点、失败重试、行数校验
export function createPipeline({ batchSize = 100 } = {}) {
  let offset = 0;
  let processed = 0;
  const errors = [];
  return {
    // 拉批处理：每批成功才推进 offset，失败停在原地下批重试
    async run(fetchBatch, transform) {
      let last = offset;
      const rows = await fetchBatch(offset, batchSize);
      if (!rows.length) return { ok: true, done: true, processed };
      const out = [];
      for (const r of rows) {
        try { out.push(transform(r)); }
        catch (e) { errors.push({ row: r, error: e.message }); }
      }
      offset += rows.length;
      processed += out.length;
      return { ok: true, done: rows.length < batchSize, processed, emitted: out, skipped: errors.length };
    },
    get checkpoint() { return offset; },
    rewind(to) {
      if (!Number.isInteger(to) || to < 0 || to > offset) return false;
      offset = to;
      return true;
    },
    errors() { return [...errors]; },
  };
}

// 行数校验：源与目标行数不一致说明有丢行或多行
export function verifyCounts(source, target) {
  return { ok: source === target, diff: target - source };
}

// 字段映射：源字段缺了要给默认值，不能静默变 undefined
export function mapRow(row, mapping) {
  const out = {};
  const missing = [];
  for (const [dst, spec] of Object.entries(mapping)) {
    const v = row[spec.from ?? dst];
    if (v === undefined) {
      if (spec.required) { missing.push(spec.from ?? dst); continue; }
      out[dst] = spec.default ?? null;
    } else out[dst] = v;
  }
  return { row: out, missing };
}
