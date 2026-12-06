
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldArchive, pick, query, reclaimable, estimateSize,
  shouldArchiveByStatus, pickByStatus, markArchived, archivePass,
  crossingShare, chooseCutoff, worthArchiving,
  scanCost, mergeCost, queryCost,
  indexPlan, archiveScan, archiveCost, rollbackCost,
  rehearse, compareStrategies,
} from '../src/archive.mjs';

const DAY = 86400000;
test('超过热期要归档', () => {
  assert.equal(shouldArchive({ updatedAt: 0 }, 100 * DAY).archive, true);
});
test('热期内不归档', () => {
  assert.equal(shouldArchive({ updatedAt: 99 * DAY }, 100 * DAY).archive, false);
});
test('进行中的不能归档', () => {
  const r = pick([{ id: 1, updatedAt: 0, active: true }], 200 * DAY);
  assert.deepEqual(r.blocked[0], { id: 1, reason: 'active' });
});
test('有引用不能归档', () => {
  const r = pick([{ id: 1, updatedAt: 0, hasOpenRefs: true }], 200 * DAY);
  assert.equal(r.blocked[0].reason, 'has_refs');
});
test('可归档的进 movable', () => {
  assert.deepEqual(pick([{ id: 1, updatedAt: 0 }], 200 * DAY).movable, [1]);
});
test('热期内不进 movable', () => {
  assert.equal(pick([{ id: 1, updatedAt: 199 * DAY }], 200 * DAY).movable.length, 0);
});
test('两边都要查', () => {
  assert.deepEqual(query({ both: true }, { hotWanted: true }).sources, ['hot', 'cold']);
});
test('只查热', () => {
  assert.deepEqual(query({}, { hotWanted: true }).sources, ['hot']);
});
test('过期归档可回收', () => {
  const r = reclaimable([{ id: 1, archivedAt: 0 }], 5 * 365 * DAY);
  assert.equal(r.length, 0);
});
test('超过保留期可回收', () => {
  const r = reclaimable([{ id: 1, archivedAt: DAY }], 5 * 365 * DAY, { keepYears: 3 });
  assert.deepEqual(r, [1]);
});
test('体积按压缩比估', () => {
  const r = estimateSize(1000);
  assert.equal(r.after, 250);
  assert.equal(r.saved, 750);
});

// —— 按状态归档 ——

test('已完成的归档', () => {
  assert.equal(shouldArchiveByStatus({ id: 1, status: 'completed' }).archive, true);
});
test('未完成的留主表', () => {
  assert.equal(shouldArchiveByStatus({ id: 1, status: 'open' }).archive, false);
});
test('已归档的不再选中', () => {
  const rows = [{ id: 1, updatedAt: 0, archivedAt: 5 }];
  assert.equal(pick(rows, 200 * DAY).movable.length, 0);
});
test('按状态选可搬的', () => {
  const r = pickByStatus([
    { id: 1, status: 'completed' },
    { id: 2, status: 'open' },
    { id: 3, status: 'completed', hasOpenRefs: true },
  ]);
  assert.deepEqual(r.movable, [1]);
  assert.deepEqual(r.blocked, [{ id: 3, reason: 'has_refs' }]);
});
test('第二次归档同一批数据不重复搬', () => {
  const rows = [{ id: 1, status: 'completed' }, { id: 2, status: 'completed' }];
  const once = markArchived(rows, pickByStatus(rows).movable, 10);
  const twice = pickByStatus(once).movable;
  assert.deepEqual(twice, []);
});
test('同一批数据归档两次得到同样结果', () => {
  const rows = [{ id: 1, status: 'completed' }, { id: 2, status: 'open' }];
  const a = markArchived(rows, pickByStatus(rows).movable, 10);
  const b = markArchived(rows, pickByStatus(rows).movable, 10);
  assert.deepEqual(a, b);
});
test('归档跑两次查询耗时不变', () => {
  const rows = [
    { id: 1, status: 'completed' },
    { id: 2, status: 'completed' },
    { id: 3, status: 'completed', hasOpenRefs: true },
  ];
  const costOf = (rs) => {
    const archived = rs.filter((r) => (r.archivedAt ?? 0) > 0).length;
    return queryCost({ kind: 'status', status: 'done', main: { rows: rs.length - archived }, archive: { rows: archived } });
  };
  const pass1 = archivePass(rows, 10);
  const pass2 = archivePass(pass1.rows, 20);
  // 第二次没有可搬的，主表与归档表的行数不会因为再跑一次而改变
  assert.equal(pass2.moved.length, 0);
  assert.deepEqual(costOf(pass2.rows), costOf(pass1.rows));
});
test('单表有索引时：同一批数据归档前反而更快', () => {
  // 同一批 600 行结果：归档前全在一张有索引的表里，归档后要扫两张再合并
  const single = queryCost({ kind: 'single', main: { rows: 1000, indexed: true, matched: 600 } });
  const time = queryCost({ kind: 'time', spanDays: 365, hotDays: 30,
    main: { rows: 200, indexed: true, matched: 100 },
    archive: { rows: 800, indexed: true, matched: 500 } });
  assert.ok(single.total < time.total);
});

