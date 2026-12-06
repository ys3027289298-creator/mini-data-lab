
// 固定时间线仿真：一次统一的 90 天策略如何删掉本应保留的考勤，
// 以及修复后的策略在同样的时间线上留下什么。输出写 artifacts/retention-sim.json。
//
// 运行：node retention/examples/retention-sim.mjs

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  policyForRecord, retentionDeadline, cascadeHorizon,
  previewDeletion, confirmPreview, executePreview,
  appealWindowDays, softDelete, purgeEligible, backupCoverage, restoreDrill,
  compareStrategies, cascade,
} from '../src/retention.mjs';

const DAY = 86400000;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '../../artifacts/retention-sim.json');

// 三条数据：考勤主记录、打卡原始凭证（附件）、应用日志。都在第 0 天产生。
const RECORDS = [
  { id: 'att-1', type: 'attendance', at: 0, table: 'attendance' },
  { id: 'punch-1', type: 'attachment', at: 0, table: 'attachment', parent: 'att-1' },
  { id: 'log-1', type: 'log', at: 0, table: 'log' },
];
const EDGES = [{ parent: 'att-1', child: 'punch-1' }];

// 事故时：一张表、所有类型一个 90 天。这是上线时拍的，之后没人维护。
const OLD_TABLE = [
  { dataType: 'attendance', days: 90, effectiveAt: 0, scope: 'new', channel: 'primary' },
  { dataType: 'attachment', days: 90, effectiveAt: 0, scope: 'new', channel: 'primary' },
  { dataType: 'log', days: 90, effectiveAt: 0, scope: 'new', channel: 'primary' },
];

// 修复后：按类配期限；生效范围显式（all 表示对已有数据也生效）；
// 备份期写进同一张表；附件比主记录长。
const NEW_TABLE = [
  { dataType: 'attendance', days: 730, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attachment', days: 1095, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attendance', days: 730, effectiveAt: 0, scope: 'all', channel: 'backup' },
  { dataType: 'attachment', days: 1095, effectiveAt: 0, scope: 'all', channel: 'backup' },
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'backup' },
];

const APPEAL_PERIODS = [7, 15, 30]; // 最长的申诉期决定延迟清理窗口

function snapshot(policies, nowDay, label) {
  const now = nowDay * DAY;
  const preview = previewDeletion(RECORDS, policies, now);
  const horizon = cascadeHorizon('att-1', EDGES, RECORDS, policies, now);
  const kept = preview.ok ? RECORDS.filter((r) => !preview.ids.includes(r.id)).map((r) => r.id) : [];
  return {
    label,
    nowDay,
    wouldDelete: preview.ok ? preview.wouldDelete : null,
    wouldDeleteIds: preview.ok ? preview.ids : [],
    byTable: preview.ok ? preview.byTable : {},
    idsStillPresent: kept,
    cascade: horizon.ok
      ? { nodes: horizon.nodes, maxDeadlineDay: horizon.maxDeadline / DAY, limiting: horizon.limitingRecord, deletable: horizon.deletable }
      : { error: horizon.reason },
  };
}

// 事故当天正好是第 540 天（18 个月）：旧策略早在第 90 天就把两条都删了。
const incident = snapshot(OLD_TABLE, 540, 'incident-unified-90d');

// 同一时点在修复后的策略下：考勤与附件都还在，只有日志过了 180 天。
const after = snapshot(NEW_TABLE, 540, 'fixed-per-type');

