#!/usr/bin/env node
// 分区裁剪调优端到端复盘 demo：
//   node partition/examples/run-partition-demo.mjs             跑硬性自检并打印复盘报告
//   node partition/examples/run-partition-demo.mjs --replay    只输出规范扫描集合 JSON（供两次重放比对）
//   node partition/examples/run-partition-demo.mjs --write     落盘 partition/partition-results.json 与 artifacts/ 结果
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildResults, renderTextReport, computeGraceDays, computeRefreshCadence,
  migrationConcurrency, incidentConfigs, planScan, recommendedCatalog,
  QUERY_RANGE, LAST_MONTH_KEY,
} from '../src/partition.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const args = process.argv.slice(2);

const results = buildResults();

if (args.includes('--replay')) {
  // 与 buildResults().replay.canonicalScanJson 同一规范形式；跨进程跑两次必须逐字节相同。
  process.stdout.write(`${results.replay.canonicalScanJson}\n`);
  process.exit(0);
}

function writeArtifacts() {
  const json = `${JSON.stringify(results, null, 2)}\n`;
  const tracked = path.join(ROOT, 'partition', 'partition-results.json');
  fs.writeFileSync(tracked, json);
  fs.mkdirSync(path.join(ROOT, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'artifacts', 'partition-results.json'), json);
  fs.writeFileSync(path.join(ROOT, 'artifacts', 'partition-results.txt'), `${renderTextReport(results)}\n`);
  console.log(`[write] ${path.relative(ROOT, tracked)}`);
  console.log('[write] artifacts/partition-results.json');
  console.log('[write] artifacts/partition-results.txt');
}

if (args.includes('--write')) writeArtifacts();

// ---- 硬性自检（任一不过则进程非 0 退出） ----
const checks = [
  ['上月键固定为 202611', () => assert.equal(LAST_MONTH_KEY, '202611')],
  ['宽限窗口 = 7 天', () => assert.equal(computeGraceDays(), 7)],
  ['刷新节奏 = 1440 分钟', () => assert.equal(computeRefreshCadence().intervalMinutes, 1440)],
  ['迁移并发 = 9 worker', () => assert.equal(migrationConcurrency().requiredConcurrency, 9)],
  ['C0 全扫 38 个分区', () => assert.equal(incidentConfigs()[0].plan.scannedCount, 38)],
  ['C1 双条件扫描集合', () => assert.deepEqual(incidentConfigs()[1].plan.scannedNames, ['p_202611', 'p_202612', 'p_default'])],
  ['C2 目标扫描集合', () => assert.deepEqual(incidentConfigs()[2].plan.scannedNames, ['p_202611', 'p_grace'])],
  ['重放两次扫描集合一致', () => {
    const pred = [{ field: 'order_time', from: QUERY_RANGE[0], to: QUERY_RANGE[1] }];
    const a = planScan({ catalog: recommendedCatalog(7), partitionKey: 'order_time', predicates: pred });
    const b = planScan({ catalog: recommendedCatalog(7), partitionKey: 'order_time', predicates: pred });
    assert.deepEqual(b.scannedNames, a.scannedNames);
    assert.equal(results.replay.identical, true);
  }],
  ['范围方案胜出且裁剪权重 0.7 下排序正确', () => {
    assert.equal(results.strategyComparison.winner, 'time-range-monthly');
    assert.ok(results.strategyComparison.ranking[0].score > results.strategyComparison.ranking[1].score);
  }],
  ['结果对象确定性（两次构建深相等）', () => assert.deepEqual(buildResults(), results)],
];
for (const [name, fn] of checks) {
  fn();
  console.log(`[demo] ✓ ${name}`);
}
console.log('');
console.log(renderTextReport(results));
console.log('');
console.log(`[demo] 自检 ${checks.length} 项全部通过`);
