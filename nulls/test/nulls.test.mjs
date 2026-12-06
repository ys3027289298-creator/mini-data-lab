
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inMatch, notInMatch, innerJoin, rewriteSafety, droppedNulls, explicitKey } from '../src/nulls.mjs';

test('IN 命中相等的值', () => {
  assert.equal(inMatch(1, [1, 2]), true);
});

test('IN 遇到 NULL 值不命中', () => {
  assert.equal(inMatch(null, [1, 2]), false);
});

test('IN 列表含 NULL 不影响其他值命中', () => {
  assert.equal(inMatch(1, [1, null]), true);
});

test('NOT IN 列表含 NULL 时全部不命中', () => {
  assert.equal(notInMatch(1, [2, null]), false);
});

test('NOT IN 无 NULL 时正常取反', () => {
  assert.equal(notInMatch(1, [2, 3]), true);
});

test('内连接丢弃两侧键为 NULL 的行', () => {
  const left = [{ key: 1 }, { key: null }];
  const right = [{ key: 1 }, { key: null }];
  const out = innerJoin(left, right);
  assert.equal(out.length, 1);
  assert.equal(out[0].left.key, 1);
});

test('可空连接列判定改写不安全并给出修法', () => {
  assert.equal(rewriteSafety({ leftNullable: true, rightNullable: false }).safe, false);
});

test('非空列改写安全', () => {
  assert.equal(rewriteSafety({ leftNullable: false, rightNullable: false }).reason, 'not_null');
});

test('统计被空值丢掉的行数', () => {
  assert.deepEqual(droppedNulls([{ key: 1 }, { key: null }, { key: undefined }]), { dropped: 2, kept: 1 });
});

test('显式归一标记被过滤的空值', () => {
  assert.equal(explicitKey(null).reason, 'null_filtered');
  assert.equal(explicitKey(5).matched, true);
});

test('端到端：同列 IN 与内连接在 NULL 数据上的差异', () => {
  const rows = [{ key: 1 }, { key: null }, { key: 2 }];
  const keys = [1, 2];
  const viaIn = rows.filter((r) => inMatch(r.key, keys)).length;
  const viaJoin = innerJoin(rows, keys.map((k) => ({ key: k }))).length;
  // 此例两者恰好一致，因为 IN 同样不命中 NULL；真正的坑在 NOT IN
  assert.equal(viaIn, viaJoin);
  assert.equal(notInMatch(1, [2, ...rows.map((r) => r.key)]), false);
});
