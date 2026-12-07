
// 漏斗：步骤转化、口径、流失、去重
export function steps(events, order) {
  const hit = new Set();
  const counts = new Map(order.map((s) => [s, new Set()]));
  for (const e of events) {
    const idx = order.indexOf(e.step);
    if (idx < 0) continue;
    // 必须先经过前面的步骤才算进入当前步骤，跳步不算
    for (let i = 0; i <= idx; i++) counts.get(order[i]).add(e.user);
  }
  return order.map((s, i) => {
    const n = counts.get(s).size;
    const prev = i === 0 ? n : counts.get(order[i - 1]).size;
    return { step: s, users: n, fromPrev: prev ? n / prev : 0, fromFirst: i === 0 ? 1 : n / counts.get(order[0]).size };
  });
}

// 流失：相邻两步之间的流失量
export function dropOff(table) {
  return table.slice(1).map((s, i) => ({ from: table[i].step, to: s.step, lost: table[i].users - s.users }));
}

// 去重：同一用户在同一步骤多次触发只算一次，上面的实现已经用集合了
export function unique(events) {
  const seen = new Set();
  return events.filter((e) => {
    const k = `${e.user}|${e.step}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// 窗口：转化必须在窗口内完成，超出窗口的不算
export function within(events, windowMs) {
  const first = new Map();
  for (const e of events) if (!first.has(e.user)) first.set(e.user, e.at);
  return events.filter((e) => e.at - (first.get(e.user) ?? e.at) <= windowMs);
}
