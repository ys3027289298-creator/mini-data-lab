#!/usr/bin/env node
// rollup 对账模型的机器校验：
//   1) 提交的 rollup/rollup-results.json 与 artifacts/ 副本必须与当前代码确定性重算深相等（防产物漂移/造假）；
//   2) artifacts/conclusions.json 必须与 buildResults().conclusions 深相等（三个结论单一事实源）；
//   3) 同一批数据重算两次，规范摘要一致、指纹稳定；
//   4) 三个头条结论与关键守恒量锁定。
// 失败时抛错并以非 0 退出，供根目录 verify.sh 与平台验证脚本调用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildResults, stableStringify, BACKFILL_WINDOW_MINUTES } from './src/reconcile.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const fresh = buildResults();

function driftCheck(relPath, expected) {
  const p = path.join(ROOT, relPath);
  if (!fs.existsSync(p)) {
    console.log(`[verify] 未发现 ${relPath}，跳过漂移比对（请先运行 node rollup/examples/run-reconcile-demo.mjs --write）`);
    return;
  }
  const committed = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.deepEqual(committed, expected, `${relPath} 与代码重算结果不一致，请重新运行 demo --write`);
  console.log(`[verify] ${relPath} 与确定性重算一致`);
}

driftCheck(path.join('rollup', 'rollup-results.json'), fresh);
driftCheck(path.join('artifacts', 'rollup-results.json'), fresh);
driftCheck(path.join('artifacts', 'conclusions.json'), fresh.conclusions);

// 重放确定性：两次独立构建的规范摘要必须逐字节一致。
const again = buildResults();
assert.equal(again.replay.identical, true);
assert.equal(stableStringify(again.replay), stableStringify(fresh.replay));
assert.match(fresh.replay.fingerprint, /^[0-9a-f]{8}$/);
console.log(`[verify] 重放两次规范摘要一致，指纹 ${fresh.replay.fingerprint}`);

// 三个头条结论锁定（误差为 0，严于「两成」容差）。
const [cField, cWindow, cDedup] = fresh.conclusions.threeConclusions;
assert.equal(cField.id, 'bucketing-time-field');
assert.equal(cField.answer, 'start_ts');
assert.equal(cWindow.id, 'backfill-window');
assert.equal(cWindow.answerMinutes, BACKFILL_WINDOW_MINUTES);
assert.equal(cWindow.answerHours, 6);
assert.deepEqual(cWindow.band20pctMinutes, [288, 432]);
assert.deepEqual(cWindow.beyondWindowRecords, ['v_corr_26h', 'v_corr_30h']);
assert.equal(cDedup.id, 'dedup-level');
assert.equal(cDedup.answer, 'detail-id + top-layer-union');
assert.equal(cDedup.incidentDayExactUv, 100);
assert.equal(cDedup.naiveSumHourUv, 322);
assert.equal(cDedup.overcount, 222);

// 守恒与不变量。
assert.equal(fresh.corrected.coverage.noSilentDrop, true);
assert.equal(fresh.corrected.coverage.accounted, 1030);
assert.ok(fresh.corrected.dayChecks.every((d) => d.pvMatch && d.uvMatch && d.pvMatchesFullDetail && d.uvMatchesFullDetail));
assert.equal(fresh.corrected.incident.rangeUvExact, 108);
assert.equal(fresh.legacy.incident.gapDayEndMinusHourStart, 7);
assert.equal(fresh.keyMismatchBridge.identityCheck, true);
assert.equal(fresh.architecture.winner, 'preagg-multi-layer');
assert.ok(fresh.sensitivity.backfillWindow.conservationHoldsEverywhere);
assert.ok(fresh.sensitivity.backfillWindow.trueOutlierLaneStable);

console.log('[verify] 三个结论锁定：归桶字段=start_ts；回补窗口=360min/6h（两成带[288,432]）；去重层级=明细ID+顶层并集（D3 UV=100，朴素Σ=322）');
console.log('rollup/verify.mjs: OK');
