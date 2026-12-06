
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  plan, tiered, cascade, dryRun,
  decodePolicy, resolvePolicy, policyForRecord, retentionDeadline, cascadeHorizon,
  appealWindowDays, softDelete, canView, purgeEligible,
  previewDeletion, previewSubset, confirmPreview, executePreview,
  runMetric, dailyMetrics, alertThreshold, checkAlert,
  proposePolicy, approvePolicy, applyPolicy,
  backupCoverage, restoreDrill, strategyMetrics, compareStrategies,
} from '../src/retention.mjs';

const DAY = 86400000;
const now = 100 * 86400000;
test('超期记录进删除集', () => {
  const r = plan([{ id: 1, at: 0 }], { days: 90 }, now);
  assert.equal(r.drop.length, 1);
});
test('期内记录保留', () => {
  const r = plan([{ id: 1, at: now - 1000 }], { days: 90 }, now);
  assert.equal(r.keep.length, 1);
});
test('法务留存优先于按天删', () => {
  const r = plan([{ id: 1, at: 0 }], { days: 90, holdUntil: [{ id: 1, until: now + 1000 }] }, now);
  assert.equal(r.keep.length, 1);
});
test('分层按天数选档', () => {
  assert.equal(tiered(5, [{ upToDays: 7, name: 'full' }, { upToDays: 90, name: 'agg' }]).name, 'full');
});
test('超出所有档位则删除', () => {
  assert.equal(tiered(9999, [{ upToDays: 7, name: 'full' }]).name, 'drop');
});
test('级联包含子记录', () => {
  assert.deepEqual(cascade('a', [{ parent: 'a', child: 'b' }]).sort(), ['a', 'b']);
});
test('级联递归到孙记录', () => {
  assert.equal(cascade('a', [{ parent: 'a', child: 'b' }, { parent: 'b', child: 'c' }]).length, 3);
});
test('无关联只删自己', () => {
  assert.deepEqual(cascade('a', []), ['a']);
});
test('干跑给出待删数量', () => {
  assert.equal(dryRun({ drop: [1, 2], keep: [3] }).wouldDelete, 2);
});
test('无删除时标记安全', () => {
  assert.equal(dryRun({ drop: [], keep: [1] }).safe, true);
});

// ---- 策略表：按类配置 ----
test('通配类型被拒绝', () => {
  const r = decodePolicy({ dataType: '*', days: 90, effectiveAt: 0, scope: 'new', channel: 'primary' });
  assert.equal(r.reason, 'wildcard_or_missing_type');
});
test('缺生效时间被拒绝，不默认立即生效', () => {
  const r = decodePolicy({ dataType: 'attendance', days: 730, scope: 'all', channel: 'primary' });
  assert.equal(r.reason, 'missing_effective_at');
});
test('缺生效范围被拒绝，不默认只影响新数据', () => {
  const r = decodePolicy({ dataType: 'attendance', days: 730, effectiveAt: 0, channel: 'primary' });
  assert.equal(r.reason, 'missing_scope');
});
test('天数必须为正', () => {
  assert.equal(decodePolicy({ dataType: 'attendance', days: 0, effectiveAt: 0, scope: 'all', channel: 'primary' }).reason, 'bad_days');
});
test('合法策略通过', () => {
  const r = decodePolicy({ dataType: 'attendance', days: 730, effectiveAt: 0, scope: 'all', channel: 'primary' });
  assert.equal(r.ok, true);
});

