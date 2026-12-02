
// 调度核心：显式时区的民用日历 / 营业日切分 / 调度颗粒度 / 周末事故缺口归因 / 两种触发模型对比
//
// 关键约束（来自周末报表事故复盘）：
// 1. 所有“星期几 / 日期”的判断都必须传入显式 IANA 时区（如 Asia/Shanghai），
//    绝不能依赖服务器本地时区或 process.env.TZ —— 服务器迁移时区后，本地日历会整体错位。
// 2. 业务按“营业日”切分：凌晨 cutoffHour（默认 2 点）之前的事件算前一个营业日，
//    与按自然日（服务器本地）分区的口径不一致时，join 会错位。
// 3. 缺口天数 = 调度配置跳过天数 + 时区边界天数（本次 2 + 1 = 3）。

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR; // 仅用于文档/估算；跨民用日遍历一律走日历字段，不用 86400000 步进（夏令时）

const WEEKDAY_FROM_SHORT = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const formatterCache = new Map();

function dateTimeFormatter(timeZone) {
  if (!formatterCache.has(timeZone)) {
    formatterCache.set(
      timeZone,
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
      }),
    );
  }
  return formatterCache.get(timeZone);
}

function assertTimeZone(timeZone) {
  if (!timeZone || typeof timeZone !== 'string') {
    throw new Error('必须显式指定 IANA 时区名（例如 "Asia/Shanghai"），不能依赖服务器本地时区');
  }
  // 提前让非法时区报错，而不是在格式化时抛模糊异常
  new Intl.DateTimeFormat('en-US', { timeZone });
}

// 取绝对时刻在指定时区下的民用时间分量（年/月/日/时/分/星期，星期编号 0=周日 … 6=周六）
export function civilParts(epochMs, timeZone) {
  assertTimeZone(timeZone);
  const parts = dateTimeFormatter(timeZone).formatToParts(new Date(epochMs));
  const value = (type) => parts.find((p) => p.type === type)?.value;
  let hour = Number(value('hour'));
  if (Number.isNaN(hour)) hour = new Date(epochMs).getUTCHours();
  if (hour === 24) hour = 0; // 个别 ICU 版本在午夜把小时输出成 24
  const weekdayShort = value('weekday');
  return {
    year: Number(value('year')),
    month: Number(value('month')),
    day: Number(value('day')),
    hour,
    minute: Number(value('minute')),
    second: Number(value('second') ?? 0),
    weekday: WEEKDAY_FROM_SHORT[weekdayShort] ?? new Date(epochMs).getUTCDay(),
  };
}

// 民用日期键 YYYY-MM-DD（按字符串即可按时间排序/比较）
export function dateKeyOf({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function keyOfCivil(parts) {
  return dateKeyOf(parts);
}

export function parseDateKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key));
  if (!m) throw new Error(`非法日期键（应为 YYYY-MM-DD）: ${key}`);
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

