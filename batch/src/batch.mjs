
// 批量写入：分批、幂等、失败隔离、大小上限、导入策略
import { createHash } from 'node:crypto';
import { replicationCapacity } from '../../replica/src/replica.mjs';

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

// ---------------------------------------------------------------------------
// 导入策略：批大小、失败重试粒度、写入速率上限
//
// 两个观测点用来标定模型（row = 200 万）：
//   逐条插入 6 小时；改批量后 40 分钟；单次网络往返 5ms。
// 由「批量耗时 = 批次数 × (往返 + 提交) + 行数 × 单行处理」反解出
//   每次提交 4.6ms、单行处理 1.195ms（推导见 README）。
// ---------------------------------------------------------------------------
export const IMPORT_POLICY = Object.freeze({
  rows: 2_000_000,
  rttMs: 5,                    // 单次网络往返
  commitMs: 4.6,               // 单次事务提交（批量后按批摊薄）
  perRowMs: 1.195,             // 单行 CPU/索引维护（按 200B 窄行标定）
  baseRowBytes: 200,           // 标定用的参考行宽
  lagBudgetMs: 2_000,          // 从库可接受的落后上限
  replicaApplyRowsPerSec: 1_800, // 从库原始重放能力
  readReserve: 0.5,            // 读流量占走的能力比例，写入只能用剩下的一半
  maxBytesPerBatch: 320_000,   // 字节上限：1600 行 × 200B
  savepointMsPerRow: 0.05,     // 逐行 savepoint 的额外开销
  validationMsPerRow: 0.3,     // 应用层批量接口的业务校验
  fileCopyMsPerRow: 0.05,      // 文件导入工具的单行装载
  fileStartupMs: 60_000,       // 文件导入的启动/收尾
  fileValidationCoverage: 0.4, // 文件路径只覆盖结构/类型校验
  maxRetryAttempts: 3,
});

function policyWith(overrides = {}) {
  return { ...IMPORT_POLICY, ...overrides };
}

// 单行处理时间按实际行宽缩放：宽行更贵，不能只按条数分批
export function rowTimeMs(rowBytes = IMPORT_POLICY.baseRowBytes, overrides = {}) {
  const p = policyWith(overrides);
  if (!(rowBytes >= 0)) return Infinity;
  return p.perRowMs * (rowBytes / p.baseRowBytes);
}

// 逐条插入：每一行一次往返 + 一次提交
export function singleRowImportMs(rows = IMPORT_POLICY.rows, overrides = {}) {
  const p = policyWith(overrides);
  const perRow = rowTimeMs(p.baseRowBytes, p);
  return rows * (p.rttMs + p.commitMs + perRow);
}

// 批量插入：批次数 × 单批固定开销 + 总行数 × 单行处理
export function batchedImportMs(rows = IMPORT_POLICY.rows, batchSize, overrides = {}) {
  const p = policyWith(overrides);
  if (!(batchSize > 0)) return Infinity;
  const perRow = rowTimeMs(p.baseRowBytes, p);
  const batches = Math.ceil(rows / batchSize);
  return batches * (p.rttMs + p.commitMs) + rows * perRow;
}

// 批的三道上限取最小：单批耗时 ≤ 复制延迟预算、单批字节 ≤ 上限、单批突发 ≤ 延迟预算×重放速率
export function batchSizeLimit(overrides = {}) {
  const p = policyWith(overrides);
  const perRow = rowTimeMs(p.baseRowBytes, p);
  const cap = replicationCapacity({
    applyRowsPerSec: p.replicaApplyRowsPerSec,
    readReserve: p.readReserve,
    lagBudgetMs: p.lagBudgetMs,
  });
  if (!cap) throw new TypeError('replicationCapacity 参数非法');
  const byTime = Math.floor((p.lagBudgetMs - p.rttMs - p.commitMs) / perRow);
  const byBytes = Math.floor(p.maxBytesPerBatch / p.baseRowBytes);
  const byBurst = Math.floor(cap.maxRowsInWindow);
  return {
    byTime: Math.max(0, byTime),
    byBytes: Math.max(0, byBytes),
    byBurst: Math.max(0, byBurst),
    batchSize: Math.max(1, Math.min(byTime, byBytes, byBurst)),
  };
}

