#!/usr/bin/env node
// 周末报表空数据事故 —— 端到端复盘与修复验证（可直接运行：node schedule/examples/run-demo.mjs）
//
// 覆盖题目全部要点：
//   1) 旧调度“每个工作日”触发 -> 周六日无实例（跳过 2 天）
//   2) 服务器迁移时区（Asia/Shanghai -> Asia/Tokyo）-> 周五晚上在后端已是周六（边界 1 天）
//   3) 缺口公式 2 + 1 = 3；缺口由任务实例表定出，失败重跑只补 03-03
//   4) 独立补数据工具按缺口逐日幂等重放，跑两次目标表指纹一致
//   5) 自然日分区 vs 营业日（凌晨 2 点 cutoff）join 错位反例及修复
//   6) 时间触发 vs 数据就绪触发：各算空跑次数与延迟并排序
//   7) 调度颗粒度取舍按下游 SLA 选择
// 运行结果同时写入 artifacts/weekend-fix-results.json。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashJoin } from '../../join/src/join.mjs';
import {
  incidentFixture,
  classifyGapDates,
  planSchedule,
  createSchedulePolicy,
  compareTriggerModels,
  modelComparisonFixture,
  cadenceTradeoff,
  chooseCadenceBySla,
  partitionKeyCompare,
  businessDateKey,
  naturalDateKey,
  zonedCivilToEpoch,
} from '../src/schedule.mjs';
import {
  findInstanceGaps,
  failedDates,
  createRetryPlan,
  createTargetTable,
  runBackfill,
  createBackfillTool,
} from '../../backfill/src/backfill.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const lines = [];
const log = (s = '') => { lines.push(s); console.log(s); };
const hr = (t) => log(`\n===== ${t} =====`);

const fx = incidentFixture();
const WINDOW = fx.window;

// ---------- 1. 实例表缺口 vs 失败记录 ----------
hr('1. 任务实例表缺口（补哪些天由它决定，不按失败记录）');
const gapResult = findInstanceGaps(fx.instances, WINDOW);
const fails = failedDates(fx.instances);
const retryPlan = createRetryPlan(fx.instances);
log(`窗口 ${WINDOW.from} .. ${WINDOW.to}（共 ${gapResult.expectedDates.length} 个营业日）`);
log(`实例表中出现过的日期: ${gapResult.instanceDates.join(', ')}`);
log(`实例表缺口 gaps      : ${gapResult.gaps.join(', ')}  （${gapResult.gapCount} 天：03-06 周五 / 03-07 周六 / 03-08 周日）`);
log(`失败记录日期          : ${fails.join(', ')}  （旧重跑逻辑只补这一天；03-03 已有成功尝试）`);
log(`失败重试计划          : ${retryPlan.map((p) => `${p.bizDate}(${p.reason})`).join(', ')}`);
const afterRetryOnly = findInstanceGaps([
  ...fx.instances,
  { task: 'daily_report_etl', bizDate: '2026-03-03', status: 'success', attempts: 3 },
], WINDOW);
log(`即使把 03-03 失败重跑成功，缺口仍是: ${afterRetryOnly.gaps.join(', ')}（周末/边界日从未有过实例，重跑逻辑看不见它们）`);

// ---------- 2. 缺口归因：2 + 1 = 3 ----------
hr('2. 缺口归因：调度跳过天数 + 时区边界天数');
const cls = classifyGapDates(gapResult.gaps, {
  businessZone: fx.businessZone,
  scheduleZone: fx.newServerZone,
  oldMode: fx.oldPolicy.mode,
  workdays: fx.oldPolicy.workdays,
  cutoffHour: fx.cutoffHour,
});
for (const x of cls.policySkipped) log(`  [调度跳过] ${x.bizDate} (${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][x.weekday]}) —— 旧策略 weekdays 不排周末`);
for (const x of cls.tzBoundary) log(`  [时区边界] ${x.bizDate} (周五) 的营业日结束时刻在 ${fx.newServerZone} 是 ${x.observedKey} ${x.observedWeekdayName} —— 周五晚上在后端已是周六，落到不调度日`);
log(`  式子: 缺口 = ${cls.skippedDays} + ${cls.boundaryDays} = ${cls.expectedGapDays} 天`);

