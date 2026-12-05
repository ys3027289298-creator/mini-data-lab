
// 分区：按时间切分、路由、建删、跨区查询裁剪
export function createPartitions({ unit = 'day', prefix = 'p' } = {}) {
  const made = [];
  return {
    nameFor(ts) {
      const d = new Date(ts);
      if (unit === 'month') return `${prefix}_${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      if (unit === 'year') return `${prefix}_${d.getUTCFullYear()}`;
      return `${prefix}_${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
    },
    ensure(ts) {
      const n = this.nameFor(ts);
      if (!made.includes(n)) made.push(n);
      return n;
    },
    list() { return [...made]; },
    // 按范围裁剪：只扫落在范围内的分区
    plan(from, to) {
      const out = [];
      const step = unit === 'month' ? 31 * 86400000 : unit === 'year' ? 365 * 86400000 : 86400000;
      for (let t = from; t <= to; t += step) {
        const n = this.nameFor(t);
        if (!out.includes(n)) out.push(n);
      }
      return out;
    },
  };
}

// 分区数量上限：太多会拖慢元数据查询，超过要合并或归档
export function tooMany(count, { max = 1000 } = {}) {
  return { tooMany: count > max, count, max };
}

// 分区裁剪调优模型（键对齐 / 统计刷新 / 宽限分区 / 迁移并发 / 粒度取舍 / 范围vs哈希 / 重放确定性）
export * from './tuning.mjs';
