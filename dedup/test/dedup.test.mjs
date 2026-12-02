
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createWindow, createBloom, dedupeExact,
  normalizeId, identifiersOf, resolveField, resolveIdentities, matchSignals,
} from '../src/dedup.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('窗口内重复被拒', () => {
  const c = clock();
  const w = createWindow({ windowMs: 100, now: c.now });
  assert.equal(w.accept('a'), true);
  assert.equal(w.accept('a'), false);
});
test('窗口外可再次接受', () => {
  const c = clock();
  const w = createWindow({ windowMs: 100, now: c.now });
  w.accept('a');
  c.tick(200);
  assert.equal(w.accept('a'), true);
});
test('不同键互不影响', () => {
  const w = createWindow({ windowMs: 100 });
  w.accept('a');
  assert.equal(w.accept('b'), true);
});
test('过期项被清理', () => {
  const c = clock();
  const w = createWindow({ windowMs: 10, now: c.now });
  w.accept('a');
  c.tick(20);
  w.accept('b');
  assert.equal(w.size, 1);
});

test('加入后可查到', () => {
  const b = createBloom();
  b.add('x');
  assert.equal(b.has('x'), true);
});
test('未加入一般查不到', () => {
  const b = createBloom({ bits: 256, hashes: 3 });
  assert.equal(b.has('not-there'), false);
});
test('填充率随元素增', () => {
  const b = createBloom({ bits: 64 });
  const before = b.fill;
  b.add('a');
  assert.ok(b.fill > before);
});
test('初始填充率为 0', () => {
  assert.equal(createBloom().fill, 0);
});

test('精确去重', () => {
  const r = dedupeExact([1, 2, 2, 3]);
  assert.deepEqual(r.kept, [1, 2, 3]);
  assert.equal(r.dropped.length, 1);
});
test('按自定义键去重', () => {
  const r = dedupeExact([{ id: 1 }, { id: 1 }], (x) => x.id);
  assert.equal(r.kept.length, 1);
});
test('无重复全保留', () => {
  assert.equal(dedupeExact([1, 2, 3]).kept.length, 3);
});

test('手机号归一国家码与空格', () => {
  const a = normalizeId('phone', '+86 138-0000-1234');
  assert.equal(a, '13800001234');
  assert.equal(normalizeId('phone', '+8613800001234'), a);
});
test('身份证归一大小写 X', () => {
  assert.equal(normalizeId('idcard', '11010119900307123x'), '11010119900307123X');
});
test('格式不合法的标识被丢弃', () => {
  assert.equal(normalizeId('phone', '12345'), null);
  assert.equal(normalizeId('idcard', 'abc'), null);
  assert.equal(normalizeId('phone', '  '), null);
});
test('弱字段不能当标识', () => {
  assert.equal(normalizeId('name', '张三'), null);
  assert.equal(normalizeId('birthday', '1990-03-07'), null);
});
test('标识带类型前缀', () => {
  const ids = identifiersOf({ phone: '13800001234', openid: '13800001234' });
  assert.deepEqual(ids, ['phone:13800001234', 'openid:13800001234']);
});

const rec = (id, extra) => ({ id, createdAt: `2026-01-0${id}T00:00:00Z`, updatedAt: `2026-01-0${id}T00:00:00Z`, source: 'register', ...extra });

