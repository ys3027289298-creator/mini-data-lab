// 排序模型新用户曝光事故的端到端复现脚本。
// 跑法：node scripts/incident_demo.mjs   （在仓库根目录或任意目录均可，路径按脚本位置解析）
//
// 三件事按题面顺序复现：
//   1. 归一化两种分母各算一次：全量样本最大值（极值口径） vs 全量样本 99 分位（分位口径），
//      并复现旧的「按每个用户历史最大值」在新用户身上分母为 0 的事故；
//   2. 宽表改增量写：注册后立刻落一行，并发写按用户维度行锁串行；
//   3. 宽表元数据版本号重建加一，缓存版本对不上就穿透数据库并回填。
// 所有关键不变量都在脚本里断言，任何一条不成立就以非零退出码失败。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareNormalization,
  ratioScale,
  normalizeByUserHistory,
} from '../normalize/src/normalize.mjs';
import { createIncrementalWideTable } from '../lock/src/lock.mjs';
import { createTableVersion } from '../consist/src/consist.mjs';
import { createVersionedCache } from '../cache/src/cache.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const artifactPath = path.join(here, '..', 'artifacts', 'incident-demo-result.json');

const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: Boolean(cond), detail: String(detail) });
  if (!cond) {
    console.error(`[断言失败] ${name} ${detail}`);
    process.exitCode = 1;
    throw new Error(`check failed: ${name}`);
  }
  console.log(`  ✓ ${name}${detail ? ` —— ${detail}` : ''}`);
}

function fmt(x, digits = 4) {
  if (x === null || x === undefined) return 'null';
  if (Number.isInteger(x)) return String(x);
  return x.toFixed(digits);
}

console.log('='.repeat(72));
console.log('事故复现：新用户曝光掉四成 —— 三个特征/链路问题，模型一行未改');
console.log('='.repeat(72));

// ---------------------------------------------------------------------------
// 1. 归一化：两种做法各算一次
// ---------------------------------------------------------------------------
console.log('\n[1/4] 归一化分母对照（同一份全量样本，两种口径各算一次）');

// 全量样本：1900 个主体用户的特征值在 1..200 上均匀铺开，
// 100 个正常尾部用户 201..300，10 个极端离群值（鲸鱼用户），
// 另有 24 个新用户特征全空（null，没有历史）。
const bulk = Array.from({ length: 1900 }, (_, i) => (i % 200) + 1);
const tail = Array.from({ length: 100 }, (_, i) => 201 + i);
const outliers = [1200, 2500, 5000, 8000, 12000, 25000, 50000, 75000, 90000, 100000];
const emptyNewUsers = Array.from({ length: 24 }, () => null);
const fullSample = [...bulk, ...tail, ...outliers, ...emptyNewUsers];
const validCount = fullSample.filter((v) => typeof v === 'number').length;

const cmp = compareNormalization(fullSample, { q: 0.99 });
const dMax = cmp.extremum.denominator;
const dQ99 = cmp.quantile.denominator;

console.log(`  全量样本：有效特征值 ${validCount} 个，空特征新用户 ${emptyNewUsers.length} 个`);
console.log(`  极值口径分母（全量最大值）      D_max = ${fmt(dMax, 2)}`);
console.log(`  分位口径分母（全量 P99，线性插值）D_p99 = ${fmt(dQ99, 2)}`);

check('极值分母就是离群最大值', dMax === 100000, `D_max=${dMax}`);
check('P99 分母落在主体尾部、不被最大值带偏', Math.abs(dQ99 - 289.91) < 1e-6, `D_p99=${fmt(dQ99, 2)}`);
check('P99 分母远小于最大值', dQ99 < dMax / 100, `${fmt(dQ99)} vs ${dMax}`);

// 代表性用户在两种口径下的归一化值（缺失值按生产口径保留 null，不填 0）
const reps = [
  { label: '新用户（特征全空）', value: null },
  { label: '低活跃用户 (5)', value: 5 },
  { label: '典型用户 (100)', value: 100 },
  { label: '高活跃老用户 (200)', value: 200 },
  { label: '正常尾部 (300)', value: 300 },
  { label: '极端离群鲸鱼 (100000)', value: 100000 },
];
const repValues = reps.map((r) => r.value);
const asMax = ratioScale(repValues, dMax);
const asQ99 = ratioScale(repValues, dQ99);

