
// 补数据工具：缺口由“任务实例表”的缺口定出，而不是按失败记录补。
//
// 两条路径必须分开：
//  - 失败重跑（retry）：只处理实例表里 status=failed 的那一天，覆盖“跑过但失败”的日期；
//  - 缺口补数（backfill）：找出参考日历上“从来没有实例行”的日期（周末根本没生成实例），
//    逐日幂等重放。即使把调度改成每天，旧的历史空缺也只有这个工具能补上。
//
// 目标表按营业日分区整体替换（replace partition）+ 行自然键去重 + 稳定指纹，
// 保证“同一份源数据跑两次，目标表完全一样”。

import crypto from 'node:crypto';
import { eachCivilDay } from '../../schedule/src/schedule.mjs';

// 实例表缺口：[from, to] 参考日历中，没有任何实例行（成功或失败都算“有实例”）的日期。
// 注意：失败的日期在实例表里有行，不会被这里算作缺口；周末无实例才会。
export function findInstanceGaps(instances, {
  from,
  to,
  dateField = 'bizDate',
} = {}) {
  if (!from || !to) throw new Error('findInstanceGaps 需要 from/to 日期键');
  const instanceDates = new Set();
  for (const inst of instances ?? []) {
    const d = inst?.[dateField];
    if (d) instanceDates.add(d);
  }
  const expectedDates = eachCivilDay(from, to);
  const gaps = expectedDates.filter((d) => !instanceDates.has(d));
  return {
    from,
    to,
    expectedDates,
    instanceDates: [...instanceDates].sort(),
    gaps,
    gapCount: gaps.length,
  };
}

// 失败重跑目标：实例表里出现过 failed 状态的日期（同一天多次尝试只算一天）。
// 这正是旧重跑逻辑“只补失败的那一天”的范围——它永远补不到从没生成过实例的周末。
export function failedDates(instances, {
  dateField = 'bizDate',
  statusField = 'status',
  failedStatuses = ['failed'],
} = {}) {
  const set = new Set();
  for (const inst of instances ?? []) {
    if (failedStatuses.includes(inst?.[statusField])) set.add(inst[dateField]);
  }
  return [...set].sort();
}

