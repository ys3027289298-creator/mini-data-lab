#!/usr/bin/env node
// retention/verify.mjs
// 保留与删除治理不变量核验：不依赖 test runner，退出码非 0 即失败。
// 运行：node retention/verify.mjs
//
// 覆盖这次事故的三个根因，各配一条硬约束：
//   - 分类够不够细：按数据类型配置，拒绝通配和统一天数；
//   - 级联按谁算：整组取最长的那条保留期，缺策略就报错；
//   - 策略改了算不算数：生效范围必须显式，scope=new 与 scope=all 结果不同。
// 另外核验软删延迟清理、干跑审批、监控阈值、策略审批、备份同表、演练、两种存法。

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  decodePolicy, resolvePolicy, policyForRecord, retentionDeadline, cascadeHorizon,
  appealWindowDays, softDelete, canView, purgeEligible,
  previewDeletion, previewSubset, confirmPreview, executePreview,
  dailyMetrics, alertThreshold, checkAlert, runMetric,
  proposePolicy, approvePolicy, applyPolicy,
  backupCoverage, restoreDrill, compareStrategies,
} from './src/retention.mjs';

const DAY = 86400000;
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const artifacts = resolve(root, 'artifacts');
mkdirSync(artifacts, { recursive: true });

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

const want = (cond, msg) => { if (!cond) throw new Error(msg); };

const policies = [
  { dataType: 'attendance', days: 730, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attachment', days: 1095, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attendance', days: 730, effectiveAt: 0, scope: 'all', channel: 'backup' },
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'backup' },
  { dataType: 'attachment', days: 1095, effectiveAt: 0, scope: 'all', channel: 'backup' },
];

console.log('==> 分类：按数据类型配置，不接受一刀切');
check('通配类型被拒（统一 90 天正是事故写法）', () => {
  const r = decodePolicy({ dataType: '*', days: 90, effectiveAt: 0, scope: 'new', channel: 'primary' });
  want(r.reason === 'wildcard_or_missing_type', `accepted wildcard: ${JSON.stringify(r)}`);
});
check('缺生效范围被拒，不默认只影响新数据', () => {
  const r = decodePolicy({ dataType: 'attendance', days: 730, effectiveAt: 0, channel: 'primary' });
  want(r.reason === 'missing_scope', 'scope defaulted silently');
});
check('缺生效时间被拒，不默认立即生效', () => {
  const r = decodePolicy({ dataType: 'attendance', days: 730, scope: 'all', channel: 'primary' });
  want(r.reason === 'missing_effective_at', 'effective time defaulted silently');
});
check('考勤按两年以上，日志按半年，同日不同期限', () => {
  const now = 540 * DAY;
  const a = resolvePolicy(policies, 'attendance', now);
  const l = resolvePolicy(policies, 'log', now);
  want(a.policy.days >= 730, `attendance=${a.policy?.days}`);
  want(l.policy.days === 180, `log=${l.policy?.days}`);
});
check('没有该类的策略就报错，不回退统一天数', () => {
  const r = resolvePolicy(policies, 'profile', 540 * DAY);
  want(r.reason === 'no_policy', 'fell back to a default');
});

console.log('==> 级联：整组按最长保留期');
const recs = [
  { id: 'att', type: 'attendance', at: 0 },
  { id: 'punch', type: 'attachment', at: 0 },
];
const edges = [{ parent: 'att', child: 'punch' }];
check('主表 730 天时附件（1095 天）不能被带走', () => {
  const h = cascadeHorizon('att', edges, recs, policies, 800 * DAY);
  want(h.ok, h.reason);
  want(h.maxDeadline === 1095 * DAY, `maxDeadline=${h.maxDeadline / DAY}`);
  want(h.limitingRecord === 'punch', `limiting=${h.limitingRecord}`);
  want(h.deletable === false, 'group deleted before longest period');
});
check('到最长期限整组一起删', () => {
  const h = cascadeHorizon('att', edges, recs, policies, 1095 * DAY);
  want(h.deletable === true, 'not deletable at horizon');
  want(h.nodes.length === 2, 'group incomplete');
});
check('子记录缺策略就报错，不按主表兜底', () => {
  const r = cascadeHorizon('att', edges, [{ id: 'att', type: 'attendance', at: 0 }, { id: 'punch', type: 'nope', at: 0 }], policies, 800 * DAY);
  want(r.reason === 'missing_policy', `reason=${r.reason}`);
});
check('干跑带级联口径：主记录到期但附件未到期，待删为 0', () => {
  const r = previewDeletion(recs, policies, 800 * DAY, { edges });
  want(r.ok && r.wouldDelete === 0, `wouldDelete=${r.wouldDelete}`);
});
check('干跑不带级联口径会多删（说明口径必须显式）', () => {
  const r = previewDeletion(recs, policies, 800 * DAY);
  want(r.wouldDelete === 1, `without edges wouldDelete=${r.wouldDelete}`);
});

