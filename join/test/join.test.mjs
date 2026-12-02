
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashJoin, nestedLoopCost, hashJoinCost, chooseJoin, fanout,
  detectDuplicates, latestPerKey, compositeKeyOf, joinOneToOne, chooseJoinSide } from '../src/join.mjs';

const left = [{ id: 1, n: 'a' }, { id: 1, n: 'b' }, { id: 2, n: 'c' }];
const right = [{ id: 1 }, { id: 3 }];
test('哈希连接匹配', () => {
  const r = hashJoin(left, right, (x) => x.id);
  assert.equal(r.length, 2);
});
test('一对多展开', () => {
  const r = hashJoin(left, [{ id: 1 }], (x) => x.id);
  assert.equal(r.length, 2);
});
test('无匹配返回空', () => {
  assert.equal(hashJoin(left, [{ id: 9 }], (x) => x.id).length, 0);
});

test('嵌套循环代价是乘积', () => {
  assert.equal(nestedLoopCost(10, 20), 200);
});
test('哈希连接代价是加和', () => {
  assert.equal(hashJoinCost(10, 20), 30);
});
test('极小表用嵌套循环', () => {
  assert.equal(chooseJoin({ leftRows: 5, rightRows: 5 }).plan, 'nested_loop');
});
test('大表用哈希', () => {
  assert.equal(chooseJoin({ leftRows: 1000, rightRows: 1000 }).plan, 'hash');
});
test('有索引走索引嵌套', () => {
  assert.equal(chooseJoin({ leftRows: 1000, rightRows: 1000, hasIndex: true }).plan, 'index_nested_loop');
});

test('扇出计算', () => {
  assert.equal(fanout(100, 3).rows, 300);
});
test('扇出过大告警', () => {
  assert.equal(fanout(1000, 2000, { maxRows: 1000 }).tooBig, true);
});

// 重复判定：平均匹配数是二，结果行数就翻一倍
test('重复判定给出平均匹配数', () => {
  const rows = [{ id: 1 }, { id: 1 }, { id: 2 }, { id: 2 }];
  const d = detectDuplicates(rows, (x) => x.id);
  assert.deepEqual(d.dupKeys, [1, 2]);
  assert.equal(d.avgMatches, 2);
  assert.equal(fanout(3, d.avgMatches).rows, 6); // 左表 3 行 × 平均 2 条匹配
});
test('无重复时平均匹配数为一', () => {
  const d = detectDuplicates([{ id: 1 }, { id: 2 }], (x) => x.id);
  assert.equal(d.avgMatches, 1);
  assert.deepEqual(d.dupKeys, []);
});

// 取最新一条：已删除的记录先过滤掉，不能取到已删除版本的空值
const profile = [
  { id: 1, v: 1, name: 'a', deleted: false },
  { id: 1, v: 2, name: null, deleted: true },  // 只有已删除记录时不能取到它
  { id: 2, v: 1, name: 'b', deleted: false },
  { id: 3, v: 1, name: null, deleted: true },  // 只有已删除记录，过滤后无有效行
];
test('取最新一条先过滤已删除', () => {
  const r = latestPerKey(profile, (x) => x.id, { versionOf: (x) => x.v, isValid: (x) => !x.deleted });
  assert.equal(r.length, 2);
  assert.equal(r.find((x) => x.id === 1).name, 'a');
  assert.equal(r.some((x) => x.id === 3), false);
});
test('不过滤会取到已删除的空值', () => {
  const r = latestPerKey(profile, (x) => x.id, { versionOf: (x) => x.v });
  assert.equal(r.find((x) => x.id === 1).name, null);
});
test('同版本按原顺序取先出现的，结果确定', () => {
  const rows = [{ id: 1, v: 1, n: 'x' }, { id: 1, v: 1, n: 'y' }];
  const pick = () => latestPerKey(rows, (x) => x.id, { versionOf: (x) => x.v })[0].n;
  assert.equal(pick(), 'x');
  assert.equal(pick(), pick()); // 同一份数据跑两次给同样结果
});

// 连接条件必须包含所有分区键：只按 id 连会把跨租户同 id 记录连到一起
const accounts = [{ tenant: 't1', id: 1 }, { tenant: 't2', id: 1 }];
const orders = [{ tenant: 't1', id: 1, o: 'a' }, { tenant: 't2', id: 1, o: 'b' }];
test('缺租户键会跨租户错连', () => {
  const r = hashJoin(accounts, orders, (x) => x.id);
  assert.equal(r.length, 4); // 每个账户连到两个租户的订单
});
test('组合键含租户则各连各的', () => {
  const key = compositeKeyOf((x) => x.tenant, (x) => x.id);
  const r = hashJoin(accounts, orders, key);
  assert.equal(r.length, 2);
  assert.equal(r[0].left.tenant, r[0].right.tenant);
});
test('组合键拼接不撞键', () => {
  const key = compositeKeyOf((x) => x.a, (x) => x.b);
  assert.notEqual(key({ a: 'ab', b: 'c' }), key({ a: 'a', b: 'bc' }));
});

// 先聚合再连接：每个用户一条，行数等于左表有匹配的行数
test('先聚合再连接每用户一条', () => {
  const users = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const r = joinOneToOne(users, profile, (x) => x.id, { versionOf: (x) => x.v, isValid: (x) => !x.deleted });
  assert.equal(r.length, 2); // 用户 3 只有已删除记录，无匹配
  assert.equal(r.find((x) => x.left.id === 1).right.name, 'a');
});
test('同一份数据连接两次行数相同', () => {
  const users = [{ id: 1 }, { id: 2 }];
  const run = () => joinOneToOne(users, profile, (x) => x.id, { versionOf: (x) => x.v, isValid: (x) => !x.deleted }).length;
  assert.equal(run(), run());
});

// 数据库连接还是应用层拼装：按查询耗时与传输量两项排序
test('传输量小选数据库连接', () => {
  assert.equal(chooseJoinSide({
    dbJoin: { queryMs: 50, transferBytes: 1e6 },
    appJoin: { queryMs: 20, transferBytes: 500e6 },
  }), 'database');
});
test('数据库慢且传输差不多选应用层', () => {
  assert.equal(chooseJoinSide({
    dbJoin: { queryMs: 900, transferBytes: 1e6 },
    appJoin: { queryMs: 100, transferBytes: 2e6 },
  }), 'application');
});
