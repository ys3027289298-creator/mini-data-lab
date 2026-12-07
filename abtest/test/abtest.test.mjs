
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucket, assign, excluded, balanced } from '../src/abtest.mjs';

const cfg = { salt: 's1', groups: [{ name: 'a', weight: 50 }, { name: 'b', weight: 50 }] };
test('同一用户分到同一组', () => {
  assert.equal(assign('u1', cfg).group, assign('u1', cfg).group);
});
test('关闭实验不分流', () => {
  assert.equal(assign('u1', { ...cfg, enabled: false }).reason, 'disabled');
});
test('分到合法组', () => {
  assert.ok(['a', 'b'].includes(assign('u1', cfg).group));
});
test('桶号在范围内', () => {
  assert.ok(bucket('u1') < 100);
});
test('盐改变分桶', () => {
  assert.notEqual(bucket('u1', { salt: 'x' }), bucket('u1', { salt: 'y' }));
});
test('排除名单生效', () => {
  assert.equal(excluded('u1', ['u1']).excluded, true);
});
test('不在名单不排除', () => {
  assert.equal(excluded('u1', []).excluded, false);
});
test('样本均衡', () => {
  assert.equal(balanced({ a: 50, b: 50 }).ok, true);
});
test('样本失衡', () => {
  assert.equal(balanced({ a: 90, b: 10 }).ok, false);
});
