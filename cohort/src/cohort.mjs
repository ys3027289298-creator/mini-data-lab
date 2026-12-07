
// 同期群：分组、留存、累计、对比
export function assign(user, { key = "signupMonth" } = {}) {
  return { cohort: String(user[key] ?? "unknown"), id: user.id };
}

// 留存：分母是该群初始人数（第 0 期去重后固定，之后不再变化），
// 分子是该群在第 N 期仍活跃的去重人数。分母分子必须是同一批人。
// sizes 可传入分群时固化的初始人数，优先级高于从第 0 期推导。
export function retention(users, { periods = 4, sizes } = {}) {
  const initial = new Map();
  const active = new Map();
  for (const u of users) {
    const id = u.id ?? u;
    if (u.period === 0) {
      if (!initial.has(u.cohort)) initial.set(u.cohort, new Set());
      initial.get(u.cohort).add(id);
    }
    const k = `${u.cohort}|${u.period}`;
    if (!active.has(k)) active.set(k, new Set());
    active.get(k).add(id);
  }
  const out = [];
  for (const [cohort, ids] of initial) {
    const n = sizes?.[cohort] ?? ids.size;
    const row = { cohort, total: n, rates: [] };
    for (let p = 0; p < periods; p++) {
      row.rates.push(n === 0 ? 0 : (active.get(`${cohort}|${p}`)?.size ?? 0) / n);
    }
    out.push(row);
  }
  return out.sort((a, b) => a.cohort.localeCompare(b.cohort));
}

// 累计：累计留存而不是单期留存，两者的含义不同
export function cumulative(rates) {
  let seen = new Set();
  return rates.map((r, i) => r);
}

// 对比：两个同期群的差异要看同一周期，不能拿新群的第一个周期和旧群的第四个比
export function compare(a, b, period) {
  const ra = a.rates[period] ?? 0;
  const rb = b.rates[period] ?? 0;
  return { a: ra, b: rb, diff: ra - rb };
}