// 策略变更的生效范围对照：第 400 天把考勤从 90 改成 730，
// scope=new 只保住之后的数据，scope=all 把已有数据也接住。
const changeNew = [
  { dataType: 'attendance', days: 90, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attendance', days: 730, effectiveAt: 400 * DAY, scope: 'new', channel: 'primary' },
  { dataType: 'attachment', days: 1095, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'primary' },
];
const changeAll = [
  { dataType: 'attendance', days: 90, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attendance', days: 730, effectiveAt: 400 * DAY, scope: 'all', channel: 'primary' },
  { dataType: 'attachment', days: 1095, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'primary' },
];
const scopeCompare = [540, 800, 940].map((d) => ({
  day: d,
  attendancePolicyDaysNew: policyForRecord(changeNew, RECORDS[0], d * DAY).policy?.days ?? null,
  attendancePolicyDaysAll: policyForRecord(changeAll, RECORDS[0], d * DAY).policy?.days ?? null,
}));

// 级联按谁算：只看主表 730 天会在第 730 天删掉主记录，而附件本应留到 1095 天；
// 取最长后整组到 1095 天才删。两个口径各算一次会在第 730 天与第 1095 天各删多少。
const cascadeCompare = [730, 1095].map((d) => {
  const horizon = cascadeHorizon('att-1', EDGES, RECORDS, NEW_TABLE, d * DAY);
  // 只按主表口径：主记录到期即整组删
  const naive = d >= 730;
  return {
    day: d,
    naiveDeletesWholeGroup: naive,
    horizonDeletesWholeGroup: horizon.deletable,
    maxDeadlineDay: horizon.maxDeadline / DAY,
    limiting: horizon.limitingRecord,
  };
});

// 干跑 → 审批 → 执行，用的是修复后的策略，在第 1000 天：
// 考勤已过 730 天，但附件期限 1095 天还没到，按级联整组都不该删。
const dryNow = 1000 * DAY;
const report = previewDeletion(RECORDS, NEW_TABLE, dryNow, { edges: EDGES });
const approval = confirmPreview(report, { approvedBy: 'legal-owner', designatedBy: 'legal-owner' });
const executed = executePreview(report, approval, RECORDS, dryNow, NEW_TABLE, { edges: EDGES });
const dryRunEvidence = {
  day: 1000,
  report: { wouldDelete: report.wouldDelete, byTable: report.byTable, ids: report.ids, fingerprint: report.fingerprint },
  approved: approval.ok,
  executionAllowed: executed.ok,
  executionIds: executed.ids,
  note: '附件期限 1095 天，主记录到期也不单独删——由 cascadeHorizon 决定整组时点',
};

// 软删 + 延迟清理：在第 1095 天整组到期，先标记，窗口 30 天，第 1125 天前法务仍可见。
const purgeDay = 1095;
const marked = softDelete(RECORDS, cascade('att-1', EDGES), purgeDay * DAY);
const window = appealWindowDays(APPEAL_PERIODS);
const eligibleAt1125 = purgeEligible(marked, { now: 1125 * DAY, appealDays: window.days });
const eligibleAt1124 = purgeEligible(marked, { now: 1124 * DAY, appealDays: window.days });
const softDeleteEvidence = {
  purgeDay,
  markedIds: marked.filter((r) => r.deletedAt !== undefined).map((r) => r.id),
  appealWindowDays: window.days,
  physicallyEligibleAt1124: eligibleAt1124.ids,
  physicallyEligibleAt1125: eligibleAt1125.ids,
  note: '窗口内数据仍在，只是应用层不可见；只有法务能看',
};

// 备份与恢复演练：备份期与主库一致时，被删数据可恢复；短于主库时恢复不了。
const backupOk = backupCoverage(NEW_TABLE, 'attendance', dryNow);
const shortBackup = NEW_TABLE.map((p) => (
  p.dataType === 'attendance' && p.channel === 'backup' ? { ...p, days: 90 } : p
));
const backupShort = backupCoverage(shortBackup, 'attendance', dryNow);
const drillOk = restoreDrill({ deletedIds: ['att-1', 'punch-1'], restoredIds: ['att-1', 'punch-1'] });
const drillFail = restoreDrill({ deletedIds: ['att-1', 'punch-1'], restoredIds: ['att-1'] });
const backupEvidence = {
  backupDays: backupOk.backupDays,
  primaryDays: backupOk.primaryDays,
  coversDeleted: backupOk.coversDeleted,
  shortBackupCoversDeleted: backupShort.coversDeleted,
  shortBackupGapDays: backupShort.gapDays,
  drillFull: drillOk,
  drillMissing: drillFail,
};

// 两条存法：逻辑删除+延迟清理 vs 归档冷存储。按恢复速度硬要求筛，再取年成本低者。
// 数字是示例量级，绑定关系是确定的：软删恢复快但占主库空间，冷存便宜但恢复慢。
const strategies = compareStrategies([
  { name: 'soft_delete_delayed_purge', recoveryHours: 1, annualCost: 4800, bytes: 2.1e12 },
  { name: 'cold_archive', recoveryHours: 72, annualCost: 900, bytes: 2.1e12 },
], { maxRecoveryHours: 24 });
const strategyEvidence = {
  requirement: '被删数据要在一个工作日内可恢复（24h）',
  candidates: strategies.candidates,
  chosen: strategies.chosen,
  rejectedByRecovery: strategies.rejectedByRecovery,
  note: '软删的 2.1TB 只在延迟窗口内占用主库；冷存按长期占用计价。两者都用同一年字节量口径',
};

const artifact = {
  generatedBy: 'retention/examples/retention-sim.mjs',
  timeline: {
    incidentDay: 540,
    uniformPolicyDays: 90,
    statutoryAttendanceDays: 730,
    statutoryLogDays: 180,
    attachmentDays: 1095,
  },
  incident,
  after,
  scopeCompare,
  cascadeCompare,
  dryRun: dryRunEvidence,
  softDelete: softDeleteEvidence,
  backup: backupEvidence,
  strategies: strategyEvidence,
};

const resultHash = fingerprintOf(artifact);

function fingerprintOf(obj) {
  const s = JSON.stringify(obj);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

artifact.determinism = { resultHash };

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(artifact, null, 2) + '\n');
console.log(`wrote ${OUT}`);
console.log(`incident deleted ${incident.wouldDelete} record(s), fixed keeps ${after.idsStillPresent.length}/3`);
console.log(`scope=new at day 940 -> ${scopeCompare[2].attendancePolicyDaysNew}d, scope=all -> ${scopeCompare[2].attendancePolicyDaysAll}d`);
console.log(`cascade horizon ${cascadeCompare[1].maxDeadlineDay}d (limiting: ${cascadeCompare[1].limiting})`);