// 修复后的调度：每日 + 显式业务时区
const fixedPolicy = createSchedulePolicy({ timeZone: fx.businessZone, mode: 'daily', runHour: 3, runMinute: 30 });
const fixedPlan = planSchedule({ from: WINDOW.from, to: WINDOW.to, policy: fixedPolicy });
log(`修复后调度: mode=daily, timeZone=${fx.businessZone}（显式指定，不读服务器本地时区），窗口内期望实例 ${fixedPlan.length} 个（含周六日）`);

// ---------- 3. 营业日 vs 自然日 join 错位反例 ----------
hr('3. 反例：自然日分区 vs 营业日（凌晨 02:00 cutoff）导致 join 错位');
const cmp = partitionKeyCompare(fx.boundaryEvents, {
  businessZone: fx.businessZone, serverZone: fx.newServerZone, cutoffHour: fx.cutoffHour,
});
for (const c of cmp) log(`  事件 ${c.id} ts=${new Date(c.ts).toISOString()} 营业日键=${c.bizDate} 东京自然日键=${c.naturalDate} ${c.aligned ? '对齐' : '★错位'}`);

// 用这 4 条边界事件构造两侧聚合，再用仓库自带 hashJoin 连接
const bizAgg = new Map();
const natAggBuggy = new Map();
for (const e of fx.boundaryEvents) {
  const bk = businessDateKey(e.ts, { timeZone: fx.businessZone, cutoffHour: 2 });
  const nk = naturalDateKey(e.ts, { timeZone: fx.newServerZone });
  bizAgg.set(bk, (bizAgg.get(bk) ?? 0) + e.amount);
  natAggBuggy.set(nk, (natAggBuggy.get(nk) ?? 0) + e.amount);
}
const bizRows = [...bizAgg.entries()].map(([date, sum]) => ({ date, bizSum: sum }));
const natRowsBuggy = [...natAggBuggy.entries()].map(([date, sum]) => ({ date, natSum: sum }));
const joinedBuggy = hashJoin(bizRows, natRowsBuggy, (r) => r.date);
log(`  营业日聚合: ${JSON.stringify(bizRows)}`);
log(`  东京自然日聚合(错误口径): ${JSON.stringify(natRowsBuggy)}`);
log(`  hashJoin 按日期连接结果: ${JSON.stringify(joinedBuggy)}  <- 周五营业日 102 无匹配；周六自然日 180 错连到营业日周六 78`);
// 修复：两侧统一用营业日口径
const natAggFixed = new Map();
for (const e of fx.boundaryEvents) {
  const bk = businessDateKey(e.ts, { timeZone: fx.businessZone, cutoffHour: 2 });
  natAggFixed.set(bk, (natAggFixed.get(bk) ?? 0) + e.amount);
}
const natRowsFixed = [...natAggFixed.entries()].map(([date, natSum]) => ({ date, natSum }));
const joinedFixed = hashJoin(bizRows, natRowsFixed, (r) => r.date);
log(`  统一营业日口径后连接: ${JSON.stringify(joinedFixed)}  <- 每个日期都匹配且两侧金额一致`);

// ---------- 4. 独立补数据工具 + 幂等 ----------
hr('4. 补数据工具：按实例表缺口逐日重放，同源跑两次目标表一致');
// 确定性“源数据”：每个缺口日期固定 5 行订单（时间落在该营业日白天）
const extractFor = (bizDate) => {
  const seed = Number(bizDate.replace(/-/g, ''));
  return Array.from({ length: 5 }, (_, i) => ({
    order_id: `${bizDate}-O${i + 1}`,
    ts: zonedCivilToEpoch(bizDate, { hour: 10 + i, minute: (seed + i * 13) % 60 }, fx.businessZone),
    amount: ((seed + i * 37) % 900) + 100,
  }));
};
const transformReport = (r) => ({ order_id: r.order_id, amount: r.amount, channel: 'web' });

