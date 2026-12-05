
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskPhone, maskEmail, maskId, maskCard, pseudonymize, leaks } from '../src/mask.mjs';

const h = (s) => {
  let x = 0;
  for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) >>> 0;
  return x.toString(16).padStart(16, '0');
};

test('手机打码保留前三后四', () => {
  assert.equal(maskPhone('13812345678'), '138****5678');
});
test('手机打码长度不变', () => {
  assert.equal(maskPhone('13812345678').length, 11);
});
test('邮箱保留首字母与域名', () => {
  assert.equal(maskEmail('alice@example.com'), 'al***@example.com');
});
test('身份证保留前后', () => {
  const m = maskId('110101199001011234');
  assert.ok(m.startsWith('110101'));
  assert.ok(m.endsWith('1234'));
});
test('卡号保留前后四', () => {
  const m = maskCard('6222021234567890123');
  assert.ok(m.startsWith('6222'));
  assert.ok(m.endsWith('0123'));
});
test('假名化稳定', () => {
  assert.equal(pseudonymize('a', 's', h), pseudonymize('a', 's', h));
});
test('不同盐不同结果', () => {
  assert.notEqual(pseudonymize('a', 's1', h), pseudonymize('a', 's2', h));
});
test('空值返回 null', () => {
  assert.equal(pseudonymize('', 's', h), null);
});
test('打码后不泄露原文片段', () => {
  assert.equal(leaks('13812345678', maskPhone('13812345678')).leaks, false);
});
test('未打码会被发现', () => {
  assert.equal(leaks('13812345678', '13812345678').leaks, true);
});
test('空值不判泄露', () => {
  assert.equal(leaks(null, 'x').leaks, false);
});
