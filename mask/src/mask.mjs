
// 脱敏：手机、证件、邮箱、银行卡，以及「不可逆的假名化」
export function maskPhone(s) {
  return String(s ?? '').replace(/(\d{3})\d{4}(\d{4})/g, '$1****$2');
}

export function maskEmail(s) {
  return String(s ?? '').replace(/([^@\s]{1,2})[^@\s]*(@[^@\s]+)/g, (m, a, b) => `${a}***${b}`);
}

export function maskId(s) {
  // 保留前六后四，中间打码，长度不变
  return String(s ?? '').replace(/\b(\d{6})\d{8}(\d{3}[\dXx])\b/g, '$1********$2');
}

export function maskCard(s) {
  return String(s ?? '').replace(/\b(\d{4})\d{8,11}(\d{4})\b/g, (m, a, b) => a + '*'.repeat(m.length - 8) + b);
}

// 假名化：同一个值每次都映射成同一个假值，才能做关联分析；用盐防止被反查
export function pseudonymize(value, salt, hash) {
  if (value === null || value === undefined || value === '') return null;
  // 取尾部而不是头部：很多哈希实现高位是补零的，取头会全是 0
  return 'p_' + hash(String(value) + '|' + salt).slice(-12);
}

// 不可逆校验：如果打码后还能看出原始长度以外的信息，就算泄露
export function leaks(original, masked) {
  const o = String(original ?? ''), m = String(masked ?? '');
  if (!o || !m) return { leaks: false };
  // 打码后不应包含原文的连续五位片段。
  // 阈值取 5 而不是 4：手机号、卡号的常规打码本来就保留前后四位，
  // 用 4 会把合规的打码也判成泄露。
  for (let i = 0; i + 5 <= o.length; i++) {
    if (m.includes(o.slice(i, i + 5))) return { leaks: true, fragment: o.slice(i, i + 5) };
  }
  return { leaks: false };
}
