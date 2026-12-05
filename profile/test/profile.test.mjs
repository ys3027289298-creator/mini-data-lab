
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  inferType, cardinality, sensitive, profile,
  TAG_POLICY, frequencyScore, amountScore, timeDecay, tagWeight, computeBehaviorTags,
  validateCategoryTree, validateMergeTable, validateCategoryMapping, resolveLeafTops, rollupByTop,
  computeAttributeTags, buildProfile, behaviorRefreshDue, applyAttributeEvent, applyBehaviorUpdate,
  gradeTag, purposeAllowed, exportTagsForPurpose, rankApproaches, chooseApproach, scoreApproach,
} from '../src/profile.mjs';

test('推断数字', () => {
  assert.equal(inferType([1, 2, 3]), 'number');
});
test('推断日期', () => {
  assert.equal(inferType(['2026-01-01']), 'date');
});
test('推断字符串', () => {
  assert.equal(inferType(['a', 'b']), 'string');
});
test('全空为 unknown', () => {
  assert.equal(inferType([null, '']), 'unknown');
});
test('空数组为 unknown', () => {
  assert.equal(inferType([]), 'unknown');
});

test('基数统计', () => {
  assert.equal(cardinality([1, 1, 2]).distinct, 2);
});
test('全不同是唯一', () => {
  assert.equal(cardinality([1, 2, 3]).isUnique, true);
});
test('全部相同是常量', () => {
  assert.equal(cardinality([1, 1, 1]).isConstant, true);
});

test('手机号敏感', () => {
  assert.equal(sensitive('p', ['13812345678']).kind, 'phone');
});
test('身份证敏感', () => {
  assert.equal(sensitive('i', ['110101199001011234']).kind, 'idcard');
});
test('邮箱敏感', () => {
  assert.equal(sensitive('e', ['a@b.com']).kind, 'email');
});
test('普通值不敏感', () => {
  assert.equal(sensitive('n', ['hello']).sensitive, false);
});

test('画像汇总', () => {
  const p = profile('id', [1, 2, 3]);
  assert.equal(p.type, 'number');
  assert.equal(p.key, true);
});
test('常量列标记', () => {
  assert.equal(profile('c', ['x', 'x']).constant, true);
});

