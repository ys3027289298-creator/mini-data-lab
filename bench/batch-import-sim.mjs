#!/usr/bin/env node
// bench/batch-import-sim.mjs
// 固定参数、零依赖、零网络的导入仿真：
//   1) 用两个观测点（逐条 6h、批量 40min）反解单次提交与单行处理时间；
//   2) 扫描批大小，画出往返占比与单批耗时，找出复制延迟预算对应的批大小上限；
//   3) 在脏行率与批大小两个维度上，比较「原样重试 / 逐条回退 / continue-on-error」；
//   4) 应用层批量接口 vs 文件导入，各算耗时与校验完整度并排序；
//   5) 同一批数据导两次，比较行数与内容指纹。
//
// 运行：node bench/batch-import-sim.mjs
// 输出：artifacts/batch-import-sim.json
// 结论确定：不读系统时钟、不访问网络、不生成随机数。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  IMPORT_POLICY,
  chooseImportPolicy,
  batchSizeLimit,
  batchedImportMs,
  singleRowImportMs,
  retryCost,
  chooseRetryMode,
  blindBatchRetryMs,
  batchFailureShare,
  planForRowWidth,
  writePathComparison,
  rankWritePaths,
  importTwice,
} from '../batch/src/batch.mjs';
import { replicationCapacity, replayLagMs } from '../replica/src/replica.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = resolve(root, 'artifacts');
mkdirSync(outDir, { recursive: true });

const observed = { singleMs: 6 * 3600 * 1000, batchMs: 40 * 60 * 1000 };
const plan = chooseImportPolicy();

// ---- 1) 反解标定常数 ----
// 逐条：rows×(rtt+commit+perRow)=single；批量：ceil(rows/B)×(rtt+commit)+rows×perRow=batch
// 两式相减：rows×(1-1/B)×commit = single-batch-rows×rtt×(1-1/B)
const { rows, rttMs, maxBytesPerBatch, baseRowBytes } = IMPORT_POLICY;
const B = plan.batchSize;
const commitMs = (observed.singleMs - observed.batchMs - rows * rttMs * (1 - 1 / B)) / (rows * (1 - 1 / B));
const perRowMs = (observed.batchMs - Math.ceil(rows / B) * (rttMs + commitMs)) / rows;

// ---- 2) 批大小扫描 ----
const grid = [10, 50, 100, 200, 400, 800, 1200, 1600, 2000, 4000, 8000];
const sweep = grid.map((b) => {
  const ms = batchedImportMs(rows, b);
  const batches = Math.ceil(rows / b);
  const rttShare = (batches * rttMs) / ms;
  const cap = replicationCapacity({ applyRowsPerSec: IMPORT_POLICY.replicaApplyRowsPerSec, readReserve: IMPORT_POLICY.readReserve, lagBudgetMs: IMPORT_POLICY.lagBudgetMs });
  const replay = replayLagMs(b, cap);
  return { batchSize: b, minutes: ms / 60000, roundTripShare: rttShare, replayMs: replay.replayMs, withinLagBudget: replay.withinBudget };
});

// ---- 3) 失败重试矩阵 ----
const dirtyRates = [1e-6, 1e-5, 1e-4, 1e-3];
const retryMatrix = dirtyRates.map((dirtyRowRate) => {
  const fallback = retryCost({ rows, batchSize: B, dirtyRowRate, mode: 'row_fallback' });
  const cont = retryCost({ rows, batchSize: B, dirtyRowRate, mode: 'continue_on_error' });
  const blind = blindBatchRetryMs({ batchSize: B, failedBatches: fallback.failedBatches, attempts: IMPORT_POLICY.maxRetryAttempts });
  const pick = chooseRetryMode({ rows, batchSize: B, dirtyRowRate });
  return {
    dirtyRowRate,
    failedBatches: fallback.failedBatches,
    fallbackMinutes: fallback.ms / 60000,
    continueMinutes: cont.ms / 60000,
    blindRetryMinutes: blind.ms / 60000,
    blindSucceeds: blind.succeededBatches === 0 ? false : true,
    chosen: pick.chosen,
  };
});

// ---- 4) 宽表反例 ----
const widths = [planForRowWidth(200), planForRowWidth(2000)];

// ---- 5) 两种写入路径 ----
const comparison = writePathComparison();
const ranking = rankWritePaths();

// ---- 6) 幂等：同一批导两次 ----
const sampleRows = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, v: `r${i}` }));
const twice = importTwice(sampleRows);

const evidence = {
  generatedBy: 'bench/batch-import-sim.mjs',
  inputs: { rows, rttMs, observed, baseRowBytes, maxBytesPerBatch },
  calibrated: { commitMs, perRowMs },
  conclusions: {
    batchSize: plan.batchSize,
    batchByteLimit: plan.byteLimit,
    retryGranularity: plan.retryGranularity,
    rateCapRowsPerSec: plan.rateCapRowsPerSec,
    batchMs: plan.batchMs,
    replayMs: plan.replayMs,
    importMinutes: plan.importMs / 60000,
  },
  calibrationError: plan.calibration,
  limits: plan.limits,
  sweep,
  retryMatrix,
  widths,
  comparison,
  ranking,
  idempotency: twice,
};

const json = JSON.stringify(evidence, null, 2);
evidence.sha256 = createHash('sha256').update(json, 'utf8').digest('hex');
writeFileSync(resolve(outDir, 'batch-import-sim.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
console.log(json);
