
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDigit, validate, normalizeName, buildGolden, resolveSuspended,
  sourceIndex, aggregateByGoldenKey,
} from '../src/uscc.mjs';

// 用 checkDigit 造自洽代码，避免测试数据里硬编码易错的 18 位串
const valid = (base17) => base17 + checkDigit(base17);
// 三个经国标算法验证的真实代码
const ICBC = '91110000802100433B';
const HUAWEI = '914403001922038216';
const ZTE = '9144030071526726XG';

test('真实代码校验通过', () => {
  for (const c of [ICBC, HUAWEI, ZTE]) assert.equal(validate(c).ok, true);
});
test('篡改一位校验失败', () => {
  const bad = HUAWEI.slice(0, 6) + (HUAWEI[6] === '1' ? '2' : '1') + HUAWEI.slice(7);
  assert.equal(validate(bad).reason, 'checksum');
});
test('长度不对按 length 拒', () => {
  assert.equal(validate(ICBC.slice(0, 17)).reason, 'length');
});
test('空代码按 missing 挂起而不是抛错', () => {
  assert.equal(validate('').reason, 'missing');
  assert.equal(validate(undefined).reason, 'missing');
});
test('非法字符按 charset 拒（I O Z S V 不在字符集）', () => {
  assert.equal(validate('12345678901234567I').reason, 'charset'); // 17 位数字 + I，共 18 位
});
test('checkDigit 对非法输入返回 null', () => {
  assert.equal(checkDigit('short'), null);
  assert.equal(checkDigit('0'.repeat(16) + 'I'), null);
});

test('名称规范化去掉括号分公司说明和空白', () => {
  assert.equal(normalizeName('某某科技有限公司（北京分公司）'), '某某科技有限公司');
  assert.equal(normalizeName(' 某某科技 有限公司 '), '某某科技有限公司');
  assert.equal(normalizeName('某某科技有限公司(上海分公司)'), '某某科技有限公司');
});

// 年报事故的最小复现：同全称，一个带括号一个不带，各系统自己编码
const records = [
  { id: 'crm-001', source: 'crm', name: '某某科技有限公司（北京分公司）', uscc: HUAWEI },
  { id: 'erp-77', source: 'erp', name: '某某科技有限公司', uscc: HUAWEI },
  { id: 'crm-002', source: 'crm', name: '另一客户股份有限公司', uscc: ICBC },
  { id: 'erp-88', source: 'erp', name: '历史脏数据客户', uscc: '91110000MB01TETA0G' }, // 字符合法但校验位不过
];

test('同一法人多条记录归并到同一个黄金主键', () => {
  const { golden, stats } = buildGolden(records);
  const key = `uscc:${HUAWEI}`;
  assert.ok(golden.has(key));
  assert.equal(golden.size, 2);
  assert.equal(stats.merged, 1); // 两条华为记录归并掉一条
});
test('归并保留所有来源的原始编码以便追溯', () => {
  const { golden } = buildGolden(records);
  const g = golden.get(`uscc:${HUAWEI}`);
  assert.deepEqual(g.sources.map((s) => s.sourceCode).sort(), ['crm-001', 'erp-77']);
  assert.equal(g.displayName, '某某科技有限公司'); // 名称只做展示
});
test('校验不过的记录挂起，不进 golden 也不丢弃', () => {
  const { golden, suspended, stats } = buildGolden(records);
  assert.equal(suspended.length, 1);
  assert.equal(suspended[0].reason, 'checksum');
  assert.equal(stats.suspended, 1);
  assert.equal(golden.size, 2);
});
test('名称相同但代码不同是两个法人，不许归并', () => {
  const twins = [
    { id: 'a', source: 's1', name: '重名有限公司', uscc: HUAWEI },
    { id: 'b', source: 's2', name: '重名有限公司', uscc: ZTE },
  ];
  const { golden, stats } = buildGolden(twins);
  assert.equal(golden.size, 2);
  assert.equal(stats.merged, 0);
});

test('挂起确认后并入既有法人，错误代码留在 correctedFrom', () => {
  const state = buildGolden(records);
  const r = resolveSuspended(state, 0, HUAWEI); // 人工核对工商登记后确认是华为
  assert.equal(r.ok, true);
  assert.equal(state.suspended.length, 0);
  const g = state.golden.get(`uscc:${HUAWEI}`);
  const last = g.sources[g.sources.length - 1];
  assert.equal(last.correctedFrom, '91110000MB01TETA0G');
  assert.equal(last.sourceCode, 'erp-88');
});
test('确认时给的代码仍不过校验，拒绝并入', () => {
  const state = buildGolden(records);
  const r = resolveSuspended(state, 0, '91110000MB01TETA0G');
  assert.equal(r.ok, false);
  assert.equal(state.suspended.length, 1); // 挂起项不受影响
});
test('挂起确认也可以建立新法人', () => {
  const state = buildGolden(records);
  const r = resolveSuspended(state, 0, ZTE);
  assert.equal(r.ok, true);
  assert.equal(state.golden.size, 3);
});

test('来源索引把各系统客户编码翻译到法人主键', () => {
  const { golden } = buildGolden(records);
  const idx = sourceIndex(golden);
  assert.equal(idx.get('crm:crm-001'), `uscc:${HUAWEI}`);
  assert.equal(idx.get('erp:erp-77'), `uscc:${HUAWEI}`);
});

test('报表按主键汇总：同一法人两笔营收只出一行，虚增消失', () => {
  const { golden } = buildGolden(records);
  const idx = sourceIndex(golden);
  // 销售事实表挂的是来源系统自己的客户编码，先翻译成主键
  const sales = [
    { cust: 'crm:crm-001', amount: 3_000_000 },
    { cust: 'erp:erp-77', amount: 3_000_000 },
    { cust: 'crm:crm-002', amount: 2_000_000 },
  ].map((f) => ({ goldenKey: idx.get(f.cust), amount: f.amount }));
  const { rows, unmatched } = aggregateByGoldenKey(sales, golden);
  const huawei = rows.find((r) => r.goldenKey === `uscc:${HUAWEI}`);
  assert.equal(huawei.amount, 6_000_000); // 六百万在一行内，不再被算成两个客户
  assert.equal(rows.length, 2);
  assert.equal(unmatched.length, 0);
  assert.equal(huawei.displayName, '某某科技有限公司');
});
test('未知主键的事实行不静默丢弃，进 unmatched 等重跑', () => {
  const { golden } = buildGolden(records);
  const { rows, unmatched } = aggregateByGoldenKey(
    [{ goldenKey: 'uscc:UNKNOWN0000000000', amount: 100 }], golden,
  );
  assert.equal(rows.length, 0);
  assert.equal(unmatched.length, 1);
});