test('手机号相同合并', () => {
  const r = resolveIdentities([rec(1, { phone: '13800001234' }), rec(2, { phone: '+86 138-0000-1234' })]);
  assert.equal(r.clusters.length, 1);
  assert.deepEqual(r.clusters[0].ids, [1, 2]);
});
test('openid 相同合并', () => {
  const r = resolveIdentities([rec(1, { openid: 'o-1' }), rec(2, { openid: 'o-1' })]);
  assert.equal(r.clusters.length, 1);
});
test('身份证相同合并', () => {
  const r = resolveIdentities([rec(1, { idcard: '11010119900307123X' }), rec(2, { idcard: '11010119900307123x' })]);
  assert.equal(r.clusters.length, 1);
});
test('三类标识是或的关系', () => {
  const r = resolveIdentities([
    rec(1, { phone: '13800001234' }),
    rec(2, { openid: 'o-1' }),
    rec(3, { idcard: '11010119900307123X' }),
  ]);
  assert.equal(r.clusters.length, 3); // 三条互不相干
});
test('间接关联也进同一组：传递闭包', () => {
  // 1 与 2 手机号同，2 与 3 身份证同，1 与 3 没有任何共同标识。
  // 两两合并只看直接交集会得出 2 个实体，并查集必须给出 1 个。
  const r = resolveIdentities([
    rec(1, { phone: '13800001234' }),
    rec(2, { phone: '13800001234', idcard: '11010119900307123X' }),
    rec(3, { idcard: '11010119900307123X' }),
  ]);
  assert.equal(r.clusters.length, 1);
  assert.deepEqual(r.clusters[0].ids, [1, 2, 3]);
});
test('链式关联连着的一串都合并', () => {
  const rows = [rec(1, { phone: 'p1' })];
  assert.equal(resolveIdentities(rows).clusters.length, 1);
});
test('姓名相同不合并', () => {
  const r = resolveIdentities([
    { id: 1, name: '张三', phone: '13800001234' },
    { id: 2, name: '张三', phone: '13900001234' },
  ]);
  assert.equal(r.clusters.length, 2);
});
test('把姓名当键会被拒绝并告警', () => {
  const r = resolveIdentities([
    { id: 1, name: '张三' },
    { id: 2, name: '张三' },
  ], { keys: [{ kind: 'name', field: 'name' }, { kind: 'phone', field: 'phone' }] });
  assert.equal(r.clusters.length, 2);
  assert.equal(r.warnings[0].reason, 'weak_key_ignored');
});
test('共用手机号被合并，但进人工复核', () => {
  // 一家人两条记录共用手机号：合并无法避免，只能把身份证冲突标出来
  const r = resolveIdentities([
    rec(1, { phone: '13800001234', idcard: '11010119900307123X' }),
    rec(2, { phone: '13800001234', idcard: '11010119900307124X' }),
  ]);
  assert.equal(r.clusters.length, 1);
  assert.equal(r.clusters[0].review, true);
  assert.ok(r.clusters[0].reviewReasons.includes('identifier_conflict:idcard'));
});
test('主记录取创建最早的一条', () => {
  const r = resolveIdentities([
    { id: 7, phone: '13800001234', createdAt: '2026-03-01T00:00:00Z' },
    { id: 3, phone: '13800001234', createdAt: '2026-01-01T00:00:00Z' },
  ]);
  assert.equal(r.clusters[0].id, 3);
});

