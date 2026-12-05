#!/usr/bin/env node
// 小时/天聚合一致性复盘端到端 demo：
//   node rollup/examples/run-reconcile-demo.mjs             跑硬性自检并打印复盘报告
//   node rollup/examples/run-reconcile-demo.mjs --replay    只输出规范重放摘要 JSON（供两次跨进程 cmp）
//   node rollup/examples/run-reconcile-demo.mjs --write     落盘 rollup/rollup-results.json 与 artifacts/ 副本、conclusions.json
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildResults, renderTextReport, buildFixture, runLegacyPipeline, runCorrectedPipeline,
  BACKFILL_WINDOW_MINUTES, INCIDENT_DAY_KEY,
} from '../src/reconcile.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const args = process.argv.slice(2);

const results = buildResults();

if (args.includes('--replay')) {
  // 与 results.replay.canonicalJson 同一规范形式；跨进程跑两次必须逐字节相同。
  process.stdout.write(`${results.replay.canonicalJson}\n`);
  process.exit(0);
}

function writeArtifacts() {
  const json = `${JSON.stringify(results, null, 2)}\n`;
  const tracked = path.join(ROOT, 'rollup', 'rollup-results.json');
  fs.writeFileSync(tracked, json);
  fs.mkdirSync(path.join(ROOT, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'artifacts', 'rollup-results.json'), json);
  fs.writeFileSync(path.join(ROOT, 'artifacts', 'rollup-results.txt'), `${renderTextReport(results)}\n`);
  fs.writeFileSync(path.join(ROOT, 'artifacts', 'conclusions.json'), `${JSON.stringify(results.conclusions, null, 2)}\n`);
  console.log(`[write] ${path.relative(ROOT, tracked)}`);
  console.log('[write] artifacts/rollup-results.json');
  console.log('[write] artifacts/rollup-results.txt');
  console.log('[write] artifacts/conclusions.json');
}

if (args.includes('--write')) writeArtifacts();

// ---- 硬性自检（任一不过则进程非 0 退出） ----
const fx = buildFixture();
const legacy = runLegacyPipeline(fx);
const corrected = runCorrectedPipeline(fx);
const checks = [
  ['夹具 1030 行 = 16 锚点 + 1014 背景', () => assert.equal(results.fixture.rowCount, 1030)],
  ['结论1：归桶字段统一为 start_ts', () => assert.equal(results.headline[0].answer, 'start_ts')],
  ['签名记录 02:59→03:10 被旧小时表归 02 桶', () => {
    assert.equal(results.signatureTrace.legacyHourAssignedBucket, '20261203T02');
    assert.equal(results.signatureTrace.endHourBucket, '20261203T03');
  }],
  ['旧看板 D3 差异 +7（343 vs 350）', () => assert.equal(legacy.incident.gapDayEndMinusHourStart, 7)],
  ['键统一后天由小时上卷 = 小时面板 343', () => assert.equal(legacy.incident.unifiedDayPvStartKey, 343)],
  ['结论2：回补窗口 = 360min/6h', () => {
    assert.equal(BACKFILL_WINDOW_MINUTES, 360);
    assert.equal(results.headline[1].answerMinutes, 360);
    assert.equal(results.corrected.window.rawMaxLagMinutes, 340);
  }],
  ['覆盖守恒：1028 回补 + 2 修正 = 1030，无静默丢弃', () => {
    assert.equal(corrected.coverage.noSilentDrop, true);
    assert.equal(corrected.coverage.accounted, 1030);
  }],
  ['超窗 26h/30h 两条进修正表', () => assert.deepEqual(corrected.corrections.map((c) => c.visit_id), ['v_corr_26h', 'v_corr_30h'])],
  ['三天 PV/UV 不变量全部匹配且与全量直算一致', () => {
    assert.ok(corrected.dayChecks.every((d) => d.pvMatch && d.uvMatch && d.pvMatchesFullDetail && d.uvMatchesFullDetail));
  }],
  ['事故日权威 PV=349、UV=100', () => {
    const d3 = corrected.authoritativeDay.find((d) => d.bucketKey === INCIDENT_DAY_KEY);
    assert.equal(d3.pv, 349);
    assert.equal(d3.uv, 100);
  }],
  ['结论3：顶层并集 UV=100，朴素Σ小时UV=322 虚增 222', () => {
    assert.equal(corrected.incident.uvAuthoritativeUnion, 100);
    assert.equal(corrected.incident.naiveSumOfHourUv, 322);
    assert.equal(corrected.incident.uvOvercount, 222);
  }],
  ['区间顶层 UV=108，三天 UV 相加 296 虚增 188', () => {
    assert.equal(corrected.incident.rangeUvExact, 108);
    assert.equal(corrected.incident.sumOfDayUv, 296);
  }],
  ['HLL p12 误差 <2% 且合并寄存器一致', () => {
    assert.ok(results.dedupTradeoff.fixtureIncidentDay.hllErrorPct < 2);
    assert.equal(results.dedupTradeoff.fixtureIncidentDay.hllMergeRegistersIdentical, true);
  }],
  ['成本对照选中预聚合且全部权重稳健', () => {
    assert.equal(results.architecture.winner, 'preagg-multi-layer');
    assert.ok(results.architecture.weightRobustness.every((w) => w.winner === 'preagg-multi-layer'));
  }],
  ['±20% 稳健性标志全 true', () => {
    assert.equal(results.sensitivity.backfillWindow.rawMaxWithinBand, true);
    assert.equal(results.sensitivity.backfillWindow.conservationHoldsEverywhere, true);
    assert.equal(results.sensitivity.backfillWindow.trueOutlierLaneStable, true);
  }],
  ['重放两次构建深相等、指纹为 8 位十六进制', () => {
    assert.equal(results.replay.identical, true);
    assert.match(results.replay.fingerprint, /^[0-9a-f]{8}$/);
    assert.deepEqual(buildResults(), results);
  }],
];
for (const [name, fn] of checks) {
  fn();
  console.log(`[demo] ✓ ${name}`);
}
console.log('');
console.log(renderTextReport(results));
console.log('');
console.log(`[demo] 自检 ${checks.length} 项全部通过；重放指纹 ${results.replay.fingerprint}`);
