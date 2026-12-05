
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum, rank, lag, validFrame } from '../src/window.mjs';

const rows = [
  { g: 'a', t: 1, v: 10 }, { g: 'a', t: 2, v: 20 }, { g: 'a', t: 3, v: 30 },
  { g: 'b', t: 1, v: 5 },
];
test('累计求和', () => {
  const r = sum(rows, { partition: 'g', order: 't', value: 'v' });
  assert.equal(r.find((x) => x.g === 'a' && x.t === 3).winSum, 60);
});
test('按分区独立累计', () => {
  const r = sum(rows, { partition: 'g', order: 't', value: 'v' });
  assert.equal(r.find((x) => x.g === 'b').winSum, 5);
});
test('滑动窗口', () => {
  const r = sum(rows, { partition: 'g', order: 't', value: 'v', frame: [0, 1] });
  assert.equal(r.find((x) => x.g === 'a' && x.t === 3).winSum, 50);
});
test('排名', () => {
  const r = rank(rows, { partition: 'g', order: 't', value: 'v' });
  assert.equal(r.find((x) => x.g === 'a' && x.v === 30).rank, 1);
});
test('并列同名次', () => {
  const r = rank([{ g: 'a', v: 10 }, { g: 'a', v: 10 }], { partition: 'g', value: 'v' });
  assert.deepEqual(r.map((x) => x.rank), [1, 1]);
});
test('升序排名', () => {
  const r = rank(rows, { partition: 'g', value: 'v', desc: false });
  assert.equal(r.find((x) => x.v === 10).rank, 1);
});
test('上期值', () => {
  const r = lag(rows, { partition: 'g', order: 't', value: 'v' });
  assert.equal(r.find((x) => x.g === 'a' && x.t === 2).prev, 10);
});
test('首行上期为 null', () => {
  const r = lag(rows, { partition: 'g', order: 't', value: 'v' });
  assert.equal(r.find((x) => x.g === 'a' && x.t === 1).prev, null);
});
test('合法帧', () => {
  assert.equal(validFrame([0, 3]).ok, true);
});
test('负数帧不合法', () => {
  assert.equal(validFrame([-1, 3]).reason, 'negative');
});
test('反序帧不合法', () => {
  assert.equal(validFrame([3, 0]).reason, 'reversed');
});
test('非数组不合法', () => {
  assert.equal(validFrame(null).reason, 'bad_frame');
});