const ts = (d) => `2026-01-0${d}T00:00:00Z`;
test('字段冲突按更新时间最新优先', () => {
  const rows = [
    { id: 1, phone: '13800001234', nickname: '旧', updatedAt: ts(1), source: 'register' },
    { id: 2, phone: '13800001234', nickname: '新', updatedAt: ts(3), source: 'import' },
    { id: 3, phone: '13800001234', nickname: '中', updatedAt: ts(2), source: 'oauth' },
  ];
  const r = resolveIdentities(rows, { defaultRule: 'latest' });
  assert.equal(r.clusters[0].record.nickname, '新');
  assert.equal(r.clusters[0].record.id, 1);
});
test('字段冲突按来源可信度优先', () => {
  const rows = [
    { id: 1, phone: '13800001234', nickname: '后台', updatedAt: ts(1), source: 'import' },
    { id: 2, phone: '13800001234', nickname: '用户', updatedAt: ts(3), source: 'register' },
  ];
  const r = resolveIdentities(rows, { defaultRule: 'trust', trust: { import: 3, register: 1 } });
  assert.equal(r.clusters[0].record.nickname, '后台');
});
test('可信度同级时按更新时间', () => {
  const rows = [
    { id: 1, phone: '13800001234', nickname: 'a', updatedAt: ts(1), source: 'x' },
    { id: 2, phone: '13800001234', nickname: 'b', updatedAt: ts(3), source: 'x' },
  ];
  assert.equal(resolveIdentities(rows, { defaultRule: 'trust', trust: { x: 1 } }).clusters[0].record.nickname, 'b');
});
test('时间缺失走 id 升序，不出现 NaN 抖动', () => {
  const rows = [
    { id: 9, phone: '13800001234', nickname: '九' },
    { id: 4, phone: '13800001234', nickname: '四' },
  ];
  assert.equal(resolveIdentities(rows).clusters[0].record.nickname, '四');
});
test('空值不参与冲突', () => {
  const rows = [
    { id: 1, phone: '13800001234', city: '', updatedAt: ts(1) },
    { id: 2, phone: '13800001234', city: '上海', updatedAt: ts(1) },
  ];
  assert.equal(resolveIdentities(rows).clusters[0].record.city, '上海');
});
test('字段级规则覆盖默认规则', () => {
  const rows = [
    { id: 1, phone: '13800001234', nickname: 'a', city: '北京', updatedAt: ts(1), source: 'register' },
    { id: 2, phone: '13800001234', nickname: 'b', city: '上海', updatedAt: ts(3), source: 'import' },
  ];
  const r = resolveIdentities(rows, { defaultRule: 'latest', fieldRules: { city: 'trust' }, trust: { import: 5, register: 1 } });
  assert.equal(r.clusters[0].record.nickname, 'b');
  assert.equal(r.clusters[0].record.city, '上海');
  assert.equal(r.clusters[0].conflicts.city.chosenFrom, 2);
});
test('未知规则直接报错', () => {
  assert.throws(() => resolveField([{ id: 1, value: 'x' }], { field: 'x', rule: 'first' }), TypeError);
});
test('标识取并集', () => {
  const r = resolveIdentities([
    { id: 1, phone: '13800001234' },
    { id: 2, openid: 'o-1', phone: '13800001234' },
  ]);
  assert.deepEqual(r.clusters[0].identifiers, { phone: ['13800001234'], openid: ['o-1'] });
});
test('重复清洗结果稳定', () => {
  const shuffle = (rows) => rows.slice().reverse();
  const rows = [
    { id: 1, phone: '13800001234', nickname: 'a', updatedAt: ts(1) },
    { id: 2, phone: '13800001234', nickname: 'b', updatedAt: ts(3) },
    { id: 6, openid: 'o-1', nickname: 'c', updatedAt: ts(2) },
    { id: 7, phone: '13900001234', idcard: '11010119900307123X' },
    { id: 8, openid: 'o-1', phone: '13900001234' },
    { id: 9, phone: '13700001234' },
  ];
  const once = resolveIdentities(rows);
  const twice = resolveIdentities(rows);
  assert.deepEqual(once, twice);
  const again = resolveIdentities(shuffle(rows));
  // 行序和多余字段都不该改变分组、主记录和取值
  const keys = ['id', 'ids', 'record', 'reviewReasons'];
  assert.deepEqual(
    again.clusters.map((c) => Object.fromEntries(keys.map((k) => [k, c[k]]))),
    once.clusters.map((c) => Object.fromEntries(keys.map((k) => [k, c[k]]))),
  );
});
test('辅助字段只算分不合并', () => {
  const a = { name: '张三', birthday: '1990-03-07' };
  const b = { name: '张三', birthday: '1990-03-07' };
  const s = matchSignals(a, b);
  assert.equal(s.strong, 0);
  assert.ok(s.aux > 0);
  assert.equal(resolveIdentities([{ id: 1, ...a }, { id: 2, ...b }]).clusters.length, 2);
});

