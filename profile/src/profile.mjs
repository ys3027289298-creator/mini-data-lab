
// 数据画像：字段类型推断、基数、样例、敏感标记
export function inferType(values) {
  const vs = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (!vs.length) return 'unknown';
  if (vs.every((v) => typeof v === 'number')) return 'number';
  if (vs.every((v) => typeof v === 'boolean')) return 'boolean';
  if (vs.every((v) => /^\d{4}-\d{2}-\d{2}/.test(String(v)))) return 'date';
  return 'string';
}

// 基数：不同值个数，等于行数是主键候选，等于一是常量列
export function cardinality(values) {
  const vs = values.filter((v) => v !== null && v !== undefined);
  const s = new Set(vs);
  return { distinct: s.size, total: vs.length, isUnique: s.size === vs.length && vs.length > 0, isConstant: s.size === 1 };
}

// 敏感：手机号、身份证、邮箱要标记，脱敏后才能进分析库
export function sensitive(field, values) {
  const sample = values.find((v) => v !== null && v !== undefined);
  if (sample === undefined) return { sensitive: false };
  const s = String(sample);
  if (/^1[3-9]\d{9}$/.test(s)) return { sensitive: true, kind: 'phone' };
  if (/^\d{17}[\dXx]$/.test(s)) return { sensitive: true, kind: 'idcard' };
  if (/^[\w.+-]+@[\w-]+\.[\w.]+$/.test(s)) return { sensitive: true, kind: 'email' };
  return { sensitive: false };
}

// 画像：汇总成一张表，供数据目录展示
export function profile(field, values) {
  const c = cardinality(values);
  return { field, type: inferType(values), distinct: c.distinct, total: c.total, key: c.isUnique, constant: c.isConstant, sensitivity: sensitive(field, values) };
}
