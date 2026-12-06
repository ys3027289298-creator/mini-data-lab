
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  THREE_NUMBERS, AUTO_MERGE_AT, DEFAULT_RULES, normalizeRecord, matchOne, resolve,
  calibrate, estimateWork, pickField, mergeFields, takeSnapshot, retentionDays,
  pruneSnapshots, buildIdMapping, resolveId, rollback, mergeBatch, approveNew,
  deployCompare, checkThreeNumbers,
} from '../src/identity.mjs';

const rec = (o) => normalizeRecord({ source: 'self_service', ...o });

function newState(records = []) {
  return {
    records: records.map((r) => (r.norm ? r : normalizeRecord(r))),
    suspended: [], idMap: new Map(), journal: new Map(),
  };
}

test('第一级手机号命中即自动合并', () => {
  const ex = [rec({ id: 'A1', phone: '138 0000 1111', name: '张三' })];
  const m = matchOne(rec({ id: 'B1', phone: '13800001111', name: '张三' }), ex);
  assert.equal(m.status, 'auto_merge');
  assert.equal(m.rule, 'phone');
  assert.equal(m.candidates[0], 'A1');
});

test('没填手机号的记录退到第二级邮箱匹配', () => {
  const ex = [rec({ id: 'A1', email: 'a@x.com', name: '李四' })];
  const m = matchOne(rec({ id: 'B1', email: 'A@X.COM ' }), ex);
  assert.equal(m.rule, 'email');
  assert.equal(m.status, 'auto_merge');
});

test('手机号邮箱都没有，第三级姓名加地址匹配', () => {
  const ex = [rec({ id: 'A1', name: '王五', address: '南京路 1 号' })];
  const m = matchOne(rec({ id: 'B1', name: '王五', address: '南京路1号' }), ex);
  assert.equal(m.rule, 'name_address');
  // 第三级先验准确率 0.75 低于自动合并门槛，挂起而不是直接合并
  assert.equal(m.status, 'review');
  assert.ok(DEFAULT_RULES[2].p < AUTO_MERGE_AT);
});

test('三级都没命中：挂起，不插入', () => {
  const state = newState([rec({ id: 'A1', phone: '13800000000' })]);
  const r = mergeBatch(state, [rec({ id: 'B1', name: '赵六', address: '别处' })], 'batch-1');
  assert.equal(r.merged.length, 0);
  assert.equal(r.suspended, 1);
  assert.equal(state.records.length, 1); // 没有新用户被插进去
  assert.equal(state.suspended[0].reason, 'no_match');
});

test('同一个手机号命中两个候选人：歧义挂起，不任选一个', () => {
  const ex = [
    rec({ id: 'A1', phone: '13800000001', name: '甲' }),
    rec({ id: 'A2', phone: '13800000001', name: '乙' }),
  ];
  const m = matchOne(rec({ id: 'B1', phone: '13800000001' }), ex);
  assert.equal(m.status, 'ambiguous');
  assert.deepEqual(m.candidates, ['A1', 'A2']);
});

test('手机号换人：姓名邮箱都对不上判矛盾，拒绝硬合并', () => {
  const ex = [rec({ id: 'A1', phone: '13900000000', name: '原机主', email: 'old@x.com' })];
  const m = matchOne(rec({ id: 'B1', phone: '13900000000', name: '新机主', email: 'new@x.com' }), ex);
  assert.equal(m.status, 'contradiction');
});

test('挂起率与人工工作量：待确认数 = 挂起率 × 总记录数', () => {
  const state = newState([rec({ id: 'A1', phone: '13800000000' })]);
  const r = mergeBatch(state, [
    rec({ id: 'B1', phone: '13800000000' }),       // 合并
    rec({ id: 'B2', name: '钱七', address: 'x' }), // 挂起
    rec({ id: 'B3', name: '孙八', address: 'y' }), // 挂起
  ], 'batch-w');
  assert.equal(r.suspendRate, 2 / 3);
  const w = estimateWork(30000, r.suspendRate);
  assert.equal(w.pending, 20000);
  assert.ok(w.personDays > 0);
});

test('可信度由历史验证校准：p = 真配对 / 总命中', () => {
  const verified = [
    { rule: 'phone', samePerson: true }, { rule: 'phone', samePerson: true },
    { rule: 'phone', samePerson: false },
    { rule: 'email', samePerson: true }, { rule: 'email', samePerson: false },
  ];
  const cal = calibrate(verified);
  assert.equal(cal.find((c) => c.rule === 'phone').p, 2 / 3);
  assert.equal(cal.find((c) => c.rule === 'email').p, 0.5);
  // 没有验证样本的规则不许给准确率
  assert.equal(cal.find((c) => c.rule === 'name_address').p, null);
});

test('字段冲突按来源可信度取：人工审核录入胜过用户自填，不取最新', () => {
  const cands = [
    { record: { id: 'A1', name: 'Zhang San' }, source: 'self_service' },
    { record: { id: 'A2', name: '张三' }, source: 'audited' },
  ];
  const pick = pickField('name', cands, { audited: 0.95, self_service: 0.6 });
  assert.equal(pick.value, '张三');
  assert.equal(pick.chosenFrom, 'audited');
});

test('名字只差空格：归一化后不算冲突', () => {
  const rows = [
    normalizeRecord({ id: 'A1', name: '张 三', source: 'audited' }),
    rec({ id: 'A2', name: '张三', source: 'self_service' }),
  ];
  const { value, conflictsResolved } = mergeFields(rows, ['name'], { audited: 0.95, self_service: 0.6 });
  assert.equal(value.name, '张 三'); // 归一化相同，按可信度取
  assert.deepEqual(conflictsResolved, []);
});

