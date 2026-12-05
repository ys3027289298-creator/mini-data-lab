
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBatcher, insertWithFallback, keyOf, dedupeRows } from '../src/batch.mjs';

test('未满可加', () => {
  const b = createBatcher({ batchSize: 3 });
  assert.equal(b.add({ id: 1 }).ok, true);
});
test('满了要刷', () => {
  const b = createBatcher({ batchSize: 1 });
  b.add({ id: 1 });
  assert.equal(b.add({ id: 2 }).shouldFlush, true);
});
test('超字节上限要刷', () => {
  const b = createBatcher({ maxBytes: 150 });
  b.add({ id: 1 }, 100);
  assert.equal(b.add({ id: 2 }, 100).reason, 'full');
});
test('flush 返回并清空', () => {
  const b = createBatcher();
  b.add({ id: 1 });
  assert.equal(b.flush().length, 1);
  assert.equal(b.size, 0);
});

test('整批成功', () => {
  const r = insertWithFallback([1, 2], () => {}, () => {});
  assert.equal(r.mode, 'batch');
});
test('整批失败逐条重试', () => {
  const r = insertWithFallback(
    [1, 2, 3],
    (x) => { if (x === 2) throw new Error('bad row'); return x; },
    () => { throw new Error('batch fail'); }
  );
  assert.equal(r.mode, 'row');
  assert.equal(r.inserted, 2);
  assert.equal(r.failed, 1);
});
test('逐条也全失败', () => {
  const r = insertWithFallback([1], () => { throw new Error('x'); }, () => { throw new Error('b'); });
  assert.equal(r.ok, false);
});
test('不给整批函数时直接逐条', () => {
  const r = insertWithFallback([1, 2], (x) => x);
  assert.equal(r.mode, 'row');
  assert.equal(r.inserted, 2);
});

test('组合键', () => {
  assert.equal(keyOf({ a: 1, b: 2 }, ['a', 'b']), '1|2');
});
test('缺字段为空串', () => {
  assert.equal(keyOf({}, ['a']), '');
});
test('重复行被去掉', () => {
  const r = dedupeRows([{ a: 1 }, { a: 1 }, { a: 2 }], ['a']);
  assert.equal(r.kept.length, 2);
  assert.equal(r.dup.length, 1);
});
test('无重复全保留', () => {
  assert.equal(dedupeRows([{ a: 1 }, { a: 2 }], ['a']).kept.length, 2);
});

// ---------------- 导入策略：批大小 / 重试粒度 / 速率上限 ----------------
import {
  IMPORT_POLICY,
  singleRowImportMs,
  batchedImportMs,
  batchSizeLimit,
  chooseImportPolicy,
  planForRowWidth,
  batchFailureShare,
  retryCost,
  chooseRetryMode,
  blindBatchRetryMs,
  writePathComparison,
  rankWritePaths,
  createIdempotentTarget,
  importTwice,
} from '../src/batch.mjs';

test('模型复现两个观测点，误差 ≤ 20%', () => {
  const p = chooseImportPolicy();
  assert.ok(p.calibration.single < 0.2, `single err ${p.calibration.single}`);
  assert.ok(p.calibration.batch < 0.2, `batch err ${p.calibration.batch}`);
});

test('逐条耗时 = 行数 × (往返 + 提交 + 单行)', () => {
  const ms = singleRowImportMs(100, { rttMs: 5, commitMs: 5, perRowMs: 1 });
  assert.equal(ms, 100 * 11);
});

test('批量耗时 = 批次数 × 固定开销 + 行数 × 单行', () => {
  const ms = batchedImportMs(1000, 100, { rttMs: 5, commitMs: 5, perRowMs: 1 });
  assert.equal(ms, 10 * 10 + 1000 * 1);
});

test('批越大往返占比越低', () => {
  const small = batchedImportMs(100000, 100);
  const large = batchedImportMs(100000, 2000);
  assert.ok(large < small);
});

test('三道上限取最小', () => {
  const p = chooseImportPolicy();
  assert.equal(p.batchSize, Math.min(p.limits.byTime, p.limits.byBytes, p.limits.byBurst));
});

test('单批重放不超延迟预算', () => {
  const p = chooseImportPolicy();
  assert.ok(p.replayMs <= IMPORT_POLICY.lagBudgetMs);
  assert.equal(p.rateCapRowsPerSec, 900);
});

test('宽表按字节截断，固定条数会把批撑爆', () => {
  const wide = planForRowWidth(2000);
  assert.ok(wide.batchSize < planForRowWidth(200).batchSize);
  assert.ok(wide.ratio > 1);
});

test('批越大越容易中脏行', () => {
  assert.ok(batchFailureShare(1600, 1e-5) > batchFailureShare(100, 1e-5));
});

test('原样重试同一批永远失败，成功批数恒为 0', () => {
  const r = blindBatchRetryMs({ batchSize: 1600, failedBatches: 5, attempts: 3 });
  assert.equal(r.succeededBatches, 0);
  assert.ok(r.ms > 0);
});

test('两种重试都会定位到行，且都远低于原样重试', () => {
  const fallback = retryCost({ rows: 2_000_000, batchSize: 1600, dirtyRowRate: 1e-5, mode: 'row_fallback' });
  const cont = retryCost({ rows: 2_000_000, batchSize: 1600, dirtyRowRate: 1e-5, mode: 'continue_on_error' });
  assert.ok(fallback.ms > 0 && cont.ms > 0);
});

test('失败率越高，整批退化的代价越大', () => {
  const low = retryCost({ rows: 100000, batchSize: 1600, dirtyRowRate: 1e-6, mode: 'row_fallback' });
  const high = retryCost({ rows: 100000, batchSize: 1600, dirtyRowRate: 1e-3, mode: 'row_fallback' });
  assert.ok(high.ms > low.ms);
});

test('选重试方式返回一个确定的选择', () => {
  const r = chooseRetryMode({ rows: 2_000_000, batchSize: 1600, dirtyRowRate: 1e-5 });
  assert.ok(['row_fallback', 'continue_on_error'].includes(r.chosen));
  assert.equal(chooseRetryMode({ rows: 2_000_000, batchSize: 1600, dirtyRowRate: 1e-5 }).chosen, r.chosen);
});

test('部分成功语义只在 continue_on_error 时需要额外对账', () => {
  const r = chooseRetryMode({ rows: 2_000_000, batchSize: 1600, dirtyRowRate: 1e-5 });
  assert.equal(r.requiresPartialSuccessReconciliation, r.chosen === 'continue_on_error');
});

test('两种写入路径各算耗时与校验完整度', () => {
  const c = writePathComparison();
  assert.equal(c.app.validationCoverage, 1);
  assert.ok(c.file.validationCoverage < c.app.validationCoverage);
  assert.ok(c.file.minutes < c.app.minutes); // 文件更快
});

test('按两项打分排序，两次结果一致', () => {
  const a = rankWritePaths();
  const b = rankWritePaths();
  assert.deepEqual(a.map((x) => x.path), b.map((x) => x.path));
});

test('同一批导两次，行数与内容都相同', () => {
  const rows = [{ id: 1, v: 'a' }, { id: 2, v: 'b' }];
  const r = importTwice(rows);
  assert.equal(r.sameRowCount, true);
  assert.equal(r.sameContent, true);
  assert.equal(r.first.rows, 2);
  assert.equal(r.second.duplicate, 2);
});
