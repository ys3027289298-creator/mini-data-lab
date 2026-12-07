
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeName, distance, byRatio, byAbsDiff,
  createAliasTable, completeness, mergeGroup, groupRecords, evaluate,
} from '../src/entity.mjs';
import { records, truth, aliasEntries } from '../data.mjs';

const buildAlias = () => {
  const t = createAliasTable();
  for (const [alias, code] of aliasEntries) t.add(alias, code);
  return t;
};

test('标准化：去括号、去后缀、统一全半角', () => {
  assert.equal(normalizeName('星辰数据科技（北京）有限公司'), '星辰数据科技');
  assert.equal(normalizeName('晨曦贸易有限责任公司'), '晨曦贸易');
  assert.equal(normalizeName('晨曦贸易有限公司'), '晨曦贸易');
  assert.equal(normalizeName('晨曦贸易'), '晨曦贸易');
  assert.equal(normalizeName('宏远ＦＩＮＡＮＣＥ有限责任公司'), '宏远FINANCE');
  assert.equal(normalizeName('恒远（集团）有限公司'), '恒远');
});

test('绝对差判据在长短悬殊时失效，比例判据不失效', () => {
  const short = '云帆';               // 两字
  const long = '云帆启航网络信息技术'; // 十字，长度差八，距离也恰好是八
  assert.equal(distance(short, long), 8);
  assert.equal(byAbsDiff(short, long), true);  // 旧版：误判为同一家
  assert.equal(byRatio(short, long), false);   // 新版：差异比例 0.8，不相似
});

test('错别字：比例判据能认，绝对差判据漏掉', () => {
  assert.equal(byRatio('锦绣文化传媒', '锦锈文化传媒'), true);
  assert.equal(byAbsDiff('锦绣文化传媒', '锦锈文化传媒'), false);
});

test('别名表：简称按统一社会信用代码归并，维护留审计', () => {
  const t = buildAlias();
  assert.equal(t.codeOf('星河'), 'C004');
  assert.equal(t.codeOf('不存在的名字'), null);
  assert.equal(t.audit.length, 1);
  assert.equal(t.audit[0].creditCode, 'C004');
});

test('完整度：非空字段数除以总字段数', () => {
  assert.equal(completeness(records[0]), 4 / 5); // r01 缺 phone
  assert.equal(completeness(records[2]), 1 / 5); // r03 只有 name
});

test('合并方向：以完整度高的为准，不是后出现的覆盖先出现的', () => {
  const e1 = records.filter((r) => truth[r.id] === 'E1');
  assert.equal(mergeGroup(e1).id, 'r01'); // 完整度 0.8 最高
  assert.equal(mergeGroup(e1.slice().reverse()).id, 'r01'); // 顺序换了结果不变
});

test('分组与记录顺序无关，重放两次给同样的分组', () => {
  const aliasTable = buildAlias();
  const a = groupRecords(records, { aliasTable });
  const b = groupRecords(records.slice().reverse(), { aliasTable });
  const sig = (gs) => JSON.stringify(gs.map((g) => g.map((r) => r.id)));
  assert.equal(sig(a), sig(b));
});

test('比例判据：误合并率和漏合并率都是零', () => {
  const m = evaluate(groupRecords(records, { similar: byRatio, aliasTable: buildAlias() }), truth);
  assert.deepEqual([m.tp, m.fp, m.fn], [6, 0, 0]);
  assert.equal(m.falseMergeRate, 0);
  assert.equal(m.missedMergeRate, 0);
});

test('绝对差判据：错挂云帆一单，漏掉错别字一单', () => {
  const groups = groupRecords(records, { similar: byAbsDiff, aliasTable: buildAlias() });
  const m = evaluate(groups, truth);
  assert.deepEqual([m.tp, m.fp, m.fn], [5, 1, 1]);
  assert.ok(Math.abs(m.falseMergeRate - 1 / 6) < 1e-9);
  assert.ok(Math.abs(m.missedMergeRate - 1 / 6) < 1e-9);
  // 错挂的那一对：r04 云帆 和 r05 云帆启航网络信息技术
  const g = groups.find((g) => g.some((r) => r.id === 'r04'));
  assert.ok(g.some((r) => r.id === 'r05'));
});
