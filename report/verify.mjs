#!/usr/bin/env node
// report/verify.mjs
// 故事级核验：不依赖测试 runner，任一项失败即以非 0 退出。
//
// 复现「对外披露销售额虚增一成三」事故的完整链路，逐条验证修复：
//   1. 旧路径扫混表 -> 1,130,000 分 vs 真实 1,000,000 分，虚增 13.00%
//   2. 分层后计算集合恒等于原始明细集合，三条勾稽链闭合
//   3. 导出带 row_type、维度不合并留空；CSV 往返后下游过滤汇总仍为 1,000,000
//   4. 页小计只覆盖本页且与总计标签可区分
//   5. 金额在分上整数求和；元浮点路径存在尾数噪声
//   6. 空值是未知：已知均值 200，零填充均值 133.33
//   7. 口径切换月假陡降 13.82%；回溯 v2 后平稳；并存窗口两版本齐全
//   8. 脱敏在数据层，导出文件无原值
//
// 证据写入 artifacts/report-verification.json。
// 运行：node report/verify.mjs

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROW_KIND,
  buildDisclosureReport,
  diagnoseMixedTable,
  legacyScanSum,
  sumCents,
  averageKnown,
  legacyAverageZeroFill,
  formatCents,
  summarizeExport,
  parseCsvObjects,
  caliberMonthlyTotals,
  detectCaliberCliff,
  restateCaliber,
  dualCaliberSeries,
  CALIBER_POLICY,
} from './src/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const artifactsDir = resolve(root, 'artifacts');
mkdirSync(artifactsDir, { recursive: true });