// 日期键对应的星期编号（0=周日 … 6=周六），用 UTC 日历字段计算，与时区无关
export function weekdayOfKey(key) {
  const { year, month, day } = parseDateKey(key);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function weekdayNameOfKey(key) {
  return WEEKDAY_NAMES[weekdayOfKey(key)];
}

// 日期键平移 n 个民用日（自动处理月末/闰年）
export function addDaysKey(key, n) {
  const { year, month, day } = parseDateKey(key);
  const d = new Date(Date.UTC(year, month - 1, day + n));
  return dateKeyOf({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() });
}

// 枚举 [fromKey, toKey] 之间的所有民用日期键（含两端）
export function eachCivilDay(fromKey, toKey) {
  const out = [];
  let cur = fromKey;
  let guard = 0;
  while (cur <= toKey) {
    if (++guard > 100_000) throw new Error('日期区间过大');
    out.push(cur);
    cur = addDaysKey(cur, 1);
  }
  return out;
}

// 某绝对时刻相对 UTC 的偏移毫秒数（分钟级精度，调度足够；自动反映夏令时）
export function zoneOffsetMs(epochMs, timeZone) {
  const p = civilParts(epochMs, timeZone);
  const civilAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const u = new Date(epochMs);
  const utcCivil = Date.UTC(
    u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate(),
    u.getUTCHours(), u.getUTCMinutes(), u.getUTCSeconds(),
  );
  return civilAsUtc - utcCivil;
}

// 把“某时区的民用日期 + 时分”换算成绝对时刻；迭代偏移量以兼容夏令时切换
export function zonedCivilToEpoch(key, { hour = 0, minute = 0, second = 0 } = {}, timeZone) {
  assertTimeZone(timeZone);
  const { year, month, day } = parseDateKey(key);
  const civilUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = civilUtc;
  for (let i = 0; i < 4; i += 1) {
    const next = civilUtc - zoneOffsetMs(guess, timeZone);
    if (next === guess) return next;
    guess = next;
  }
  return guess;
}

// 营业日分区键：timeZone 下 hour < cutoffHour 的事件归入前一个营业日。
// 例：Asia/Shanghai 2026-03-07 01:30（周六凌晨）-> 营业日 2026-03-06（周五）；02:00 整点起归入当天。
export function businessDateKey(epochMs, { timeZone, cutoffHour = 2 } = {}) {
  const p = civilParts(epochMs, timeZone);
  const key = dateKeyOf(p);
  return p.hour < cutoffHour ? addDaysKey(key, -1) : key;
}

// 自然日分区键（指定时区的民用日历日期）——事故中被误用的口径
export function naturalDateKey(epochMs, { timeZone } = {}) {
  return dateKeyOf(civilParts(epochMs, timeZone));
}

// 对比两种切键口径，返回每个事件是否错位（用于复现“自然日分区 vs 营业日”join 错位）
export function partitionKeyCompare(events, { businessZone, serverZone, cutoffHour = 2 }) {
  return events.map((e) => {
    const bizDate = businessDateKey(e.ts, { timeZone: businessZone, cutoffHour });
    const naturalDate = naturalDateKey(e.ts, { timeZone: serverZone ?? businessZone });
    return { id: e.id, ts: e.ts, bizDate, naturalDate, aligned: bizDate === naturalDate };
  });
}

// ---------- 调度策略与实例计划 ----------

// 调度策略：
//  mode='daily'     每个自然日都触发（修复后的目标配置）
//  mode='weekdays'  仅 workdays 中的星期触发（事故时的旧配置，workdays 编号 0=日..6=六）
// 所有日期解释都在 policy.timeZone（显式时区）下进行。
export function createSchedulePolicy({
  timeZone,
  mode = 'daily',
  workdays = [1, 2, 3, 4, 5],
  cutoffHour = 2,
  runHour = 3,
  runMinute = 30,
} = {}) {
  assertTimeZone(timeZone);
  if (!['daily', 'weekdays'].includes(mode)) throw new Error(`未知调度模式: ${mode}`);
  return {
    timeZone,
    mode,
    workdays: new Set(workdays),
    cutoffHour,
    runHour,
    runMinute,
  };
}

export function isScheduledDate(key, policy) {
  if (policy.mode === 'daily') return true;
  return policy.workdays.has(weekdayOfKey(key));
}

// 营业日 bizDate 的计划触发时刻：该营业日在 cutoff 结束后，于次日 runHour:runMinute 触发（T+1 批处理）
export function scheduledRunEpoch(bizDate, policy) {
  return zonedCivilToEpoch(
    addDaysKey(bizDate, 1),
    { hour: policy.runHour, minute: policy.runMinute },
    policy.timeZone,
  );
}

// 列出区间内按策略应有的调度实例（期望实例，不等于实例表里真实存在的行）
export function planSchedule({ from, to, policy }) {
  return eachCivilDay(from, to)
    .filter((key) => isScheduledDate(key, policy))
    .map((bizDate) => ({
      bizDate,
      weekday: weekdayOfKey(bizDate),
      weekdayName: weekdayNameOfKey(bizDate),
      runAt: scheduledRunEpoch(bizDate, policy),
    }));
}

// ---------- 周末事故缺口归因：缺口 = 调度跳过 + 时区边界 ----------

// 把“实例表缺口日期”按旧配置的成因分类：
//  - policySkipped：旧调度按工作日触发，该日期（周六/周日）配置上就不跑 = 调度配置跳过天数
//  - tzBoundary：该日期本是工作日，但营业日结束时刻（g+1 cutoff）在服务器时区落到旧策略不跑的
//    周末日，于是“周五晚上”在后端已经是周六、那一侧没有实例 = 时区导致的边界天数
export function classifyGapDates(gaps, {
  businessZone = 'Asia/Shanghai',
  scheduleZone = 'Asia/Tokyo',
  oldMode = 'weekdays',
  workdays = [1, 2, 3, 4, 5],
  cutoffHour = 2,
} = {}) {
  assertTimeZone(businessZone);
  assertTimeZone(scheduleZone);
  // 旧调度实际会触发的星期集合：daily 模式整周都触发，weekdays 模式只有配置的工作日
  const scheduledWeekdays = oldMode === 'daily' ? new Set([0, 1, 2, 3, 4, 5, 6]) : new Set(workdays);
  const policySkipped = [];
  const tzBoundary = [];
  const other = [];

  for (const gap of gaps) {
    const weekday = weekdayOfKey(gap);
    if (!scheduledWeekdays.has(weekday)) {
      policySkipped.push({ bizDate: gap, weekday });
      continue;
    }
    const closeEpoch = zonedCivilToEpoch(
      addDaysKey(gap, 1),
      { hour: cutoffHour, minute: 0 },
      businessZone,
    );
    const observed = civilParts(closeEpoch, scheduleZone);
    const observedKey = dateKeyOf(observed);
    // 营业日结束时刻在服务器时区跨到了另一个民用日，且那个日子旧调度不触发
    const crossesToSkippedDay = observedKey !== gap && !scheduledWeekdays.has(observed.weekday);
    if (crossesToSkippedDay) {
      tzBoundary.push({
        bizDate: gap,
        weekday,
        closeEpoch,
        observedKey,
        observedWeekday: observed.weekday,
        observedWeekdayName: WEEKDAY_NAMES[observed.weekday],
      });
    } else {
      other.push({ bizDate: gap, weekday });
    }
  }

  const skippedDays = policySkipped.length;
  const boundaryDays = tzBoundary.length;
  return {
    policySkipped,
    tzBoundary,
    other,
    total: gaps.length,
    skippedDays,
    boundaryDays,
    formula: `${skippedDays}（调度跳过） + ${boundaryDays}（时区边界） = ${skippedDays + boundaryDays}`,
    // 题目给出的式子：缺口天数 = 调度配置的跳过天数 + 时区导致的边界天数
    expectedGapDays: skippedDays + boundaryDays,
  };
}

// 事故固定窗口与观测到的任务实例表（reczz28gbvYEBZru 场景的确定性复盘夹具）
// 窗口 2026-03-02(周一) .. 2026-03-09(周一)，缺失的报告营业日为 03-06 周五 / 03-07 周六 / 03-08 周日
export function incidentFixture() {
  const window = { from: '2026-03-02', to: '2026-03-09' };
  const businessZone = 'Asia/Shanghai'; // 业务/报表口径时区（UTC+8，无夏令时）
  const oldServerZone = 'Asia/Shanghai'; // 迁移前服务器与业务同时区
  const newServerZone = 'Asia/Tokyo'; // 迁移后服务器时区（UTC+9）：周五 23:30 上海 = 周六 00:30 东京
  // 任务实例表：只记录“真正产生过实例”的日期；03-03 有一次失败尝试 + 一次成功（失败重跑能覆盖）
  const instances = [
    { task: 'daily_report_etl', bizDate: '2026-03-02', status: 'success', attempts: 1, rows: 1820 },
    { task: 'daily_report_etl', bizDate: '2026-03-03', status: 'failed', attempts: 1, rows: 0, error: 'upstream timeout' },
    { task: 'daily_report_etl', bizDate: '2026-03-03', status: 'success', attempts: 2, rows: 1764 },
    { task: 'daily_report_etl', bizDate: '2026-03-04', status: 'success', attempts: 1, rows: 1902 },
    { task: 'daily_report_etl', bizDate: '2026-03-05', status: 'success', attempts: 1, rows: 2011 },
    // 2026-03-06 周五：时区边界，无实例
    // 2026-03-07 周六、2026-03-08 周日：工作日调度配置跳过，无实例
    { task: 'daily_report_etl', bizDate: '2026-03-09', status: 'success', attempts: 1, rows: 1888 },
  ];
  // 边界事件：周六凌晨 01:30（上海）属于周五营业日，在东京服务器日历里已是周六 02:30
  const boundaryEvents = [
    { id: 'e-001', ts: zonedCivilToEpoch('2026-03-07', { hour: 0, minute: 12 }, businessZone), amount: 12 },
    { id: 'e-002', ts: zonedCivilToEpoch('2026-03-07', { hour: 1, minute: 30 }, businessZone), amount: 34 },
    { id: 'e-003', ts: zonedCivilToEpoch('2026-03-07', { hour: 1, minute: 59 }, businessZone), amount: 56 },
    { id: 'e-004', ts: zonedCivilToEpoch('2026-03-07', { hour: 2, minute: 0 }, businessZone), amount: 78 },
  ];
  return {
    window, businessZone, oldServerZone, newServerZone,
    oldPolicy: { mode: 'weekdays', workdays: [1, 2, 3, 4, 5] },
    cutoffHour: 2,
    instances,
    boundaryEvents,
  };
}

// ---------- 调度颗粒度取舍：密度 vs 资源 ----------

// 给定窗口天数与每天执行次数，算执行量/资源指数/最坏等待；按下游消费时延 SLA 选最疏的可行颗粒
export function cadenceTradeoff({ days = 14, runsPerDay = 1, runMinutes = 8 } = {}) {
  if (runsPerDay <= 0) throw new Error('runsPerDay 必须为正整数');
  const executions = days * runsPerDay;
  return {
    days,
    runsPerDay,
    executions,
    computeMinutes: executions * runMinutes,
    resourceIndex: runsPerDay, // 相对每天 1 次的资源倍数
    worstWaitHours: 24 / runsPerDay, // 相邻两次调度的最坏间隔（新鲜度上限）
  };
}

// 按下游“消费时延要求”（数据就绪后最迟多久要能消费，小时）选满足 SLA 的最疏颗粒，资源最省
export function chooseCadenceBySla({ slaHours, options = [1, 4, 6, 12, 24], days = 14, runMinutes = 8 } = {}) {
  const all = options.map((runsPerDay) => cadenceTradeoff({ days, runsPerDay, runMinutes }));
  const feasible = all.filter((c) => c.worstWaitHours <= slaHours);
  const chosen = feasible.sort((a, b) => a.runsPerDay - b.runsPerDay)[0] ?? null;
  return { slaHours, all, chosen };
}

// ---------- 两种触发模型对比：时间触发 vs 数据就绪触发（确定性仿真，无随机） ----------
//
// days 每项：{ bizDate, hasData=true, readyAt=最后一批源数据到达的 epochMs, rows }
// 口径：营业日 D 的数据在 D+1 凌晨 cutoff 后陆续到齐；作业运行耗时 runMinutes。
// 空跑 = 触发时目标营业日没有完整数据（无数据或未到齐）却执行了一次。
// 延迟 = 数据就绪(readyAt) -> 目标表可消费(作业完成) 的分钟数。

function summarizeRuns(runs) {
  const done = runs.filter((r) => r.kind === 'done');
  const empty = runs.filter((r) => r.kind === 'empty');
  const noData = runs.filter((r) => r.kind === 'no-data');
  const latencies = done.map((r) => r.latencyMin);
  const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const round2 = (n) => Number(n.toFixed(2));
  const reasonCounts = {};
  for (const r of empty) reasonCounts[r.reason] = (reasonCounts[r.reason] ?? 0) + 1;
  return {
    executions: runs.length,
    processedDates: done.length,
    emptyRuns: empty.length,
    emptyReasons: reasonCounts,
    noDataDates: noData.length,
    latencyMin: {
      mean: round2(avg(latencies)),
      max: latencies.length ? round2(Math.max(...latencies)) : 0,
      min: latencies.length ? round2(Math.min(...latencies)) : 0,
    },
    runsDetail: runs,
  };
}

// 模型 A：按时间触发。每天固定 runHour:runMinute 跑一次；到点数据没齐就算空跑。
export function simulateTimeTrigger(days, {
  timeZone = 'Asia/Shanghai',
  runHour = 3,
  runMinute = 30,
  runMinutes = 8,
} = {}) {
  assertTimeZone(timeZone);
  const runs = days.map((d) => {
    const scheduledAt = zonedCivilToEpoch(
      addDaysKey(d.bizDate, 1),
      { hour: runHour, minute: runMinute },
      timeZone,
    );
    if (!d.hasData || d.readyAt == null) {
      return { bizDate: d.bizDate, kind: 'empty', scheduledAt, reason: 'no-source-data' };
    }
    if (d.readyAt > scheduledAt) {
      return { bizDate: d.bizDate, kind: 'empty', scheduledAt, readyAt: d.readyAt, reason: 'not-ready-by-trigger' };
    }
    const completedAt = scheduledAt + runMinutes * MIN;
    return {
      bizDate: d.bizDate, kind: 'done', scheduledAt, startedAt: scheduledAt, completedAt,
      readyAt: d.readyAt, rows: d.rows ?? 0,
      latencyMin: Number(((completedAt - d.readyAt) / MIN).toFixed(2)),
    };
  });
  return { model: 'time-triggered', label: '按时间触发（每日固定时刻）', ...summarizeRuns(runs) };
}

// 模型 B：按数据就绪触发。就绪判定 = 最后数据到达 + settleMinutes 静默/确认窗口，
// 探测按 pollMinutes 网格轮询；确认后立即运行。没有数据的日期永不触发（不算空跑，应告警）。
export function simulateReadyTrigger(days, {
  timeZone = 'Asia/Shanghai',
  pollMinutes = 5,
  settleMinutes = 10,
  runMinutes = 8,
} = {}) {
  assertTimeZone(timeZone);
  if (pollMinutes <= 0 || settleMinutes < 0) throw new Error('轮询/静默窗口参数非法');
  const pollMs = pollMinutes * MIN;
  const runs = days.map((d) => {
    if (!d.hasData || d.readyAt == null) {
      return { bizDate: d.bizDate, kind: 'no-data', reason: 'upstream-empty' };
    }
    const readyConfirmedAt = d.readyAt + settleMinutes * MIN;
    const detectedAt = Math.ceil(readyConfirmedAt / pollMs) * pollMs;
    const completedAt = detectedAt + runMinutes * MIN;
    return {
      bizDate: d.bizDate, kind: 'done', readyAt: d.readyAt, readyConfirmedAt, detectedAt, completedAt,
      pollWaitMin: Number(((detectedAt - readyConfirmedAt) / MIN).toFixed(2)),
      rows: d.rows ?? 0,
      latencyMin: Number(((completedAt - d.readyAt) / MIN).toFixed(2)),
    };
  });
  return { model: 'data-ready-triggered', label: '按数据就绪触发（轮询/依赖信号）', ...summarizeRuns(runs) };
}

// 两个模型各算一次空跑次数与平均延迟，按代价分排序（空跑权重 + 延迟权重，可按业务调）。
// 若一个模型在两项上都不劣且至少一项更优，则它 Pareto 占优，结论对权重不敏感。
export function compareTriggerModels(days, { emptyRunWeightMinutes = 60, latencyWeight = 1, ...simOpts } = {}) {
  const time = simulateTimeTrigger(days, simOpts);
  const ready = simulateReadyTrigger(days, simOpts);
  const scoreOf = (m) => Number((m.emptyRuns * emptyRunWeightMinutes + m.latencyMin.mean * latencyWeight).toFixed(2));
  const scored = [
    { model: time.model, label: time.label, emptyRuns: time.emptyRuns, meanLatencyMin: time.latencyMin.mean, maxLatencyMin: time.latencyMin.max, score: scoreOf(time) },
    { model: ready.model, label: ready.label, emptyRuns: ready.emptyRuns, meanLatencyMin: ready.latencyMin.mean, maxLatencyMin: ready.latencyMin.max, score: scoreOf(ready) },
  ].sort((a, b) => a.score - b.score);
  const timeBetter = time.emptyRuns <= ready.emptyRuns && time.latencyMin.mean <= ready.latencyMin.mean;
  const readyBetter = ready.emptyRuns <= time.emptyRuns && ready.latencyMin.mean <= time.latencyMin.mean;
  const dominant = readyBetter && (ready.emptyRuns < time.emptyRuns || ready.latencyMin.mean < time.latencyMin.mean)
    ? 'data-ready-triggered'
    : timeBetter && (time.emptyRuns < ready.emptyRuns || time.latencyMin.mean < ready.latencyMin.mean)
      ? 'time-triggered'
      : null;
  return {
    time, ready,
    ranking: scored,
    winner: scored[0].model,
    paretoDominant: dominant,
    rule: `score = 空跑次数×${emptyRunWeightMinutes}分钟 + 平均延迟×${latencyWeight}（分钟），分低者优`,
  };
}

// 14 天确定性到达时间线（2026-05-04 周一 .. 2026-05-17 周日），覆盖：
// 正常到齐、周末已有数据、2 天迟到（赶不上 03:30 时间触发）、1 天源端无数据。
// 到达时刻均为 Asia/Shanghai 的绝对时刻；数值由固定时分构造，保证“同一份源数据”结果可复现。
export function modelComparisonFixture() {
  const tz = 'Asia/Shanghai';
  // [营业日, 最后到达的 月-日 时:分（到达发生在营业日次日凌晨）, 行数, 是否有数据]
  const rows = [
    ['2026-05-04', '05-05 02:42', 1200, true],
    ['2026-05-05', '05-06 02:27', 1310, true],
    ['2026-05-06', '05-07 06:10', 980, true],   // 迟到：时间触发时空跑
    ['2026-05-07', '05-08 02:58', 1420, true],
    ['2026-05-08', '05-09 02:13', 1505, true],
    ['2026-05-09', '05-10 02:37', 1660, true],  // 周六营业日，周末已有数据
    ['2026-05-10', '05-11 02:21', 1580, true],  // 周日营业日，周末已有数据
    ['2026-05-11', null, 0, false],             // 周一：源端整天无数据
    ['2026-05-12', '05-13 02:49', 1375, true],
    ['2026-05-13', '05-14 09:40', 1105, true],  // 迟到：时间触发时空跑
    ['2026-05-14', '05-15 02:33', 1490, true],
    ['2026-05-15', '05-16 02:55', 1520, true],
    ['2026-05-16', '05-17 02:18', 1710, true],  // 周六
    ['2026-05-17', '05-18 02:44', 1640, true],  // 周日
  ];
  const days = rows.map(([bizDate, arrival, rowCount, hasData]) => {
    if (!hasData) return { bizDate, hasData: false, readyAt: null, rows: 0 };
    const [md, hm] = arrival.split(' ');
    const [month, day] = md.split('-').map(Number);
    const [hour, minute] = hm.split(':').map(Number);
    return {
      bizDate, hasData: true, rows: rowCount,
      readyAt: zonedCivilToEpoch(`2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, { hour, minute }, tz),
    };
  });
  return { timeZone: tz, days };
}

export { MIN, HOUR, DAY };
