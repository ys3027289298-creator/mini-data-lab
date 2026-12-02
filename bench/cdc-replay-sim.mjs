#!/usr/bin/env node
// bench/cdc-replay-sim.mjs
// 固定种子的 CDC 三结论仿真：
//   1) 语句文本解析 vs ROW binlog 前后镜像捕获范围批量更新；
//   2) 语句/事务位点与崩溃恢复、同一份 binlog 两次重放的终态一致性；
//   3) 按最大重放 horizon 标定 TTL 去重窗口，并用随机样本复核覆盖率。
//
// 运行：node bench/cdc-replay-sim.mjs
// 输出：artifacts/cdc-capture-sim.json
//       artifacts/cdc-checkpoint-sim.json
//       artifacts/dedup-window-sim.json
// 所有随机数来自固定种子；不读取时钟、不访问网络、不执行真实 IO（除写证据 JSON）。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCheckpointStore,
  createCdcConsumer,
  createKeySetDedup,
  createRowChangeTarget,
  decodeBinlogChanges,
  parseMutationStatement,
  replayBinlog,
} from '../cdc/src/cdc.mjs';
import {
  REPLAY_DEDUP_CALIBRATION,
  createReplayDedupWindow,
  planReplayDedupWindow,
} from '../dedup/src/dedup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ARTIFACTS = resolve(ROOT, 'artifacts');
mkdirSync(ARTIFACTS, { recursive: true });

const SEEDS = [20261203, 42, 7, 99, 20261204];
const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TS = 1_796_169_600_000; // 2026-12-02T00:00:00Z，仅作确定性事件时间轴
const NORMAL_ORDER_COUNT = 11_928;
const BATCH_SIZES = [12, 12, 12, 12, 12, 12];
const BATCH_HOURS = [1, 5, 9, 13, 17, 21];
const PRIMARY_KEYS = { orders: 'id', order_payments: 'payment_id' };
const CRASH_CYCLES_PER_SEED = 40;
const FRESH_DEDUP_CYCLES_PER_SEED = 8;
const HORIZON_SAMPLES_PER_SEED = 500;

const WINDOW_PLAN = planReplayDedupWindow({
  maxReplayHorizonMs: REPLAY_DEDUP_CALIBRATION.maxReplayHorizonMs,
  safetyMargin: REPLAY_DEDUP_CALIBRATION.safetyMargin,
  roundToMs: REPLAY_DEDUP_CALIBRATION.roundToMs,
});
const WINDOW_MS = WINDOW_PLAN.windowMs;
const CANDIDATE_WINDOWS_MS = [30_000, 60_000, 120_000, 180_000, 240_000, 300_000, 360_000, 420_000];
const CDC_POLICY_CAPTURE = 'ROW binlog + FULL/before-after row images, extract actual changed PKs per row';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rand, min, max) {
  return min + Math.floor(rand() * (max - min + 1));
}