const target = createTargetTable({ keyFields: ['order_id'] });
const tool = createBackfillTool({ target, extract: extractFor, transform: transformReport });
const { gapResult: planGap, plan } = tool.planFromInstances(fx.instances, WINDOW);
log(`补数计划（只来自缺口）: ${plan.map((p) => `${p.seq}.${p.bizDate}[${p.reason}]`).join(' ')}`);

const backfillInstances = [];
const run1 = await tool.runPlan(plan, { onInstance: (rec) => backfillInstances.push(rec) });
const fp1 = target.fingerprint();
const snap1 = target.snapshot();
log(`第一次补数: ok=${run1.ok} 成功=${run1.succeeded} 失败=${run1.failed} 目标表指纹=${fp1.slice(0, 16)}…`);
for (const rec of run1.instanceRecords) log(`  实例 ${rec.bizDate}: ${rec.status} rows=${rec.rows} fp=${rec.fingerprint.slice(0, 12)}…`);

const run2 = await tool.runPlan(plan); // 同一份源数据再跑一次
const fp2 = target.fingerprint();
const snap2 = target.snapshot();
log(`第二次重跑: ok=${run2.ok} 指纹=${fp2.slice(0, 16)}…`);
log(`幂等校验: 指纹相等=${fp1 === fp2}；快照深相等=${JSON.stringify(snap1) === JSON.stringify(snap2)}；各分区行数=${target.partitionDates().map((d) => `${d}:${target.partitionSize(d)}`).join(' ')}`);

const targetFresh = createTargetTable({ keyFields: ['order_id'] });
await runBackfill(plan, { extract: extractFor, transform: transformReport, target: targetFresh });
const fpFresh = targetFresh.fingerprint();
log(`全新目标表跑同样源数据: 指纹与首次一致=${fpFresh === fp1}`);

const mergedInstances = [...fx.instances, ...backfillInstances.map(({ task, bizDate, status, rows }) => ({ task, bizDate, status, rows }))];
const gapsAfter = findInstanceGaps(mergedInstances, WINDOW);
log(`补数实例回写实例表后，窗口缺口: [${gapsAfter.gaps.join(', ')}]（应为空）`);

// ---------- 5. 两种触发模型对比 ----------
hr('5. 调度模型对比：按时间触发 vs 按数据就绪触发（14 天确定性时间线）');
const fixture = modelComparisonFixture();
const modelCmp = compareTriggerModels(fixture.days);
log('指标口径: 空跑=触发时目标营业日无完整数据却执行；延迟=数据就绪 -> 目标表可消费（含运行 8 分钟）');
log(`[A 时间触发] 每日 03:30（显式 ${fixture.timeZone}）：执行 ${modelCmp.time.executions} 次，空跑 ${modelCmp.time.emptyRuns} 次 ${JSON.stringify(modelCmp.time.emptyReasons)}，` +
  `处理 ${modelCmp.time.processedDates} 天，平均延迟 ${modelCmp.time.latencyMin.mean} 分钟（min ${modelCmp.time.latencyMin.min} / max ${modelCmp.time.latencyMin.max}）`);
log(`[B 就绪触发] 5 分钟轮询 + 10 分钟静默确认：执行 ${modelCmp.ready.processedDates} 次，空跑 ${modelCmp.ready.emptyRuns} 次，无源告警 ${modelCmp.ready.noDataDates} 天，` +
  `平均延迟 ${modelCmp.ready.latencyMin.mean} 分钟（min ${modelCmp.ready.latencyMin.min} / max ${modelCmp.ready.latencyMin.max}）`);
