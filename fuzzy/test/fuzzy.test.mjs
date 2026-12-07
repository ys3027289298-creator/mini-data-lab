
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distance, similar, group, keep } from '../src/fuzzy.mjs';

test('完全相同距离为零', () => {
  assert.equal(distance('abc', 'abc'), 0);
});
test('替换一次距离为一', () => {
  assert.equal(distance('abc', 'abd'), 1);
});
test('插入一次距离为一', () => {
  assert.equal(distance('abc', 'abcd'), 1);
});
test('删除一次距离为一', () => {
  assert.equal(distance('abcd', 'abc'), 1);
});
test('空串距离等于长度', () => {
  assert.equal(distance('', 'abc'), 3);
});
test('相同相似度为一', () => {
  assert.equal(similar('abc', 'abc').ratio, 1);
});
test('差一个算相似', () => {
  assert.equal(similar('abcdef', 'abcdeg').same, true);
});
test('差太多不算相似', () => {
  assert.equal(similar('abcdef', 'xyzxyz').same, false);
});
test('相似归一组', () => {
  assert.equal(group([{ text: 'abcdef' }, { text: 'abcdeg' }]).length, 1);
});
test('不相似分开组', () => {
  assert.equal(group([{ text: 'abcdef' }, { text: 'zzzzzz' }]).length, 2);
});
test('保留最长的一条', () => {
  assert.equal(keep([[{ text: 'ab' }, { text: 'abcd' }]])[0].text, 'abcd');
});
