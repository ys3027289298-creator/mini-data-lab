// 小时表 / 天表聚合一致性复盘与修复模型（确定性夹具 + 纯函数）。
//
// 题目三问对应三个结论：
//   1) 归桶的时间字段：所有层统一到同一个时间字段 —— 访问开始时间 start_ts（事件时间）；
//      式子：任意层 L 的归属桶  bucket_L(r) = floor(r.start_ts / G_L) * G_L，G_L 为该层粒度。
//   2) 回补窗口：W = ceil_to_hour(max_{常规到达} (ingest_ts - start_ts))，夹具实测最大常规
//      迟到 5h40m，向上对齐小时桶 => W = 6h = 360min；窗口内迟到数据幂等回补重算桶，
//      超过窗口的记录进 corrections 修正表并打标，绝不静默丢弃。
//   3) 去重的层级：明细层带唯一标识（visit_id 行键 + user_id 去重键），去重在最高层
//      （天表 / 看板查询层）对可合并 ID 集合取并集；不能把各层各自去重后的计数相加。
//      规模上来后用可合并近似结构（HyperLogLog，寄存器取 max）替代精确集合。
//
// 本文件不读 Date.now()/Math.random()：夹具由固定种子的 mulberry32 生成，
// 同一批数据重算任意次，汇总值与规范 JSON 指纹完全一致。

import { bucketOf } from './rollup.mjs';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

// 固定时间锚点（UTC）：夹具窗口 2026-12-01..12-03，事故日是第三天 2026-12-03，
// 诊断时刻固定在 2026-12-04T12:00:00Z（晚于全部夹具记录的到达时间）。
export const DAY_1 = Date.UTC(2026, 11, 1, 0, 0, 0); // 2026-12-01 第一天
export const DAY_2 = DAY_1 + DAY_MS;                 // 2026-12-02 第二天
export const DAY_3 = DAY_1 + 2 * DAY_MS;             // 2026-12-03 第三天（事故日）
export const DAY_4 = DAY_1 + 3 * DAY_MS;             // 2026-12-04
export const FIXED_NOW_TS = DAY_4 + 12 * HOUR_MS;    // 2026-12-04T12:00:00Z
export const INCIDENT_DAY_TS = DAY_3;
export const INCIDENT_DAY_KEY = '20261203';

export const CANONICAL_TIME_FIELD = 'start_ts'; // 统一归桶字段：访问开始（事件）时间
export const LEGACY_TIME_FIELD = 'end_ts';      // 旧天表误用的结束时间

// 旧管线的封口节奏（确定性假设）：小时作业在桶结束后 15 分钟首封，天作业在日结束后 30 分钟首封。
export const HOUR_SEAL_OFFSET_MS = 15 * MINUTE_MS;
export const DAY_SEAL_OFFSET_MS = 30 * MINUTE_MS;

// 回补窗口结论（由夹具常规迟到最大值推导，见 deriveBackfillWindow）。
export const BACKFILL_WINDOW_MS = 6 * HOUR_MS; // 360 min
export const BACKFILL_WINDOW_MINUTES = 360;
export const BACKFILL_WINDOW_HOURS = 6;

// ---------- 基础工具 ----------
export function iso(ts) {
  return new Date(ts).toISOString();
}
export function pad2(n) {
  return String(n).padStart(2, '0');
}
export function dayKeyOf(ts) {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}
export function hourKeyOf(ts) {
  const d = new Date(ts);
  return `${dayKeyOf(ts)}T${pad2(d.getUTCHours())}`;
}
export function bucketKeyOfTs(ts, granMs) {
  const b = bucketOf(ts, granMs);
  if (granMs === DAY_MS) return dayKeyOf(b);
  if (granMs === HOUR_MS) return hourKeyOf(b);
  return String(b);
}
export function round4(x) {
  return Math.round(x * 1e4) / 1e4;
}
export function round2(x) {
  return Math.round(x * 100) / 100;
}

// FNV-1a 32 位哈希（与仓库 shard 模块同一约定），用于 HLL 与重放指纹。
export function fnv1a32(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// 稳定 JSON：对象键递归排序、数组保序（调用方保证数组已按业务键排序）。
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}
export function fingerprint(value) {
  return fnv1a32(stableStringify(value)).toString(16).padStart(8, '0');
}

// 确定性 PRNG（mulberry32），只用于生成夹具背景流量；聚合管线本身纯函数。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- 确定性业务夹具 ----------
// 背景流量按 24 小时访问曲线分配每小时条数（三天相同轮廓，种子决定分钟/用户/延迟）。
const HOUR_PROFILE = [4, 3, 2, 2, 3, 5, 8, 12, 16, 20, 22, 24, 20, 18, 16, 15, 16, 18, 22, 26, 24, 20, 14, 8];
const BULK_USER_POOL = Array.from({ length: 96 }, (_, i) => `u_${String(i + 1).padStart(4, '0')}`);

function at(dayBase, h, m = 0, s = 0) {
  return dayBase + h * HOUR_MS + m * MINUTE_MS + s * 1000;
}