console.log('\n  代表用户归一化结果（clamp 到 [0,1]，缺失保留 null）：');
console.log('  ' + '用户'.padEnd(26) + '极值 x/D_max'.padStart(14) + 'P99 x/D_p99'.padStart(14));
reps.forEach((r, i) => {
  console.log('  ' + r.label.padEnd(26) + fmt(asMax[i], 5).padStart(14) + fmt(asQ99[i], 5).padStart(14));
});

const mMax = cmp.extremum.metrics;
const mQ = cmp.quantile.metrics;
console.log('\n  主体分布指标（对全部有效输出）：');
console.log(`  极值口径：中位数=${fmt(mMax.median, 6)}  IQR=${fmt(mMax.iqr, 6)}  落在上界1的个数=${mMax.atUpperBound}`);
console.log(`  分位口径：中位数=${fmt(mQ.median, 6)}  IQR=${fmt(mQ.iqr, 6)}  落在上界1的个数=${mQ.atUpperBound}`);
console.log(`  主体 IQR 分位/极值 ≈ ${fmt(mQ.iqr / mMax.iqr, 1)} 倍：极值口径被离群点压成一团，分位口径主体铺开得更开`);
console.log(`  取舍：极值口径无离群时区分度高，但本例一个 100000 把 200 的高活跃用户压到 ${fmt(200 / dMax, 5)}；`);
console.log(`        分位口径稳（分母 289.91），代价是顶端 ${mQ.atUpperBound} 个值被夹到同一个 1，高端区分度低。`);

check('极值口径主体 IQR 被离群点压缩', mMax.iqr < 0.002, `IQR_max=${fmt(mMax.iqr, 6)}`);
check('分位口径主体 IQR 明显更大', mQ.iqr > 0.2, `IQR_p99=${fmt(mQ.iqr, 6)}`);
check('极值口径只有最大值自己在上界', mMax.atUpperBound === 1, `count=${mMax.atUpperBound}`);
check('分位口径顶端一小撮被夹到上界（区分度代价）', mQ.atUpperBound === 21, `count=${mQ.atUpperBound}`);
check('两种口径输出都在 [0,1] 或为 null', [...cmp.extremum.values, ...cmp.quantile.values]
  .every((v) => v === null || (v >= 0 && v <= 1)));

// 旧口径复现：分母 = 每个用户自己的历史最大值
console.log('\n  旧口径（按用户自己的历史最大值）事故复现：');
const legacy = normalizeByUserHistory([
  { userId: 'old-u1', history: [10, 20, 30], current: 25 },
  { userId: 'new-u1', history: [], current: null },
  { userId: 'new-u2', history: [], current: null },
]);
for (const r of legacy) {
  console.log(`    ${r.userId}: denominator=${r.denominator} value=${r.value} reason=${r.reason ?? 'ok'}`);
}
check('老用户旧口径正常', legacy[0].reason === null && Math.abs(legacy[0].value - 5 / 6) < 1e-12);
check('新用户旧口径分母为 0、除不了', legacy[1].reason === 'empty_history' && legacy[1].denominator === 0);
check('新共享分母对新用户恒为正，归一化不再除零', dQ99 > 0);

// ---------------------------------------------------------------------------
// 2. 宽表增量写 + 用户维度行锁
// ---------------------------------------------------------------------------
console.log('\n[2/4] 宽表增量写：注册立刻写一行，并发写按用户行锁串行');

let clockMs = 1_700_000_000_000;
const table = createIncrementalWideTable({ now: () => clockMs });

// 模拟老链路：新用户注册后最长 24 小时才被每日重建任务扫进宽表
const OLD_MAX_WAIT_HOURS = 24;

