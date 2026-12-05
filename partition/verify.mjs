#!/usr/bin/env node
// partition 模块的机器校验：
//   1) 提交的 partition/partition-results.json 必须与当前代码确定性重算结果深相等（防产物漂移/造假）；
//   2) 同一份上月查询重放两次，扫描分区集合必须一致；
//   3) 三个头条结论落在锁定值上。
// 失败时抛错并以非 0 退出，供 verify.sh 与平台生成的验证脚本调用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildResults, planScan, recommendedCatalog, computeGraceDays, QUERY_RANGE } from './src/partition.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const resultsPath = path.join(HERE, 'partition-results.json');
const fresh = buildResults();

if (fs.existsSync(resultsPath)) {
  const committed = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
  assert.deepEqual(committed, fresh, 'partition-results.json 与代码重算结果不一致，请运行 node partition/examples/run-partition-demo.mjs --write 重新生成');
  console.log('[verify] partition/partition-results.json 与确定性重算一致');
} else {
  console.log('[verify] 未发现 partition/partition-results.json，跳过产物比对（首次请先 --write）');
}

const graceDays = computeGraceDays();
const pred = [{ field: 'order_time', from: QUERY_RANGE[0], to: QUERY_RANGE[1] }];
const runOnce = () => planScan({ catalog: recommendedCatalog(graceDays), partitionKey: 'order_time', predicates: pred }).scannedNames;
const scanA = runOnce();
const scanB = runOnce();
assert.deepEqual(scanB, scanA, '重放两次扫描分区集合不一致');
assert.deepEqual(scanA, ['p_202611', 'p_grace']);
console.log(`[verify] 重放两次扫描集合一致：${JSON.stringify(scanA)}（指纹 ${fresh.replay.fingerprint}）`);

const h = fresh.headline;
assert.equal(h.partitionKey.chosen, 'order_time');
assert.equal(h.statsRefresh.intervalMinutes, 1440);
assert.equal(h.gracePartition.windowDays, 7);
assert.equal(fresh.migration.requiredConcurrency, 9);
assert.equal(fresh.strategyComparison.winner, 'time-range-monthly');
assert.equal(fresh.sensitivity.statsRefresh.within20pct, true);
console.log('[verify] 三个结论锁定：键=order_time；刷新=1440min/24h；宽限=7d；迁移并发=9；组织方式=时间范围');
console.log('partition/verify.mjs: OK');