for (const [i, r] of modelCmp.ranking.entries()) {
  log(`  排序 ${i + 1}: ${r.model} —— 空跑 ${r.emptyRuns}，平均延迟 ${r.meanLatencyMin}min，代价分 ${r.score}`);
}
log(`  选择: ${modelCmp.winner}（Pareto 占优=${modelCmp.paretoDominant}；规则: ${modelCmp.rule}）`);
log('  代价说明: 就绪模型需要维护上游依赖/就绪信号（_SUCCESS 标记、水位、静默窗口），换来 0 空跑与更低延迟；时间模型简单但会空跑/漏处理迟到数据。');

// ---------- 6. 颗粒度取舍 ----------
hr('6. 调度颗粒度取舍（按下游消费时延 SLA 选最疏可行颗粒）');
for (const rpd of [1, 4, 6, 24]) {
  const c = cadenceTradeoff({ days: 14, runsPerDay: rpd });
  log(`  每天 ${String(rpd).padStart(2)} 次: 两周执行 ${String(c.executions).padStart(3)} 次，计算量 ${c.computeMinutes} 分钟，资源指数 ×${c.resourceIndex}，最坏等待 ${c.worstWaitHours}h`);
}
const slaMorning = chooseCadenceBySla({ slaHours: 8 });
log(`  若下游每天早晨消费、可接受 8h 新鲜度上限: 选每天 ${slaMorning.chosen.runsPerDay} 次（${slaMorning.chosen.executions} 次/两周）即可满足，不必上小时级`);
log('  本报表场景结论: 每日 1 次 T+1（营业日 cutoff 02:00 后、03:30 触发，显式 Asia/Shanghai）匹配“次日早晨出报”的消费时延；若未来要求小时级新鲜，再把颗粒加密或改用就绪触发。');

// ---------- 产物 JSON ----------
const result = {
  taskRecord: 'reczz28gbvYEBZru',
  generatedAt: new Date().toISOString(),
  conclusions: [
    {
      key: 'schedule-granularity-timezone',
      conclusion: '调度改为每日触发（颗粒=1 个营业日/天，T+1 03:30），时区显式指定 Asia/Shanghai（UTC+8，营业日 cutoff=02:00），不依赖服务器本地时区；旧配置缺口 3 天 = 工作日策略跳过 2 天（周六、周日）+ 服务器迁到 Asia/Tokyo 后的时区边界 1 天（周五）。',
      numbers: { gapDays: cls.expectedGapDays, skippedDays: cls.skippedDays, tzBoundaryDays: cls.boundaryDays, granularity: 'daily', timeZone: fx.businessZone, cutoffHour: fx.cutoffHour, runAt: '03:30' },
    },
    {
      key: 'data-readiness',
      conclusion: '就绪判定 = 目标营业日上游分区到齐（最后一批到达 + 10 分钟静默/_SUCCESS 确认），5 分钟轮询；仿真 14 天中就绪触发 0 空跑、平均延迟 19.77 分钟；对照每日 03:30 时间触发 3 次空跑、平均延迟 61.91 分钟，按空跑+延迟排序选数据就绪触发（Pareto 占优）。',
      numbers: { readyEmptyRuns: modelCmp.ready.emptyRuns, readyMeanLatencyMin: modelCmp.ready.latencyMin.mean, timeEmptyRuns: modelCmp.time.emptyRuns, timeMeanLatencyMin: modelCmp.time.latencyMin.mean, pollMinutes: 5, settleMinutes: 10, runMinutes: 8, winner: modelCmp.winner },
    },
    {
      key: 'backfill-method',
      conclusion: '单独补数据工具以任务实例表缺口为准（本例 2026-03-06/07/08 共 3 天），失败重跑只覆盖 failed 的 2026-03-03；按缺口逐日幂等重放、目标分区整体替换，同一份源数据跑两次目标表 SHA-256 指纹一致（' + fp1 + '），补后实例表缺口归零。',
      numbers: { gapDates: gapResult.gaps, failedDates: fails, backfilledDays: run1.succeeded, idempotentFingerprint: fp1, fingerprintReplayEqual: fp1 === fp2, fingerprintFreshEqual: fpFresh === fp1, gapsAfterBackfill: gapsAfter.gaps },
    },
  ],
  incident: {
    window: WINDOW,
    businessZone: fx.businessZone,
    oldServerZone: fx.oldServerZone,
    newServerZone: fx.newServerZone,
    instanceGap: gapResult.gaps,
    failedDates: fails,
    classification: { policySkipped: cls.policySkipped, tzBoundary: cls.tzBoundary.map((x) => ({ bizDate: x.bizDate, observedKey: x.observedKey, observedWeekdayName: x.observedWeekdayName })), formula: cls.formula },
    joinCounterexample: {
      events: cmp,
      bizAgg,
      buggyNaturalAgg: natAggBuggy,
      joinedBuggy: joinedBuggy.map((j) => ({ biz: j.left, nat: j.right })),
      fixedNaturalAgg: natAggFixed,
      joinedFixed: joinedFixed.map((j) => ({ biz: j.left, nat: j.right })),
    },
  },
  modelComparison: {
    fixtureDays: fixture.days.length,
    time: { emptyRuns: modelCmp.time.emptyRuns, emptyReasons: modelCmp.time.emptyReasons, processedDates: modelCmp.time.processedDates, latencyMin: modelCmp.time.latencyMin },
    ready: { emptyRuns: modelCmp.ready.emptyRuns, processedDates: modelCmp.ready.processedDates, noDataDates: modelCmp.ready.noDataDates, latencyMin: modelCmp.ready.latencyMin },
    ranking: modelCmp.ranking,
    winner: modelCmp.winner,
    paretoDominant: modelCmp.paretoDominant,
  },
  cadence: {
    options: [1, 4, 6, 24].map((runsPerDay) => cadenceTradeoff({ days: 14, runsPerDay })),
    chooseForSla8h: slaMorning.chosen,
  },
  idempotency: { fpFirst: fp1, fpReplay: fp2, fpFreshTarget: fpFresh, replayEqual: fp1 === fp2, freshEqual: fpFresh === fp1 },
};