test('英文名保留内部空格，中文姓名抹掉空格', () => {
  assert.equal(normalizeRecord({ name: '张 三' }).norm.name, '张三');
  assert.equal(normalizeRecord({ name: 'John  Smith' }).norm.name, 'John Smith');
});

test('同可信度用确定性兜底，两次结果一致', () => {
  const cands = [
    { record: { id: 'A2', name: '李四 B' }, source: 'self_service' },
    { record: { id: 'A1', name: '李四 A' }, source: 'self_service' },
  ];
  const p1 = pickField('name', cands, { self_service: 0.6 });
  const p2 = pickField('name', [...cands].reverse(), { self_service: 0.6 });
  assert.equal(p1.value, p2.value);
  assert.equal(p1.value, '李四 A'); // id 小的赢
});

test('合并写旧 id 到新 id 映射，查询沿链落到当前 id', () => {
  const map = buildIdMapping([
    { incomingId: 'B1', targetId: 'A1' },
    { incomingId: 'C1', targetId: 'B1' }, // 链式：C1 -> B1 -> A1
  ]);
  assert.equal(resolveId(map, 'C1'), 'A1');
  assert.equal(resolveId(map, 'A1'), 'A1');
  assert.throws(() => {
    const cyclic = new Map([['x', 'y'], ['y', 'x']]);
    resolveId(cyclic, 'x');
  }, /环/);
});

test('合并前留快照，回滚按快照还原并撤销本批映射', () => {
  const state = newState([rec({ id: 'A1', phone: '13800000000', name: '旧名' })]);
  const before = takeSnapshot('b1', state.records);
  const incoming = normalizeRecord({ id: 'B1', phone: '13800000000', name: '新名', source: 'audited' });
  const r = mergeBatch(state, [incoming], 'b1',
    DEFAULT_RULES, { sourceTrust: { audited: 0.95, self_service: 0.6 } });
  assert.equal(state.records[0].name, '新名');
  assert.ok(state.idMap.has('B1'));
  const back = rollback(state, before, { created: r.created, mappingWrites: r.mappingWrites });
  assert.equal(back.records[0].name, '旧名');
  assert.equal(back.mappingRemoved, 2);
  assert.equal(state.idMap.has('B1'), false);
});

test('快照保留期 = 平均发现时间 × 1.2，默认 90 天', () => {
  assert.equal(retentionDays(75), 90);
  assert.equal(THREE_NUMBERS.snapshotRetentionDays, 90);
  const now = 100 * 86400000;
  const snaps = [
    { batchId: 'old', at: now - 91 * 86400000 },
    { batchId: 'recent', at: now - 5 * 86400000 },
    { batchId: 'held', at: now - 200 * 86400000 }, // 过期但挂起案例还引用
  ];
  const { keep, drop } = pruneSnapshots(snaps, { now, referencedBatches: ['held'] });
  assert.deepEqual(keep, ['recent', 'held']);
  assert.deepEqual(drop, ['old']);
});

test('人工确认挂起记录是新用户后才落库', () => {
  const state = newState();
  const r = mergeBatch(state, [rec({ id: 'B1', name: '新用户', address: 'z' })], 'b1');
  assert.equal(state.records.length, 0);
  const id = approveNew(state, state.suspended[0].record, 'b1');
  assert.equal(id, 'B1');
  assert.equal(state.records.length, 1);
  assert.equal(state.suspended.length, 0);
});

test('幂等：同一批数据合并两次给出同样结果', () => {
  const mk = () => newState([rec({ id: 'A1', phone: '13800000000', name: '张三' })]);
  const r1 = mergeBatch(mk(), [rec({ id: 'B1', phone: '13800000000', name: '张三' })], 'dup');
  const r2 = mergeBatch(mk(), [rec({ id: 'B1', phone: '13800000000', name: '张三' })], 'dup');
  assert.equal(r1.idempotent, false);
  // 同一个 state 重放
  const state = mk();
  const a = mergeBatch(state, [rec({ id: 'B1', phone: '13800000000' })], 'dup2');
  const b = mergeBatch(state, [rec({ id: 'B1', phone: '13800000000' })], 'dup2');
  assert.equal(b.idempotent, true);
  assert.deepEqual(b.merged.map((x) => x.targetId), a.merged.map((x) => x.targetId));
  assert.equal(r2.suspended, r1.suspended);
});

test('离线批量与在线实时各算一次可用性与一致性', () => {
  const c = deployCompare({ maintenanceHours: 4, windowHours: 720, lockGapMs: 50, writesPerSec: 200 });
  assert.ok(c.offline.availabilityLoss > 0); // 停服 4/720 ≈ 0.0056
  assert.equal(c.offline.consistencyRisk, 0);
  assert.equal(c.online.availabilityLoss, 0);
  assert.ok(c.online.consistencyRisk > 0); // 锁窗口竞态
  assert.equal(c.pick, 'offline_batch');
});

test('三个定数 ±20% 校验', () => {
  const ok = checkThreeNumbers();
  assert.ok(ok.every((c) => c.within20pct));
  const bad = checkThreeNumbers({ matchLevels: 5, snapshotRetentionDays: 200, idMappingRetentionDays: Infinity });
  assert.equal(bad.find((c) => c.name === 'matchLevels').within20pct, false);
  assert.equal(bad.find((c) => c.name === 'snapshotRetentionDays').within20pct, false);
  assert.equal(bad.find((c) => c.name === 'idMappingRetentionDays').within20pct, true);
});
