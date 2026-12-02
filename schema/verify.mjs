#!/usr/bin/env node
// schema 演进不变量核验 + 证据复核（不依赖 test runner，退出码非 0 即失败）。
// 运行：node schema/verify.mjs
// 先跑过 schema/examples/evolution-demo.mjs 时，会复核 artifacts/schema-evolution-results.json
// 里的重放哈希，并与当前代码重新计算的结果比对。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import {
  compatibility,
  planMigration,
  applyChain,
  buildIncidentMessages,
  replayOldReaderArm,
  compareReaderModes,
  replayVersionedArm,
  replayTwice,
  sha256Fingerprint,
  ORDER_SCHEMA_V1,
  ORDER_SCHEMA_V2,
  MESSAGE_VERSION_RULE,
} from './src/schema.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const artifactsDir = path.join(root, 'artifacts');
fs.mkdirSync(artifactsDir, { recursive: true });

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
    console.log(`  [PASS] ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error: error?.message ?? String(error) });
    console.error(`  [FAIL] ${name}: ${error?.message ?? error}`);
  }
}

console.log('==> schema 核心不变量');

check('兼容性判据四象限', () => {
  assert.equal(compatibility(ORDER_SCHEMA_V1, ORDER_SCHEMA_V2).breaking, false);
  assert.equal(compatibility(ORDER_SCHEMA_V1, [ORDER_SCHEMA_V1[0], ORDER_SCHEMA_V1[1]]).breaking, true);
  assert.equal(compatibility(ORDER_SCHEMA_V1, ORDER_SCHEMA_V1.map((f) => (f.name === 'order_id' ? { ...f, type: 'text' } : f))).breaking, true);
  assert.equal(compatibility(ORDER_SCHEMA_V1, [...ORDER_SCHEMA_V1, { name: 'z', type: 'int', required: true }]).breaking, true);
});

check('三阶段计划与版本链', () => {
  const target = [...ORDER_SCHEMA_V1, { name: 'coupon_id', type: 'int', required: true }];
  assert.deepEqual(planMigration(ORDER_SCHEMA_V1, target).steps, [
    'add coupon_id nullable', 'backfill coupon_id', 'make coupon_id required',
  ]);
  assert.deepEqual(applyChain(1, 2, [1, 2]).applied, [2]);
  assert.equal(applyChain(2, 1, [1, 2]).reason, 'downgrade');
});

check('事故回放关键数字', () => {
  const msgs = buildIncidentMessages();
  assert.equal(msgs.length, 240);
  assert.equal(msgs.filter((m) => m.format === 2).length, 120);
  const strict = replayOldReaderArm(msgs, 'strict');
  const lenient = replayOldReaderArm(msgs, 'lenient');
  assert.equal(strict.firstBadAtMin, 363);
  assert.equal(strict.failures, 120);
  assert.equal(strict.dataLossFields, 0);
  assert.equal(lenient.dataLossFields, 120);
  assert.equal(compareReaderModes(msgs).chosen, 'strict');
  const versioned = replayVersionedArm(msgs);
  assert.equal(versioned.counts.ok, 240);
  assert.ok(versioned.futureOutcomes.every((o) => o.code === 'unsupported_version'));
});

check('重放确定性（进程内两次）', () => {
  const r = replayTwice();
  assert.equal(r.identical, true);
  assert.equal(r.hashA, r.hashB);
  assert.equal(sha256Fingerprint(r.trace), r.hash);
});

console.log('==> 证据 JSON 复核');
const evidencePath = path.join(artifactsDir, 'schema-evolution-results.json');
let evidenceChecked = false;
if (fs.existsSync(evidencePath)) {
  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  check('证据文件声明重放一致且哈希为 64 位', () => {
    assert.equal(evidence.replay.identical, true);
    assert.equal(evidence.replay.hashA, evidence.replay.hashB);
    assert.match(evidence.replay.hash, /^[0-9a-f]{64}$/);
  });
  check('证据 trace 哈希可由当前代码复算', () => {
    assert.equal(sha256Fingerprint(evidence.replay.trace), evidence.replay.hash);
  });
  check('当前代码重放哈希与落盘证据一致（演进未被改动）', () => {
    assert.equal(replayTwice().hash, evidence.replay.hash);
  });
  check('证据中的三个结论关键值', () => {
    const t = evidence.replay.trace;
    assert.equal(t.conclusion1_compatibility.verdict.compatible, true);
    assert.equal(t.conclusion2_migration.requiredEndState.phaseCount, 3);
    assert.equal(t.conclusion3_versioning.versionedQueue.ok, 240);
    assert.equal(t.incident_replay.lenient_old_reader.dataLossFields, 120);
    assert.equal(t.incident_replay.modeComparison.chosen, 'strict');
    assert.equal(MESSAGE_VERSION_RULE.currentVersion, 2);
  });
  evidenceChecked = true;
} else {
  console.log('  [SKIP] 未找到 artifacts/schema-evolution-results.json（先运行 node schema/examples/evolution-demo.mjs）');
}

const verification = {
  at: null, // 刻意不写时间戳，保持证据可复现
  script: 'schema/verify.mjs',
  evidenceChecked,
  total: checks.length,
  passed: checks.filter((c) => c.ok).length,
  failed: checks.filter((c) => !c.ok).length,
  checks,
};
fs.writeFileSync(path.join(artifactsDir, 'schema-verification.json'), `${JSON.stringify(verification, null, 2)}\n`, 'utf8');

const failed = checks.filter((c) => !c.ok);
if (failed.length > 0) {
  console.error(`\nschema/verify: ${failed.length} 项核验失败`);
  process.exit(1);
}
console.log(`\nschema/verify: ${checks.length} 项核验全部通过${evidenceChecked ? '（含证据复核）' : '（未复核证据文件）'}`);
