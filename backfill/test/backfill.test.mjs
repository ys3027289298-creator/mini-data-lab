
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findInstanceGaps,
  failedDates,
  createRetryPlan,
  createBackfillPlan,
  rowKey,
  contentFingerprint,
  createTargetTable,
  runBackfill,
  createBackfillTool,
} from '../src/backfill.mjs';
import { incidentFixture } from '../../schedule/src/schedule.mjs';

// 事故实例表（与 schedule.incidentFixture 同源）
const instances = incidentFixture().instances;
const WINDOW = { from: '2026-03-02', to: '2026-03-09' };

test('实例表缺口：只有 03-06/07/08 三天从来没有实例', () => {
  const r = findInstanceGaps(instances, WINDOW);
  assert.deepEqual(r.gaps, ['2026-03-06', '2026-03-07', '2026-03-08']);
  assert.equal(r.gapCount, 3);
  assert.equal(r.expectedDates.length, 8);
});

test('失败记录不等于缺口：失败重跑只指向 03-03（且该日已有成功尝试）', () => {
  assert.deepEqual(failedDates(instances), ['2026-03-03']);
  const plan = createRetryPlan(instances);
  assert.deepEqual(plan.map((p) => p.bizDate), ['2026-03-03']);
  assert.equal(plan[0].reason, 'failed-instance');
  // 关键对照：失败计划里没有任何一个周末/边界缺口日期
  const retryDates = new Set(plan.map((p) => p.bizDate));
  for (const g of ['2026-03-06', '2026-03-07', '2026-03-08']) assert.equal(retryDates.has(g), false);
});

test('补数计划由缺口驱动、按日期升序、标注 instance-table-gap', () => {
  const gap = findInstanceGaps(instances, WINDOW);
  const plan = createBackfillPlan(gap);
  assert.deepEqual(plan.map((p) => p.bizDate), ['2026-03-06', '2026-03-07', '2026-03-08']);
  assert.deepEqual(plan.map((p) => p.seq), [1, 2, 3]);
  assert.ok(plan.every((p) => p.reason === 'instance-table-gap'));
});

test('同一天多条实例（失败+成功）仍算“有实例”，不进缺口', () => {
  const r = findInstanceGaps(instances, WINDOW);
  assert.ok(r.instanceDates.includes('2026-03-03'));
  assert.equal(r.gaps.includes('2026-03-03'), false);
});

test('空实例表 -> 整个参考区间全是缺口（工具不能退化为按失败记录补）', () => {
  const r = findInstanceGaps([], { from: '2026-03-06', to: '2026-03-08' });
  assert.deepEqual(r.gaps, ['2026-03-06', '2026-03-07', '2026-03-08']);
});

test('rowKey 与内容指纹稳定且对行顺序不敏感', () => {
  assert.equal(rowKey({ id: 1, d: 'x' }, ['id']), '1');
  const a = [{ id: 1, v: 'a' }, { id: 2, v: 'b' }];
  const b = [{ id: 2, v: 'b' }, { id: 1, v: 'a' }];
  assert.equal(contentFingerprint(a), contentFingerprint(b));
  assert.notEqual(contentFingerprint(a), contentFingerprint([{ id: 1, v: 'a' }, { id: 2, v: 'c' }]));
});

test('目标表分区替换：旧脏数据被整分区覆盖，快照确定', () => {
  const t = createTargetTable({ keyFields: ['id'] });
  t.replacePartition('2026-03-06', [{ id: 1, v: 'stale' }, { id: 9, v: 'junk' }]);
  const w = t.replacePartition('2026-03-06', [{ id: 1, v: 'fresh' }, { id: 2, v: 'new' }]);
  assert.equal(w.rows, 2);
  assert.deepEqual(t.getPartition('2026-03-06'), [{ id: 1, v: 'fresh' }, { id: 2, v: 'new' }]);
  assert.deepEqual(t.snapshot(), [
    { bizDate: '2026-03-06', id: 1, v: 'fresh' },
    { bizDate: '2026-03-06', id: 2, v: 'new' },
  ]);
});

test('行级 upsert 按自然键合并、重复键覆盖不产生重复行', () => {
  const t = createTargetTable({ keyFields: ['bizDate', 'id'] });
  t.upsertPartition('2026-03-07', [{ id: 1, v: 'a' }]);
  t.upsertPartition('2026-03-07', [{ id: 1, v: 'a2' }, { id: 2, v: 'b' }]);
  assert.equal(t.partitionSize('2026-03-07'), 2);
  assert.equal(t.getPartition('2026-03-07').find((r) => r.id === 1).v, 'a2');
});