// 完整导入计划：三个数（批大小、重试粒度、速率上限）与推导过程
export function chooseImportPolicy(overrides = {}) {
  const p = policyWith(overrides);
  const replica = replicationCapacity({
    applyRowsPerSec: p.replicaApplyRowsPerSec,
    readReserve: p.readReserve,
    lagBudgetMs: p.lagBudgetMs,
  });
  if (!replica) throw new TypeError('replicationCapacity 参数非法');
  const limits = batchSizeLimit(p);
  const batchSize = limits.batchSize;
  const perRow = rowTimeMs(p.baseRowBytes, p);
  const batchMs = p.rttMs + p.commitMs + batchSize * perRow;
  const replayMs = batchSize / replica.writeRowsPerSec * 1000;
  const importMs = batchedImportMs(p.rows, batchSize, p);
  const singleMs = singleRowImportMs(p.rows, p);
  // 与两个观测点的相对误差，证明三数在 20% 内
  const calibration = {
    single: Math.abs(singleMs - 6 * 3600 * 1000) / (6 * 3600 * 1000),
    batch: Math.abs(importMs - 40 * 60 * 1000) / (40 * 60 * 1000),
  };
  return {
    batchSize,
    byteLimit: batchSize * p.baseRowBytes,
    retryGranularity: 'row',
    maxRetryAttempts: p.maxRetryAttempts,
    rateCapRowsPerSec: replica.writeRowsPerSec,
    batchMs,
    replayMs,
    importMs,
    singleMs,
    limits,
    replica,
    calibration,
    policy: p,
  };
}

// 按行宽重算一次批大小与单批耗时：窄表按条数，宽表必须按字节截断
export function planForRowWidth(rowBytes, overrides = {}) {
  const p = policyWith(overrides);
  const perRow = rowTimeMs(rowBytes, p);
  const rowsByBytes = Math.floor(p.maxBytesPerBatch / rowBytes);
  const byteBatchMs = rowsByBytes > 0 ? p.rttMs + p.commitMs + rowsByBytes * perRow : 0;
  // 反例对照：固定 1600 条、不看行宽
  const fixedRows = Math.floor(p.maxBytesPerBatch / p.baseRowBytes);
  const fixedBatchMs = p.rttMs + p.commitMs + fixedRows * perRow;
  return {
    rowBytes,
    batchSize: Math.max(1, rowsByBytes),
    batchMs: byteBatchMs,
    fixedRows,
    fixedBatchMs,
    ratio: byteBatchMs > 0 ? fixedBatchMs / byteBatchMs : Infinity,
  };
}

// 一批里至少有一条脏行的概率；批量越大越容易整批中招
export function batchFailureShare(batchSize, dirtyRowRate) {
  if (!(batchSize > 0) || !(dirtyRowRate >= 0 && dirtyRowRate <= 1)) return 0;
  return 1 - Math.pow(1 - dirtyRowRate, batchSize);
}

// 失败重试的额外耗时（不含首轮导入）
//  row_fallback       ：整批回滚后把这批退化成逐条
//  continue_on_error  ：整批不回滚，单行失败只记录该行，行级重试
export function retryCost({
  rows = IMPORT_POLICY.rows,
  batchSize,
  dirtyRowRate,
  mode = 'row_fallback',
  attempts = IMPORT_POLICY.maxRetryAttempts,
  overrides = {},
} = {}) {
  const p = policyWith(overrides);
  if (!(batchSize > 0)) throw new TypeError('batchSize 必须为正');
  const perRow = rowTimeMs(p.baseRowBytes, p);
  const fullRow = p.rttMs + p.commitMs + perRow;
  const batches = Math.ceil(rows / batchSize);
  const failedBatches = batches * batchFailureShare(batchSize, dirtyRowRate);
  const dirtyRows = rows * dirtyRowRate;
  if (mode === 'row_fallback') {
    const fallbackMs = failedBatches * batchSize * fullRow;
    const dirtyRetryMs = dirtyRows * Math.max(0, attempts - 1) * fullRow;
    return { mode, batches, failedBatches, dirtyRows, ms: fallbackMs + dirtyRetryMs, fallbackMs, dirtyRetryMs };
  }
  // continue_on_error：savepoint 逐行隔离，脏行单独再试 attempts 次
  const savepointMs = rows * p.savepointMsPerRow;
  const dirtyRetryMs = dirtyRows * attempts * fullRow;
  return { mode, batches, failedBatches, dirtyRows, ms: savepointMs + dirtyRetryMs, fallbackMs: 0, dirtyRetryMs, savepointMs };
}

