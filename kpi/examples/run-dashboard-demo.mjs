#!/usr/bin/env node
// kpi 经营看板事故的端到端复盘：
//   node kpi/examples/run-dashboard-demo.mjs             打印复盘报告 + 硬性自检
//   node kpi/examples/run-dashboard-demo.mjs --replay    只输出规范摘要 JSON（供两次重放比对）
//   node kpi/examples/run-dashboard-demo.mjs --write     落盘 kpi/results.json 与 artifacts/ 副本
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildResults,
  headline,
  canonicalJson,
  PERIODS,
  BASIS,
  CUTOVER,
  NEW_CHANNEL,
  lostQuarter,
  relativeError,
} from '../src/dashboard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const args = process.argv.slice(2);
const results = buildResults();

function pct(x) {
  if (x === null) return '不可复现';
  return `${(x * 100).toFixed(2)}%`;
}

function pad(x, n = 8) {
  return String(x).padEnd(n);
}

function renderTextReport() {
  const h = headline(results);
  const lines = [];
  lines.push('kpi 经营看板复盘：环比口径、口径版本、快照可复现');
  lines.push('='.repeat(72));
  lines.push('');
  lines.push(`看板窗口 ${PERIODS.length} 个账期：${PERIODS[0]} .. ${PERIODS[PERIODS.length - 1]}；口径切换期 ${CUTOVER}（财务 6-18 批准，5 月账期已在 6-10 结账）`);
  lines.push('');

  lines.push('一、基数为零与均值（新渠道 2025-04 第一次产生收入）');
  lines.push('-'.repeat(72));
  lines.push(`月份      窗口          旧均值(日历月)   新均值(有效样本)   真实环比`);
  for (const r of ['2025-04', '2025-05', '2025-06']) {
    const x = results.newChannel.reviews[r];
    lines.push(
      `${pad(r, 9)} ${pad(x.window.join(','), 24)} ${pad(pct(x.calendar.mean), 15)} ${pad(pct(x.valid.mean), 18)} ${pct(h.zeroBase.trueGrowth)}`
    );
  }
  lines.push('');
  lines.push(`2025-05 的月度会：旧均值 ${pct(h.zeroBase.oldMean)}，真实 ${pct(h.zeroBase.trueGrowth)}，误差 ${pct(h.zeroBase.oldError)}；修复后 ${pct(h.zeroBase.fixedMean)}，误差 ${pct(h.zeroBase.fixedError)}`);
  const oldRank = results.newChannel.atMay.old;
  const newRank = results.newChannel.atMay.fixed;
  lines.push(`按旧均值排名：${oldRank.map((x) => `${x.rank}.${x.channel}`).join(' ')}`);
  lines.push(`按新均值排名：${newRank.map((x) => `${x.rank}.${x.channel}`).join(' ')}`);
  lines.push(`砍掉 ${NEW_CHANNEL.name} 后 05-07..05-09 三个月少毛收入 ${(results.lostQuarter.grossTotal / 1e4).toFixed(1)} 万元（退款后 ${(results.lostQuarter.netTotal / 1e4).toFixed(1)} 万元）`);
  lines.push('');

  lines.push('二、口径切换：退款从收入里扣掉，历史没有回溯');
  lines.push('-'.repeat(72));
  const m = results.basisChange.modes;
  lines.push(`做法        2026-08 三月均值   与真值误差   切换月环比`);
  for (const [name, label] of [['legacy', '旧看板（不回溯）'], ['coexist', '带版本并存'], ['restate', '整段重述']]) {
    const s = results.basisChange.cutoverMonth[name];
    const rateText = s.comparable ? pct(s.rate) : `${s.reason}`;
    const mean = m[name].reading.mean.mean;
    const err = relativeError(mean, results.basisChange.truth.mean.mean);
    lines.push(`${pad(label, 20)} ${pad(pct(mean), 17)} ${pad(pct(err), 12)} ${rateText}`);
  }
  lines.push(`${pad('真值', 20)} ${pad(pct(results.basisChange.truth.mean.mean), 17)}`);
  lines.push('');
  lines.push(`并存做法给每条明细打口径版本；切换月两期版本不同判 ${results.basisChange.cutoverMonth.coexist.reason}，不参与均值。`);
  lines.push(`重述做法把整段历史按 v2 重算，与真值误差 ${pct(h.basisRestatement.restateError)}。`);
  lines.push('');

  lines.push('三、快照可复现：2026-08-31 的快照，2026-11-20 审计');
  lines.push('-'.repeat(72));
  const audit = results.snapshot;
  lines.push(`快照之后的修正：${audit.laterCorrections.map((c) => `${c.id} ${c.period}/${c.channel} 毛收入 ${c.grossDelta}`).join('；')}`);
  lines.push(`快照当天 2026-08 值 ${audit.headlineNumber.snapshotNumber}；今天重算 ${audit.headlineNumber.nowNumber}（修正落在 07，08 当月值不变，07 的环比与 07..09 均值变）`);
  lines.push(`快照当天三月均值 ${pct(audit.headlineMean.snapshot)}；今天重算 ${pct(audit.headlineMean.now)}（误差 ${pct(audit.headlineMean.error)}）`);
  lines.push('');
  lines.push(`策略      能否从明细复现   复现误差   单份体积(bytes)   3 年存储(bytes)`);
  for (const kind of ['value', 'query', 'detail']) {
    const s = audit.strategies[kind];
    const cost = results.cost[kind];
    lines.push(`${pad(kind, 10)} ${pad(s.fromSource ? '是' : '否', 16)} ${pad(pct(s.reproError), 10)} ${pad(s.byteSize, 16)} ${cost.bytes}`);
  }
  lines.push(`存值快照只有数字，没有版本水位；把它对着今天的明细当「重算」会偏 ${pct(audit.strategies.value.naiveReplayMeanError)}（三月均值）。`);
  lines.push(`选择：${results.snapshotChoice.winner}（可复现优先，存储其次；存值不可复现，不入围）`);
  lines.push('');

  lines.push('四、反例：只修基数为零');
  lines.push('-'.repeat(72));
  const pf = results.partialFix;
  lines.push(`窗口 ${pf.window.join(',')}：旧均值 ${pct(pf.calendar.mean)}，只修零基数 ${pct(pf.zeroBaseOnly.mean)}，按有效样本 ${pct(pf.valid.mean)}，真实 ${pct(pf.trueGrowth)}`);
  lines.push('零基数那一处修了，缺失月份仍按 0 计，均值照样被拉低；必须区分「零基数」和「数据缺失」两种不可比。');
  lines.push('');

  lines.push(`确定性：同一份明细再算一次深相等 = ${results.deterministic}；指纹 ${results.fingerprint}`);
  return lines.join('\n');
}

