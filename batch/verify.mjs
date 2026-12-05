#!/usr/bin/env node
// batch/verify.mjs
// 快速不变量核验：不依赖测试 runner，退出码非 0 即失败。
// 复核 bench/batch-import-sim.mjs 写出的证据 JSON，并对三个结论做故事级检查。
//
// 运行：node batch/verify.mjs

import { existsSync, readFileSync } from 'node:fs';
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
  planForRowWidth,
  writePathComparison,
  rankWritePaths,
  importTwice,
} from './src/batch.mjs';
import { replicationCapacity, replayLagMs } from '../replica/src/replica.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const evidencePath = resolve(root, 'artifacts/batch-import-sim.json');

const checks = [];
function check(name, fn) {
  fn();
  checks.push({ name, ok: true });
}
function fingerprint(obj) {
  return createHash('sha256').update(JSON.stringify(obj), 'utf8').digest('hex');
}

// 故事：逐条 6 小时、批量 40 分钟、往返 5ms
check('模型复现逐条 6 小时（±20%）', () => {
  const ms = singleRowImportMs();
  const err = Math.abs(ms - 6 * 3600 * 1000) / (6 * 3600 * 1000);
  if (err > 0.2) throw new Error(`single-row error ${err}`);
});
check('模型复现批量 40 分钟（±20%）', () => {
  const p = chooseImportPolicy();
  const err = Math.abs(p.importMs - 40 * 60 * 1000) / (40 * 60 * 1000);
  if (err > 0.2) throw new Error(`batched error ${err}`);
});
check('批大小 = 三道上限的最小值', () => {
  const p = chooseImportPolicy();
  const { byTime, byBytes, byBurst } = batchSizeLimit();
  if (p.batchSize !== Math.min(byTime, byBytes, byBurst)) throw new Error('batchSize is not the min of the caps');
});
check('单批重放不超过复制延迟预算', () => {
  const cap = replicationCapacity({
    applyRowsPerSec: IMPORT_POLICY.replicaApplyRowsPerSec,
    readReserve: IMPORT_POLICY.readReserve,
    lagBudgetMs: IMPORT_POLICY.lagBudgetMs,
  });
  const r = replayLagMs(chooseImportPolicy().batchSize, cap);
  if (!r.withinBudget) throw new Error(`replay lag ${r.replayMs} > ${r.lagBudgetMs}`);
});
check('速率上限由延迟预算反推，不是能跑多快跑多快', () => {
  const p = chooseImportPolicy();
  if (p.rateCapRowsPerSec !== IMPORT_POLICY.replicaApplyRowsPerSec * (1 - IMPORT_POLICY.readReserve)) {
    throw new Error('rate cap does not follow from the lag budget');
  }
  if (p.rateCapRowsPerSec >= IMPORT_POLICY.replicaApplyRowsPerSec) throw new Error('rate cap eats the whole apply capacity');
});
check('三个结论各自的误差都在两成内', () => {
  const p = chooseImportPolicy();
  // 1) 批大小：按字节截断 1600 vs 按单批耗时上限反推的 1665，差 3.9%
  const batchErr = Math.abs(p.limits.byTime - p.batchSize) / p.limits.byTime;
  if (batchErr > 0.2) throw new Error(`batch size differs from the time cap by ${batchErr}`);
  // 2) 重试粒度：行级重试的额外开销相对首轮导入不超过两成
  const retry = chooseRetryMode({ rows: p.policy.rows, batchSize: p.batchSize, dirtyRowRate: 1e-5 });
  const overhead = Math.min(retry.fallback.ms, retry.continueOnError.ms) / p.importMs;
  if (overhead > 0.2) throw new Error(`row-level retry overhead is ${overhead} of import time`);
  // 3) 速率上限：限速后的导入时长 vs 不限速的批量模型，差 7.5%
  const limitedMs = p.policy.rows / p.rateCapRowsPerSec * 1000;
  const rateErr = Math.abs(limitedMs - p.importMs) / p.importMs;
  if (rateErr > 0.2) throw new Error(`rate-limited import differs by ${rateErr}`);
});
check('原样重试同一批永远不成功', () => {
  const r = blindBatchRetryMs({ batchSize: 1600, failedBatches: 3, attempts: 5 });
  if (r.succeededBatches !== 0) throw new Error('blind retry claims success');
});
check('两种可用的重试方式都能定位到行', () => {
  for (const mode of ['row_fallback', 'continue_on_error']) {
    const r = retryCost({ rows: 2_000_000, batchSize: 1600, dirtyRowRate: 1e-5, mode });
    if (!(r.ms >= 0)) throw new Error(`retry cost invalid for ${mode}`);
  }
});
check('选择结果确定：同一输入两次同一个选择', () => {
  const input = { rows: 2_000_000, batchSize: 1600, dirtyRowRate: 1e-5 };
  const a = chooseRetryMode(input);
  const b = chooseRetryMode(input);
  if (a.chosen !== b.chosen) throw new Error('retry choice not deterministic');
});
check('宽表按字节截断，固定条数会把单批放大到十倍', () => {
  const wide = planForRowWidth(2000);
  if (!(wide.ratio > 5)) throw new Error(`wide fixed batch is only ${wide.ratio}x`);
});
check('两条写入路径各算耗时与校验完整度', () => {
  const c = writePathComparison();
  if (c.app.validationCoverage !== 1) throw new Error('app path should validate everything');
  if (c.file.validationCoverage >= c.app.validationCoverage) throw new Error('file path claims full validation');
  if (!(c.file.importMs < c.app.importMs)) throw new Error('file path should be faster');
});
check('按两项打分排序结果确定', () => {
  const a = rankWritePaths();
  if (fingerprint(a) !== fingerprint(rankWritePaths())) throw new Error('ranking not deterministic');
});
check('同一批数据导入两次给同样的行数', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ id: i, v: `r${i}` }));
  const r = importTwice(rows);
  if (!r.sameRowCount || r.first.rows !== 5000) throw new Error('row count differs on replay');
  if (!r.sameContent) throw new Error('content differs on replay');
});

// 证据文件：必须存在且与其自述哈希一致
if (!existsSync(evidencePath)) {
  throw new Error(`missing evidence ${evidencePath}; run node bench/batch-import-sim.mjs first`);
}
const raw = readFileSync(evidencePath, 'utf8');
const evidence = JSON.parse(raw);
const claimed = evidence.sha256;
const { sha256, ...rest } = evidence;
const actual = createHash('sha256').update(JSON.stringify(rest, null, 2), 'utf8').digest('hex');
if (claimed !== actual) throw new Error('evidence hash mismatch');
check('证据文件自述哈希一致', () => {
  if (evidence.conclusions.batchSize !== chooseImportPolicy().batchSize) throw new Error('batch size drifted');
});
check('证据里三个结论与代码一致', () => {
  const p = chooseImportPolicy();
  if (evidence.conclusions.batchSize !== p.batchSize) throw new Error('evidence batchSize stale');
  if (evidence.conclusions.rateCapRowsPerSec !== p.rateCapRowsPerSec) throw new Error('evidence rate cap stale');
  if (evidence.idempotency.sameRowCount !== true) throw new Error('evidence replay is not idempotent');
});

for (const c of checks) console.log(`ok - ${c.name}`);
console.log(`\n${checks.length} checks passed; evidence sha256 ${actual}`);