// 失败重试计划（与补数计划对照用）
export function createRetryPlan(instances, opts = {}) {
  const counts = new Map();
  for (const d of failedDates(instances, opts)) {
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return [...counts.entries()].map(([bizDate, failedAttempts]) => ({
    bizDate,
    reason: 'failed-instance',
    failedAttempts,
  }));
}

// 补数计划：仅由实例表缺口驱动，按日期升序逐日执行
export function createBackfillPlan(gapResultOrDates, { order = 'asc' } = {}) {
  const gaps = Array.isArray(gapResultOrDates) ? gapResultOrDates : gapResultOrDates?.gaps ?? [];
  const sorted = [...gaps].sort(order === 'asc' ? (a, b) => (a < b ? -1 : a > b ? 1 : 0) : (a, b) => (a > b ? -1 : a < b ? 1 : 0));
  return sorted.map((bizDate, seq) => ({ bizDate, seq: seq + 1, reason: 'instance-table-gap' }));
}

// 行自然键
export function rowKey(row, keyFields) {
  return keyFields.map((f) => String(row?.[f] ?? '')).join('|');
}

// 稳定序列化：对象键排序、数组保持顺序，保证同样内容产生同样指纹
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function contentFingerprint(rows, keyFields = ['id']) {
  const sorted = [...rows].sort((a, b) => rowKey(a, keyFields).localeCompare(rowKey(b, keyFields)));
  return crypto.createHash('sha256').update(stableStringify(sorted), 'utf8').digest('hex');
}

// 幂等目标表：
//  - replacePartition(bizDate, rows)：整分区原子式替换（重跑/补数最稳，不依赖历史状态）
//  - upsertPartition(bizDate, rows)：按自然键合并（行级幂等，重复键以新值覆盖）
//  - fingerprint()：全表内容指纹，用于验证“跑两次结果相同”
export function createTargetTable({ keyFields = ['id'] } = {}) {
  const partitions = new Map(); // bizDate -> Map<rowKey, row>

  return {
    keyFields,
    hasPartition(bizDate) {
      return partitions.has(bizDate);
    },
    partitionDates() {
      return [...partitions.keys()].sort();
    },
    partitionSize(bizDate) {
      return partitions.get(bizDate)?.size ?? 0;
    },
    replacePartition(bizDate, rows) {
      const map = new Map();
      for (const row of rows ?? []) map.set(rowKey(row, keyFields), row);
      partitions.set(bizDate, map);
      return { bizDate, rows: map.size, fingerprint: this.partitionFingerprint(bizDate) };
    },
    upsertPartition(bizDate, rows) {
      const map = partitions.get(bizDate) ?? new Map();
      for (const row of rows ?? []) map.set(rowKey(row, keyFields), row);
      partitions.set(bizDate, map);
      return { bizDate, rows: map.size, fingerprint: this.partitionFingerprint(bizDate) };
    },
    getPartition(bizDate) {
      return [...(partitions.get(bizDate)?.values() ?? [])];
    },
    // 全表快照：每行带上 bizDate，按分区日期 + 自然键确定性排序
    snapshot() {
      const out = [];
      for (const bizDate of [...partitions.keys()].sort()) {
        const rows = [...partitions.get(bizDate).values()].sort((a, b) => rowKey(a, keyFields).localeCompare(rowKey(b, keyFields)));
        for (const row of rows) out.push({ bizDate, ...row });
      }
      return out;
    },
    partitionFingerprint(bizDate) {
      return contentFingerprint(this.getPartition(bizDate), keyFields);
    },
    fingerprint() {
      return contentFingerprint(this.snapshot(), ['bizDate', ...keyFields]);
    },
  };
}

// 执行补数计划：逐日 extract(bizDate) -> transform(row) -> 整分区替换写入。
// 单日失败记录为 failed 实例并继续其余日期（可配 throwOnError 立即中止）。
export async function runBackfill(plan, {
  extract,
  transform = (r) => r,
  target,
  onInstance,
  now = () => Date.now(),
  throwOnError = false,
} = {}) {
  if (typeof extract !== 'function') throw new Error('runBackfill 需要 extract(bizDate)');
  if (!target) throw new Error('runBackfill 需要幂等 target');
  const instanceRecords = [];
  const results = [];

  for (const item of plan) {
    const startedAt = now();
    try {
      const sourceRows = await extract(item.bizDate);
      const output = [];
      for (const row of sourceRows ?? []) output.push(transform(row, item.bizDate));
      const write = target.replacePartition(item.bizDate, output);
      const record = {
        task: 'gap-backfill', bizDate: item.bizDate, reason: item.reason ?? 'instance-table-gap',
        status: 'success', rows: write.rows, fingerprint: write.fingerprint,
        startedAt, finishedAt: now(),
      };
      instanceRecords.push(record);
      onInstance?.(record);
      results.push({ ...item, ok: true, rows: write.rows, fingerprint: write.fingerprint });
    } catch (err) {
      const record = {
        task: 'gap-backfill', bizDate: item.bizDate, reason: item.reason ?? 'instance-table-gap',
        status: 'failed', error: err?.message ?? String(err), startedAt, finishedAt: now(),
      };
      instanceRecords.push(record);
      onInstance?.(record);
      results.push({ ...item, ok: false, error: record.error });
      if (throwOnError) throw err;
    }
  }

  return {
    results,
    instanceRecords,
    ok: results.every((r) => r.ok),
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    fingerprint: target.fingerprint(),
  };
}

// 单独的补数据工具入口：实例表 -> 缺口 -> 计划 -> 幂等执行
export function createBackfillTool({ target, extract, transform, dateField = 'bizDate' } = {}) {
  if (!target) throw new Error('createBackfillTool 需要 target');
  return {
    target,
    detectGaps(instances, { from, to }) {
      return findInstanceGaps(instances, { from, to, dateField });
    },
    planFromInstances(instances, { from, to }) {
      const gapResult = findInstanceGaps(instances, { from, to, dateField });
      return { gapResult, plan: createBackfillPlan(gapResult) };
    },
    async runPlan(plan, hooks = {}) {
      return runBackfill(plan, { extract, transform, target, ...hooks });
    },
    // 一步到位：检测缺口并补完。
    // 支持两种调用：backfillMissingDays(instances, { from, to, onInstance, ... })
    //            或 backfillMissingDays(instances, { from, to }, { onInstance, ... })
    async backfillMissingDays(instances, options = {}, hooks = {}) {
      const { from, to, ...optionHooks } = options;
      const { gapResult, plan } = this.planFromInstances(instances, { from, to });
      const run = await this.runPlan(plan, { ...optionHooks, ...hooks });
      return { gapResult, plan, run };
    },
    retryTargets(instances) {
      return createRetryPlan(instances, { dateField });
    },
  };
}
