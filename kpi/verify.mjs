#!/usr/bin/env node
// kpi 经营看板任务的机器校验：
//   1) 提交的 kpi/results.json 必须与当前代码确定性重算结果深相等（防产物漂移）；
//   2) 同一份明细重放两次得到同样的看板（深相等 + 指纹一致）；
//   3) 三个头条结论落在锁定值上，且修复后误差 ≤ 20%。
// 失败时非 0 退出，供 verify.sh 调用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildResults,
  headline,
  canonicalJson,
  fingerprint,
  relativeError,
  CUTOVER,
  PERIODS,
} from './src/dashboard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const resultsPath = path.join(HERE, 'results.json');
const fresh = buildResults();

if (fs.existsSync(resultsPath)) {
  const committed = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
  assert.deepEqual(committed, fresh, 'kpi/results.json 与代码重算结果不一致，请运行 node kpi/examples/run-dashboard-demo.mjs --write 重新生成');
  console.log('[verify] kpi/results.json 与确定性重算一致');
} else {
  console.log('[verify] 未发现 kpi/results.json，跳过产物比对（首次请先 --write）');
}

// 重放：同一份明细算两次
const replayA = fingerprint(headline(fresh));
const replayB = fingerprint(headline(buildResults()));
assert.equal(replayA, replayB, '同一份明细重放两次的头条结论不一致');
console.log(`[verify] 同一份明细重放两次一致（头条指纹 ${replayA.slice(0, 8)}）`);

const h = headline(fresh);
assert.equal(PERIODS.length, 21);
assert.equal(CUTOVER, '2026-06');

// 结论 1：基数为零
assert.equal(h.zeroBase.oldMean, 0.02);
assert.equal(h.zeroBase.fixedMean, 0.06);
assert.ok(h.zeroBase.oldError > 0.2, `零基数旧误差 ${h.zeroBase.oldError} 应超两成`);
assert.ok(h.zeroBase.fixedError <= 0.2);

// 结论 2：口径回溯
assert.ok(h.basisRestatement.legacyError > 0.2);
assert.ok(h.basisRestatement.coexistError <= 0.2);
assert.ok(h.basisRestatement.restateError <= 0.2);
assert.equal(fresh.basisChange.cutoverMonth.coexist.reason, 'basis_mismatch');

// 结论 3：快照
assert.equal(h.snapshot.valueReproError, null);
assert.equal(h.snapshot.queryReproError, 0);
assert.equal(h.snapshot.detailReproError, 0);
assert.equal(h.snapshot.winner, 'query');

// 反例：只修零基数仍 > 20%
const pf = fresh.partialFix;
assert.ok(relativeError(pf.zeroBaseOnly.mean, pf.trueGrowth) > 0.2);
assert.ok(relativeError(pf.valid.mean, pf.trueGrowth) <= 0.2);

// 确定性：对「结论载荷」而不是整个结果对象取指纹（结果对象里含指纹本身，不能自我参照）
const payloadA = payloadOf(fresh);
const payloadB = payloadOf(buildResults());
assert.equal(fingerprint(payloadA), fingerprint(payloadB), '重算两次的结论载荷指纹不一致');
assert.equal(fresh.deterministic, true);
assert.equal(fresh.fingerprint, fingerprint(payloadA));

function payloadOf(r) {
  return {
    fixture: r.fixture,
    newChannel: r.newChannel,
    lostQuarter: r.lostQuarter,
    basisChange: r.basisChange,
    partialFix: r.partialFix,
    snapshot: r.snapshot,
    snapshotChoice: r.snapshotChoice,
  };
}

console.log('[verify] 三个结论锁定：零基数均值 2%→6%；切换期 2026-06；快照复现 存值=不可复现 / 存查询=0 / 存明细=0，选存查询');
console.log('kpi/verify.mjs: OK');