if (args.includes('--replay')) {
  process.stdout.write(`${canonicalJson({
    headline: headline(results),
    fixture: { periods: PERIODS, cutover: CUTOVER },
  })}\n`);
  process.exit(0);
}

if (args.includes('--write')) {
  const json = `${JSON.stringify(results, null, 2)}\n`;
  fs.writeFileSync(path.join(ROOT, 'kpi', 'results.json'), json);
  fs.mkdirSync(path.join(ROOT, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'artifacts', 'kpi-results.json'), json);
  fs.writeFileSync(path.join(ROOT, 'artifacts', 'kpi-results.txt'), `${renderTextReport()}\n`);
  console.log('[write] kpi/results.json');
  console.log('[write] artifacts/kpi-results.json');
  console.log('[write] artifacts/kpi-results.txt');
}

// ---- 硬性自检 ----
const checks = [
  ['看板窗口 21 个账期', () => assert.equal(PERIODS.length, 21)],
  ['口径切换期 = 2026-06（由结账周期定出）', () => assert.equal(CUTOVER, '2026-06')],
  ['新渠道第一次收入月环比不可比', () => {
    const r = results.newChannel.reviews['2025-04'];
    assert.equal(r.samples[r.samples.length - 1].reason, 'zero_base');
  }],
  ['2025-05 旧均值 = 2%（真实 6%）', () => {
    const h = headline(results);
    assert.ok(Math.abs(h.zeroBase.oldMean - 0.02) < 1e-9);
    assert.ok(h.zeroBase.oldError > 0.2);
  }],
  ['2025-05 新均值 = 6%，误差在 20% 内', () => {
    const h = headline(results);
    assert.ok(Math.abs(h.zeroBase.fixedMean - 0.06) < 1e-9);
    assert.ok(h.zeroBase.fixedError <= 0.2);
  }],
  ['旧均值垫底、新均值第一', () => {
    assert.equal(results.newChannel.atMay.old.at(-1).channel, NEW_CHANNEL.name);
    assert.equal(results.newChannel.atMay.fixed[0].channel, NEW_CHANNEL.name);
  }],
  ['少掉的季度营收落在 4M 的两成内', () => {
    const lost = lostQuarter();
    assert.ok(Math.abs(lost.grossTotal / 4_000_000 - 1) <= 0.2);
  }],
  ['口径切换：旧做法误差 > 20%，带版本并存与重述 ≤ 20%', () => {
    const h = headline(results);
    assert.ok(h.basisRestatement.legacyError > 0.2);
    assert.ok(h.basisRestatement.coexistError <= 0.2);
    assert.ok(h.basisRestatement.restateError <= 0.2);
  }],
  ['带版本并存：切换月判 basis_mismatch', () => {
    assert.equal(results.basisChange.cutoverMonth.coexist.reason, 'basis_mismatch');
  }],
  ['快照：存值不可复现，存查询/存明细复现误差为 0', () => {
    const s = results.snapshot.strategies;
    assert.equal(s.value.reproError, null);
    assert.equal(s.query.reproError, 0);
    assert.equal(s.detail.reproError, 0);
  }],
  ['快照之后有修正，差额恰好是修正金额', () => {
    const delta = results.snapshot.laterCorrections.reduce((a, c) => a + c.grossDelta, 0);
    assert.equal(delta, -6_800_000);
  }],
  ['选择存查询（可复现 + 存储最小）', () => assert.equal(results.snapshotChoice.winner, 'query')],
  ['同一份明细重算两次深相等', () => assert.equal(results.deterministic, true)],
];
for (const [name, fn] of checks) {
  fn();
  console.log(`[demo] ✓ ${name}`);
}
console.log('');
console.log(renderTextReport());
console.log('');
console.log(`[demo] 硬性自检 ${checks.length} 项全部通过`);
