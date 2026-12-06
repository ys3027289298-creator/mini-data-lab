
// 时区：日期函数的语义随会话时区而变，SQL 和应用层各算一次就可能差一天
// 处理要统一在一处，按统一偏移把时间戳归到所属自然日

// 取某偏移下的自然日：偏移按分钟给，例如东八区 +480
export function dayInTz(epochMs, offsetMin = 0) {
  const shifted = new Date(epochMs + offsetMin * 60000);
  return {
    y: shifted.getUTCFullYear(),
    m: shifted.getUTCMonth() + 1,
    d: shifted.getUTCDate(),
  };
}

// 日界：同一个时间戳在两个偏移下是否落到不同自然日，这正是差一天的判定式
export function crossesMidnight(epochMs, offsetA, offsetB) {
  const a = dayInTz(epochMs, offsetA);
  const b = dayInTz(epochMs, offsetB);
  return { crosses: a.y !== b.y || a.m !== b.m || a.d !== b.d, a, b };
}

// 唯一口径：所有层都必须声明同一个偏移，出现第二个偏移即漂移风险
export function unifiedOffset(declared, actual) {
  return { consistent: declared === actual, declared, actual };
}

// 日 key：报表分组用的日期字符串只由统一口径产出，禁止各处自行格式化
export function dayKey(epochMs, offsetMin = 0) {
  const { y, m, d } = dayInTz(epochMs, offsetMin);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// 漂移审计：给一批时间戳找出在两套偏移下会跨天的比例
export function driftShare(epochs, offsetA, offsetB) {
  if (!epochs.length) return 0;
  const crossed = epochs.filter((t) => crossesMidnight(t, offsetA, offsetB).crosses).length;
  return crossed / epochs.length;
}