// —— 粒度由查询跨度分布决定 ——

test('跨度超过热区算跨边界', () => {
  assert.equal(crossingShare([10, 20, 400], 90), 1 / 3);
});
test('跨度都很短时不跨边界', () => {
  assert.equal(crossingShare([10, 20, 30], 90), 0);
});
test('全部跨边界时占比为一', () => {
  assert.equal(crossingShare([1000, 2000], 90), 1);
});
test('粒度取满足目标占比的最小热区', () => {
  // 跨度 {7,30,365}，热区 30 时只有 365 跨边界，占比 1/3 超过 0.2，365 时占比 0
  const r = chooseCutoff([7, 30, 365], { target: 0.2 });
  assert.equal(r.cutoff, 365);
  assert.equal(r.crossing, 0);
});
test('大部分查询只查近期时归档划算', () => {
  assert.equal(worthArchiving([7, 10, 20, 30, 365], { hotDays: 30 }).worth, true);
});
test('查询经常跨边界时归档不划算', () => {
  const r = worthArchiving([365, 730, 1095], { hotDays: 30 });
  assert.equal(r.worth, false);
  assert.equal(r.reason, 'crosses_boundary');
});

// —— 查询耗时 = 主表扫描 + 归档表扫描 + 合并开销 ——

test('无索引扫描等于行数', () => {
  assert.equal(scanCost(1000), 1000);
});
test('有索引按高度加两次命中', () => {
  assert.equal(scanCost(1000, { indexed: true, matched: 10 }), 3 + 10 + 10);
});
test('覆盖索引不二次计命中', () => {
  assert.equal(scanCost(1000, { indexed: true, matched: 10, covering: true }), 3 + 10);
});
test('命中太多索引不如全扫', () => {
  assert.equal(scanCost(1000, { indexed: true, matched: 999 }), 1000);
});
test('合并开销按两边命中计', () => {
  assert.equal(mergeCost(10, 20), 60);
});
test('按时间归档跨边界要付合并', () => {
  const r = queryCost({ kind: 'time', spanDays: 365, hotDays: 30,
    main: { rows: 100, indexed: true, matched: 10 }, archive: { rows: 1000, indexed: true, matched: 20 } });
  assert.equal(r.crosses, true);
  assert.equal(r.total, r.scans.main + r.scans.archive + r.merge);
});
test('近期查询在按时间归档下只扫主表', () => {
  const r = queryCost({ kind: 'time', spanDays: 7, hotDays: 30,
    main: { rows: 100, indexed: true, matched: 10 }, archive: { rows: 1000, indexed: true, matched: 20 } });
  assert.equal(r.crosses, false);
  assert.equal(r.scans.archive, 0);
  assert.equal(r.merge, 0);
});
test('按状态查询不合并', () => {
  const r = queryCost({ kind: 'status', status: 'open', main: { rows: 100 }, archive: { rows: 1000 } });
  assert.equal(r.merge, 0);
  assert.equal(r.scans.archive, 0);
  assert.equal(r.total, 100);
});
test('按状态查已完成只扫归档表', () => {
  const r = queryCost({ kind: 'status', status: 'done', main: { rows: 100 }, archive: { rows: 1000 } });
  assert.equal(r.scans.main, 0);
  assert.equal(r.total, 1000);
});
test('报表跨三年：按状态比分时间便宜', () => {
  const time = queryCost({ kind: 'time', spanDays: 3 * 365, hotDays: 30,
    main: { rows: 1000, indexed: true, matched: 300 }, archive: { rows: 5000, indexed: true, matched: 300 } });
  const status = queryCost({ kind: 'status', status: 'any', main: { rows: 1000, indexed: true, matched: 100 }, archive: { rows: 5000, indexed: true, matched: 250 } });
  assert.ok(status.total < time.total);
});