const regStart = Date.now();
const reg = await table.registerUser({ userId: 'brand-new-user', channel: 'invite-code', features: {} });
const regElapsedMs = Date.now() - regStart;
const immediateRow = table.get('brand-new-user');
console.log(`  注册后立即写入：op=${reg.op}，表中立即可读 channel=${immediateRow.channel}，耗时 ${regElapsedMs}ms`);
console.log(`  旧链路最坏等待：${OLD_MAX_WAIT_HOURS} 小时（每日重建）；新链路：注册当刻一行，等待≈0`);
check('注册后宽表立刻有该行', reg.op === 'insert' && immediateRow.channel === 'invite-code');
check('新链路消除 24 小时空窗', regElapsedMs < 1000);

// 同一用户 30 个并发写，每个带独有字段 + 持锁窗口
const CONC_N = 30;
await Promise.all(Array.from({ length: CONC_N }, (_, i) =>
  table.upsertUser({ userId: 'hot-user', tag: `t${i}`, [`field${i}`]: i }, { owner: 'concurrent-writer', holdMs: 2 })));
const peakSame = table.concurrency().peak['user:hot-user'];
const hotRow = table.get('hot-user');
let fieldsKept = 0;
for (let i = 0; i < CONC_N; i++) if (hotRow[`field${i}`] === i) fieldsKept++;
console.log(`  同一用户 ${CONC_N} 个并发写：行锁峰值并发=${peakSame}（必须为 1），独有字段保留 ${fieldsKept}/${CONC_N}`);
check('同用户并发写被行锁串行', peakSame === 1, `peak=${peakSame}`);
check('锁内读改写不丢字段', fieldsKept === CONC_N, `${fieldsKept}/${CONC_N}`);

// 不同用户 8 个并发写，各持 30ms，应并行
const tPar = Date.now();
await Promise.all(Array.from({ length: 8 }, (_, i) =>
  table.upsertUser({ userId: `parallel-u${i}`, score: i }, { holdMs: 30 })));
const parElapsed = Date.now() - tPar;
const allUsers = Array.from({ length: 8 }, (_, i) => table.get(`parallel-u${i}`)?.score === i).every(Boolean);
console.log(`  8 个不同用户并发写（各持锁 30ms）：总耗时 ${parElapsed}ms（串行需约 240ms），8 行全部正确`);
check('不同用户的行锁互不阻塞且数据正确', allUsers && parElapsed < 180, `elapsed=${parElapsed}ms`);

// ---------------------------------------------------------------------------
// 3. 版本号一致性：重建加一，缓存版本不符穿透
// ---------------------------------------------------------------------------
console.log('\n[3/4] 一致性：宽表元数据版本 +1，缓存版本对不上直接穿透数据库');

// 先在宽表里备 5 个老用户（昨天重建完的表，版本 1）
for (let i = 1; i <= 5; i++) {
  await table.upsertUser({ userId: `u${i}`, name: `用户${i}`, activity: 100 + i });
}
const meta = createTableVersion({ version: 1, now: () => clockMs });
const cache = createVersionedCache({
  metadata: meta,
  now: () => clockMs,
  loadFromDb: async (key) => table.get(key), // 数据库就是这张增量宽表
});

const events = [];
function record(step, r) {
  events.push({ step, source: r.source, reason: r.reason, version: r.version });
  console.log(`  ${step}: source=${r.source} reason=${r.reason} version=${r.version}`);
}

// 线上第一次读 u1：无缓存 -> 穿透，回填 v1
let r = await cache.get('u1');
record('首次读 u1（无缓存）', r);
check('首次读穿透数据库', r.source === 'db' && r.reason === 'cache_miss' && r.version === 1);

// 再读：命中 v1 缓存
r = await cache.get('u1');
record('第二次读 u1（同版本）', r);
check('同版本命中缓存', r.source === 'cache' && r.reason === 'hit');

// 当天定时重建完成：元数据版本 1 -> 2，宽表内容更新
clockMs += 86_400_000; // 时钟推进一天
const rebuild = meta.rebuild();
await table.upsertUser({ userId: 'u1', activity: 999, rebuiltBy: 'daily-rebuild' });
console.log(`  每日重建完成：元数据版本 ${rebuild.version}（rebuiltAt=${rebuild.rebuiltAt}）`);
check('重建后版本加一', rebuild.version === 2 && meta.version === 2);