// ---- 策略解析：按类取当前生效的一条 ----
const policyTable = [
  { dataType: 'attendance', days: 730, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attachment', days: 1000, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { dataType: 'attendance', days: 730, effectiveAt: 0, scope: 'all', channel: 'backup' },
];
test('考勤按两年以上，日志按半年，互不影响', () => {
  assert.equal(resolvePolicy(policyTable, 'attendance', now).policy.days, 730);
  assert.equal(resolvePolicy(policyTable, 'log', now).policy.days, 180);
});
test('没有该类的策略就报错，不回退统一天数', () => {
  assert.equal(resolvePolicy(policyTable, 'profile', now).reason, 'no_policy');
});
test('同类多条取生效最晚的一条', () => {
  const p = [
    { dataType: 'log', days: 90, effectiveAt: 0, scope: 'all', channel: 'primary' },
    { dataType: 'log', days: 180, effectiveAt: 10 * DAY, scope: 'all', channel: 'primary' },
  ];
  assert.equal(resolvePolicy(p, 'log', 20 * DAY).policy.days, 180);
  assert.equal(resolvePolicy(p, 'log', 5 * DAY).policy.days, 90);
});
test('生效时间未到不算数', () => {
  const p = [{ dataType: 'log', days: 180, effectiveAt: 200 * DAY, scope: 'all', channel: 'primary' }];
  assert.equal(resolvePolicy(p, 'log', now).reason, 'not_effective_yet');
});

// ---- 生效范围：显式声明 ----
test('scope=new：旧数据仍按旧策略', () => {
  const p = [
    { dataType: 'attendance', days: 90, effectiveAt: 0, scope: 'all', channel: 'primary' },
    { dataType: 'attendance', days: 730, effectiveAt: 50 * DAY, scope: 'new', channel: 'primary' },
  ];
  const old = policyForRecord(p, { id: 1, type: 'attendance', at: 10 * DAY }, now);
  const fresh = policyForRecord(p, { id: 2, type: 'attendance', at: 60 * DAY }, now);
  assert.equal(old.policy.days, 90);
  assert.equal(fresh.policy.days, 730);
});
test('scope=all：旧数据也立刻按新策略', () => {
  const p = [
    { dataType: 'attendance', days: 90, effectiveAt: 0, scope: 'all', channel: 'primary' },
    { dataType: 'attendance', days: 730, effectiveAt: 50 * DAY, scope: 'all', channel: 'primary' },
  ];
  const old = policyForRecord(p, { id: 1, type: 'attendance', at: 10 * DAY }, now);
  assert.equal(old.policy.days, 730);
});
test('scope=all 从生效时刻起算完整期限', () => {
  const policy = { days: 730, effectiveAt: 50 * DAY, scope: 'all' };
  assert.equal(retentionDeadline(policy, 10 * DAY), 50 * DAY + 730 * DAY);
});
test('scope=new 从数据产生时刻起算', () => {
  const policy = { days: 730, effectiveAt: 50 * DAY, scope: 'new' };
  assert.equal(retentionDeadline(policy, 60 * DAY), 60 * DAY + 730 * DAY);
});

// ---- 级联：按最长的那条算 ----
const cascadeRecords = [
  { id: 'att', type: 'attendance', at: 0 },
  { id: 'punch', type: 'attachment', at: 0 },
];
test('主记录 730 天、附件 1000 天：整组等到 1000 天', () => {
  const r = cascadeHorizon('att', [{ parent: 'att', child: 'punch' }], cascadeRecords, policyTable, 800 * DAY);
  assert.equal(r.maxDeadline, 1000 * DAY);
  assert.equal(r.limitingRecord, 'punch');
  assert.equal(r.deletable, false);
});
test('到最长那条的期限才可删', () => {
  const r = cascadeHorizon('att', [{ parent: 'att', child: 'punch' }], cascadeRecords, policyTable, 1000 * DAY);
  assert.equal(r.deletable, true);
});
test('子记录缺策略就报错，不按主表天数兜底', () => {
  const recs = [{ id: 'att', type: 'attendance', at: 0 }, { id: 'x', type: 'unknown', at: 0 }];
  const r = cascadeHorizon('att', [{ parent: 'att', child: 'x' }], recs, policyTable, now);
  assert.equal(r.reason, 'missing_policy');
});
test('级联递归也覆盖孙记录', () => {
  const recs = [
    { id: 'a', type: 'attendance', at: 0 },
    { id: 'b', type: 'log', at: 0 },
    { id: 'c', type: 'attachment', at: 0 },
  ];
  const r = cascadeHorizon('a', [{ parent: 'a', child: 'b' }, { parent: 'b', child: 'c' }], recs, policyTable, now);
  assert.equal(r.maxDeadline, 1000 * DAY);
  assert.equal(r.nodes.length, 3);
});

// ---- 逻辑删除 + 延迟清理 ----
test('延迟窗口由最长申诉期定出', () => {
  assert.equal(appealWindowDays([7, 30, 15]).days, 30);
});
test('没有申诉期就不给窗口', () => {
  assert.equal(appealWindowDays([]).ok, false);
});
test('软删保留数据，打上删除时刻', () => {
  const rows = softDelete([{ id: 1 }, { id: 2 }], [1], now);
  assert.equal(rows[0].deletedAt, now);
  assert.equal(rows[1].deletedAt, undefined);
});
test('延迟期内应用层看不到', () => {
  assert.equal(canView({ id: 1, deletedAt: now }), false);
});
test('延迟期内法务能看', () => {
  assert.equal(canView({ id: 1, deletedAt: now }, { legal: true }), true);
});
test('未删除的记录谁都能看', () => {
  assert.equal(canView({ id: 1 }), true);
});
test('窗口走完才可物理清理', () => {
  const r = purgeEligible([{ id: 1, deletedAt: now - 31 * DAY }, { id: 2, deletedAt: now }], { now, appealDays: 30 });
  assert.deepEqual(r.ids, [1]);
});
test('窗口非法拒绝清理', () => {
  assert.equal(purgeEligible([], { now, appealDays: 0 }).reason, 'bad_appeal_window');
});

// ---- 干跑 ----
// 取一个 800 天后的时点：考勤 730 天已超期，日志 180 天已超期，第二条考勤还没到 820 天。
const purgeAt = 800 * DAY;
const mixRecords = [
  { id: 'a1', type: 'attendance', at: 0 },        // 730 天，超期
  { id: 'l1', type: 'log', at: 0 },               // 180 天，超期
  { id: 'a2', type: 'attendance', at: 90 * DAY }, // 820 天，未超期
];
test('干跑只算不删：给出条数与影响表', () => {
  const r = previewDeletion(mixRecords, policyTable, purgeAt);
  assert.equal(r.wouldDelete, 2);
  assert.deepEqual(r.tables.sort(), ['attendance', 'log']);
  assert.equal(r.byTable.attendance, 1);
  assert.equal(r.requiresApproval, true);
});
test('干跑不改变输入数据', () => {
  const before = JSON.stringify(mixRecords);
  previewDeletion(mixRecords, policyTable, purgeAt);
  assert.equal(JSON.stringify(mixRecords), before);
});
test('缺策略时干跑报错而不是跳过', () => {
  const r = previewDeletion([{ id: 1, type: 'nope', at: 0 }], policyTable, purgeAt);
  assert.equal(r.reason, 'missing_policy');
});
test('带级联口径：主记录到期但附件没到期，整组都不删', () => {
  const recs = [
    { id: 'att', type: 'attendance', at: 0 },
    { id: 'punch', type: 'attachment', at: 0 },
  ];
  const r = previewDeletion(recs, policyTable, 800 * DAY, { edges: [{ parent: 'att', child: 'punch' }] });
  assert.equal(r.wouldDelete, 0);
});
test('带级联口径：整组到最长期限时一起删', () => {
  const recs = [
    { id: 'att', type: 'attendance', at: 0 },
    { id: 'punch', type: 'attachment', at: 0 },
  ];
  const r = previewDeletion(recs, policyTable, 1000 * DAY, { edges: [{ parent: 'att', child: 'punch' }] });
  assert.equal(r.wouldDelete, 2);
  assert.deepEqual(r.ids, ['att', 'punch']);
});
test('范围之外的不顺手多删', () => {
  const recs = [
    { id: 'a1', type: 'attendance', at: 0 },
    { id: 'l1', type: 'log', at: 0 },
  ];
  const r = previewSubset(recs, [recs[0]], policyTable, purgeAt);
  assert.equal(r.wouldDelete, 1);
  assert.deepEqual(r.outsideScope, ['l1']);
});
test('子记录排在父记录前面时，整组仍按最长那条', () => {
  const recs = [
    { id: 'punch', type: 'attachment', at: 0 },
    { id: 'att', type: 'attendance', at: 0 },
  ];
  const r = previewDeletion(recs, policyTable, 800 * DAY, { edges: [{ parent: 'att', child: 'punch' }] });
  assert.equal(r.wouldDelete, 0);
});
test('从子记录出发求闭包也包含父记录', () => {
  const recs = [
    { id: 'att', type: 'attendance', at: 0 },
    { id: 'punch', type: 'attachment', at: 0 },
  ];
  const r = cascadeHorizon('punch', [{ parent: 'att', child: 'punch' }], recs, policyTable, 800 * DAY);
  assert.deepEqual(r.nodes.sort(), ['att', 'punch']);
  assert.equal(r.maxDeadline, 1000 * DAY);
});

// ---- 审批后才真删 ----
const report = previewDeletion(mixRecords, policyTable, purgeAt);
test('审批人必须是数据归属方指定的人', () => {
  assert.equal(confirmPreview(report, { approvedBy: 'alice', designatedBy: 'bob' }).reason, 'not_designated');
});
test('没有指定归属方不能确认', () => {
  assert.equal(confirmPreview(report, { approvedBy: 'alice' }).reason, 'no_designated_owner');
});
test('确认绑定到报告内容', () => {
  const ok = confirmPreview(report, { approvedBy: 'alice', designatedBy: 'alice' });
  assert.equal(ok.ok, true);
  assert.equal(ok.fingerprint, report.fingerprint);
});
test('未审批不执行', () => {
  assert.deepEqual(executePreview(report, null, mixRecords, now).ids, []);
});
test('报告内容变了，旧审批失效', () => {
  const approval = confirmPreview(report, { approvedBy: 'alice', designatedBy: 'alice' });
  const changed = [...mixRecords, { id: 'l2', type: 'log', at: 0 }];
  const r = executePreview(report, approval, changed, now);
  assert.equal(r.reason, 'report_changed');
  assert.deepEqual(r.ids, []);
});
test('指纹对不上就拒绝（审批被挪用）', () => {
  const approval = { ...confirmPreview(report, { approvedBy: 'alice', designatedBy: 'alice' }), fingerprint: 'deadbeef' };
  assert.equal(executePreview(report, approval, mixRecords, purgeAt).reason, 'stale_approval');
});
test('审批有效且数据未变才返回待删 id', () => {
  const approval = confirmPreview(report, { approvedBy: 'alice', designatedBy: 'alice' });
  const r = executePreview(report, approval, mixRecords, purgeAt);
  assert.equal(r.ok, true);
  assert.deepEqual(r.ids.sort(), ['a1', 'l1']);
});

// ---- 监控 ----
test('按天汇总删除条数与失败次数', () => {
  const rows = dailyMetrics([
    { day: 1, deleted: 10, failed: 0 },
    { day: 1, deleted: 5, failed: 2 },
    { day: 2, deleted: 3, failed: 1 },
  ]);
  assert.equal(rows[0].deleted, 15);
  assert.equal(rows[0].failed, 2);
  assert.equal(rows[1].runs, 1);
});
test('阈值由容忍偏差定出', () => {
  assert.equal(alertThreshold(1000, { tolerance: 0.01 }).threshold, 10);
});
test('零容忍：阈值 0，失败即告警', () => {
  const a = checkAlert({ failed: 1, deleted: 0 }, { expected: 100, tolerance: 0 });
  assert.equal(a.threshold, 0);
  assert.equal(a.alert, true);
});
test('失败超过阈值告警', () => {
  const a = checkAlert({ failed: 11, deleted: 0 }, { expected: 1000, tolerance: 0.01 });
  assert.equal(a.alert, true);
});
test('失败未超阈值不告警', () => {
  const a = checkAlert({ failed: 5, deleted: 0 }, { expected: 1000, tolerance: 0.01 });
  assert.equal(a.alert, false);
});
test('期望条数为 0 无法定阈值', () => {
  assert.equal(alertThreshold(0).reason, 'bad_expected');
});

// ---- 策略审批 ----
const proposal = proposePolicy(
  { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'primary' },
  { proposedBy: 'ops', reason: '日志法定期限为半年' },
);
test('策略提案必须带理由', () => {
  assert.equal(proposePolicy({ dataType: 'log', days: 1, effectiveAt: 0, scope: 'all', channel: 'primary' }, { proposedBy: 'ops' }).reason, 'proposer_and_reason_required');
});
test('缺法务审批不能落表', () => {
  const owner = approvePolicy(proposal, { role: 'owner', by: 'alice', owners: { log: 'alice' } });
  assert.equal(applyPolicy(owner, now).reason, 'legal_approval_missing');
});
test('缺归属方审批不能落表', () => {
  const legal = approvePolicy(proposal, { role: 'legal', by: 'counsel' });
  assert.equal(applyPolicy(legal, now).reason, 'owner_approval_missing');
});
test('归属方审批人必须是指定的人', () => {
  const r = approvePolicy(proposal, { role: 'owner', by: 'bob', owners: { log: 'alice' } });
  assert.equal(r.reason, 'not_data_owner');
});
test('两方签齐才落表，审计记录永久保留', () => {
  const legal = approvePolicy(proposal, { role: 'legal', by: 'counsel' });
  const owner = approvePolicy(legal, { role: 'owner', by: 'alice', owners: { log: 'alice' } });
  const r = applyPolicy(owner, now);
  assert.equal(r.ok, true);
  assert.equal(r.audit.retention, 'permanent');
  assert.equal(r.audit.approvals.length, 2);
});

// ---- 备份同表、恢复演练 ----
const withBackup = [...policyTable, { dataType: 'log', days: 180, effectiveAt: 0, scope: 'all', channel: 'backup' }];
test('备份期写进同一张策略表并可查询', () => {
  const r = backupCoverage(withBackup, 'attendance', now);
  assert.equal(r.backupDays, 730);
  assert.equal(r.coversDeleted, true);
});
test('备份期短于主库期时恢复不了被删数据', () => {
  const p = withBackup.map((x) => (x.dataType === 'log' && x.channel === 'backup' ? { ...x, days: 90 } : x));
  const r = backupCoverage(p, 'log', now);
  assert.equal(r.coversDeleted, false);
  assert.equal(r.gapDays, -90);
});
test('策略表里没有备份行就报错', () => {
  assert.equal(backupCoverage(policyTable, 'log', now).reason, 'no_backup_policy');
});
test('恢复演练覆盖被删数据才算过', () => {
  const r = restoreDrill({ deletedIds: ['a1', 'l1'], restoredIds: ['a1', 'l1'] });
  assert.equal(r.ok, true);
  assert.equal(r.coverage, 1);
});
test('演练漏掉被删数据要报出来', () => {
  const r = restoreDrill({ deletedIds: ['a1', 'l1'], restoredIds: ['a1'] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['l1']);
});

// ---- 两种存法对照 ----
test('恢复速度不达标的路直接排除，即使更便宜', () => {
  const r = compareStrategies([
    { name: 'cold', recoveryHours: 72, annualCost: 100 },
    { name: 'soft', recoveryHours: 1, annualCost: 400 },
  ], { maxRecoveryHours: 24 });
  assert.equal(r.chosen, 'soft');
  assert.deepEqual(r.rejectedByRecovery, ['cold']);
});
test('都达标取年成本低的', () => {
  const r = compareStrategies([
    { name: 'cold', recoveryHours: 2, annualCost: 100 },
    { name: 'soft', recoveryHours: 1, annualCost: 400 },
  ], { maxRecoveryHours: 24 });
  assert.equal(r.chosen, 'cold');
});
test('没有恢复要求就不选，避免偷偷拍权重', () => {
  assert.equal(compareStrategies([{ name: 'x', recoveryHours: 1, annualCost: 1 }]).reason, 'recovery_requirement_required');
});
test('没有可行解如实报错', () => {
  const r = compareStrategies([{ name: 'cold', recoveryHours: 72, annualCost: 100 }], { maxRecoveryHours: 24 });
  assert.equal(r.reason, 'no_feasible_strategy');
});