// 题目叙述的锚点记录：每条都对应文中一个机制，时间精确到秒。
function anchorRows() {
  return [
    // 题述签名记录：开始 02:59、结束 03:10（跨小时）；到达发生在结束后、旧小时作业 03:15 首封之前，
    // 所以旧小时表按 start 把它放进 02 点桶（与题目一致）；旧天表按 end 把它归到第三天 D3。
    {
      visit_id: 'v_inc_cross_hour', user_id: 'u_1001', source: 'anchor', tag: 'incident-cross-hour',
      start_ts: at(DAY_3, 2, 59), end_ts: at(DAY_3, 3, 10), ingest_ts: at(DAY_3, 3, 10, 20),
    },
    // 同一用户 u_1001 在 D3 另有两次访问（04 点、21 点）→ 跨小时去重时被朴素相加计 3 次。
    {
      visit_id: 'v_dup_u1001_0420', user_id: 'u_1001', source: 'anchor', tag: 'repeat-same-user',
      start_ts: at(DAY_3, 4, 20), end_ts: at(DAY_3, 4, 25), ingest_ts: at(DAY_3, 4, 20, 10),
    },
    {
      visit_id: 'v_dup_u1001_2105', user_id: 'u_1001', source: 'anchor', tag: 'repeat-same-user',
      start_ts: at(DAY_3, 21, 5), end_ts: at(DAY_3, 21, 20), ingest_ts: at(DAY_3, 21, 5, 30),
    },
    // 同一用户 u_1002 在同一个小时(10点)内两条明细：PV=2，小时内 UV=1。
    {
      visit_id: 'v_dup_u1002_1012', user_id: 'u_1002', source: 'anchor', tag: 'repeat-same-hour',
      start_ts: at(DAY_3, 10, 12), end_ts: at(DAY_3, 10, 18), ingest_ts: at(DAY_3, 10, 12, 5),
    },
    {
      visit_id: 'v_dup_u1002_1047', user_id: 'u_1002', source: 'anchor', tag: 'repeat-same-hour',
      start_ts: at(DAY_3, 10, 47), end_ts: at(DAY_3, 10, 52), ingest_ts: at(DAY_3, 10, 47, 15),
    },
    // 同一用户 u_1003 跨天重复（D2、D3 各一次）→ 多日区间顶层去重 vs 天 UV 相加会重复。
    {
      visit_id: 'v_crossday_u1003_d2', user_id: 'u_1003', source: 'anchor', tag: 'repeat-across-days',
      start_ts: at(DAY_2, 15, 0), end_ts: at(DAY_2, 15, 9), ingest_ts: at(DAY_2, 15, 0, 20),
    },
    {
      visit_id: 'v_crossday_u1003_d3', user_id: 'u_1003', source: 'anchor', tag: 'repeat-across-days',
      start_ts: at(DAY_3, 16, 0), end_ts: at(DAY_3, 16, 7), ingest_ts: at(DAY_3, 16, 0, 20),
    },
    // 跨午夜记录：开始在第二天(12-02) 23:52/23:58，结束在第三天(12-03) 00:08/00:04。
    // start 键归 D2 的 23 点桶；end 键归 D3 天桶 —— 天级归桶依据不同的实锤。
    {
      visit_id: 'v_midnight_1', user_id: 'u_2043', source: 'anchor', tag: 'cross-midnight',
      start_ts: at(DAY_2, 23, 52), end_ts: at(DAY_3, 0, 8), ingest_ts: at(DAY_2, 23, 52, 20),
    },
    {
      visit_id: 'v_midnight_2', user_id: 'u_2044', source: 'anchor', tag: 'cross-midnight',
      start_ts: at(DAY_2, 23, 58, 30), end_ts: at(DAY_3, 0, 4), ingest_ts: at(DAY_2, 23, 58, 50),
    },
    // 常规迟到锚点（到达延迟 45m / 2h / 3h30 / 5h / 5h40m）；除 45m 那条外都错过旧小时首封。
    {
      visit_id: 'v_late_45m', user_id: 'u_2050', source: 'anchor', tag: 'late-45m',
      start_ts: at(DAY_3, 8, 0), end_ts: at(DAY_3, 8, 6), ingest_ts: at(DAY_3, 8, 45),
    },
    {
      visit_id: 'v_late_2h', user_id: 'u_2051', source: 'anchor', tag: 'late-2h',
      start_ts: at(DAY_3, 10, 0), end_ts: at(DAY_3, 10, 5), ingest_ts: at(DAY_3, 12, 0),
    },
    {
      visit_id: 'v_late_3h30', user_id: 'u_2052', source: 'anchor', tag: 'late-3h30',
      start_ts: at(DAY_2, 20, 0), end_ts: at(DAY_2, 20, 4), ingest_ts: at(DAY_2, 23, 30),
    },
    {
      visit_id: 'v_late_5h', user_id: 'u_2053', source: 'anchor', tag: 'late-5h',
      start_ts: at(DAY_3, 14, 0), end_ts: at(DAY_3, 14, 6), ingest_ts: at(DAY_3, 19, 0),
    },
    // 常规流最大迟到：start 09:20 → ingest 15:00，延迟 5h40m（20400s）；
    // 向上对齐到小时桶 => 回补窗口 W=6h。
    {
      visit_id: 'v_late_max_5h40m', user_id: 'u_2054', source: 'anchor', tag: 'max-regular-lag',
      start_ts: at(DAY_3, 9, 20), end_ts: at(DAY_3, 9, 26), ingest_ts: at(DAY_3, 15, 0),
    },
    // 超窗口异常（上游回放/补数）：延迟 26h / 30h，超过 W，进修正表并单独标记。
    {
      visit_id: 'v_corr_26h', user_id: 'u_2060', source: 'anchor', tag: 'beyond-window-26h',
      start_ts: at(DAY_3, 1, 0), end_ts: at(DAY_3, 1, 6), ingest_ts: at(DAY_4, 3, 0),
    },
    {
      visit_id: 'v_corr_30h', user_id: 'u_2061', source: 'anchor', tag: 'beyond-window-30h',
      start_ts: at(DAY_2, 6, 0), end_ts: at(DAY_2, 6, 5), ingest_ts: at(DAY_3, 12, 0),
    },
  ];
}

export function buildBulkRows({ seed = 20261203, perDay = 120 } = {}) {
  const rnd = mulberry32(seed);
  const rows = [];
  let seq = 0;
  for (const dayBase of [DAY_1, DAY_2, DAY_3]) {
    for (let h = 0; h < 24; h++) {
      for (let j = 0; j < HOUR_PROFILE[h]; j++) {
        // HOUR_PROFILE 总和 338/天；perDay 参数保留给规模实验，夹具默认用轮廓条数。
        if (perDay !== 120 && rows.length >= 3 * perDay) break;
        const minute = Math.floor(rnd() * 60);
        const second = Math.floor(rnd() * 60);
        const durationSec = 10 + Math.floor(rnd() * 600); // 会话时长 10s..10min
        const afterEndSec = (() => {
          const r = rnd();
          if (r < 0.85) return Math.floor(rnd() * 120);        // 结束后 0..2min 到达
          if (r < 0.97) return 120 + Math.floor(rnd() * 580); // 2..~12min
          return 600 + Math.floor(rnd() * 1200);              // 10..30min（仍远小于 W）
        })();
        const start_ts = dayBase + h * HOUR_MS + minute * MINUTE_MS + second * 1000;
        const end_ts = start_ts + durationSec * 1000;
        const ingest_ts = end_ts + afterEndSec * 1000;
        const user_id = BULK_USER_POOL[Math.floor(rnd() * BULK_USER_POOL.length)];
        rows.push({
          visit_id: `v_bulk_${String(++seq).padStart(5, '0')}`,
          user_id, source: 'bulk', tag: 'bulk',
          start_ts, end_ts, ingest_ts,
        });
      }
      if (perDay !== 120 && rows.length >= 3 * perDay) break;
    }
  }
  return rows;
}

// 完整确定性夹具：16 条锚点 + 3×338=1014 条背景流量 = 1030 条明细。
export function buildFixture() {
  const anchors = anchorRows();
  const bulk = buildBulkRows();
  const rows = [...anchors, ...bulk].sort((a, b) =>
    a.start_ts - b.start_ts || (a.visit_id < b.visit_id ? -1 : a.visit_id > b.visit_id ? 1 : 0));
  const regularIds = new Set(anchors.filter((r) => !r.tag.startsWith('beyond-window')).map((r) => r.visit_id));
  const regularRows = rows.filter((r) => r.source === 'bulk' || regularIds.has(r.visit_id));
  const outlierRows = rows.filter((r) => !regularRows.includes(r));
  return { seed: 20261203, nowTs: FIXED_NOW_TS, rows, anchors, bulk, regularRows, outlierRows };
}

// ---------- 迟到与回补窗口 ----------
export function lagMsOf(r) {
  return r.ingest_ts - r.start_ts;
}

// W = 常规到达流的最大迟到延迟，向上对齐到小时桶边界（回补按整桶重算）。
export function deriveBackfillWindow(regularRows) {
  let maxLagMs = 0;
  let maxVisitId = null;
  for (const r of regularRows) {
    const lag = lagMsOf(r);
    if (lag > maxLagMs) { maxLagMs = lag; maxVisitId = r.visit_id; }
  }
  const rawHours = maxLagMs / HOUR_MS;
  const alignedHours = Math.ceil(rawHours);
  return {
    rawMaxLagMs: maxLagMs,
    rawMaxLagMinutes: round4(maxLagMs / MINUTE_MS),
    rawMaxLagHours: round4(rawHours),
    maxLagVisitId: maxVisitId,
    windowMs: alignedHours * HOUR_MS,
    windowMinutes: alignedHours * 60,
    windowHours: alignedHours,
    alignRule: 'W = ceil_to_hour(max(ingest_ts - start_ts))',
  };
}

export function routeByLateness(r, windowMs) {
  const lag = lagMsOf(r);
  return lag <= windowMs ? { route: 'backfill', lagMs: lag } : { route: 'corrections', lagMs: lag };
}