const checks = [];
function check(name, fn) {
  try {
    const value = fn();
    checks.push({ name, ok: true, value: value === undefined ? null : value });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    checks.push({ name, ok: false, error: String(err?.message ?? err) });
    console.log(`  FAIL  ${name} :: ${String(err?.message ?? err)}`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}
const closeTo = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

// ---- 固定事故数据集（确定性，不读随机） -------------------------------------

const incidentDetails = [
  { id: 'D1', month: '2026-01', category: 'electronics', amount_cents: 150000, phone: '13800138000', email: 'a@example.com' },
  { id: 'D2', month: '2026-01', category: 'electronics', amount_cents: 96000, phone: '13912345678', email: 'b@example.com' },
  { id: 'D3', month: '2026-01', category: 'apparel', amount_cents: 74000, phone: '13700001111', email: 'c@example.com' },
  { id: 'D4', month: '2026-01', category: 'apparel', amount_cents: 50000, phone: '13622223333', email: 'd@example.com' },
  { id: 'D5', month: '2026-02', category: 'electronics', amount_cents: 160000, phone: '13555556666', email: 'e@example.com' },
  { id: 'D6', month: '2026-02', category: 'electronics', amount_cents: 84000, phone: '13477778888', email: 'f@example.com' },
  { id: 'D7', month: '2026-02', category: 'apparel', amount_cents: 66000, phone: '13399990000', email: 'g@example.com' },
  { id: 'D8', month: '2026-02', category: 'apparel', amount_cents: 40000, phone: '13211112222', email: 'h@example.com' },
  { id: 'D9', month: '2026-03', category: 'electronics', amount_cents: 210000, phone: '13133334444', email: 'i@example.com' },
  { id: 'D10', month: '2026-03', category: 'apparel', amount_cents: 50000, phone: '13055556666', email: 'j@example.com' },
  { id: 'D11', month: '2026-03', category: 'shipping', amount_cents: 20000, phone: '13800000001', email: 'k@example.com' },
  { id: 'D12', month: '2026-03', category: 'electronics', amount_cents: null, phone: '13800000002', email: 'l@example.com' },
];

const straySubtotals = [
  { id: 'SUB-S1', row_label: '小计·华北', amount_cents: 60000 },
  { id: 'SUB-S2', row_label: '小计·华南', amount_cents: 50000 },
  { id: 'SUB-S3', row_label: '小计·华东', amount_cents: 20000 },
];
const contaminatedTable = [...incidentDetails, ...straySubtotals];

const caliberGoods = {
  '2025-10': 980000, '2025-11': 1020000, '2025-12': 1150000,
  '2026-01': 990000, '2026-02': 1050000, '2026-03': 1060000,
  '2026-04': 1080000, '2026-05': 1070000, '2026-06': 1100000,
};
function buildCaliberRows() {
  const out = [];
  for (const [month, goods] of Object.entries(caliberGoods)) {
    const cal = month < CALIBER_POLICY.switchPeriod ? 'v1' : 'v2';
    const electronics = Math.round(goods * 0.6);
    out.push({ month, category: 'electronics', amount_cents: electronics, caliber: cal });
    out.push({ month, category: 'apparel', amount_cents: goods - electronics, caliber: cal });
    if (month < '2026-03') out.push({ month, category: 'shipping', amount_cents: 180000, caliber: 'v1' });
  }
  return out;
}

console.log('==> report 故事级核验：披露报表分层修复');

// ---- 1. 事故复现：一成三虚增 ------------------------------------------------
const diag = diagnoseMixedTable(contaminatedTable, incidentDetails);
check('事故复现：干净明细合计 1,000,000 分（10,000.00 元），其中 1 行金额未知', () => {
  const s = sumCents(incidentDetails);
  assert(s.value === 1000000, `true total=${s.value}`);
  assert(s.known === 11 && s.unknown === 1, `known=${s.known} unknown=${s.unknown}`);
  return { trueTotalCents: s.value, displayYuan: formatCents(s.value), knownRows: s.known, unknownRows: s.unknown };
});

check('旧路径扫混表：1,130,000 分，虚增率恰好 13.00%', () => {
  assert(diag.legacyScannedCents === 1130000, `scanned=${diag.legacyScannedCents}`);
  assert(diag.overstatementCents === 130000, `over=${diag.overstatementCents}`);
  assert(closeTo(diag.inflationRate, 0.13), `inflation=${diag.inflationRate}`);
  return diag;
});

check('旧扫描函数本身不认识类型标记，反证分层必须在取数集合上强制', () => {
  assert(legacyScanSum(contaminatedTable) === 1130000);
  return { legacyScanSumsEveryRow: true };
});

// ---- 2. 分层与勾稽 ----------------------------------------------------------
const report = buildDisclosureReport(incidentDetails, {
  groupKeys: ['category'],
  pageSize: 5,
  maskRules: [
    { field: 'phone', strategy: 'phone' },
    { field: 'email', strategy: 'email' },
  ],
  secrets: [
    { field: 'phone', raw: '13800138000' },
    { field: 'email', raw: 'a@example.com' },
  ],
});

check('I1：分组视图里的明细与数据层是同一批对象引用，集合不多不少', () => {
  const viewDetails = report.groupView.viewRows.filter((r) => r.row_type !== ROW_KIND.SUBTOTAL
    && r.row_type !== ROW_KIND.GRAND_TOTAL);
  const refs = new Set(report.details);
  assert(viewDetails.length === report.details.length, `len ${viewDetails.length}`);
  assert(viewDetails.every((r) => refs.has(r)), '存在非同一引用的明细行');
  return { detailCount: viewDetails.length, sameReferences: true };
});

check('勾稽链：类别小计之和 = 页小计之和 = 总计 = 明细分合计 = 1,000,000 分', () => {
  const groupSum = report.groupView.subtotalRows.reduce((a, r) => a + r.amount_cents, 0);
  const pageSum = report.pagedReport.pages.reduce((a, p) => a + p.pageSubtotal.amount_cents, 0);
  const grand = report.groupView.grandTotal.amount_cents;
  assert(groupSum === 1000000, `groupSum=${groupSum}`);
  assert(pageSum === 1000000, `pageSum=${pageSum}`);
  assert(grand === 1000000, `grand=${grand}`);
  return { groupSubtotalSumCents: groupSum, pageSubtotalSumCents: pageSum, grandTotalCents: grand };
});

check('I 系列不变量审计（runDisclosureAudit）全部通过', () => {
  assert(report.audit.ok, report.audit.checks.filter((c) => !c.ok).map((c) => c.name).join('; '));
  return { total: report.audit.checks.length, passed: report.audit.checks.filter((c) => c.ok).length,
    checks: report.audit.checks.map((c) => ({ name: c.name, ok: c.ok })) };
});

// ---- 3. 导出：标记、合并单元格、CSV 往返 ------------------------------------
check('导出标记：12 明细 / 3 类别小计 / 1 总计，每行都有 row_type 与 row_label', () => {
  const counts = summarizeExport(report.groupedExport).rowCounts;
  assert(counts.detail === 12 && counts.subtotal === 3 && counts.grand_total === 1, JSON.stringify(counts));
  assert(report.groupedExport.every((r) => typeof r.row_type === 'string' && r.row_label));
  return counts;
});

check('CSV 往返：下游解析导出文件并按 row_type=detail 汇总，得到 10,000.00 元', () => {
  const parsed = parseCsvObjects(report.groupedCsv);
  const detailsFromCsv = parsed.filter((r) => r.row_type === ROW_KIND.DETAIL);
  const total = detailsFromCsv.reduce((a, r) => a + Number(r.amount_cents || 0), 0);
  assert(total === 1000000, `csv detail total=${total}`);
  return { csvRows: parsed.length, detailRows: detailsFromCsv.length, downstreamTotalCents: total,
    displayYuan: formatCents(total) };
});

check('合并单元格修复：CSV 中每条明细的 category 都有值，无空类别格', () => {
  const parsed = parseCsvObjects(report.groupedCsv);
  const blank = parsed.filter((r) => r.row_type === ROW_KIND.DETAIL && !r.category);
  assert(blank.length === 0, `blank category rows=${blank.length}`);
  const electronics = parsed.filter((r) => r.row_type === ROW_KIND.DETAIL && r.category === 'electronics').length;
  assert(electronics === 6, `electronics rows=${electronics}`);
  return { blankCategoryCells: 0, electronicsRepeated: electronics };
});

check('对照证据：下游若不过滤类型、整张 CSV 求和会得到 3,000,000 分（三倍）', () => {
  const parsed = parseCsvObjects(report.groupedCsv);
  const all = parsed.reduce((a, r) => a + Number(r.amount_cents || 0), 0);
  assert(all === 3000000, `all rows sum=${all}`);
  return { naiveAllRowsCents: all, correctDetailOnlyCents: 1000000 };
});

check('脱敏在数据层：导出文件中手机号/邮箱原值均不存在，掩码值存在', () => {
  assert(!report.groupedCsv.includes('13800138000'), '手机号原值泄漏');
  assert(!report.groupedCsv.includes('a@example.com'), '邮箱原值泄漏');
  assert(report.groupedCsv.includes('138****8000'), '缺少手机号掩码');
  assert(report.groupedCsv.includes('a***@example.com'), '缺少邮箱掩码');
  return { phoneD1: report.details[0].phone, emailD1: report.details[0].email };
});

// ---- 4. 分页标签 ------------------------------------------------------------
check('分页：三页页小计为 5300/4500/200 元，末页 200 元不是全量 10,000 元', () => {
  const pages = report.pagedReport.pages.map((p) => ({
    page: p.page,
    subtotalYuan: formatCents(p.pageSubtotal.amount_cents),
    label: p.pageSubtotal.row_label,
  }));
  assert(report.pagedReport.pages.map((p) => p.pageSubtotal.amount_cents).join(',') === '530000,450000,20000');
  assert(report.pagedReport.grandTotal.amount_cents === 1000000);
  assert(report.pagedReport.grandTotal.row_label.includes('总计（全量明细，共 12 行）'));
  assert(report.pagedReport.pages[2].pageSubtotal.row_label.includes('第 3 页 / 共 3 页'));
  return { pages, grandLabel: report.pagedReport.grandTotal.row_label, grandYuan: formatCents(1000000) };
});

// ---- 5. 精度 ----------------------------------------------------------------
check('精度：200,000 条分单位明细的整数和与逐条相加完全相等', () => {
  const rows = Array.from({ length: 200000 }, (_, i) => ({ c: ((i * 37) % 997) + 1 }));
  const exact = rows.reduce((a, r) => a + r.c, 0);
  assert(sumCents(rows, 'c').value === exact, '整数求和不一致');
  const yuanFloat = rows.reduce((a, r) => a + r.c / 100, 0);
  return { exactCents: exact, exactYuanText: formatCents(exact), floatYuanSum: yuanFloat,
    floatNoiseYuan: yuanFloat - exact / 100 };
});

// ---- 6. 空值 ---------------------------------------------------------------
check('空值语义：[100, 未知, 300] 的正确均值是 200（只算两条已知），零填充是 133.33', () => {
  const vals = [{ v: 100 }, { v: null }, { v: 300 }];
  const correct = averageKnown(vals, 'v');
  const zeroFill = legacyAverageZeroFill(vals, 'v');
  assert(correct.mean === 200 && correct.known === 2 && correct.unknown === 1, JSON.stringify(correct));
  assert(closeTo(zeroFill, 400 / 3), `zeroFill=${zeroFill}`);
  return { correctMeanCents: correct.mean, known: correct.known, unknown: correct.unknown,
    legacyZeroFillMean: zeroFill };
});

// ---- 7. 口径变更 ------------------------------------------------------------
const caliberMonthly = caliberMonthlyTotals(buildCaliberRows());
const cliffs = detectCaliberCliff(caliberMonthly);
check('口径事故：不回溯时切换月 2026-03 检出 13.82% 陡降，归因口径切换', () => {
  assert(cliffs.length === 1, `cliffs=${cliffs.length}`);
  const c = cliffs[0];
  assert(c.period === '2026-03' && c.attributedTo === 'caliber_switch');
  assert(closeTo(c.dropRatio, (1230000 - 1060000) / 1230000), `drop=${c.dropRatio}`);
  return c;
});

check('口径修复 A：历史回溯到 v2（剔除运费）后陡降消失，2 月→3 月增长 0.95%', () => {
  const restated = restateCaliber(buildCaliberRows(), (r) => (r.category === 'shipping' ? null : {}));
  const monthly = caliberMonthlyTotals(restated);
  assert(detectCaliberCliff(monthly).length === 0, '回溯后仍有陡降');
  const feb = monthly.find((m) => m.period === '2026-02');
  const mar = monthly.find((m) => m.period === '2026-03');
  const growth = (mar.totalCents - feb.totalCents) / feb.totalCents;
  assert(closeTo(growth, 10000 / 1050000), `growth=${growth}`);
  return { febCents: feb.totalCents, marCents: mar.totalCents, momGrowth: growth };
});

check('口径修复 B：新旧并存窗口（2026-03/04）每个期间 v1、v2 两个版本都可查', () => {
  const dualRows = [];
  for (const month of CALIBER_POLICY.dualRunPeriods) {
    dualRows.push({ month, category: 'goods', amount_cents: 1060000, caliber: 'v2' });
    dualRows.push({ month, category: 'goods', amount_cents: 1060000, caliber: 'v1' });
    dualRows.push({ month, category: 'shipping', amount_cents: 180000, caliber: 'v1' });
  }
  const series = dualCaliberSeries(dualRows);
  assert(series.length === 2 && series.every((s) => s.v1 === 1240000 && s.v2 === 1060000), JSON.stringify(series));
  return { policy: CALIBER_POLICY, series };
});

// ---- 证据落盘 ---------------------------------------------------------------
const passed = checks.filter((c) => c.ok).length;
const evidence = {
  task: 'report-disclosure-layering',
  uid: 'reczz28iA15GBN9R',
  story: '对外披露销售额虚增一成三：小计行混入明细汇总；导出重复、合并空格、分页小计、精度、空值、口径、脱敏八类问题',
  generatedAt: new Date().toISOString(),
  node: process.version,
  incident: {
    trueTotalCents: diag.trueTotalCents,
    legacyScannedCents: diag.legacyScannedCents,
    overstatementCents: diag.overstatementCents,
    inflationRate: diag.inflationRate,
  },
  summary: { total: checks.length, passed, failed: checks.length - passed },
  checks,
};
const evidencePath = resolve(artifactsDir, 'report-verification.json');
writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

console.log('');
console.log(`==> ${passed}/${checks.length} 项核验通过；证据已写入 ${evidencePath}`);
if (passed !== checks.length) {
  console.error('report/verify.mjs: 存在失败核验项');
  process.exit(1);
}
console.log('report/verify.mjs: 全部通过');
