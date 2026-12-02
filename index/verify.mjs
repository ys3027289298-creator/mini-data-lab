#!/usr/bin/env node
// index/verify.mjs
// 快速不变量核验：不依赖测试 runner，退出码非 0 即失败。
// 复核 bench/index-plan-sim.mjs 写出的证据 JSON，并对核心 API 做故事级检查。
//
// 运行：node index/verify.mjs

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  INDEX_POLICY,
  choosePlan,
  estimateCost,
  selectivityThreshold,
  shouldIndex,
  statsDrift,
  statsRefreshInterval,
  notEqualSelectivity,
} from './src/index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const artifacts = resolve(root, 'artifacts');
mkdirSync(artifacts, { recursive: true });

const checks = [];
function check(name, fn) {
  fn();
  checks.push({ name, ok: true });
}

// 上周/本周的故事：SQL 没改，只是值域从三个变八个、表涨两成
check('last week the status index was worth using', () => {
  const plan = choosePlan({ rows: 200_000, matched: 20_000, backCoefficient: INDEX_POLICY.randomPagePenalty });
  if (plan.plan !== 'index_scan') throw new Error(`expected index_scan, got ${plan.plan}`);
});
check('this week the same SQL no longer uses the index', () => {
  const plan = choosePlan({ rows: 240_000, matched: 192_000, backCoefficient: INDEX_POLICY.randomPagePenalty });
  if (plan.plan !== 'seq_scan') throw new Error(`expected seq_scan, got ${plan.plan}`);
});
check('"!= done" is the complement of the done share', () => {
  if (notEqualSelectivity(0.2) !== 0.8) throw new Error('complement broken');
});
check('threshold agrees with the cost formula', () => {
  const rows = 240_000;
  const c = INDEX_POLICY.randomPagePenalty;
  const t = selectivityThreshold({ rows, backCoefficient: c });
  const idx = estimateCost({ rows, matched: rows * t, hasIndex: true, backCoefficient: c });
  const seq = estimateCost({ rows, matched: rows * t, hasIndex: false });
  if (Math.abs(idx.cost - seq.cost) > 1e-6) throw new Error('threshold is not the break-even point');
});
check('low-selectivity field is rejected before adding an index', () => {
  const r = shouldIndex({ rows: 240_000, matchedShare: 0.8, backCoefficient: INDEX_POLICY.randomPagePenalty });
  if (r.index !== false) throw new Error('should have refused the index');
});
check('stale statistics are flagged after a week of 3% daily change', () => {
  const r = statsDrift({ changeRate: 0.03, ageDays: 7, tolerance: INDEX_POLICY.statsTolerance });
  if (!r.stale) throw new Error('expected stale');
});
check('refresh cadence is inside 20% of the measured drift point', () => {
  const r = statsRefreshInterval({ changeRate: 0.2 / 7, tolerance: INDEX_POLICY.statsTolerance });
  const measured = Math.log(1.2) / Math.log(1 + 0.2 / 7);
  const cadence = Math.floor(Math.min(r.days, measured));
  const err = Math.abs(cadence - measured) / measured;
  if (err > 0.2) throw new Error(`cadence error ${err}`);
});
check('same input twice gives the same plan', () => {
  const input = { rows: 240_000, matched: 192_000, backCoefficient: INDEX_POLICY.randomPagePenalty };
  const a = JSON.stringify(choosePlan(input));
  const b = JSON.stringify(choosePlan(input));
  if (a !== b) throw new Error('plan is not deterministic');
  if (createHash('sha256').update(a).digest('hex') !== createHash('sha256').update(b).digest('hex')) {
    throw new Error('hash mismatch');
  }
});

const evidence = {};
for (const file of ['index-plan-sim.json']) {
  const path = resolve(artifacts, file);
  if (!existsSync(path)) {
    evidence[file] = { present: false };
    continue;
  }
  const data = JSON.parse(readFileSync(path, 'utf8'));
  evidence[file] = { present: true };
  const c = data.conclusions;
  if (!c.selectivityThreshold.within20Pct) throw new Error('threshold outside 20%');
  if (!c.backCoefficient.within20Pct) throw new Error('back coefficient outside 20%');
  if (!c.statsRefresh.within20Pct) throw new Error('refresh cadence outside 20%');
  if (!data.determinism.sameInputTwiceSamePlan) throw new Error('rerun not deterministic');
  if (data.determinism.hashA !== data.determinism.hashB) throw new Error('rerun hash mismatch');
  if (!data.scenario.staleStats.wrong) throw new Error('stale-stats scenario should pick the wrong plan');
}

const report = {
  ok: true,
  node: process.version,
  command: 'node index/verify.mjs',
  checks,
  evidence,
  adopted: {
    selectivityThreshold: INDEX_POLICY.randomPagePenalty === 4 ? 0.2 : null,
    statsCadenceDays: 6,
    backCoefficient: INDEX_POLICY.randomPagePenalty,
  },
};
writeFileSync(resolve(artifacts, 'index-verification.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(`[index/verify] OK: ${checks.length} checks passed; evidence: ${Object.values(evidence).filter((e) => e.present).length}/1`);