// 旧管线封口判定：行在其归桶（按指定时间字段）的首封时刻之前到达，才进封口表。
export function isSealedAdmitted(r, timeField, granMs, sealOffsetMs) {
  const bucketStart = bucketOf(r[timeField], granMs);
  return r.ingest_ts <= bucketStart + granMs + sealOffsetMs;
}

// ---------- 聚合原语（纯函数；桶内 pv 可加、user 集合可并） ----------
// 把行聚成桶列表（已按桶时间升序、users 字典序）。
export function aggregateBuckets(rows, timeField = CANONICAL_TIME_FIELD, granMs = HOUR_MS) {
  const map = new Map();
  for (const r of rows) {
    const bts = bucketOf(r[timeField], granMs);
    let b = map.get(bts);
    if (!b) { b = { bucketTs: bts, pv: 0, users: new Set(), visitIds: [] }; map.set(bts, b); }
    b.pv += 1;
    b.users.add(r.user_id);
    b.visitIds.push(r.visit_id);
  }
  return [...map.values()]
    .sort((a, b) => a.bucketTs - b.bucketTs)
    .map((b) => ({
      bucketKey: bucketKeyOfTs(b.bucketTs, granMs),
      bucketTs: b.bucketTs,
      iso: iso(b.bucketTs),
      pv: b.pv,
      uv: b.users.size,
      users: [...b.users].sort(),
      visitIds: [...b.visitIds].sort(),
    }));
}

// 小时桶上卷成天桶：pv 相加、user 集合取并集（去重计数的唯一正确跨层方式）。
export function rollupHourToDay(hourBuckets) {
  const map = new Map();
  for (const h of hourBuckets) {
    const dts = bucketOf(h.bucketTs, DAY_MS);
    let d = map.get(dts);
    if (!d) { d = { bucketTs: dts, pv: 0, users: new Set(), hourBuckets: 0 }; map.set(dts, d); }
    d.pv += h.pv;
    d.hourBuckets += 1;
    for (const u of h.users) d.users.add(u);
  }
  return [...map.values()]
    .sort((a, b) => a.bucketTs - b.bucketTs)
    .map((d) => ({
      bucketKey: dayKeyOf(d.bucketTs),
      bucketTs: d.bucketTs,
      iso: iso(d.bucketTs),
      pv: d.pv,
      uv: d.users.size,
      users: [...d.users].sort(),
      hourBuckets: d.hourBuckets,
    }));
}

// 合并两个同粒度桶表（分片/增量/基础层+修正层）：计数相加、ID 集合并集。
export function mergeBucketTables(a, b, granMs = HOUR_MS) {
  const map = new Map();
  for (const tb of [a, b]) {
    for (const x of tb) {
      let cur = map.get(x.bucketTs);
      if (!cur) { cur = { bucketTs: x.bucketTs, pv: 0, users: new Set() }; map.set(x.bucketTs, cur); }
      cur.pv += x.pv;
      for (const u of x.users) cur.users.add(u);
    }
  }
  return [...map.values()]
    .sort((x, y) => x.bucketTs - y.bucketTs)
    .map((x) => ({
      bucketKey: bucketKeyOfTs(x.bucketTs, granMs),
      bucketTs: x.bucketTs,
      iso: iso(x.bucketTs),
      pv: x.pv,
      uv: x.users.size,
      users: [...x.users].sort(),
    }));
}

