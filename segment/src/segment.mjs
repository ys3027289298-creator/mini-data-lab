
// 分群：规则匹配、组合、更新、估算人数
export function match(user, rule) {
  const v = user[rule.field];
  switch (rule.op) {
    case "eq": return v === rule.value;
    case "gt": return v > rule.value;
    case "lt": return v < rule.value;
    case "in": return (rule.value ?? []).includes(v);
    case "exists": return v !== undefined && v !== null;
    default: return false;
  }
}

// 组合：条件之间是且的关系，任何一个不满足就出局
export function qualifies(user, rules) {
  return (rules ?? []).every((r) => match(user, r));
}

// 更新：分群是动态的，用户行为变了之后要重新算，不能只在注册时算一次
export function refresh(users, rules) {
  return users.map((u) => ({ ...u, segment: qualifies(u, rules) }));
}

// 估算：全量重算之前先抽样估一下规模，避免规则写错影响全站
export function estimate(sample, rules) {
  const hit = sample.filter((u) => qualifies(u, rules)).length;
  return { rate: sample.length ? hit / sample.length : 0, hit, total: sample.length };
}