// 确定性“源数据”：每个缺口日期给出固定行（模拟同一份源数据）
const sourceFor = (bizDate) => {
  const seed = Number(bizDate.replace(/-/g, ''));
  return [
    { id: `${bizDate}-1`, amount: seed % 100 },
    { id: `${bizDate}-2`, amount: (seed + 7) % 100 },
  ];
};
const transformRow = (r) => ({ order_id: r.id, amount: r.amount, reported: true });

test('端到端补数：三天缺口全部补入，实例记录可回写实例表', async () => {
  const target = createTargetTable({ keyFields: ['order_id'] });
  const tool = createBackfillTool({ target, extract: sourceFor, transform: transformRow });
  const writtenInstances = [];
  const { gapResult, plan, run } = await tool.backfillMissingDays(instances, WINDOW, {
    onInstance: (rec) => writtenInstances.push(rec),
  });
  assert.deepEqual(gapResult.gaps, ['2026-03-06', '2026-03-07', '2026-03-08']);
  assert.equal(plan.length, 3);
  assert.equal(run.ok, true);
  assert.equal(run.succeeded, 3);
  assert.equal(run.failed, 0);
  assert.deepEqual(target.partitionDates(), ['2026-03-06', '2026-03-07', '2026-03-08']);
  assert.equal(target.partitionSize('2026-03-07'), 2);
  assert.equal(writtenInstances.length, 3);
  assert.ok(writtenInstances.every((r) => r.status === 'success' && r.task === 'gap-backfill'));
  // 补完后把新实例并入实例表，缺口归零
  const merged = [...instances, ...writtenInstances.map(({ task, bizDate, status, rows }) => ({ task, bizDate, status, rows }))];
  const after = findInstanceGaps(merged, WINDOW);
  assert.deepEqual(after.gaps, []);
});

test('幂等铁律：同一份源数据补跑两次，目标表快照与指纹完全一致', async () => {
  const target = createTargetTable({ keyFields: ['order_id'] });
  const plan = createBackfillPlan(['2026-03-06', '2026-03-07', '2026-03-08']);
  const opts = { extract: sourceFor, transform: transformRow, target };
  const run1 = await runBackfill(plan, opts);
  const snap1 = target.snapshot();
  const fp1 = target.fingerprint();
  assert.equal(run1.ok, true);
  // 第二次：同一份源数据、同一个目标表（模拟重跑/回放）
  const run2 = await runBackfill(plan, opts);
  assert.equal(run2.ok, true);
  assert.equal(target.fingerprint(), fp1);
  assert.deepEqual(target.snapshot(), snap1);
  assert.equal(target.partitionSize('2026-03-06'), 2); // 没有重复行
  // 第三次用全新目标表跑，指纹也相同（跨目标实例的可复现）
  const target2 = createTargetTable({ keyFields: ['order_id'] });
  await runBackfill(plan, { extract: sourceFor, transform: transformRow, target: target2 });
  assert.equal(target2.fingerprint(), fp1);
  assert.deepEqual(target2.snapshot(), snap1);
});

test('补数途中单日失败被记录为 failed 实例，其余日期继续', async () => {
  const target = createTargetTable({ keyFields: ['order_id'] });
  const plan = createBackfillPlan(['2026-03-06', '2026-03-07', '2026-03-08']);
  const extract = async (d) => {
    if (d === '2026-03-07') throw new Error('source partition missing');
    return sourceFor(d);
  };
  const run = await runBackfill(plan, { extract, transform: transformRow, target });
  assert.equal(run.ok, false);
  assert.equal(run.succeeded, 2);
  assert.equal(run.failed, 1);
  const failedRec = run.instanceRecords.find((r) => r.bizDate === '2026-03-07');
  assert.equal(failedRec.status, 'failed');
  assert.match(failedRec.error, /source partition missing/);
  // 成功的两天已落表，失败那天可单独重试（分区替换语义保证重试成功后一致）
  assert.ok(target.hasPartition('2026-03-06'));
  assert.ok(target.hasPartition('2026-03-08'));
  assert.equal(target.hasPartition('2026-03-07'), false);
});

test('工具入口：retryTargets 与 detectGaps 是两套独立目标', () => {
  const tool = createBackfillTool({ target: createTargetTable(), extract: sourceFor, transform: transformRow });
  const retry = tool.retryTargets(instances);
  const { gapResult } = tool.planFromInstances(instances, WINDOW);
  assert.deepEqual(retry.map((p) => p.bizDate), ['2026-03-03']);
  assert.deepEqual(gapResult.gaps, ['2026-03-06', '2026-03-07', '2026-03-08']);
});