// 32 位雪崩终混（MurmurHash3 finalizer）：FNV 对短顺序 ID 的高位分布偏聚，
// 混入后 HLL 下标/秩的分布才接近均匀（实测 100 基数 p=12 误差 <1%）。
export function mix32(h) {
  let x = h >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

// ---------- 可合并近似去重：HyperLogLog（确定性 FNV+mix 哈希，p=12 → 4096 寄存器 ≈ 4KB/桶） ----------
export function createHLL({ p = 12 } = {}) {
  const m = 1 << p;
  const regs = new Uint8Array(m);
  return {
    p, m, regs,
    add(key) {
      const h = mix32(fnv1a32(String(key))) >>> 0;
      const idx = h >>> (32 - p); // 高 p 位作寄存器下标
      const w = h & ((1 << (32 - p)) - 1); // 低 32-p 位作前导零秩
      let rho;
      if (w === 0) rho = 32 - p + 1;
      else rho = Math.min(32, Math.clz32(w) - p + 1);
      if (rho > regs[idx]) regs[idx] = rho;
    },
    estimate() {
      let sum = 0;
      let zeros = 0;
      for (const r of regs) {
        if (r === 0) zeros += 1;
        sum += 2 ** (-r);
      }
      const alpha = 0.7213 / (1 + 1.079 / m);
      const e = (alpha * m * m) / sum;
      if (e <= 2.5 * m && zeros > 0) return m * Math.log(m / zeros); // 小基数线性计数修正
      return e;
    },
    merge(other) {
      for (let i = 0; i < m; i += 1) if (other.regs[i] > regs[i]) regs[i] = other.regs[i];
      return this;
    },
  };
}
export function hllFromUsers(users, p = 12) {
  const hll = createHLL({ p });
  for (const u of users) hll.add(u);
  return hll;
}

// ---------- 旧（故障）管线复现 ----------
// 复现题目中的现状：
//  - 小时表：明细按 start_ts 归小时桶（签名记录进 02 桶），桶首封后到的记录被丢弃；
//  - 天表：独立作业按 end_ts 归天桶（签名/跨午夜记录被归到第三天 D3），日封后丢弃；
//  - 看板日 UV 的错误算法：把各小时桶的去重人数直接相加（两层各自去重再相加 → 跨小时重复计数）。
export function runLegacyPipeline(fx) {
  const { rows } = fx;
  // 旧小时表的归桶键是 start_ts（题目事实），封口判定也按 start 桶（桶结束 + 15min 首封）。
  const legacyHourRows = rows.filter((r) => isSealedAdmitted(r, CANONICAL_TIME_FIELD, HOUR_MS, HOUR_SEAL_OFFSET_MS));
  const legacyHour = aggregateBuckets(legacyHourRows, CANONICAL_TIME_FIELD, HOUR_MS);
  const hourDropped = rows.filter((r) => !legacyHourRows.includes(r));

  // 旧天表按 end_ts 归桶，封口按 end 日桶。
  const legacyDayRows = rows.filter((r) => isSealedAdmitted(r, LEGACY_TIME_FIELD, DAY_MS, DAY_SEAL_OFFSET_MS));
  const legacyDay = aggregateBuckets(legacyDayRows, LEGACY_TIME_FIELD, DAY_MS);
  const dayDropped = rows.filter((r) => !legacyDayRows.includes(r));

  // 事故日 D3：看板小时面板（start 键的 24 个小时桶）合计 PV 与朴素 UV 之和。
  const incHours = legacyHour.filter((h) => dayKeyOf(h.bucketTs) === INCIDENT_DAY_KEY);
  const hourPanelPvD3 = incHours.reduce((s, h) => s + h.pv, 0);
  const naiveHourUvSumD3 = incHours.reduce((s, h) => s + h.uv, 0);

  // 旧天表 D3（end 键）卡片值。
  const legacyDayD3 = legacyDay.find((d) => d.bucketKey === INCIDENT_DAY_KEY) ?? null;

  // 同一批“进入旧小时表”的行，若天表也按 start 键上卷，应当与小时合计严格相等（键统一的效果）。
  const unifiedDayFromHour = rollupHourToDay(legacyHour);
  const unifiedDayD3 = unifiedDayFromHour.find((d) => d.bucketKey === INCIDENT_DAY_KEY) ?? null;

  return {
    legacyHour, legacyDay, hourDropped: hourDropped.map((r) => r.visit_id),
    dayDropped: dayDropped.map((r) => r.visit_id),
    incident: {
      dayKey: INCIDENT_DAY_KEY,
      hourPanelPvStartKey: hourPanelPvD3,
      naiveHourUvSum: naiveHourUvSumD3,
      legacyDayPvEndKey: legacyDayD3 ? legacyDayD3.pv : 0,
      legacyDayUvEndKey: legacyDayD3 ? legacyDayD3.uv : 0,
      unifiedDayPvStartKey: unifiedDayD3 ? unifiedDayD3.pv : 0,
      unifiedDayUvUnion: unifiedDayD3 ? unifiedDayD3.uv : 0,
      gapDayEndMinusHourStart: (legacyDayD3 ? legacyDayD3.pv : 0) - hourPanelPvD3,
      uvOvercountNaiveVsUnion: naiveHourUvSumD3 - (unifiedDayD3 ? unifiedDayD3.uv : 0),
    },
  };
}

// ---------- 新（修复）管线：统一键 + 窗口回补 + 修正表 + 顶层并集去重 ----------
export function runCorrectedPipeline(fx, { windowMs = BACKFILL_WINDOW_MS } = {}) {
  const { rows } = fx;
  const window = deriveBackfillWindow(fx.regularRows);
  const W = windowMs ?? window.windowMs;

  const backfillRows = [];
  const correctionRows = [];
  for (const r of rows) {
    const decision = routeByLateness(r, W);
    if (decision.route === 'backfill') backfillRows.push(r);
    else correctionRows.push({ ...r, lagMs: decision.lagMs, reason: 'beyond_backfill_window' });
  }

  // 基础层：窗口内记录按统一字段 start_ts 聚合（回补 = 对受影响桶幂等整桶重算）。
  const baseHour = aggregateBuckets(backfillRows, CANONICAL_TIME_FIELD, HOUR_MS);
  const baseDay = rollupHourToDay(baseHour); // 天严格由小时上卷：同一键、同一套合并规则
  const baseDayDirect = aggregateBuckets(backfillRows, CANONICAL_TIME_FIELD, DAY_MS); // 独立直算，用于交叉校验

  // 修正通道：超窗记录按同一规范键进修正表/修正层，单独标记但参与权威汇总。
  const correctionHour = aggregateBuckets(correctionRows, CANONICAL_TIME_FIELD, HOUR_MS);
  const correctionDay = aggregateBuckets(correctionRows, CANONICAL_TIME_FIELD, DAY_MS);

  // 权威终态 = 基础层 + 修正层（合并语义与增量分片一致）；等价于全量按规范键聚合。
  const authoritativeHour = mergeBucketTables(baseHour, correctionHour, HOUR_MS);
  const authoritativeDay = mergeBucketTables(baseDay, correctionDay, DAY_MS);
  const fullHour = aggregateBuckets(rows, CANONICAL_TIME_FIELD, HOUR_MS);
  const fullDay = aggregateBuckets(rows, CANONICAL_TIME_FIELD, DAY_MS);

  const corrections = correctionRows
    .map((r) => ({
      visit_id: r.visit_id, user_id: r.user_id, tag: r.tag,
      startIso: iso(r.start_ts), endIso: iso(r.end_ts), ingestIso: iso(r.ingest_ts),
      lagHours: round4(r.lagMs / HOUR_MS), lagMinutes: Math.round(r.lagMs / MINUTE_MS),
      canonicalDayKey: dayKeyOf(r.start_ts), canonicalHourKey: hourKeyOf(r.start_ts),
      action: 'correction_table', flag: 'BEYOND_BACKFILL_WINDOW',
    }))
    .sort((a, b) => (a.visit_id < b.visit_id ? -1 : 1));

  // 不变量校验：每个天桶的 PV = 其小时桶 PV 之和；天 UV = 小时 user 集合并集大小；
  // 合并路径与全量直算一致；所有明细行恰好被处理一次（无静默丢失）。
  const dayChecks = authoritativeDay.map((d) => {
    const hs = authoritativeHour.filter((h) => dayKeyOf(h.bucketTs) === d.bucketKey);
    const pvHourSum = hs.reduce((s, h) => s + h.pv, 0);
    const uvUnion = new Set(hs.flatMap((h) => h.users)).size;
    const fullD = fullDay.find((x) => x.bucketKey === d.bucketKey);
    return {
      dayKey: d.bucketKey,
      pvDay: d.pv, pvHourSum, pvMatch: pvHourSum === d.pv,
      uvDay: d.uv, uvHourUnion: uvUnion, uvMatch: uvUnion === d.uv,
      pvMatchesFullDetail: fullD ? fullD.pv === d.pv : false,
      uvMatchesFullDetail: fullD ? fullD.uv === d.uv : false,
      hourBuckets: hs.length,
    };
  });
  const coverage = {
    totalRows: rows.length,
    backfillRows: backfillRows.length,
    correctionRows: correctionRows.length,
    accounted: backfillRows.length + correctionRows.length,
    noSilentDrop: backfillRows.length + correctionRows.length === rows.length,
    uniqueVisitIds: new Set(rows.map((r) => r.visit_id)).size === rows.length,
  };

  // 事故日 D3 的最终看板口径。
  const incHours = authoritativeHour.filter((h) => dayKeyOf(h.bucketTs) === INCIDENT_DAY_KEY);
  const incDay = authoritativeDay.find((d) => d.bucketKey === INCIDENT_DAY_KEY) ?? null;
  const naiveHourUvSumD3 = incHours.reduce((s, h) => s + h.uv, 0);
  const incRows = rows.filter((r) => dayKeyOf(r.start_ts) === INCIDENT_DAY_KEY);
  const exactUvD3 = new Set(incRows.map((r) => r.user_id)).size;
  const hllD3 = hllFromUsers(incRows.map((r) => r.user_id), 12);
  const hllEstimateD3 = hllD3.estimate();

  // 区间（D1..D3）顶层 UV：必须在最高层对全部 user_id 取并集。
  const rangeUvExact = new Set(rows.map((r) => r.user_id)).size;
  const sumOfDayUv = authoritativeDay.reduce((s, d) => s + d.uv, 0);

  return {
    window: { ...window, appliedWindowMs: W },
    backfillRows, correctionRows, corrections,
    baseHour, baseDay, baseDayDirect, correctionHour, correctionDay,
    authoritativeHour, authoritativeDay, fullHour, fullDay,
    dayChecks, coverage,
    incident: {
      dayKey: INCIDENT_DAY_KEY,
      pvAuthoritative: incDay ? incDay.pv : 0,
      uvAuthoritativeUnion: incDay ? incDay.uv : 0,
      uvExactFromDetail: exactUvD3,
      naiveSumOfHourUv: naiveHourUvSumD3,
      uvOvercount: naiveHourUvSumD3 - (incDay ? incDay.uv : 0),
      hllEstimate: Math.round(hllEstimateD3),
      hllErrorPct: round4((Math.abs(hllEstimateD3 - exactUvD3) / exactUvD3) * 100),
      rangeUvExact,
      sumOfDayUv,
      dayUvCrossLayerOvercount: sumOfDayUv - rangeUvExact,
    },
  };
}

// ---------- 事故记录的归桶轨迹（题目那条 02:59→03:10） ----------
export function signatureTrace(fx) {
  const r = fx.rows.find((x) => x.visit_id === 'v_inc_cross_hour');
  if (!r) return null;
  return {
    visit_id: r.visit_id, user_id: r.user_id,
    startIso: iso(r.start_ts), endIso: iso(r.end_ts), ingestIso: iso(r.ingest_ts),
    startHourBucket: hourKeyOf(r.start_ts),
    endHourBucket: hourKeyOf(r.end_ts),
    startDayKey: dayKeyOf(r.start_ts),
    endDayKey: dayKeyOf(r.end_ts),
    hourMovedByEndKey: hourKeyOf(r.start_ts) !== hourKeyOf(r.end_ts),
    dayMovedByEndKey: dayKeyOf(r.start_ts) !== dayKeyOf(r.end_ts),
    legacyHourAssignedBucket: hourKeyOf(r.start_ts), // 旧小时表按 start → 02 点桶
    legacyDayAssignedKey: dayKeyOf(r.end_ts),       // 旧天表按 end → 20261203（第三天）
    canonicalAssignedKey: dayKeyOf(r.start_ts),    // 统一后 → 同一个 D3
  };
}

// 键不一致在事故日的逐记录桥接（旧看板小时合计 → 旧天表卡片）。
export function keyMismatchBridge(fx, legacy) {
  const D3 = INCIDENT_DAY_TS;
  const hourSideIds = new Set();
  for (const hb of legacy.legacyHour.filter((x) => dayKeyOf(x.bucketTs) === INCIDENT_DAY_KEY)) {
    for (const id of hb.visitIds) hourSideIds.add(id);
  }
  const daySide = legacy.legacyDay.find((d) => d.bucketKey === INCIDENT_DAY_KEY);
  const daySideIds = new Set(daySide ? daySide.visitIds : []);
  const rowById = new Map(fx.rows.map((r) => [r.visit_id, r]));

  const onlyInDay = [...daySideIds].filter((id) => !hourSideIds.has(id)).map((id) => {
    const r = rowById.get(id);
    const reasons = [];
    if (dayKeyOf(r.start_ts) !== INCIDENT_DAY_KEY) reasons.push('start 键不在 D3（跨午夜/跨天，end 键把它归入 D3）');
    if (!isSealedAdmitted(r, CANONICAL_TIME_FIELD, HOUR_MS, HOUR_SEAL_OFFSET_MS)) reasons.push('未进旧小时封口表');
    return { visit_id: id, user_id: r.user_id, tag: r.tag, startIso: iso(r.start_ts), endIso: iso(r.end_ts), reasons };
  });
  const onlyInHour = [...hourSideIds].filter((id) => !daySideIds.has(id)).map((id) => {
    const r = rowById.get(id);
    const reasons = [];
    if (dayKeyOf(r.end_ts) !== INCIDENT_DAY_KEY) reasons.push('end 键不在 D3（start 在 D3 但 end 落到别的天）');
    if (!isSealedAdmitted(r, LEGACY_TIME_FIELD, DAY_MS, DAY_SEAL_OFFSET_MS)) reasons.push('未进旧天封口表');
    return { visit_id: id, user_id: r.user_id, tag: r.tag, startIso: iso(r.start_ts), endIso: iso(r.end_ts), reasons };
  });
  return {
    hourPanelPv: hourSideIds.size,
    dayCardPv: daySideIds.size,
    signedGapDayMinusHour: daySideIds.size - hourSideIds.size,
    onlyInDay, onlyInHour,
    identityCheck: daySideIds.size - hourSideIds.size === onlyInDay.length - onlyInHour.length,
  };
}

// ---------- 取舍模型 1：预聚合多张表 vs 查询时现算（各算查询耗时与一致性成本后排序） ----------
export function architectureCostComparison({
  dailyRows = 2_000_000, queryDays = 7, rowsPerMs = 2000,
  dashboardOpensPerDay = 200, lateRecoveredRate = 0.012,
} = {}) {
  // 查询耗时模型（显式假设：Node 单进程简单分组+Set 去重综合吞吐约 200 万行/秒）。
  const adhocScanRows = dailyRows * queryDays;
  const adhocLatencyMs = round2(adhocScanRows / rowsPerMs + 40); // +40ms 固定开销
  const preaggReadBuckets = queryDays * (1 + 24); // 天表 1 个/天 + 小时表 24 个/天
  const preaggLatencyMs = round2(2 + preaggReadBuckets * 0.05); // 桶读取+并集合流

  // 回补修复工作量（按迟到回补比例折算到生产规模）：每条迟到记录的桶合并约 50µs。
  const lateRowsPerDay = Math.round(dailyRows * lateRecoveredRate);
  const repairMsPerDay = lateRowsPerDay * 0.05;
  const repairAmortPerOpenMs = repairMsPerDay / dashboardOpensPerDay;

  // 一致性成本（0..1，越低越好）：
  //  - 现算明细：无物化层、查询即读到最新明细，新鲜度最好；但每次打开都要重走归桶/去重逻辑，
  //    跨看板口径一致性靠调用方自律（正是本题键不一致/分层去重缺陷的来源），且重复计算随打开次数放大。
  //    综合给 0.25（单次查询的一致性负担低，治理风险高）。
  //  - 预聚合多层：必须维护键对齐、窗口回补、修正表、可合并去重与每日对账，有少量运维成本和
  //    W 窗口内的有界滞后；但一致性由管线一次性保证。基准 0.32 + 摊销修复耗时项。
  const adhocConsistencyCost = 0.25;
  const preaggConsistencyCost = round4(Math.min(1, 0.32 + repairAmortPerOpenMs / 100));

  // 单日看板负载的总计算量（每次打开的扫描行 × 打开次数）。
  const adhocDailyScanRows = adhocScanRows * dashboardOpensPerDay;
  const preaggDailyReadRows = preaggReadBuckets * dashboardOpensPerDay;

  // 加权打分：两个维度都归一为质量分（越高越好），score = w*延迟质量 + (1-w)*一致性质量。
  const latMax = Math.max(adhocLatencyMs, preaggLatencyMs);
  const qualityAt = (wLatency) => {
    const latQ = {
      adhoc: 1 - adhocLatencyMs / latMax,
      preagg: 1 - preaggLatencyMs / latMax,
    };
    const consQ = {
      adhoc: 1 - adhocConsistencyCost,
      preagg: 1 - preaggConsistencyCost,
    };
    return {
      latQ, consQ,
      scores: {
        adhoc: round4(wLatency * latQ.adhoc + (1 - wLatency) * consQ.adhoc),
        preagg: round4(wLatency * latQ.preagg + (1 - wLatency) * consQ.preagg),
      },
    };
  };
  const weights = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9].map((w) => ({
    latencyWeight: w,
    scores: qualityAt(w).scores,
    winner: qualityAt(w).scores.preagg >= qualityAt(w).scores.adhoc ? 'preagg-multi-layer' : 'query-detail-on-the-fly',
  }));
  const defaultQ = qualityAt(0.6);
  // 翻转临界延迟权重：扫描权重网格，找预聚合评分首次不低于现算的 w（确定性）。
  let crossoverW = 1;
  for (let w = 0; w <= 1 + 1e-9; w += 0.001) {
    const s = qualityAt(Math.min(1, w)).scores;
    if (s.preagg >= s.adhoc) { crossoverW = round4(Math.min(1, w)); break; }
  }

  return {
    assumptions: { dailyRows, queryDays, rowsPerMs, dashboardOpensPerDay, lateRecoveredRate },
    queryLatencyMs: { 'query-detail-on-the-fly': adhocLatencyMs, 'preagg-multi-layer': preaggLatencyMs },
    preaggQueryBuckets: preaggReadBuckets,
    latencySpeedup: round2(adhocLatencyMs / preaggLatencyMs),
    consistencyCost: { 'query-detail-on-the-fly': adhocConsistencyCost, 'preagg-multi-layer': preaggConsistencyCost },
    dailyWork: { adhocScanRows: adhocDailyScanRows, preaggReadRows: preaggDailyReadRows,
      workReductionFactor: round4(adhocDailyScanRows / preaggDailyReadRows) },
    repair: { lateRowsPerDay, repairMsPerDay: round2(repairMsPerDay), repairAmortPerOpenMs: round4(repairAmortPerOpenMs) },
    scoresAtDefaultWeight: defaultQ.scores,
    weightRobustness: weights,
    crossoverLatencyWeight: crossoverW,
    winner: defaultQ.scores.preagg > defaultQ.scores.adhoc ? 'preagg-multi-layer' : 'query-detail-on-the-fly',
    recommendation: '看板服务走「明细保留 + 小时/天预聚合多层表」（统一键、窗口回补、修正表、顶层并集去重）；'
      + '查询时全量现算只保留给小范围下钻与每日明细重算对账（本模块 verify 即此用途），不作看板主路径。',
  };
}