// 反面做法：失败后原样重试同一批。只要坏行还在，重试多少次都失败
// 代价 = 失败批次数 × 单批耗时 × 重试次数，且成功批数恒为 0
export function blindBatchRetryMs({ batchSize, failedBatches, attempts, overrides = {} } = {}) {
  const p = policyWith(overrides);
  if (!(batchSize > 0) || !(failedBatches >= 0) || !(attempts >= 0)) throw new TypeError('参数非法');
  const batchMs = p.rttMs + p.commitMs + rowTimeMs(p.baseRowBytes, p) * batchSize;
  return {
    batchMs,
    attempts,
    ms: failedBatches * batchMs * attempts,
    succeededBatches: 0,
    reason: 'poison_batch: 坏行未定位，重试同一批必然再次失败',
  };
}

// 在两种重试方式里选一个：比较额外耗时，并给出部分成功语义的代价
export function chooseRetryMode({ rows, batchSize, dirtyRowRate, attempts = IMPORT_POLICY.maxRetryAttempts, overrides = {} } = {}) {
  const fallback = retryCost({ rows, batchSize, dirtyRowRate, mode: 'row_fallback', attempts, overrides });
  const continueOnError = retryCost({ rows, batchSize, dirtyRowRate, mode: 'continue_on_error', attempts, overrides });
  const chosen = fallback.ms <= continueOnError.ms ? 'row_fallback' : 'continue_on_error';
  return {
    chosen,
    fallback,
    continueOnError,
    requiresPartialSuccessReconciliation: chosen === 'continue_on_error',
  };
}

// 应用层批量接口 vs 文件导入工具：各算一次耗时与校验完整度
export function writePathComparison(overrides = {}) {
  const p = policyWith(overrides);
  const plan = chooseImportPolicy(p);
  const appMs = plan.importMs + p.rows * p.validationMsPerRow;
  const fileMs = p.rows * p.fileCopyMsPerRow + p.fileStartupMs;
  return {
    app: {
      path: 'app_batch_api',
      importMs: appMs,
      minutes: appMs / 60000,
      validationCoverage: 1,
      handlesBusinessRules: true,
    },
    file: {
      path: 'file_import_tool',
      importMs: fileMs,
      minutes: fileMs / 60000,
      validationCoverage: p.fileValidationCoverage,
      handlesBusinessRules: false,
    },
  };
}

// 按「导入耗时 + 校验完整度」两项归一化打分排序；权重显式、结果确定
export function rankWritePaths({ durationWeight = 0.3, validationWeight = 0.7, overrides = {} } = {}) {
  const cmp = writePathComparison(overrides);
  const maxMs = Math.max(cmp.app.importMs, cmp.file.importMs, 1);
  const scoreOf = (c) => durationWeight * (c.importMs / maxMs) + validationWeight * (1 - c.validationCoverage);
  return [cmp.app, cmp.file]
    .map((c) => ({ ...c, score: scoreOf(c) }))
    .sort((a, b) => a.score - b.score || a.path.localeCompare(b.path));
}

// 幂等导入：同一批数据导两次，行数相同、内容指纹相同
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function createIdempotentTarget({ keyFields = ['id'] } = {}) {
  const store = new Map();
  return {
    keyFields,
    insertBatch(rows) {
      let inserted = 0;
      let duplicate = 0;
      for (const row of rows) {
        const k = keyOf(row, keyFields);
        if (store.has(k)) { duplicate++; continue; }
        store.set(k, row);
        inserted++;
      }
      return { attempted: rows.length, inserted, duplicate, rows: store.size };
    },
    get size() { return store.size; },
    fingerprint() {
      const items = [...store.entries()].sort(([a], [b]) => String(a).localeCompare(String(b)));
      return createHash('sha256').update(stableStringify(items), 'utf8').digest('hex');
    },
  };
}

export function importTwice(rows, { keyFields = ['id'] } = {}) {
  const target = createIdempotentTarget({ keyFields });
  const first = target.insertBatch(rows);
  const firstFingerprint = target.fingerprint();
  const second = target.insertBatch(rows);
  const secondFingerprint = target.fingerprint();
  return {
    first,
    second,
    sameRowCount: first.rows === second.rows,
    sameContent: firstFingerprint === secondFingerprint,
    fingerprint: firstFingerprint,
  };
}