// 线上缓存还停在 v1：读 u1 版本对不上 -> 穿透到库，拿到重建后的新行并回填 v2
r = await cache.get('u1');
record('重建后读 u1（缓存停在 v1）', r);
check('版本不符穿透', r.source === 'db' && r.reason === 'version_mismatch' && r.version === 2);
check('穿透拿到重建后的新数据', r.data?.activity === 999 && r.data?.rebuiltBy === 'daily-rebuild');

// 再读：命中 v2 新缓存
r = await cache.get('u1');
record('穿透回填后再读 u1', r);
check('回填后命中新版本缓存', r.source === 'cache' && r.version === 2);

// 新用户注册（增量写立刻进表），线上首次读：缓存没有 -> 穿透拿到即时行，不等重建
await table.registerUser({ userId: 'fresh-after-rebuild', channel: 'share-link', features: {} });
r = await cache.get('fresh-after-rebuild');
record('新用户注册后首次读', r);
check('新用户缓存未命中即穿透到增量宽表', r.source === 'db' && r.reason === 'cache_miss');
check('穿透读到注册即刻写入的行', r.data?.channel === 'share-link');

const stats = cache.stats();
console.log(`  缓存统计：${JSON.stringify(stats)}`);
console.log(`  穿透日志：${cache.passthroughLog().map((e) => `${e.key}:${e.fromVersion}->${e.toVersion}(${e.reason})`).join('，')}`);
check('穿透次数符合预期（首读u1、重建后u1、新用户）', stats.passthroughs === 3, `passthroughs=${stats.passthroughs}`);
check('版本不符计数为 1', stats.mismatchReads === 1, `mismatch=${stats.mismatchReads}`);

// ---------------------------------------------------------------------------
// 4. 汇总落盘
// ---------------------------------------------------------------------------
console.log('\n[4/4] 结果写入 artifacts/incident-demo-result.json');

const result = {
  generatedAt: new Date().toISOString(),
  scenario: '排序模型新用户曝光下降四成：归一化分母 / 宽表增量写行锁 / 缓存版本一致性',
  normalization: {
    sample: { validCount, emptyNewUsers, totalEntries: fullSample.length },
    methods: {
      extremum: {
        denominator: dMax,
        representative: reps.map((rep, i) => ({ user: rep.label, value: rep.value, normalized: asMax[i] })),
        metrics: mMax,
      },
      quantile99: {
        denominator: dQ99,
        representative: reps.map((rep, i) => ({ user: rep.label, value: rep.value, normalized: asQ99[i] })),
        metrics: mQ,
      },
      iqrRatioQuantileOverExtremum: mQ.iqr / mMax.iqr,
    },
    legacyPerUserHistory: legacy,
  },
  incrementalWrite: {
    oldMaxWaitHours: OLD_MAX_WAIT_HOURS,
    registrationImmediateElapsedMs: regElapsedMs,
    sameUserConcurrentWrites: CONC_N,
    sameUserPeakConcurrency: peakSame,
    sameUserFieldsKept: `${fieldsKept}/${CONC_N}`,
    distinctUsersParallelElapsedMs: parElapsed,
  },
  versionedCache: {
    events,
    stats,
    passthroughLog: cache.passthroughLog(),
  },
  checks,
  allPassed: checks.every((c) => c.ok),
};

fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
fs.writeFileSync(artifactPath, JSON.stringify(result, null, 2), 'utf8');
console.log(`  已写入 ${artifactPath}`);

console.log('\n' + '='.repeat(72));
if (result.allPassed) {
  console.log(`全部 ${checks.length} 项断言通过：两种归一化已各算一次，三个修复链路均按题面工作。`);
  console.log('模型代码未改动；配套自检：node --test（normalize/lock/consist/cache 全部用例）。');
} else {
  console.error('存在失败断言，见上方 [断言失败]。');
  process.exitCode = 1;
}
console.log('='.repeat(72));
