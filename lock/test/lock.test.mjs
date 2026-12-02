
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLock } from '../src/lock.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('首个抢到锁', () => {
  const l = createLock();
  assert.equal(l.acquire('k', 'a').ok, true);
});
test('他人抢不到', () => {
  const l = createLock();
  l.acquire('k', 'a');
  assert.equal(l.acquire('k', 'b').reason, 'held');
});
test('重入增加深度', () => {
  const l = createLock();
  l.acquire('k', 'a');
  assert.equal(l.acquire('k', 'a').depth, 2);
});
test('释放一次只减深度', () => {
  const l = createLock();
  l.acquire('k', 'a'); l.acquire('k', 'a');
  assert.equal(l.release('k', 'a').released, false);
});
test('深度归零才释放', () => {
  const l = createLock();
  l.acquire('k', 'a'); l.acquire('k', 'a');
  l.release('k', 'a');
  assert.equal(l.release('k', 'a').released, true);
});
test('非持有者不能释放', () => {
  const l = createLock();
  l.acquire('k', 'a');
  assert.equal(l.release('k', 'b').reason, 'not_owner');
});
test('租约过期后可被抢', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  c.tick(200);
  assert.equal(l.acquire('k', 'b').ok, true);
});
test('过期后 isHeld 为假', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  c.tick(200);
  assert.equal(l.isHeld('k'), false);
});
test('持有者可续期', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  c.tick(50);
  assert.equal(l.renew('k', 'a').ok, true);
});
test('续期不能超过租约上限', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  const r = l.renew('k', 'a', 10000);
  assert.equal(r.expireAt, c.now() + 100);
});
test('过期后不能续期', () => {
  const c = clock();
  const l = createLock({ ttlMs: 100, now: c.now });
  l.acquire('k', 'a');
  c.tick(200);
  assert.equal(l.renew('k', 'a').reason, 'expired');
});
test('非持有者不能续期', () => {
  const l = createLock();
  l.acquire('k', 'a');
  assert.equal(l.renew('k', 'b').reason, 'not_owner');
});
