#!/usr/bin/env node
// cdc/verify.mjs
// 面向生成式验证脚本的快速不变量核验：不依赖测试 runner，退出码非 0 即失败。
// 完整固定种子仿真在 ../bench/cdc-replay-sim.mjs；本脚本会复核其 JSON 证据
// （若已生成）并对核心 API 做一条故事级端到端检查。
//
// 运行：node cdc/verify.mjs

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import {
  CDC_REPLAY_POLICY,
  decodeBinlogChanges,
  parseMutationStatement,
  replayBinlog,
} from './src/cdc.mjs';
import { planReplayDedupWindow } from '../dedup/src/dedup.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const artifacts = resolve(root, 'artifacts');
mkdirSync(artifacts, { recursive: true });

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, error: error?.message ?? String(error) });
    throw error;
  }
}

check('row-image decoder expands a 12-row range UPDATE', () => {
  const ids = Array.from({ length: 12 }, (_, i) => 10_000 + i);
  const txn = {
    id: 'verify-batch',
    status: 'committed',
    commitPos: 9_000,
    events: [{
      type: 'update_rows',
      table: 'orders',
      pos: 8_900,
      rows: ids.map((id) => ({
        before: { id, pay_status: 'PENDING', updated_at: 1 },
        after: { id, pay_status: 'PAID', updated_at: 2 },
      })),
    }],
  };
  const changes = decodeBinlogChanges([txn]);
  assert.equal(changes.length, 12);
  assert.deepEqual(changes.map((c) => Number(c.pk)), ids);
});

check('statement parser rejects range without PK list', () => {
  const parsed = parseMutationStatement(
    "UPDATE orders SET pay_status='PAID' WHERE id BETWEEN 10000 AND 10011",
  );
  assert.equal(parsed.captured, false);
  assert.equal(parsed.reason, 'range_predicate_without_primary_key_list');
});

check('two replays of the same binlog produce the same hash', () => {
  const log = [{
    id: 'verify-txn',
    status: 'committed',
    commitPos: 100,
    events: [{
      type: 'update_rows',
      table: 'orders',
      rows: [
        { before: { id: 1, status: 'PENDING' }, after: { id: 1, status: 'PAID' } },
        { before: { id: 2, status: 'PENDING' }, after: { id: 2, status: 'PAID' } },
      ],
    }],
  }];
  const a = replayBinlog(log);
  const b = replayBinlog(log);
  assert.equal(a.stateHash, b.stateHash);
  assert.equal(a.target.tableSize('orders'), 2);
  assert.equal(CDC_REPLAY_POLICY.checkpoint.granularity, 'transaction-commit-boundary');
});

check('dedup window plan is 360000ms and within 20% overhead', () => {
  const plan = planReplayDedupWindow({
    maxReplayHorizonMs: 330_000,
    safetyMargin: 0.05,
    roundToMs: 30_000,
  });
  assert.equal(plan.windowMs, 360_000);
  assert.ok(plan.toleranceError <= 0.2);
  assert.equal(CDC_REPLAY_POLICY.dedup.windowMs, plan.windowMs);
});

const evidence = {};
for (const file of ['cdc-capture-sim.json', 'cdc-checkpoint-sim.json', 'dedup-window-sim.json']) {
  const path = resolve(artifacts, file);
  if (existsSync(path)) {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    evidence[file] = {
      present: true,
      invariants: data.invariantChecks ?? data.acceptance ?? data.toleranceCheck ?? null,
    };
    if (file === 'cdc-capture-sim.json') {
      assert.equal(data.invariantChecks.canonicalLegacyMissedExactlyBatchRows, true);
      assert.equal(data.invariantChecks.canonicalRowImageMissedZero, true);
    }
    if (file === 'cdc-checkpoint-sim.json') {
      assert.equal(data.acceptance.sameBinlogTwiceSameTargetState, true);
      assert.equal(data.acceptance.crashRecoveryZeroMissingOrDivergence, true);
      assert.equal(data.aggregate.persistentDedupMismatches, 0);
      assert.equal(data.aggregate.freshDedupMismatches, 0);
    }
    if (file === 'dedup-window-sim.json') {
      assert.equal(data.acceptance.selectedWindowRecognizedAllSamples, true);
      assert.equal(data.acceptance.plannedOverheadWithin20Pct, true);
    }
  } else {
    evidence[file] = { present: false };
  }
}

const report = {
  ok: true,
  node: process.version,
  command: 'node cdc/verify.mjs',
  checks,
  evidence,
  conclusion: {
    capture: 'ROW binlog before/after row images; range UPDATE expanded by actual PKs',
    checkpoint: 'commit only at transaction boundary; replay whole transaction after crash',
    dedupWindowMs: CDC_REPLAY_POLICY.dedup.windowMs,
    replayDeterministic: true,
  },
};
writeFileSync(resolve(artifacts, 'cdc-verification.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(`[cdc/verify] OK: ${checks.length} API checks passed; evidence files: ${Object.values(evidence).filter((e) => e.present).length}/3`);
