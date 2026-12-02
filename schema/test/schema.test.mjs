
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compatibility, planMigration, applyChain } from '../src/schema.mjs';

const base = [
  { name: 'id', type: 'int', nullable: false },
  { name: 'name', type: 'text', nullable: true },
];

test('没变化是兼容的', () => {
  assert.equal(compatibility(base, base).breaking, false);
});
test('删字段是破坏性的', () => {
  const r = compatibility(base, [{ name: 'id', type: 'int' }]);
  assert.equal(r.breaking, true);
  assert.equal(r.issues[0].kind, 'dropped');
});
test('改类型是破坏性的', () => {
  const r = compatibility(base, [{ name: 'id', type: 'text' }, base[1]]);
  assert.equal(r.breaking, true);
});
test('加可选字段兼容', () => {
  const r = compatibility(base, [...base, { name: 'age', type: 'int' }]);
  assert.equal(r.breaking, false);
});
test('加必填字段破坏', () => {
  const r = compatibility(base, [...base, { name: 'age', type: 'int', required: true }]);
  assert.equal(r.breaking, true);
});
test('放宽非空是兼容的', () => {
  const r = compatibility([{ name: 'id', type: 'int', nullable: false }], [{ name: 'id', type: 'int', nullable: true }]);
  assert.equal(r.breaking, false);
});

test('兼容变更一步到位', () => {
  const r = planMigration(base, [...base, { name: 'x', type: 'int' }]);
  assert.deepEqual(r.steps, ['apply']);
});
test('加必填拆三步', () => {
  const r = planMigration(base, [...base, { name: 'x', type: 'int', required: true }]);
  assert.equal(r.steps.length, 3);
  assert.ok(r.steps[0].includes('nullable'));
});
test('删字段拆两步', () => {
  const r = planMigration(base, [{ name: 'id', type: 'int' }]);
  assert.equal(r.steps.length, 2);
});

test('按序应用', () => {
  const r = applyChain(1, 3, [1, 2, 3, 4]);
  assert.deepEqual(r.applied, [2, 3]);
});
test('回退被拒', () => {
  assert.equal(applyChain(3, 1, [1, 2, 3]).reason, 'downgrade');
});
test('同版本无操作', () => {
  assert.deepEqual(applyChain(2, 2, [1, 2]).applied, []);
});