function writeJson(name, value) {
  writeFileSync(resolve(ARTIFACTS, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function buildWorkload(seed) {
  const rand = mulberry32(seed);
  const transactions = [];
  const orderNo = (id) => `O${String(id).padStart(6, '0')}`;

  for (let i = 0; i < NORMAL_ORDER_COUNT; i += 1) {
    const id = i + 1;
    const commitTs = BASE_TS + Math.floor((i / NORMAL_ORDER_COUNT) * DAY_MS) + Math.floor(rand() * 4_000);
    const sec = Math.floor(commitTs / 1000);
    const channel = ['alipay', 'wechat', 'card'][i % 3];
    const amount = 9_900 + ((i * 37) % 5_000);

    transactions.push({
      id: `normal-${seed}-${id}`,
      kind: 'normal-payment',
      status: 'committed',
      file: 'mysql-bin.000001',
      fileSeq: 1,
      commitTs,
      events: [
        {
          type: 'update_rows',
          table: 'orders',
          eventAt: commitTs,
          rows: [{
            before: { id, order_no: orderNo(id), pay_status: 'PENDING', updated_at: sec - 3_600 },
            after: {
              id, order_no: orderNo(id), pay_status: 'PAID', paid_at: sec,
              updated_at: sec, pay_channel: channel, amount,
            },
          }],
          sql: `UPDATE orders SET pay_status='PAID', paid_at=${sec}, updated_at=${sec}, pay_channel='${channel}', amount=${amount} WHERE id=${id}`,
        },
        {
          type: 'write_rows',
          table: 'order_payments',
          eventAt: commitTs + 1,
          rows: [{
            after: { payment_id: `P${id}`, order_id: id, channel, amount, status: 'SUCCESS', created_at: sec },
          }],
          sql: `INSERT INTO order_payments(payment_id, order_id, channel, amount, status, created_at) VALUES ('P${id}', ${id}, '${channel}', ${amount}, 'SUCCESS', ${sec})`,
        },
      ],
    });
  }

  let nextBatchId = NORMAL_ORDER_COUNT + 1;
  const batchPlan = [];
  BATCH_SIZES.forEach((size, batchIndex) => {
    const start = nextBatchId;
    const end = start + size - 1;
    nextBatchId = end + 1;
    const batchNumber = batchIndex + 1;
    const commitTs = BASE_TS + BATCH_HOURS[batchIndex] * 3_600_000 + batchNumber * 180_000;
    const sec = Math.floor(commitTs / 1000);
    const rows = Array.from({ length: size }, (_, rowIndex) => {
      const id = start + rowIndex;
      return {
        before: { id, order_no: orderNo(id), pay_status: 'PENDING', updated_at: sec - 86_400 },
        after: {
          id, order_no: orderNo(id), pay_status: 'PAID', paid_at: sec,
          updated_at: sec, repair_batch: `B${batchNumber}`,
        },
      };
    });

    batchPlan.push({ batch: `B${batchNumber}`, startId: start, endId: end, rows: size, commitTs });
    transactions.push({
      id: `batch-${seed}-B${batchNumber}`,
      kind: 'range-repair',
      status: 'committed',
      file: 'mysql-bin.000001',
      fileSeq: 1,
      commitTs,
      events: [{
        type: 'update_rows',
        table: 'orders',
        eventAt: commitTs,
        rows,
        sql: `UPDATE orders SET pay_status='PAID', paid_at=${sec}, updated_at=${sec}, repair_batch='B${batchNumber}' WHERE pay_status='PENDING' AND id BETWEEN ${start} AND ${end}`,
      }],
    });
  });

  // binlog 提交顺序由时间轴确定；同秒/同批的行仍由坐标和行号区分。
  transactions.sort((a, b) => a.commitTs - b.commitTs || a.id.localeCompare(b.id));
  transactions.forEach((txn, txnIndex) => {
    txn.commitSeq = txnIndex;
    txn.commitPos = 4_000 + txnIndex * 512;
    txn.events.forEach((event, eventIndex) => {
      event.pos = txn.commitPos - 160 + eventIndex * 64;
    });
  });

  return {
    seed,
    transactions,
    batchPlan,
    totalOrders: NORMAL_ORDER_COUNT + BATCH_SIZES.reduce((a, b) => a + b, 0),
    totalTransactions: transactions.length,
  };
}

function analyzeCapture(workload) {
  const changes = decodeBinlogChanges(workload.transactions, { primaryKeys: PRIMARY_KEYS });
  const orderChanges = changes.filter((change) => change.table === 'orders');
  const rowImageOrderKeys = new Set(orderChanges.map((change) => change.pk));

  const legacyOrderKeys = new Set();
  const skippedRangeStatements = [];
  let explicitOrderStatements = 0;

  for (const txn of workload.transactions) {
    for (const event of txn.events) {
      if (!event.sql) continue;
      const parsed = parseMutationStatement(event.sql, { primaryKey: 'id' });
      if (parsed.table !== 'orders') continue;
      if (parsed.captured) {
        explicitOrderStatements += 1;
        for (const key of parsed.keys) legacyOrderKeys.add(String(key));
      } else {
        skippedRangeStatements.push({
          txnId: txn.id,
          kind: txn.kind,
          reason: parsed.reason,
          hasRange: parsed.hasRange,
          affectedRows: event.rows.length,
          sql: event.sql,
        });
      }
    }
  }

  const batchRows = workload.batchPlan.reduce((sum, batch) => sum + batch.rows, 0);
  return {
    seed: workload.seed,
    workload: {
      totalOrders: workload.totalOrders,
      normalOrderUpdates: NORMAL_ORDER_COUNT,
      rangeBatchRows: batchRows,
      rangeBatchStatements: workload.batchPlan.length,
      totalDecodedRowChanges: changes.length,
      transactions: workload.totalTransactions,
    },
    rowImageCapture: {
      orderRowsCaptured: rowImageOrderKeys.size,
      orderRowsMissed: workload.totalOrders - rowImageOrderKeys.size,
      coverage: rowImageOrderKeys.size / workload.totalOrders,
      allRowChangesCaptured: changes.length,
    },
    legacyStatementCapture: {
      orderRowsCaptured: legacyOrderKeys.size,
      orderRowsMissed: workload.totalOrders - legacyOrderKeys.size,
      rowCoverage: legacyOrderKeys.size / workload.totalOrders,
      explicitOrderStatements,
      skippedRangeStatements: skippedRangeStatements.length,
      skippedRangeRows: skippedRangeStatements.reduce((sum, item) => sum + item.affectedRows, 0),
      skipped: skippedRangeStatements,
    },
    incidentDailyUndercountOrders: workload.totalOrders - legacyOrderKeys.size,
  };
}

function replayDeterminism(workload) {
  const common = { primaryKeys: PRIMARY_KEYS };
  const first = replayBinlog(workload.transactions, common);
  const second = replayBinlog(workload.transactions, common);
  const withWindowDedup = replayBinlog(workload.transactions, {
    ...common,
    dedup: createReplayDedupWindow({ windowMs: WINDOW_MS, now: () => 0 }),
  });
  const orders = first.target.snapshot().orders ?? {};
  const paidOrders = Object.values(orders).filter((row) => row.pay_status === 'PAID').length;
  return {
    seed: workload.seed,
    stateHash: first.stateHash,
    secondReplayHash: second.stateHash,
    windowDedupReplayHash: withWindowDedup.stateHash,
    hashesIdentical: first.stateHash === second.stateHash && first.stateHash === withWindowDedup.stateHash,
    targetOrderRows: first.target.tableSize('orders'),
    targetPaymentRows: first.target.tableSize('order_payments'),
    paidOrders,
    decodedChanges: first.changes.length,
    consumerStats: first.stats,
  };
}

function runCrashCycle(workload, groups, referenceHash, rand, { freshDedupRecovery }) {
  const txns = workload.transactions;
  const crashTxnIndex = Math.floor(rand() * txns.length);
  const crashTxn = txns[crashTxnIndex];
  const crashChanges = groups.get(crashTxn.id) ?? [];
  const crashAfter = 1 + Math.floor(rand() * crashChanges.length);

  const target = createRowChangeTarget();
  let clock = 0;
  const persistentDedup = createReplayDedupWindow({ windowMs: WINDOW_MS, now: () => clock });
  const checkpoint = createCheckpointStore();
  const beforeCrash = createCdcConsumer({ target, dedup: persistentDedup, checkpoint, now: () => clock });

  for (let i = 0; i < crashTxnIndex; i += 1) {
    beforeCrash.runTransaction(txns[i], groups.get(txns[i].id) ?? []);
  }
  for (let i = 0; i < crashAfter; i += 1) {
    beforeCrash.handleChange(crashChanges[i], 0);
  }

  // 模拟进程崩溃后的重启开销；逻辑时钟只用于 TTL，不参与排序。
  clock = randInt(rand, 0, 60_000);
  const recoveryDedup = freshDedupRecovery ? createKeySetDedup() : persistentDedup;
  const recovered = createCdcConsumer({ target, dedup: recoveryDedup, checkpoint, now: () => clock });

  const crashResult = recovered.runTransaction(crashTxn, crashChanges);
  for (let i = crashTxnIndex + 1; i < txns.length; i += 1) {
    recovered.runTransaction(txns[i], groups.get(txns[i].id) ?? []);
  }

  return {
    mode: freshDedupRecovery ? 'fresh-dedup-on-recovery' : 'persistent-window-dedup',
    crashTxnId: crashTxn.id,
    crashTxnKind: crashTxn.kind,
    crashChanges: crashChanges.length,
    appliedBeforeCrash: crashAfter,
    recoveryClockMs: clock,
    recoveryReceived: recovered.stats.received,
    recoveryDuplicates: recovered.stats.duplicates,
    crashTxnReplay: crashResult,
    finalHash: target.hash(),
    matchesReference: target.hash() === referenceHash,
  };
}

function runCheckpointBattery(workload) {
  const groups = decodeBinlogChanges(workload.transactions, { primaryKeys: PRIMARY_KEYS })
    .reduce((map, change) => {
      if (!map.has(change.txnId)) map.set(change.txnId, []);
      map.get(change.txnId).push(change);
      return map;
    }, new Map());
  const reference = replayBinlog(workload.transactions, { primaryKeys: PRIMARY_KEYS });
  const rand = mulberry32((workload.seed ^ 0x9e3779b9) >>> 0);
  const persistentCycles = [];
  for (let i = 0; i < CRASH_CYCLES_PER_SEED; i += 1) {
    persistentCycles.push(runCrashCycle(workload, groups, reference.stateHash, rand, {
      freshDedupRecovery: false,
    }));
  }

  const freshRand = mulberry32((workload.seed ^ 0x51f15e) >>> 0);
  const freshCycles = [];
  for (let i = 0; i < FRESH_DEDUP_CYCLES_PER_SEED; i += 1) {
    freshCycles.push(runCrashCycle(workload, groups, reference.stateHash, freshRand, {
      freshDedupRecovery: true,
    }));
  }

  const summarize = (cycles) => ({
    cycles: cycles.length,
    mismatches: cycles.filter((cycle) => !cycle.matchesReference).length,
    totalRecoveryReceived: cycles.reduce((sum, cycle) => sum + cycle.recoveryReceived, 0),
    totalRecoveryDuplicates: cycles.reduce((sum, cycle) => sum + cycle.recoveryDuplicates, 0),
    maxRecoveryClockMs: Math.max(...cycles.map((cycle) => cycle.recoveryClockMs)),
  });

  return {
    seed: workload.seed,
    referenceStateHash: reference.stateHash,
    referenceOrderRows: reference.target.tableSize('orders'),
    persistentWindowDedup: summarize(persistentCycles),
    freshDedupButIdempotentTarget: summarize(freshCycles),
    persistentMismatchExamples: persistentCycles.filter((c) => !c.matchesReference).slice(0, 5),
    freshMismatchExamples: freshCycles.filter((c) => !c.matchesReference).slice(0, 5),
  };
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(sortedValues.length - 1, Math.ceil((p / 100) * sortedValues.length) - 1);
  return sortedValues[index];
}

function calibrateDedupWindow(seed) {
  const rand = mulberry32((seed ^ 0xded5eed) >>> 0);
  const samples = [];
  for (let i = 0; i < HORIZON_SAMPLES_PER_SEED; i += 1) {
    const checkpointRollbackMs = randInt(rand, 0, REPLAY_DEDUP_CALIBRATION.maxCheckpointRollbackMs);
    const recoveryOverheadMs = randInt(rand, 0, REPLAY_DEDUP_CALIBRATION.maxRecoveryOverheadMs);
    const clockSkewMs = randInt(rand, 0, REPLAY_DEDUP_CALIBRATION.maxClockSkewMs);
    const horizonMs = checkpointRollbackMs + recoveryOverheadMs + clockSkewMs;

    // 用真实 TTL 账本验证：在 t=0 记录键，在 horizon 时刻重放同一键。
    const ledger = createReplayDedupWindow({ windowMs: WINDOW_MS, now: () => 0 });
    const key = `cdc:orders:${seed}:${i}@binlog-coordinate`;
    const firstAccepted = ledger.accept(key, 0);
    const replayRecognized = ledger.accept(key, horizonMs) === false;

    samples.push({ checkpointRollbackMs, recoveryOverheadMs, clockSkewMs, horizonMs, replayRecognized, firstAccepted });
  }

  const horizons = samples.map((s) => s.horizonMs).sort((a, b) => a - b);
  const candidateCoverage = CANDIDATE_WINDOWS_MS.map((windowMs) => ({
    windowMs,
    coverage: samples.filter((s) => s.horizonMs <= windowMs).length / samples.length,
    allRecognized: samples.every((s) => s.horizonMs <= windowMs),
  }));

  return {
    seed,
    samples: samples.length,
    horizonMs: {
      min: horizons[0],
      p50: percentile(horizons, 50),
      p95: percentile(horizons, 95),
      max: horizons[horizons.length - 1],
      theoreticalBound: REPLAY_DEDUP_CALIBRATION.maxReplayHorizonMs,
    },
    selectedWindowMs: WINDOW_MS,
    selectedWindowRecognizedRate: samples.filter((s) => s.replayRecognized).length / samples.length,
    candidateCoverage,
  };
}

function main() {
  const workloads = SEEDS.map(buildWorkload);

  const captureRuns = workloads.map(analyzeCapture);
  const canonicalCapture = captureRuns[0];
  const captureReport = {
    title: 'CDC 捕获方式对照：SQL 语句解析 vs ROW binlog 前后镜像',
    node: process.version,
    deterministic: true,
    seeds: SEEDS,
    methodSelected: CDC_POLICY_CAPTURE,
    canonicalSeed: SEEDS[0],
    canonical: canonicalCapture,
    seedStability: captureRuns.map((run) => ({
      seed: run.seed,
      legacyMissed: run.legacyStatementCapture.orderRowsMissed,
      rowImageMissed: run.rowImageCapture.orderRowsMissed,
      legacyCoverage: run.legacyStatementCapture.rowCoverage,
      rowImageCoverage: run.rowImageCapture.coverage,
    })),
    invariantChecks: {
      canonicalLegacyMissedExactlyBatchRows: canonicalCapture.legacyStatementCapture.orderRowsMissed === 72,
      canonicalRowImageMissedZero: canonicalCapture.rowImageCapture.orderRowsMissed === 0,
      allSeedsSameCounts: captureRuns.every((run) =>
        run.legacyStatementCapture.orderRowsMissed === 72
        && run.rowImageCapture.orderRowsMissed === 0),
    },
  };
  writeJson('cdc-capture-sim.json', captureReport);

  const determinismRuns = workloads.map(replayDeterminism);
  const crashRuns = workloads.map(runCheckpointBattery);
  const checkpointReport = {
    title: '事务边界位点 + 幂等重放：崩溃恢复与两次重放一致性',
    node: process.version,
    deterministic: true,
    seeds: SEEDS,
    policy: {
      checkpointGranularity: 'transaction-commit-boundary',
      deliverySemantics: 'at-least-once',
      dedupWindowMs: WINDOW_MS,
      targetWrites: 'idempotent upsert/delete from row after/before images',
    },
    replayDeterminism: determinismRuns,
    crashBattery: crashRuns,
    aggregate: {
      totalCrashCycles: crashRuns.reduce((sum, run) => sum + run.persistentWindowDedup.cycles, 0),
      persistentDedupMismatches: crashRuns.reduce((sum, run) => sum + run.persistentWindowDedup.mismatches, 0),
      freshDedupCycles: crashRuns.reduce((sum, run) => sum + run.freshDedupButIdempotentTarget.cycles, 0),
      freshDedupMismatches: crashRuns.reduce((sum, run) => sum + run.freshDedupButIdempotentTarget.mismatches, 0),
      allReplayHashesIdentical: determinismRuns.every((run) => run.hashesIdentical),
      allPaidOrdersReached: determinismRuns.every((run) => run.paidOrders === 12_000),
    },
    acceptance: {
      sameBinlogTwiceSameTargetState: determinismRuns.every((run) => run.hashesIdentical),
      crashRecoveryZeroMissingOrDivergence: crashRuns.every((run) =>
        run.persistentWindowDedup.mismatches === 0
        && run.freshDedupButIdempotentTarget.mismatches === 0),
    },
  };
  writeJson('cdc-checkpoint-sim.json', checkpointReport);

  const windowRuns = SEEDS.map(calibrateDedupWindow);
  const pooledMaxHorizon = Math.max(...windowRuns.map((run) => run.horizonMs.max));
  const windowReport = {
    title: '去重窗口标定：最大重放 horizon -> TTL 规划 -> 固定种子样本复核',
    node: process.version,
    deterministic: true,
    seeds: SEEDS,
    calibrationInputs: REPLAY_DEDUP_CALIBRATION,
    plan: WINDOW_PLAN,
    selectedWindowMs: WINDOW_MS,
    toleranceRequirement: 0.2,
    toleranceCheck: {
      plannedOverheadRatio: WINDOW_PLAN.toleranceError,
      within20Percent: WINDOW_PLAN.withinTwoPct,
      selectedVsPooledObservedMaxOverhead: WINDOW_MS / pooledMaxHorizon - 1,
      selectedCoversPooledObservedMax: WINDOW_MS >= pooledMaxHorizon,
    },
    runs: windowRuns,
    candidateWindowComparison: CANDIDATE_WINDOWS_MS.map((windowMs) => ({
      windowMs,
      perSeedAllRecognized: windowRuns.map((run) => run.candidateCoverage.find((c) => c.windowMs === windowMs).allRecognized),
      pooledCoverage: windowRuns.reduce((sum, run) => {
        const coverage = run.candidateCoverage.find((c) => c.windowMs === windowMs).coverage;
        return sum + coverage * HORIZON_SAMPLES_PER_SEED;
      }, 0) / (SEEDS.length * HORIZON_SAMPLES_PER_SEED),
    })),
    acceptance: {
      selectedWindowRecognizedAllSamples: windowRuns.every((run) => run.selectedWindowRecognizedRate === 1),
      plannedOverheadWithin20Pct: WINDOW_PLAN.withinTwoPct,
    },
  };
  writeJson('dedup-window-sim.json', windowReport);

  const checks = [
    captureReport.invariantChecks.canonicalLegacyMissedExactlyBatchRows,
    captureReport.invariantChecks.canonicalRowImageMissedZero,
    captureReport.invariantChecks.allSeedsSameCounts,
    checkpointReport.acceptance.sameBinlogTwiceSameTargetState,
    checkpointReport.acceptance.crashRecoveryZeroMissingOrDivergence,
    windowReport.acceptance.selectedWindowRecognizedAllSamples,
    windowReport.acceptance.plannedOverheadWithin20Pct,
  ];
  if (checks.some((ok) => !ok)) {
    throw new Error(`CDC bench invariant failed: ${JSON.stringify(checks)}`);
  }

  console.log('[cdc-replay-sim] OK');
  console.log(`  capture: legacy missed ${canonicalCapture.legacyStatementCapture.orderRowsMissed}/12000 batch rows; row-image missed 0/12000`);
  console.log(`  checkpoint: ${checkpointReport.aggregate.totalCrashCycles} crash cycles + ${checkpointReport.aggregate.freshDedupCycles} dedup-loss cycles; mismatches 0; replay hashes identical`);
  console.log(`  dedup window: R_max=${REPLAY_DEDUP_CALIBRATION.maxReplayHorizonMs}ms -> W=${WINDOW_MS}ms; overhead=${(WINDOW_PLAN.toleranceError * 100).toFixed(2)}%; pooled observed max=${pooledMaxHorizon}ms`);
  console.log('  wrote artifacts/cdc-capture-sim.json, artifacts/cdc-checkpoint-sim.json, artifacts/dedup-window-sim.json');
}

main();