console.log('==> 生效范围：改了策略，历史数据算不算');
const scopeBase = [
  { dataType: 'attendance', days: 90, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attendance', days: 730, effectiveAt: 400 * DAY, scope: 'new', channel: 'primary' },
];
const scopeAll = [
  { dataType: 'attendance', days: 90, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attendance', days: 730, effectiveAt: 400 * DAY, scope: 'all', channel: 'primary' },
];
check('scope=new：旧数据仍按 90 天删', () => {
  const r = policyForRecord(scopeBase, { id: 1, type: 'attendance', at: 0 }, 540 * DAY);
  want(r.policy.days === 90, `days=${r.policy.days}`);
});
check('scope=all：旧数据立刻按 730 天', () => {
  const r = policyForRecord(scopeAll, { id: 1, type: 'attendance', at: 0 }, 540 * DAY);
  want(r.policy.days === 730, `days=${r.policy.days}`);
});
check('scope=all 从生效时刻起算完整新期限', () => {
  const d = retentionDeadline({ days: 730, effectiveAt: 400 * DAY, scope: 'all' }, 0);
  want(d === 1130 * DAY, `deadline=${d / DAY}`);
});

console.log('==> 逻辑删除 + 延迟清理');
check('窗口由最长申诉期定出', () => {
  want(appealWindowDays([7, 15, 30]).days === 30, 'window not max appeal');
});
check('窗口内应用层看不到、法务能看到', () => {
  const marked = softDelete([{ id: 1 }], [1], 1095 * DAY);
  want(canView(marked[0]) === false, 'app still sees deleted row');
  want(canView(marked[0], { legal: true }) === true, 'legal cannot see delayed row');
});
check('满窗口才可物理清理', () => {
  const rows = softDelete([{ id: 1 }], [1], 1095 * DAY);
  const early = purgeEligible(rows, { now: 1124 * DAY, appealDays: 30 });
  const onTime = purgeEligible(rows, { now: 1125 * DAY, appealDays: 30 });
  want(early.ids.length === 0, 'purged inside appeal window');
  want(onTime.ids.length === 1, 'not purged after window');
});

console.log('==> 干跑与审批');
const dryRecords = [
  { id: 'a1', type: 'attendance', at: 0 },
  { id: 'l1', type: 'log', at: 0 },
  { id: 'a2', type: 'attendance', at: 90 * DAY },
];
const at = 800 * DAY;
const report = previewDeletion(dryRecords, policies, at);
check('干跑输出条数、影响表和明细', () => {
  want(report.wouldDelete === 2, `wouldDelete=${report.wouldDelete}`);
  want(report.tables.includes('attendance') && report.tables.includes('log'), `tables=${report.tables}`);
  want(report.requiresApproval === true, 'no approval flag');
});
check('非指定归属方不能确认', () => {
  want(confirmPreview(report, { approvedBy: 'x', designatedBy: 'y' }).reason === 'not_designated', 'wrong approver accepted');
});
check('审批绑定报告内容：数据变了就执行不了', () => {
  const approval = confirmPreview(report, { approvedBy: 'alice', designatedBy: 'alice' });
  const changed = [...dryRecords, { id: 'l2', type: 'log', at: 0 }];
  const r = executePreview(report, approval, changed, at);
  want(!r.ok && r.reason === 'report_changed', `unexpected: ${JSON.stringify(r)}`);
  want(r.ids.length === 0, 'deleted despite changed report');
});
check('审批有效且内容未变才返回待删 id', () => {
  const approval = confirmPreview(report, { approvedBy: 'alice', designatedBy: 'alice' });
  const r = executePreview(report, approval, dryRecords, at);
  want(r.ok && r.ids.length === 2, `ids=${JSON.stringify(r.ids)}`);
});
check('范围之外不多删', () => {
  const r = previewSubset(dryRecords, [dryRecords[0]], policies, at);
  want(r.wouldDelete === 1 && r.outsideScope.includes('l1'), 'scope leaked');
});

console.log('==> 监控：按天统计 + 阈值告警');
check('按天汇总删除条数与失败次数', () => {
  const d = dailyMetrics([
    { day: 1, deleted: 10, failed: 0 },
    { day: 1, deleted: 5, failed: 2 },
    { day: 2, deleted: 3, failed: 1 },
  ]);
  want(d[0].deleted === 15 && d[0].failed === 2, `day1=${JSON.stringify(d[0])}`);
});
check('阈值由容忍偏差定出，失败超阈值告警', () => {
  const ok = checkAlert({ failed: 5, deleted: 0 }, { expected: 1000, tolerance: 0.01 });
  const bad = checkAlert({ failed: 11, deleted: 0 }, { expected: 1000, tolerance: 0.01 });
  want(ok.alert === false, 'false alarm');
  want(bad.alert === true, 'missed alarm');
});
check('零容忍时任何失败都告警', () => {
  const r = checkAlert({ failed: 1, deleted: 0 }, { expected: 100, tolerance: 0 });
  want(r.threshold === 0 && r.alert === true, `threshold=${r.threshold}`);
});

console.log('==> 策略审批：法务 + 归属方，记录长期保留');
const proposal = proposePolicy(
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { proposedBy: 'ops', reason: '日志法定期限为半年' },
);
check('缺任何一方审批不能落表', () => {
  const onlyLegal = approvePolicy(proposal, { role: 'legal', by: 'counsel' });
  const onlyOwner = approvePolicy(proposal, { role: 'owner', by: 'alice', owners: { log: 'alice' } });
  want(applyPolicy(onlyLegal, 0).reason === 'owner_approval_missing', 'owner missing accepted');
  want(applyPolicy(onlyOwner, 0).reason === 'legal_approval_missing', 'legal missing accepted');
});
check('两方签齐才落表，审计记录永久保留', () => {
  const legal = approvePolicy(proposal, { role: 'legal', by: 'counsel' });
  const owner = approvePolicy(legal, { role: 'owner', by: 'alice', owners: { log: 'alice' } });
  const r = applyPolicy(owner, 0);
  want(r.ok && r.audit.retention === 'permanent', 'audit not permanent');
  want(r.audit.approvals.length === 2, 'approvals lost');
});
check('提案缺理由被拒', () => {
  const r = proposePolicy({ dataType: 'log', days: 1, effectiveAt: 0, scope: 'all', channel: 'primary' }, { proposedBy: 'ops' });
  want(r.reason === 'proposer_and_reason_required', 'no reason accepted');
});

console.log('==> 备份保留同表 + 恢复演练');
check('备份期写在同一张表并可查询', () => {
  const r = backupCoverage(policies, 'attendance', 540 * DAY);
  want(r.ok && r.backupDays === 730, `backup=${JSON.stringify(r)}`);
});
check('备份期短于主库期时标记恢复不了被删数据', () => {
  const short = policies.map((p) => (p.dataType === 'log' && p.channel === 'backup' ? { ...p, days: 90 } : p));
  const r = backupCoverage(short, 'log', 540 * DAY);
  want(r.coversDeleted === false && r.gapDays === -90, `coverage=${JSON.stringify(r)}`);
});
check('策略表没有备份行就报错，不默认继承主库', () => {
  const r = backupCoverage(policies.filter((p) => p.channel === 'primary'), 'log', 540 * DAY);
  want(r.reason === 'no_backup_policy', 'backup defaulted');
});
check('演练必须覆盖被删数据', () => {
  const full = restoreDrill({ deletedIds: ['a', 'b'], restoredIds: ['a', 'b'] });
  const miss = restoreDrill({ deletedIds: ['a', 'b'], restoredIds: ['a'] });
  want(full.ok === true, 'full restore failed');
  want(miss.ok === false && miss.missing.includes('b'), 'missing deleted data not reported');
});

console.log('==> 两种存法：恢复速度与存储成本各算一次');
check('恢复速度不达标的路直接排除', () => {
  const r = compareStrategies([
    { name: 'cold', recoveryHours: 72, annualCost: 100 },
    { name: 'soft', recoveryHours: 1, annualCost: 400 },
  ], { maxRecoveryHours: 24 });
  want(r.chosen === 'soft', `chosen=${r.chosen}`);
  want(r.rejectedByRecovery.includes('cold'), 'slow path not rejected');
});
check('都达标取年成本低者', () => {
  const r = compareStrategies([
    { name: 'cold', recoveryHours: 2, annualCost: 100 },
    { name: 'soft', recoveryHours: 1, annualCost: 400 },
  ], { maxRecoveryHours: 24 });
  want(r.chosen === 'cold', `chosen=${r.chosen}`);
});
check('缺恢复要求就不选，避免偷偷拍权重', () => {
  const r = compareStrategies([{ name: 'x', recoveryHours: 1, annualCost: 1 }]);
  want(r.reason === 'recovery_requirement_required', 'selected without requirement');
});

// ---- 证据复核：仿真落盘 JSON + 重跑哈希 ----

console.log('==> 证据：retention-sim 落盘与重跑');

const simPath = resolve(artifacts, 'retention-sim.json');
let evidence = { present: false };
if (existsSync(simPath)) {
  const data = JSON.parse(readFileSync(simPath, 'utf8'));
  evidence = { present: true };
  check('事故证据：统一 90 天在第 540 天删光三类数据', () => {
    want(data.incident.wouldDelete === 3, `incident wouldDelete=${data.incident.wouldDelete}`);
    want(data.incident.idsStillPresent.length === 0, 'incident kept data');
  });
  check('修复证据：同一天只删日志，考勤与附件都还在', () => {
    want(data.after.wouldDelete === 1, `after wouldDelete=${data.after.wouldDelete}`);
    want(data.after.wouldDeleteIds.includes('log-1'), 'log not deleted');
    want(data.after.idsStillPresent.includes('att-1') && data.after.idsStillPresent.includes('punch-1'), 'attendance/attachment lost');
  });
  check('生效范围证据：同一时点 scope=new 仍 90 天，scope=all 已 730 天', () => {
    const last = data.scopeCompare[data.scopeCompare.length - 1];
    want(last.attendancePolicyDaysNew === 90, `new=${last.attendancePolicyDaysNew}`);
    want(last.attendancePolicyDaysAll === 730, `all=${last.attendancePolicyDaysAll}`);
  });
  check('级联证据：第 730 天不删整组，第 1095 天才删', () => {
    const [d730, d1095] = data.cascadeCompare;
    want(d730.horizonDeletesWholeGroup === false, 'deleted at 730');
    want(d1095.horizonDeletesWholeGroup === true, 'not deleted at 1095');
    want(d730.limiting === 'punch-1', `limiting=${d730.limiting}`);
  });
  check('软删证据：第 1124 天未满窗口不可清理，第 1125 天可清理', () => {
    want(data.softDelete.physicallyEligibleAt1124.length === 0, 'purged early');
    want(data.softDelete.physicallyEligibleAt1125.length === 2, 'not purgeable at window end');
  });
  check('备份证据：备份期不短于主库时可恢复被删数据', () => {
    want(data.backup.coversDeleted === true, 'backup does not cover deleted');
    want(data.backup.shortBackupCoversDeleted === false, 'short backup wrongly covers');
    want(data.backup.drillFull.ok === true && data.backup.drillMissing.ok === false, 'drill verdicts wrong');
  });
  check('存法证据：按 24h 恢复要求排除冷存', () => {
    want(data.strategies.chosen === 'soft_delete_delayed_purge', `chosen=${data.strategies.chosen}`);
    want(data.strategies.rejectedByRecovery.includes('cold_archive'), 'cold archive not rejected');
  });
}

const simScript = resolve(here, 'examples/retention-sim.mjs');
const hashes = [];
for (let i = 0; i < 2; i++) {
  execFileSync(process.execPath, [simScript], { stdio: 'pipe' });
  hashes.push(JSON.parse(readFileSync(simPath, 'utf8')).determinism.resultHash);
}
check('仿真重跑两次结果哈希一致（同一时间线 → 同一份证据）', () => {
  want(hashes[0] === hashes[1], `rerun hashes differ: ${hashes[0]} vs ${hashes[1]}`);
});

const failed = checks.filter((c) => !c.ok);
const reportOut = {
  ok: failed.length === 0,
  node: process.version,
  command: 'node retention/verify.mjs',
  checks,
  evidence,
  rerunHashes: hashes,
  adopted: {
    classification: 'per data type, wildcard rejected',
    cascade: 'longest retention in the closure',
    scope: 'explicit (scope=new keeps history on old policy; scope=all applies retroactively)',
    deletion: 'soft delete + delayed purge (appeal window)',
    purgeWindowDays: appealWindowDays([7, 15, 30]).days,
  },
};
writeFileSync(resolve(artifacts, 'retention-verification.json'), `${JSON.stringify(reportOut, null, 2)}\n`, 'utf8');

if (failed.length) {
  console.error(`\n[retention/verify] FAILED: ${failed.length}/${checks.length}`);
  process.exit(1);
}
console.log(`\n[retention/verify] OK: ${checks.length} checks passed`);