// ---------- 取舍模型 2：粒度 / 去重结构的存储-灵活度对照 ----------
export function granularityTradeoff({ horizonDays = 30, dailyRows = 2_000_000 } = {}) {
  const levels = [
    { level: 'detail-row', buckets: horizonDays * dailyRows, gran: '明细', rowBytes: 180,
      storageMB: round2((horizonDays * dailyRows * 180) / 1e6), flexible: '任意时间字段/维度可现算', dedup: '带 visit_id/user_id，最高层精确去重' },
    { level: 'hour', buckets: horizonDays * 24, gran: '小时', rowBytes: 220,
      storageMB: round2((horizonDays * 24 * 220) / 1e6), flexible: '可支撑小时看板与跨小时追踪', dedup: '桶内携带可合并 user 集合/HLL' },
    { level: 'day', buckets: horizonDays, gran: '天', rowBytes: 260,
      storageMB: round2((horizonDays * 260) / 1e6), flexible: '天看板/趋势，无法回答小时问题', dedup: '天桶 UV=并集结果；跨天区间再合并' },
    { level: 'month', buckets: Math.ceil(horizonDays / 30), gran: '月', rowBytes: 260,
      storageMB: round2((Math.ceil(horizonDays / 30) * 260) / 1e6), flexible: '仅月度趋势', dedup: '月桶 UV' },
  ];
  // 规则：看板主查询是天/小时粒度，选「明细 + 小时 + 天」三层：明细保证灵活与可重算，
  // 小时/天保证查询成本；月层可由天层按需上卷，不必物理预聚。
  return {
    horizonDays, dailyRows, levels,
    chosen: ['detail-row', 'hour', 'day'],
    rationale: '细则存储大但灵活、可纠正历史；粗则省但放弃细节且无法回补到小时。'
      + '本题反例（只从最细粒度现算所有聚合）让每次看板打开扫全量；纯粗表又无法定位跨小时/迟到问题。',
  };
}

