
// SQL 优化：谓词下推检查、索引可用性、子查询改写、代价估算
export function predicates(sql) {
  const out = [];
  const re = /(?:where|and|or)\s+([a-zA-Z_][\w.]*)\s*(=|>|<|>=|<=|!=|in|like)\s*([^\s)]+)/gi;
  let m;
  while ((m = re.exec(String(sql ?? ''))) !== null) out.push({ column: m[1], op: m[2].toLowerCase(), value: m[3] });
  return out;
}

// 索引：等值能用到索引，前缀匹配也可以，前后都有通配符的用不上
export function indexUsable(predicate, indexes) {
  const col = predicate.column.split('.').pop();
  const hit = indexes.find((i) => (i.columns ?? []).includes(col));
  if (!hit) return { usable: false, reason: 'no_index' };
  if (predicate.op === 'like' && String(predicate.value).startsWith("'%")) {
    return { usable: false, reason: 'leading_wildcard' };
  }
  if (predicate.op === '!=') return { usable: false, reason: 'not_equal' };
  return { usable: true, index: hit.name };
}

// 子查询：嵌套的 in 子查询常能改成连接，但不是所有都能改
export function canRewrite(sql) {
  const s = String(sql ?? '');
  if (/not\s+in/i.test(s)) return { can: false, reason: 'null_semantics' };
  if (/limit/i.test(s)) return { can: false, reason: 'limit_inside' };
  return { can: /in\s*\(\s*select/i.test(s), reason: /in\s*\(\s*select/i.test(s) ? 'ok' : 'not_needed' };
}

// 代价：扫描行数乘单行耗时，用来比较两个写法的优劣
export function cost(rows, perRowMs = 0.001) {
  return { rows, ms: rows * perRowMs };
}