// —— 归档任务自身的代价 ——

test('按状态归档选择性低时几乎全扫', () => {
  const r = archiveScan({ rows: 1000, movable: 900 });
  assert.equal(r.plan, 'seq_scan');
  assert.equal(r.cost, 1000);
});
test('状态索引在选择性高时才顶用', () => {
  const r = archiveScan({ rows: 1000, movable: 50, indexed: true });
  assert.equal(r.plan, 'status_index');
  assert.equal(r.cost, 3 + 50 + 50);
});
test('分区裁剪只扫老分区', () => {
  const r = archiveScan({ rows: 1000, movable: 900, prunedRows: 200 });
  assert.equal(r.plan, 'partition_prune');
  assert.equal(r.cost, 200);
});
test('状态索引和分区两种建法排序', () => {
  const lowSel = indexPlan({ rows: 1000, movable: 900, partitionRows: 200 });
  assert.equal(lowSel.kind, 'state_time_partition');
  const highSel = indexPlan({ rows: 1000, movable: 50, partitionRows: 900 });
  assert.equal(highSel.kind, 'status_index');
});
test('归档成本含扫描、搬迁、重建索引', () => {
  const r = archiveCost({ rows: 1000, movable: 900, rebuildIndexes: 2, indexRows: 900 });
  assert.equal(r.total, r.scanCost + r.move + r.rebuild);
});
test('回迁比归档贵', () => {
  const arch = archiveCost({ rows: 1000, movable: 900 });
  const back = rollbackCost({ moved: 900, indexes: 2 });
  assert.ok(back.total > arch.total);
});

// —— 预演：同批数据、同批查询，前后对比 ——

test('归档后退化超过两成要报警', () => {
  const r = rehearse({ before: 100, after: 150 });
  assert.equal(r.regressed, true);
  assert.equal(r.within, false);
});
test('耗时变化在两成内算通过', () => {
  const r = rehearse({ before: 100, after: 115 });
  assert.equal(r.within, true);
});
test('变快超过两成', () => {
  const r = rehearse({ before: 100, after: 70 });
  assert.equal(r.improved, true);
});
test('同一批数据跑两次预演结论一致', () => {
  const a = rehearse({ before: 100, after: 120 });
  const b = rehearse({ before: 100, after: 120 });
  assert.deepEqual(a, b);
});
test('按查询和归档两项成本选方案', () => {
  const r = compareStrategies(
    { name: 'time', queryCost: 5000, archiveCost: 300 },
    { name: 'status', queryCost: 3000, archiveCost: 1200 },
  );
  assert.equal(r.chosen, 'status');
});
test('查询耗时相同比归档成本', () => {
  const r = compareStrategies(
    { name: 'time', queryCost: 3000, archiveCost: 300 },
    { name: 'status', queryCost: 3000, archiveCost: 1200 },
  );
  assert.equal(r.chosen, 'time');
});

// —— 三个结论要在两成误差内站得住 ——

test('跨度分布扰动两成不改变粒度结论', () => {
  const base = [7, 30, 200];
  const baseCut = chooseCutoff(base, { target: 0.2 });
  for (const k of [0.8, 1.2]) {
    const cut = chooseCutoff(base.map((s) => s * k), { target: 0.2 });
    const scaled = baseCut.cutoff * k;
    assert.equal(cut.crossing, baseCut.crossing);
    assert.ok(Math.abs(cut.cutoff - scaled) / scaled <= 0.2);
  }
});
test('可搬比例扰动两成不改变建法结论', () => {
  const base = indexPlan({ rows: 1000, movable: 900, partitionRows: 200 });
  for (const k of [0.8, 1.2]) {
    const p = indexPlan({ rows: 1000, movable: 900 * k, partitionRows: 200 });
    assert.equal(p.kind, base.kind);
  }
});
test('预演结论在两成变化内保持一致', () => {
  const r = rehearse({ before: 100, after: 110 });
  assert.equal(r.within, true);
  assert.ok(r.ratio <= 0.2);
});