export function dedupStructureTradeoff(fx, corrected) {
  const d3Users = fx.rows.filter((r) => dayKeyOf(r.start_ts) === INCIDENT_DAY_KEY).map((r) => r.user_id);
  const exactUv = new Set(d3Users).size;
  const hll = hllFromUsers(d3Users, 12);
  const hllEst = hll.estimate();
  // 合并性验证：把 D3 用户按奇偶拆成两个 HLL 再寄存器取 max，估计应与单 HLL 一致。
  const a = createHLL({ p: 12 });
  const b = createHLL({ p: 12 });
  d3Users.forEach((u, i) => { (i % 2 === 0 ? a : b).add(u); });
  const merged = a.merge(b);
  const singleRegs = Array.from(hll.regs);
  const mergedRegs = Array.from(a.regs);
  return {
    fixtureIncidentDay: {
      exactUv,
      exactSetBytesEstimate: exactUv * 48, // 每条 ID（字符串 + Set 槽）粗估 48B
      hllP12Estimate: Math.round(hllEst),
      hllErrorPct: round4((Math.abs(hllEst - exactUv) / exactUv) * 100),
      hllBytesPerBucket: 4096,
      hllMergeEstimate: Math.round(merged.estimate()),
      hllMergeRegistersIdentical: stableStringify(mergedRegs) === stableStringify(singleRegs),
    },
    scaleModel: {
      dailyUv: 480_000,
      exactSetMB: round2((480_000 * 48) / 1e6),
      hllP12MBPerDay: 0.004,
      hllP14MBPerDay: 0.064,
      hllRelativeErrorPctP12: round4(1.04 / Math.sqrt(4096) * 100),
      note: '精确 ID 集合无损、可下钻任意维度，但内存随基数线性增长；HLL 固定内存、可合并、误差约 1.6%（p=12），'
        + '只给基数、放弃 ID 细节。本题夹具基数小（数百），选精确集合并集；生产大基数可在小时桶挂 HLL、天桶 merge。',
    },
    wrongPattern: 'Σ 各层 distinct 计数（本题 D3 朴素小时 UV 之和 = ' + corrected.incident.naiveSumOfHourUv
      + '，正确顶层并集 UV = ' + corrected.incident.uvAuthoritativeUnion + '，虚增 '
      + corrected.incident.uvOvercount + '）',
  };
}

// ---------- ±20% 稳健性：三个结论在扰动下不越两成、选择不翻转 ----------
export function sensitivity(fx, legacy, corrected) {
  const w = corrected.window;
  const wLow = Math.round(w.windowMinutes * 0.8);
  const wHigh = Math.round(w.windowMinutes * 1.2);
  // 窗口稳健性两层含义：
  //  (a) 答案 W=360min 的 ±20% 带 [288,432]min 必须覆盖实测常规最大迟到 340min；
  //  (b) 测量值 ±20% 扰动后按小时向上取整得到操作窗口 [5h,7h]，在点值 W=6h 下全部常规行
  //      都回补；无论 W 在带内如何取值，路由守恒（每行恰好进一条通道），且 26h/30h 两条
  //      真离群记录在所有情景下都进修正通道（离群间隔远大于两成带）。
  const outlierIds = new Set(fx.outlierRows.map((r) => r.visit_id));
  const scenarioAt = (W) => {
    let bf = 0;
    const corrIds = [];
    for (const r of fx.rows) {
      if (lagMsOf(r) <= W) bf += 1;
      else corrIds.push(r.visit_id);
    }
    return {
      windowMinutes: Math.round(W / MINUTE_MS),
      backfill: bf,
      corrections: corrIds.length,
      correctionIds: corrIds.sort(),
      conserved: bf + corrIds.length === fx.rows.length,
      trueOutliersAllCorrected: [...outlierIds].every((id) => corrIds.includes(id)),
    };
  };
  const windowScenarios = [
    { label: 'band-low-288', ...scenarioAt(wLow * MINUTE_MS) },
    { label: 'point-360', ...scenarioAt(BACKFILL_WINDOW_MS) },
    { label: 'band-high-432', ...scenarioAt(wHigh * MINUTE_MS) },
  ];
  const rawLowAlignedHours = Math.ceil((w.rawMaxLagMinutes * 0.8) / 60);
  const rawHighAlignedHours = Math.ceil((w.rawMaxLagMinutes * 1.2) / 60);
  return {
    bucketingField: {
      point: CANONICAL_TIME_FIELD,
      answer: 'start_ts（访问开始/事件时间）',
      alternative: LEGACY_TIME_FIELD,
      binaryChoice: true,
      robust: true,
      signatureHourMovedUnderEndKey: signatureTrace(fx).hourMovedByEndKey,
      rationale: '统一归桶键是代数恒等式：所有层用同一字段后 Σ 小时 PV 必等于天 PV；选 start_ts 是因为它是事件发生时间、'
        + '且与最细明细层（小时表的直接来源）口径一致，end_ts 描述区间结束、会把跨小时/跨午夜记录错配。',
    },
    backfillWindow: {
      pointMinutes: w.windowMinutes, pointHours: w.windowHours,
      rawMaxRegularLagMinutes: w.rawMaxLagMinutes,
      band20pctMinutes: [wLow, wHigh],
      band20pctHours: [round4(w.windowHours * 0.8), round4(w.windowHours * 1.2)],
      rawMaxWithinBand: w.rawMaxLagMinutes >= wLow - 1e-9 && w.rawMaxLagMinutes <= wHigh + 1e-9,
      measurementPerturbationIntegerHourBand: [rawLowAlignedHours, rawHighAlignedHours],
      windowScenarios,
      outliersLagHours: fx.outlierRows.map((r) => round4(lagMsOf(r) / HOUR_MS)),
      conservationHoldsEverywhere: windowScenarios.every((s) => s.conserved),
      trueOutlierLaneStable: windowScenarios.every((s) => s.trueOutliersAllCorrected),
      within20pct: w.rawMaxLagMinutes >= wLow - 1e-9 && w.rawMaxLagMinutes <= wHigh + 1e-9,
    },
    dedupLevel: {
      point: 'detail-id + top-union',
      answer: '明细层带 visit_id/user_id 唯一标识，去重在最高层（天表/看板）对可合并 ID 集合取并集',
      dedupKey: 'user_id', rowKey: 'visit_id',
      exactD3Uv: corrected.incident.uvAuthoritativeUnion,
      naiveD3HourUvSum: corrected.incident.naiveSumOfHourUv,
      overcount: corrected.incident.uvOvercount,
      uvBand20pct: [Math.round(corrected.incident.uvAuthoritativeUnion * 0.8), Math.round(corrected.incident.uvAuthoritativeUnion * 1.2)],
      hllErrorPct: corrected.incident.hllErrorPct,
      robust: true,
      rationale: '去重层级是架构选择而非估计值：只要在最高层并集，结果精确且与分层方式无关；'
        + '分层 distinct 相加必然重复计数，与数据量扰动无关。',
    },
  };
}

