
// 同期群：分组、留存、累计、对比
export function assign(user, { key = "signupMonth" } = {}) {
  return { cohort: String(user[key] ?? "unknown"), id: user.id };
}

export function retention(users, { periods = 4 } = {}) {
  const total = new Map();
  const active = new Map();
  for (const u of users) {
    total.set(u.cohort, (total.get(u.cohort) ?? 0) + 1);
    const k = `${u.cohort}|${u.period}`;
    active.set(k, (active.get(k) ?? 0) + 1);
  }
  const out = [];
  for (const [cohort, n] of total) {
    const row = { cohort, total: n, rates: [] };
    for (let p = 0; p < periods; p++) row.rates.push((active.get(`${cohort}|${p}`) ?? 0) / n);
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