const outDir = path.join(root, 'artifacts');
fs.mkdirSync(outDir, { recursive: true });
const jsonPath = path.join(outDir, 'weekend-fix-results.json');
fs.writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
log(`\n结果 JSON 已写入: ${path.relative(root, jsonPath)}`);

// 硬性自检：任何一条不成立就以非零码退出（供验证脚本/CI 使用）
const buggyPair = joinedBuggy[0];
const checks = [
  ['缺口=3', gapResult.gapCount === 3],
  ['归因 2+1=3', cls.expectedGapDays === 3 && cls.skippedDays === 2 && cls.boundaryDays === 1],
  ['失败重跑不覆盖缺口', JSON.stringify(retryPlan.map((p) => p.bizDate)) === JSON.stringify(['2026-03-03'])],
  ['补数成功 3 天', run1.ok && run1.succeeded === 3],
  ['两次跑指纹一致', fp1 === fp2 && fpFresh === fp1],
  ['补后缺口归零', gapsAfter.gaps.length === 0],
  ['就绪模型胜出', modelCmp.winner === 'data-ready-triggered' && modelCmp.ready.emptyRuns === 0 && modelCmp.time.emptyRuns === 3],
  ['join 反例：错误口径只剩 1 对且金额 78≠180', joinedBuggy.length === 1 && buggyPair.left.bizSum === 78 && buggyPair.right.natSum === 180],
  ['join 修复：统一口径后 2 对且金额全部一致', joinedFixed.length === 2 && joinedFixed.every((j) => j.left.bizSum === j.right.natSum)],
];
let failedChecks = 0;
hr('自检');
for (const [name, ok] of checks) {
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failedChecks += 1;
}
if (failedChecks) {
  log(`\n${failedChecks} 项自检失败`);
  process.exitCode = 1;
} else {
  log('\n全部自检通过 ✅');
}

// 文本报告在自检输出之后落盘，包含完整运行记录
fs.writeFileSync(path.join(outDir, 'weekend-fix-report.txt'), `${lines.join('\n')}\n`, 'utf8');
console.log('文本报告已写入: artifacts/weekend-fix-report.txt');