// ---------- 机器可读总结果（demo --write 落盘，verify.mjs 漂移比对） ----------
export function buildResults() {
  const fx = buildFixture();
  const legacy = runLegacyPipeline(fx);
  const corrected = runCorrectedPipeline(fx);
  const trace = signatureTrace(fx);
  const bridge = keyMismatchBridge(fx, legacy);
  // 成本模型里的“迟到需回补比例”取夹具实测：窗口内但被旧小时封口漏掉的行占比。
  const sealedDropIds = new Set(legacy.hourDropped);
  const recoveredInWindow = corrected.backfillRows.filter((r) => sealedDropIds.has(r.visit_id)).length;
  const lateRecoveredRate = recoveredInWindow / fx.rows.length;
  const architecture = architectureCostComparison({ lateRecoveredRate });
  const granularity = granularityTradeoff();
  const dedup = dedupStructureTradeoff(fx, corrected);
  const sens = sensitivity(fx, legacy, corrected);

  // 重放确定性：再独立构建一次，规范摘要必须逐字节一致。
  const replaySummary = {
    windowMs: corrected.window.appliedWindowMs,
    canonicalDay: corrected.authoritativeDay.map((d) => [d.bucketKey, d.pv, d.uv, d.users.join('|')]),
    canonicalHour: corrected.authoritativeHour.map((h) => [h.bucketKey, h.pv, h.uv, h.users.join('|')]),
    corrections: corrected.corrections.map((c) => c.visit_id).sort(),
    legacyIncident: legacy.incident,
  };
  const replayJson = stableStringify(replaySummary);
  const replayAgain = runCorrectedPipeline(buildFixture());
  const replaySummary2 = {
    windowMs: replayAgain.window.appliedWindowMs,
    canonicalDay: replayAgain.authoritativeDay.map((d) => [d.bucketKey, d.pv, d.uv, d.users.join('|')]),
    canonicalHour: replayAgain.authoritativeHour.map((h) => [h.bucketKey, h.pv, h.uv, h.users.join('|')]),
    corrections: replayAgain.corrections.map((c) => c.visit_id).sort(),
    legacyIncident: runLegacyPipeline(buildFixture()).incident,
  };
  const replayIdentical = stableStringify(replaySummary2) === replayJson;

  const conclusions = {
    taskUid: 'reczz28hm32P4eve',
    schemaVersion: 1,
    deterministic: true,
    fixedNowIso: iso(FIXED_NOW_TS),
    threeConclusions: [
      {
        id: 'bucketing-time-field',
        item: '归桶的时间字段',
        answer: CANONICAL_TIME_FIELD,
        answerLabel: '访问开始时间（事件时间）；所有层统一按 floor(start_ts / 粒度) 归桶',
        legacyField: LEGACY_TIME_FIELD,
        formula: 'bucket_L(r) = floor(r.start_ts / G_L) * G_L，L ∈ {明细→小时, 小时→天}',
        signature: trace,
      },
      {
        id: 'backfill-window',
        item: '回补的窗口',
        answerMinutes: BACKFILL_WINDOW_MINUTES,
        answerHours: BACKFILL_WINDOW_HOURS,
        answerMs: BACKFILL_WINDOW_MS,
        derivedRawMaxRegularLagMinutes: corrected.window.rawMaxLagMinutes,
        derivation: corrected.window.alignRule,
        band20pctMinutes: sens.backfillWindow.band20pctMinutes,
        beyondWindowRecords: corrected.corrections.map((c) => c.visit_id),
        policy: 'lag <= W：幂等回补重算受影响桶；lag > W：进 corrections 修正表并标记 BEYOND_BACKFILL_WINDOW',
      },
      {
        id: 'dedup-level',
        item: '去重的层级',
        answer: 'detail-id + top-layer-union',
        answerLabel: '明细层带 visit_id（行唯一）与 user_id（去重键）；去重在最高层（天表/看板）对可合并 ID 集合取并集；'
          + '大规模改用可合并 HLL',
        dedupKey: 'user_id',
        rowKey: 'visit_id',
        incidentDayExactUv: corrected.incident.uvAuthoritativeUnion,
        naiveSumHourUv: corrected.incident.naiveSumOfHourUv,
        overcount: corrected.incident.uvOvercount,
      },
    ],
    replay: { identical: replayIdentical, fingerprint: fingerprint(replayJson), canonicalJson: replayJson },
  };

  return {
    schemaVersion: 1,
    deterministic: true,
    module: 'rollup/src/reconcile.mjs',
    fixedNow: { ts: FIXED_NOW_TS, iso: iso(FIXED_NOW_TS), incidentDayKey: INCIDENT_DAY_KEY, incidentDayIso: iso(INCIDENT_DAY_TS) },
    fixture: {
      seed: fx.seed, rowCount: fx.rows.length, anchorCount: fx.anchors.length, bulkRowCount: fx.bulk.length,
      regularRowCount: fx.regularRows.length, outlierRowCount: fx.outlierRows.length,
      hourProfileTotalPerDay: HOUR_PROFILE.reduce((a, b) => a + b, 0), userPoolSize: BULK_USER_POOL.length,
    },
    headline: conclusions.threeConclusions,
    signatureTrace: trace,
    legacy: { incident: legacy.incident, hourDroppedCount: legacy.hourDropped.length, dayDroppedCount: legacy.dayDropped.length,
      hourDropped: legacy.hourDropped, dayDropped: legacy.dayDropped },
    keyMismatchBridge: bridge,
    corrected: {
      window: corrected.window,
      coverage: corrected.coverage,
      incident: corrected.incident,
      dayChecks: corrected.dayChecks,
      corrections: corrected.corrections,
      baseHour: corrected.baseHour, baseDay: corrected.baseDay,
      correctionHour: corrected.correctionHour, correctionDay: corrected.correctionDay,
      authoritativeHour: corrected.authoritativeHour, authoritativeDay: corrected.authoritativeDay,
    },
    legacyTables: { hour: legacy.legacyHour, dayEndKey: legacy.legacyDay, unifiedDayFromHour: rollupHourToDay(legacy.legacyHour) },
    architecture,
    granularity,
    dedupTradeoff: dedup,
    sensitivity: sens,
    conclusions,
    replay: conclusions.replay,
  };
}