// ---- 权重三个因子 ----
const NOW = Date.parse('2026-12-01T00:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);

test('频次分饱和', () => {
  assert.equal(frequencyScore(0), 0);
  assert.equal(frequencyScore(1, 3), 0.25);
  assert.equal(frequencyScore(9, 3), 0.75);
});
test('金额分饱和', () => {
  assert.equal(amountScore(0), 0);
  assert.equal(amountScore(200, 200), 0.5);
});
test('时间衰减半衰期', () => {
  assert.equal(timeDecay(0, 90), 1);
  assert.equal(timeDecay(90, 90), 0.5);
  assert.equal(timeDecay(180, 90), 0.25);
});
test('权重为三项相乘', () => {
  const w = tagWeight({ count: 6, amount: 600, lastAt: daysAgo(45), now: NOW });
  assert.equal(w.frequency, 6 / 9);
  assert.equal(w.amount, 600 / 800);
  assert.equal(w.decay, 0.5 ** 0.5);
  const expected = (6 / 9) * (600 / 800) * (0.5 ** 0.5);
  assert.ok(Math.abs(w.weight - expected) < 1e-12);
});
test('买过一次金额再大也打不上标', () => {
  const w = tagWeight({ count: 1, amount: 100000, lastAt: daysAgo(0), now: NOW });
  assert.ok(w.weight < TAG_POLICY.minWeight);
  assert.equal(w.tagged, false);
});
test('买得多且新鲜才打标', () => {
  const once = tagWeight({ count: 1, amount: 300, lastAt: daysAgo(1), now: NOW });
  const many = tagWeight({ count: 10, amount: 300, lastAt: daysAgo(1), now: NOW });
  assert.equal(once.tagged, false);
  assert.equal(many.tagged, true);
  assert.ok(many.weight > once.weight);
});
test('越久不买权重越低', () => {
  const fresh = tagWeight({ count: 10, amount: 500, lastAt: daysAgo(0), now: NOW });
  const stale = tagWeight({ count: 10, amount: 500, lastAt: daysAgo(365), now: NOW });
  assert.ok(stale.weight < fresh.weight);
  assert.equal(stale.tagged, false);
});
test('时间缺失权重为零且不抛', () => {
  const w = tagWeight({ count: 10, amount: 500, lastAt: null, now: NOW });
  assert.equal(w.weight, 0);
  assert.equal(w.tagged, false);
});

// ---- 类目归并 ----
const MERGE_OK = [
  { leaf: '奶粉', top: '母婴' },
  { leaf: '纸尿裤', top: '母婴' },
  { leaf: '积木', top: '玩具' },
];
// 事故数据：儿童玩具同时归到母婴和玩具
const MERGE_BAD = [...MERGE_OK, { leaf: '儿童玩具', top: '母婴' }, { leaf: '儿童玩具', top: '玩具' }];

test('合法归并表通过', () => {
  assert.equal(validateMergeTable(MERGE_OK).ok, true);
});
test('一个末级类目归到两个大类被拒', () => {
  const r = validateMergeTable(MERGE_BAD);
  assert.equal(r.ok, false);
  assert.deepEqual(r.issues.find((i) => i.kind === 'multiple_tops').tops, ['母婴', '玩具']);
});
test('同一末级类目两行同样的大类也算重复', () => {
  const r = validateMergeTable([...MERGE_OK, { leaf: '奶粉', top: '母婴' }]);
  assert.equal(r.ok, false);
  assert.equal(r.issues.some((i) => i.kind === 'duplicate_assignment'), true);
});
test('树结构多父被拒', () => {
  const tree = [{ id: '玩具', parents: ['母婴', '文娱'] }, { id: '母婴', parents: [] }, { id: '文娱', parents: [] }];
  const r = validateCategoryTree(tree);
  assert.equal(r.ok, false);
  assert.equal(r.issues.some((i) => i.kind === 'multiple_parents'), true);
});
test('树结构自环与断链被拒', () => {
  const r = validateCategoryTree([{ id: 'a', parents: ['a'] }, { id: 'b', parents: ['x'] }]);
  assert.equal(r.ok, false);
  assert.equal(r.issues.some((i) => i.kind === 'self_parent'), true);
  assert.equal(r.issues.some((i) => i.kind === 'missing_parent'), true);
});
test('大树无环通过', () => {
  const tree = [{ id: 'root', parents: [] }, { id: 'a', parents: ['root'] }, { id: 'b', parents: ['a'] }];
  assert.equal(validateCategoryTree(tree).ok, true);
});
test('树与归并合并校验', () => {
  const r = validateCategoryMapping({ tree: [{ id: '母婴', parents: [] }], merge: MERGE_BAD });
  assert.equal(r.ok, false);
});

// ---- 聚合只算一次 ----
const EVENTS = [
  { userId: 'u1', leaf: '奶粉', amount: 300, count: 1, at: daysAgo(1) },
  { userId: 'u1', leaf: '儿童玩具', amount: 500, count: 1, at: daysAgo(1) },
];
test('旧逻辑双算被复现', () => {
  const r = rollupByTop(EVENTS, MERGE_BAD, { mode: 'legacy' });
  assert.ok(r.inflation > 0);
  assert.equal(r.topAmount, 1300);
});
test('安全模式歧义类目不入账不双算', () => {
  const r = rollupByTop(EVENTS, MERGE_BAD, { mode: 'safe' });
  assert.equal(r.topAmount, 300);
  assert.equal(r.inflation, 0);
  assert.deepEqual(r.unmapped.map((u) => u.leaf), ['儿童玩具']);
});
test('严格模式拒绝坏归并表', () => {
  assert.throws(() => rollupByTop(EVENTS, MERGE_BAD, { mode: 'strict' }), /invalid merge table/);
});
test('合法表下安全与严格结果一致', () => {
  const safe = rollupByTop(EVENTS, MERGE_OK, { mode: 'safe' });
  const strict = rollupByTop(EVENTS, MERGE_OK, { mode: 'strict' });
  assert.deepEqual(safe.totals, strict.totals);
  assert.equal(safe.topAmount, 300);
});
test('归并解析不为多父类目猜边', () => {
  const r = resolveLeafTops(MERGE_BAD);
  assert.deepEqual(r.ambiguous, ['儿童玩具']);
  assert.equal(r.map.get('奶粉'), '母婴');
});

// ---- 行为标签 ----
test('只买过一次母婴的用户不打母婴标签', () => {
  const r = computeBehaviorTags(EVENTS.slice(0, 1), { now: NOW, mergeRows: MERGE_OK });
  assert.deepEqual(r.users, []);
  assert.equal(r.excluded.length, 1);
});
test('多次购买的用户拿到带权重的标签', () => {
  const ev = [
    { userId: 'u2', leaf: '奶粉', amount: 300, at: daysAgo(1) },
    { userId: 'u2', leaf: '奶粉', amount: 320, at: daysAgo(10) },
    { userId: 'u2', leaf: '纸尿裤', amount: 200, at: daysAgo(30) },
  ];
  const r = computeBehaviorTags(ev, { now: NOW, mergeRows: MERGE_OK });
  const u = r.users.find((x) => x.userId === 'u2');
  assert.equal(u.tags.length, 1);
  assert.equal(u.tags[0].tag, '母婴');
  assert.equal(u.tags[0].count, 3);
  assert.equal(u.tags[0].amount, 820);
  assert.ok(u.tags[0].weight >= TAG_POLICY.minWeight);
});
test('重算两次结果相同', () => {
  const a = JSON.stringify(computeBehaviorTags(EVENTS, { now: NOW, mergeRows: MERGE_BAD }));
  const b = JSON.stringify(computeBehaviorTags(EVENTS, { now: NOW, mergeRows: MERGE_BAD }));
  assert.equal(a, b);
});

// ---- 行为与属性分开 ----
test('新用户行为为空但属性标签有值', () => {
  const p = buildProfile({ userId: 'new', attributeEvent: { channel: 'app_store', region: '华东', at: '2026-11-30' } });
  assert.deepEqual(p.behavior.tags, []);
  assert.equal(p.attributes.tags.length, 2);
  assert.deepEqual(p.attributes.tags.map((t) => t.name), ['地区:华东', '渠道:app_store']);
  assert.equal(p.attributes.cadence, 'event');
  assert.equal(p.behavior.cadence, 'daily');
});
test('新用户可按注册渠道分层', () => {
  const p = buildProfile({ userId: 'new', attributeEvent: { channel: 'seo' } });
  assert.ok(p.attributes.tags.some((t) => t.name === '渠道:seo'));
});
test('属性事件不动行为标签', () => {
  const p = buildProfile({
    userId: 'u1',
    attributeEvent: { channel: 'app', at: '2026-11-01' },
    behaviorTags: [{ tag: '母婴', weight: 0.6 }],
    behaviorUpdatedAt: '2026-11-30',
  });
  const after = applyAttributeEvent(p, { region: '华北', at: '2026-12-02' });
  assert.deepEqual(after.behavior, p.behavior);
  assert.ok(after.attributes.tags.some((t) => t.name === '地区:华北'));
});
test('按天更新行为标签不动属性', () => {
  const p = buildProfile({ userId: 'u1', attributeEvent: { channel: 'app' } });
  const after = applyBehaviorUpdate(p, [{ tag: '玩具', weight: 0.5 }], '2026-12-01');
  assert.deepEqual(after.attributes, p.attributes);
  assert.equal(after.behavior.tags[0].tag, '玩具');
});
test('行为标签 24 小时到期', () => {
  const p = buildProfile({ userId: 'u1', attributeEvent: {}, behaviorTags: [], behaviorUpdatedAt: '2026-11-30T00:00:00Z' });
  assert.equal(behaviorRefreshDue(p, '2026-12-01T00:00:00Z').due, true);
  assert.equal(behaviorRefreshDue(p, '2026-11-30T12:00:00Z').due, false);
});
test('从未更新过视为到期', () => {
  assert.equal(behaviorRefreshDue(buildProfile({ userId: 'new', attributeEvent: {} }), NOW).due, true);
});

// ---- 用途分级 ----
const REC = { name: '兴趣:母婴', kind: 'interest' };
const HEALTH = { name: '健康关注', kind: 'health' };
const PREG = { name: '备孕意向', kind: 'pregnancy' };
const CHILD = { name: '儿童相关', kind: 'children' };

test('普通兴趣标签标准级', () => {
  assert.equal(gradeTag(REC).tier, 'standard');
});
test('影响权益的标签受限级', () => {
  assert.equal(gradeTag(HEALTH).tier, 'restricted');
});
test('推荐可用健康标签', () => {
  assert.equal(purposeAllowed(HEALTH, 'recommendation').allowed, true);
});
test('定价不可用健康标签', () => {
  assert.equal(purposeAllowed(HEALTH, 'pricing').allowed, false);
});
test('定价可用普通兴趣标签', () => {
  assert.equal(purposeAllowed(REC, 'pricing').allowed, true);
});
test('未知用途一律拒绝', () => {
  assert.equal(purposeAllowed(REC, 'underwriting').allowed, false);
});
test('按用途导出的拒绝项带理由', () => {
  const r = exportTagsForPurpose([REC, PREG, CHILD], 'pricing');
  assert.deepEqual(r.allowed.map((t) => t.name), ['兴趣:母婴']);
  assert.equal(r.denied.length, 2);
  assert.equal(r.denied.every((d) => d.reason === 'affects_user_rights'), true);
});
test('推荐用途全部放行', () => {
  const r = exportTagsForPurpose([REC, PREG, CHILD], 'recommendation');
  assert.equal(r.allowed.length, 3);
  assert.equal(r.denied.length, 0);
});

// ---- 规则引擎 vs 模型预估 ----
const APPROACHES = [
  { name: '规则引擎', accuracy: 0.72, interpretability: 0.95 },
  { name: '模型预估', accuracy: 0.91, interpretability: 0.35 },
];
test('两项各算一次后排序', () => {
  const balanced = chooseApproach(APPROACHES);
  assert.equal(balanced.name, '规则引擎');
  const accuracyFirst = chooseApproach(APPROACHES, { accuracyWeight: 10, interpretabilityWeight: 1 });
  assert.equal(accuracyFirst.name, '模型预估');
});
test('排序确定性', () => {
  const a = rankApproaches(APPROACHES).map((x) => x.name);
  const b = rankApproaches(APPROACHES).map((x) => x.name);
  assert.deepEqual(a, b);
});
test('非法打分被拒', () => {
  assert.deepEqual(rankApproaches([{ name: 'x', accuracy: 1.2, interpretability: 0.5 }]), []);
  assert.throws(() => scoreApproach({ name: 'y', accuracy: 0.5 }), /interpretability/);
});
