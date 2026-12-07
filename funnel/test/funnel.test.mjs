
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { steps, dropOff, unique, within } from '../src/funnel.mjs';

const order = ['view', 'cart', 'pay'];
const ev = [
  { user: 'u1', step: 'view' }, { user: 'u1', step: 'cart' },
  { user: 'u2', step: 'view' },
];
test('首步人数正确', () => {
  assert.equal(steps(ev, order)[0].users, 2);
});
test('次步人数正确', () => {
  assert.equal(steps(ev, order)[1].users, 1);
});
test('末步为零', () => {
  assert.equal(steps(ev, order)[2].users, 0);
});
test('首步转化率为一', () => {
  assert.equal(steps(ev, order)[0].fromFirst, 1);
});
test('流失量计算', () => {
  const t = steps(ev, order);
  assert.equal(dropOff(t)[0].lost, 1);
});
test('同用户同步骤去重', () => {
  assert.equal(unique([{ user: 'u', step: 's' }, { user: 'u', step: 's' }]).length, 1);
});
test('不同步骤不去重', () => {
  assert.equal(unique([{ user: 'u', step: 'a' }, { user: 'u', step: 'b' }]).length, 2);
});
test('窗口内的保留', () => {
  assert.equal(within([{ user: 'u', step: 'a', at: 0 }, { user: 'u', step: 'b', at: 100 }], 1000).length, 2);
});
test('窗口外的被剔除', () => {
  assert.equal(within([{ user: 'u', step: 'a', at: 0 }, { user: 'u', step: 'b', at: 9999 }], 1000).length, 1);
});