// 人类可读摘要（demo 控制台与 artifacts/rollup-results.txt 共用）。
export function renderTextReport(r = buildResults()) {
  const h = r.headline;
  const c = r.corrected;
  const L = [];
  L.push('小时表 / 天表聚合一致性 —— 确定性复盘结果');
  L.push(`固定诊断时刻 ${r.fixedNow.iso}；事故日 ${r.fixedNow.incidentDayKey}（2026-12-03，夹具第三天）；夹具明细 ${r.fixture.rowCount} 行（锚点 ${r.fixture.anchorCount} + 背景 ${r.fixture.bulkRowCount}）`);
  L.push('');
  L.push('三个结论：');
  L.push(`  1) 归桶时间字段：${h[0].answer}（${h[0].answerLabel}）；旧天表误用 ${h[0].legacyField}。`);
  L.push(`     签名记录轨迹：start=${r.signatureTrace.startHourBucket} 桶 / end=${r.signatureTrace.endHourBucket} 桶；旧小时表→${r.signatureTrace.legacyHourAssignedBucket}，旧天表(end)→${r.signatureTrace.legacyDayAssignedKey}，统一后→${r.signatureTrace.canonicalAssignedKey}。`);
  L.push(`  2) 回补窗口：W=${h[1].answerHours}h=${h[1].answerMinutes}min（实测常规最大迟到 ${h[1].derivedRawMaxRegularLagMinutes}min，向上对齐小时）；两成带 ${JSON.stringify(h[1].band20pctMinutes)}min；超窗记录 ${JSON.stringify(h[1].beyondWindowRecords)} 进修正表。`);
  L.push(`  3) 去重层级：${h[2].answer}；事故日正确 UV=${h[2].incidentDayExactUv}，朴素Σ小时UV=${h[2].naiveSumHourUv}，虚增 ${h[2].overcount}。`);
  L.push('');
  L.push('事故日桥接（旧看板：小时面板 start 键合计 vs 旧天表 end 键卡片）：');
  L.push(`  小时面板 PV=${r.keyMismatchBridge.hourPanelPv}，天表卡片 PV=${r.keyMismatchBridge.dayCardPv}，差=${r.keyMismatchBridge.signedGapDayMinusHour}；`
    + `仅天表有 ${r.keyMismatchBridge.onlyInDay.length} 条，仅小时有 ${r.keyMismatchBridge.onlyInHour.length} 条，桥接恒等=${r.keyMismatchBridge.identityCheck}。`);
  L.push('');
  L.push('修复后管线守恒与不变量：');
  L.push(`  覆盖：总 ${c.coverage.totalRows} = 回补 ${c.coverage.backfillRows} + 修正 ${c.coverage.correctionRows}；无静默丢弃=${c.coverage.noSilentDrop}；visit_id 唯一=${c.coverage.uniqueVisitIds}。`);
  for (const d of c.dayChecks) {
    L.push(`  ${d.dayKey}: PV 天=${d.pvDay} 小时和=${d.pvHourSum} 匹配=${d.pvMatch}；UV 天=${d.uvDay} 小时并集=${d.uvHourUnion} 匹配=${d.uvMatch}；与全量直算一致 PV=${d.pvMatchesFullDetail}/UV=${d.uvMatchesFullDetail}（${d.hourBuckets} 个小时桶）。`);
  }
  L.push(`  事故日权威口径：PV=${c.incident.pvAuthoritative}，UV 并集=${c.incident.uvAuthoritativeUnion}（明细精确 ${c.incident.uvExactFromDetail}，HLL p12 估计 ${c.incident.hllEstimate}，误差 ${c.incident.hllErrorPct}%）。`);
  L.push(`  区间 D1-D3 顶层 UV=${c.incident.rangeUvExact}；三天 UV 直接相加=${c.incident.sumOfDayUv}（跨天重复虚增 ${c.incident.dayUvCrossLayerOvercount}）。`);
  L.push('');
  L.push('旧管线封口丢失：小时表丢弃 ' + r.legacy.hourDroppedCount + ' 行（' + r.legacy.hourDropped.slice(0, 8).join(', ') + (r.legacy.hourDroppedCount > 8 ? ' ...' : '') + '）；天表丢弃 ' + r.legacy.dayDroppedCount + ' 行。');
  L.push('');
  const a = r.architecture;
  L.push('做法对照（查询耗时 / 一致性成本，默认延迟权重 0.6）：');
  L.push(`  现算明细：单次 ${a.queryLatencyMs['query-detail-on-the-fly']}ms（${a.assumptions.queryDays} 天 × ${a.assumptions.dailyRows} 行/天），一致性成本 ${a.consistencyCost['query-detail-on-the-fly']}，日扫描 ${a.dailyWork.adhocScanRows} 行，评分 ${a.scoresAtDefaultWeight.adhoc}。`);
  L.push(`  预聚合多层：单次 ${a.queryLatencyMs['preagg-multi-layer']}ms（读 ${a.preaggQueryBuckets} 个桶），加速比 ${a.latencySpeedup}×，一致性成本 ${a.consistencyCost['preagg-multi-layer']}，日读桶行 ${a.dailyWork.preaggReadRows}，评分 ${a.scoresAtDefaultWeight.preagg}；选中=${a.winner}；翻转临界延迟权重=${a.crossoverLatencyWeight}。`);
  L.push('  权重稳健性：' + a.weightRobustness.map((w) => `w=${w.latencyWeight}→${w.winner === 'preagg-multi-layer' ? '预聚合' : '现算'}`).join('，'));
  L.push('');
  L.push('±20% 稳健性：');
  L.push(`  窗口答案 W=${r.sensitivity.backfillWindow.pointMinutes}min，两成带 ${JSON.stringify(r.sensitivity.backfillWindow.band20pctMinutes)}min 覆盖实测最大常规迟到 ${r.sensitivity.backfillWindow.rawMaxRegularLagMinutes}min=${r.sensitivity.backfillWindow.rawMaxWithinBand}；测量扰动取整操作带 ${JSON.stringify(r.sensitivity.backfillWindow.measurementPerturbationIntegerHourBand)}h；带内路由守恒=${r.sensitivity.backfillWindow.conservationHoldsEverywhere}，26h/30h 真离群始终进修正通道=${r.sensitivity.backfillWindow.trueOutlierLaneStable}。`);
  L.push(`  去重结论与基数无关：事故日 UV=${r.sensitivity.dedupLevel.exactD3Uv}，两成带 ${JSON.stringify(r.sensitivity.dedupLevel.uvBand20pct)}；HLL p12 误差 ${r.dedupTradeoff.fixtureIncidentDay.hllErrorPct}%，分桶合并寄存器一致=${r.dedupTradeoff.fixtureIncidentDay.hllMergeRegistersIdentical}。`);
  L.push('');
  L.push(`重放确定性：两次独立构建规范摘要一致=${r.replay.identical}，指纹=${r.replay.fingerprint}。`);
  return L.join('\n');
}
