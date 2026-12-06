
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dimensions, aggregate, drill, pickColumns,
  ROW_KIND, TYPE_COLUMN, LABEL_COLUMN,
  rowKind, isDetailRow, detailRows, partitionRows, countRowKinds,
  yuanToCents, formatCents, sumCents, findNonIntegerCents, isMissingValue,
  averageKnown, legacyAverageZeroFill, summarizeDetails,
  subtotalLabel, pageSubtotalLabel, grandTotalLabel,
  paginate, buildPagedReport, buildGroupedView,
  toExportRows, summarizeExport, buildExportColumns, toCsv, parseCsvObjects, fillMergedKeys,
  CALIBER_POLICY, tagCaliber, caliberForPeriod, restateCaliber,
  caliberMonthlyTotals, momByCaliber, dualCaliberSeries, detectCaliberCliff,
  maskRowsAtDataLayer,
  legacyScanSum, diagnoseMixedTable, runDisclosureAudit, buildDisclosureReport,
} from '../src/report.mjs';

const rows = [
  { region: 'n', cat: 'a', amount: 10 },
  { region: 'n', cat: 'b', amount: 20 },
  { region: 's', cat: 'a', amount: 30 },
];
test('按单维度分组', () => {
  assert.equal(dimensions(rows, ['region']).length, 2);
});
test('按多维度分组', () => {
  assert.equal(dimensions(rows, ['region', 'cat']).length, 3);
});
test('聚合求和', () => {
  const r = aggregate(rows, ['region'], { total: (rs) => rs.reduce((a, b) => a + b.amount, 0) });
  assert.equal(r.rows.find((x) => x.region === 'n').total, 30);
});
test('汇总行单独给', () => {
  const r = aggregate(rows, ['region'], { total: (rs) => rs.reduce((a, b) => a + b.amount, 0) });
  assert.equal(r.total.total, 60);
});
test('维度值带在结果里', () => {
  const r = aggregate(rows, ['region'], { c: (rs) => rs.length });
  assert.ok(r.rows[0].region);
});
test('下钻筛选', () => {
  assert.equal(drill(rows, 'region', 'n').length, 2);
});
test('下钻无结果', () => {
  assert.equal(drill(rows, 'region', 'x').length, 0);
});
test('导出裁剪列', () => {
  assert.deepEqual(Object.keys(pickColumns(rows, ['region'])[0]), ['region']);
});
test('不存在的列被跳过', () => {
  assert.deepEqual(Object.keys(pickColumns(rows, ['nope'])[0]), []);
});

// ===========================================================================
// 对外披露报表事故回归：小计混入汇总、导出重复、合并空格、分页小计、
// 分单位精度、空值语义、口径变更、数据层脱敏。
// 金额字段 amount_cents 单位为分（整数）。
// ===========================================================================

// 事故明细：12 条，已知金额合计 1,000,000 分（10,000.00 元）；D12 金额未知。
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

// 旧报表物理表里混着的三条小计行（出报表时插入、又被汇总扫到），合计 130,000 分。
const straySubtotals = [
  { id: 'SUB-S1', row_label: '小计·华北', amount_cents: 60000 },
  { id: 'SUB-S2', row_label: '小计·华南', amount_cents: 50000 },
  { id: 'SUB-S3', row_label: '小计·华东', amount_cents: 20000 },
];
const contaminatedTable = [...incidentDetails, ...straySubtotals];

test('行类型：无标记的源头行按明细，显式标记按标记', () => {
  assert.equal(rowKind({}), ROW_KIND.DETAIL);
  assert.equal(rowKind({ row_type: 'subtotal' }), ROW_KIND.SUBTOTAL);
  assert.ok(isDetailRow({ row_type: 'detail' }));
  assert.equal(detailRows([{ a: 1 }, { row_type: 'subtotal' }, { row_type: 'grand_total' }]).length, 1);
});

test('partitionRows 把混排行按类型拆开', () => {
  const p = partitionRows([
    { id: 1 },
    { row_type: 'subtotal' },
    { row_type: 'page_subtotal' },
    { row_type: 'grand_total' },
    { row_type: 'weird' },
  ]);
  assert.equal(p.detail.length, 1);
  assert.equal(p.subtotal.length, 1);
  assert.equal(p.page_subtotal.length, 1);
  assert.equal(p.grand_total.length, 1);
  assert.equal(p.unknown.length, 1);
  assert.deepEqual(countRowKinds([{ row_type: 'detail' }, { row_type: 'subtotal' }]),
    { detail: 1, subtotal: 1, page_subtotal: 0, grand_total: 0, unknown: 0 });
});

test('事故复现：旧的全表扫描把小计算进销售额，虚增恰好一成三', () => {
  assert.equal(legacyScanSum(contaminatedTable, 'amount_cents'), 1130000);
  const d = diagnoseMixedTable(contaminatedTable, incidentDetails);
  assert.equal(d.trueTotalCents, 1000000);
  assert.equal(d.legacyScannedCents, 1130000);
  assert.equal(d.overstatementCents, 130000);
  assert.ok(Math.abs(d.inflationRate - 0.13) < 1e-12);
});

test('分层后：分组视图插入小计，但参与计算的明细集合与原集合是同一批对象', () => {
  const view = buildGroupedView(incidentDetails, ['category']);
  assert.equal(view.subtotalRows.length, 3);
  assert.equal(view.grandTotal.amount_cents, 1000000);
  const viewDetails = view.viewRows.filter(isDetailRow);
  assert.equal(viewDetails.length, incidentDetails.length);
  const sourceRefs = new Set(incidentDetails);
  assert.ok(viewDetails.every((r) => sourceRefs.has(r)));
  // 类别小计：electronics 已知 6 行合计 700000（D12 未知不计），apparel 280000，shipping 20000。
  const byCat = Object.fromEntries(view.subtotalRows.map((r) => [r.category, r.amount_cents]));
  assert.deepEqual(byCat, { electronics: 700000, apparel: 280000, shipping: 20000 });
  assert.equal(view.subtotalRows.reduce((a, r) => a + r.amount_cents, 0), 1000000);
});

test('展示视图回流计算：按类型过滤后合计正确；不过滤则三倍重复', () => {
  const view = buildGroupedView(incidentDetails, ['category']);
  const exportRows = toExportRows(view, { keys: ['category'] });
  assert.equal(summarizeExport(exportRows).totalCents, 1000000);
  const naiveAll = exportRows.reduce((a, r) => a + (Number(r.amount_cents) || 0), 0);
  assert.equal(naiveAll, 3000000);
});

test('金额精度：元转分取整、分上整数求和、格式化两位小数', () => {
  assert.equal(yuanToCents(10.01), 1001);
  assert.equal(yuanToCents(0.3), 30);
  const s = sumCents(incidentDetails);
  assert.equal(s.value, 1000000);
  assert.equal(s.known, 11);
  assert.equal(s.unknown, 1);
  assert.equal(formatCents(1000000), '10,000.00');
  assert.equal(formatCents(15), '0.15');
  assert.equal(formatCents(-1234567), '-12,345.67');
  assert.equal(formatCents(200), '2.00');
});

test('金额精度：两万条分单位明细的整数和与逐条相加完全一致', () => {
  const rows = Array.from({ length: 20000 }, (_, i) => ({ c: ((i * 37) % 997) + 1 }));
  const exact = rows.reduce((a, r) => a + r.c, 0);
  assert.equal(sumCents(rows, 'c').value, exact);
  assert.equal(formatCents(exact), `${Math.floor(exact / 100).toLocaleString('en-US')}.${String(exact % 100).padStart(2, '0')}`);
});

test('金额精度：非整数分与非数值被标为 invalid', () => {
  const bad = findNonIntegerCents([{ a: 100 }, { a: 1.5 }, { a: 'x' }, { a: null }], 'a');
  assert.equal(bad.length, 2);
  const s = sumCents([{ a: 100 }, { a: 1.5 }, { a: 'x' }], 'a');
  assert.equal(s.value, 100);
  assert.equal(s.invalid, 2);
  assert.equal(s.known, 1);
});

test('空值语义：null/undefined/空串都是未知，0 是已知零', () => {
  assert.ok(isMissingValue(null));
  assert.ok(isMissingValue(undefined));
  assert.ok(isMissingValue(''));
  assert.ok(!isMissingValue(0));
  assert.ok(!isMissingValue('0'));
});

test('空值语义：平均值只在已知值上计算，未知条单独计数', () => {
  const r = averageKnown([{ v: 100 }, { v: null }, { v: 300 }], 'v');
  assert.equal(r.mean, 200);
  assert.equal(r.known, 2);
  assert.equal(r.unknown, 1);
  assert.equal(averageKnown([{ v: null }, { v: undefined }], 'v').mean, null);
  // 旧算法把未知折成 0：均值 400/3，和正确均值 200 完全不同。
  assert.ok(Math.abs(legacyAverageZeroFill([{ v: 100 }, { v: null }, { v: 300 }], 'v') - 400 / 3) < 1e-12);
});

test('标准汇总：分组与总计都报告未知金额行数', () => {
  const r = summarizeDetails(incidentDetails, ['category']);
  assert.equal(r.total.amount_cents, 1000000);
  assert.equal(r.total.unknown_amount_rows, 1);
  const electronics = r.rows.find((x) => x.category === 'electronics');
  assert.equal(electronics.amount_cents, 700000);
  assert.equal(electronics.unknown_amount_rows, 1);
  assert.equal(electronics.detail_count, 6);
});

test('分页：切片、页码与页大小', () => {
  const pages = paginate(incidentDetails, 5);
  assert.deepEqual(pages.map((p) => p.rows.length), [5, 5, 2]);
  assert.equal(pages[0].start, 1);
  assert.equal(pages[2].end, 12);
  assert.equal(pages[2].totalPages, 3);
  // 页大小非法时兜底为 1：三条数据分成三页，不抛异常。
  assert.deepEqual(paginate([1, 2, 3], 0).map((p) => p.rows.length), [1, 1, 1]);
  assert.equal(paginate([1, 2, 3], 10).length, 1);
});

test('分页：每页页小计只算本页，页小计之和等于全量总计', () => {
  const rep = buildPagedReport(incidentDetails, { pageSize: 5 });
  assert.deepEqual(rep.pages.map((p) => p.pageSubtotal.amount_cents), [530000, 450000, 20000]);
  const pageSum = rep.pages.reduce((a, p) => a + p.pageSubtotal.amount_cents, 0);
  assert.equal(pageSum, rep.grandTotal.amount_cents);
  assert.equal(rep.totalCents, 1000000);
});

test('分页：最后一页的页小计是 200 元，绝不能当成 10,000 元的全量总计', () => {
  const rep = buildPagedReport(incidentDetails, { pageSize: 5 });
  const last = rep.pages.at(-1).pageSubtotal;
  assert.equal(last.amount_cents, 20000);
  assert.notEqual(last.amount_cents, rep.grandTotal.amount_cents);
  assert.equal(rep.grandTotal.amount_cents, 1000000);
});

test('标签文案：类别小计、页小计、总计的作用域文字一眼可分', () => {
  assert.equal(subtotalLabel(['category'], { category: 'electronics' }), '小计（category=electronics）');
  assert.equal(pageSubtotalLabel(3, 3, 2), '页小计（第 3 页 / 共 3 页，仅含本页 2 行）');
  assert.equal(grandTotalLabel(12), '总计（全量明细，共 12 行）');
  const rep = buildPagedReport(incidentDetails, { pageSize: 5 });
  assert.ok(rep.pages[0].pageSubtotal.row_label.includes('页小计'));
  assert.ok(rep.grandTotal.row_label.includes('总计（全量明细'));
});

test('导出：每一行都带显式 row_type，类型计数正确', () => {
  const view = buildGroupedView(incidentDetails, ['category']);
  const rows = toExportRows(view, { keys: ['category'] });
  assert.ok(rows.every((r) => [ROW_KIND.DETAIL, ROW_KIND.SUBTOTAL, ROW_KIND.GRAND_TOTAL].includes(r[TYPE_COLUMN])));
  assert.deepEqual(countRowKinds(rows), { detail: 12, subtotal: 3, page_subtotal: 0, grand_total: 1, unknown: 0 });
  assert.ok(rows.every((r) => typeof r[LABEL_COLUMN] === 'string' && r[LABEL_COLUMN].length > 0));
});

test('导出：类别列在每条明细上重复，不存在合并单元格留下的空值', () => {
  const view = buildGroupedView(incidentDetails, ['category']);
  const rows = toExportRows(view, { keys: ['category'] }).filter((r) => r[TYPE_COLUMN] === ROW_KIND.DETAIL);
  assert.ok(rows.every((r) => ['electronics', 'apparel', 'shipping'].includes(r.category)));
  assert.equal(rows.filter((r) => r.category === 'electronics').length, 6);
  assert.equal(rows.filter((r) => r.category === 'apparel').length, 5);
});

test('导出：缺失维度在导出时显式补「未知」而不是留空', () => {
  const rows = toExportRows([{ id: 1, amount_cents: 100 }], { keys: ['category'] });
  assert.equal(rows[0].category, '未知');
  assert.equal(rows[0][TYPE_COLUMN], 'detail');
});

test('导出 CSV：表头、CRLF 与逗号引号转义正确', () => {
  const csv = toCsv([{ a: 'x,y', b: 'q"w' }, { a: 'line\nbreak', b: 1 }], ['a', 'b']);
  assert.ok(csv.startsWith('a,b\r\n'));
  assert.ok(csv.includes('"x,y","q""w"'));
  assert.ok(csv.includes('"line\nbreak",1'));
  const cols = buildExportColumns([{ row_type: 'detail', row_label: '明细', category: 'a', amount_cents: 1 }], ['category']);
  assert.deepEqual(cols.slice(0, 3), ['row_type', 'row_label', 'category']);
});

test('导出 CSV 往返：下游读文件后按 row_type 过滤汇总，数字与披露一致', () => {
  const rep = buildDisclosureReport(incidentDetails, { groupKeys: ['category'], pageSize: 5 });
  const parsed = parseCsvObjects(rep.groupedCsv);
  assert.equal(parsed[0].row_type, 'detail');
  const detailsFromFile = parsed.filter((r) => r.row_type === ROW_KIND.DETAIL);
  const totalFromFile = detailsFromFile.reduce((a, r) => a + Number(r.amount_cents || 0), 0);
  assert.equal(totalFromFile, 1000000);
  // 旧下游不过滤会把小计与总计也加进去。
  const allFromFile = parsed.reduce((a, r) => a + Number(r.amount_cents || 0), 0);
  assert.equal(allFromFile, 3000000);
  // 引号转义往返不丢字段。
  const back = parseCsvObjects(toCsv([{ a: 'x,y"z', b: '正常' }], ['a', 'b']));
  assert.equal(back[0].a, 'x,y"z');
  assert.equal(back[0].b, '正常');
});

test('导出消费：下游按 detail 过滤汇总得到披露数字', () => {
  const rep = buildDisclosureReport(incidentDetails, { groupKeys: ['category'], pageSize: 5 });
  const downstream = summarizeExport(rep.groupedExport);
  assert.equal(downstream.totalCents, 1000000);
  assert.equal(downstream.detailCount, 12);
  assert.equal(downstream.unknown, 1);
});

test('历史合并单元格文件：fillMergedKeys 把首行值向下补齐', () => {
  const sparse = [
    { category: 'electronics', v: 1 },
    { category: null, v: 2 },
    { category: '', v: 3 },
    { category: 'apparel', v: 4 },
    { category: null, v: 5 },
  ];
  const filled = fillMergedKeys(sparse, ['category']);
  assert.equal(filled[1].category, 'electronics');
  assert.equal(filled[2].category, 'electronics');
  assert.equal(filled[4].category, 'apparel');
  // 原数组不被修改
  assert.equal(sparse[1].category, null);
});

// ---- 口径版本 ----

// 口径事故序列：2026-03 结账切换，v1 含运费收入，v2 不含；业务本身平稳。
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

test('口径：切换时点由结账周期政策决定，数据可打版本标记', () => {
  assert.equal(CALIBER_POLICY.switchPeriod, '2026-03');
  assert.equal(caliberForPeriod('2026-02'), 'v1');
  assert.equal(caliberForPeriod('2026-03'), 'v2');
  const tagged = tagCaliber([{ id: 1 }, { id: 2, caliber: 'v2' }], 'v1');
  assert.equal(tagged[0].caliber, 'v1');
  assert.equal(tagged[1].caliber, 'v2');
});

test('口径事故：不回溯时切换月出现 13.8% 的假陡降并被识别为口径切换', () => {
  const monthly = caliberMonthlyTotals(buildCaliberRows());
  const cliffs = detectCaliberCliff(monthly);
  assert.equal(cliffs.length, 1);
  assert.equal(cliffs[0].period, '2026-03');
  assert.equal(cliffs[0].fromCaliber, 'v1');
  assert.equal(cliffs[0].toCaliber, 'v2');
  assert.ok(Math.abs(cliffs[0].dropRatio - (1230000 - 1060000) / 1230000) < 1e-12);
  assert.equal(cliffs[0].attributedTo, 'caliber_switch');
});

test('口径修复：回溯历史到新口径（剔除运费）后序列平稳、无陡降', () => {
  const restated = restateCaliber(buildCaliberRows(), (r) => (r.category === 'shipping' ? null : {}));
  assert.ok(restated.every((r) => r.caliber === 'v2'));
  assert.equal(restated.filter((r) => r.category === 'shipping').length, 0);
  const monthly = caliberMonthlyTotals(restated);
  assert.equal(detectCaliberCliff(monthly).length, 0);
  const feb = monthly.find((m) => m.period === '2026-02');
  const mar = monthly.find((m) => m.period === '2026-03');
  assert.equal(feb.totalCents, 1050000);
  assert.equal(mar.totalCents, 1060000);
});

test('口径：跨版本相邻月份的环比标记为不可比，不给出误导性增长率', () => {
  const mom = momByCaliber(caliberMonthlyTotals(buildCaliberRows()));
  const marV2 = mom.find((m) => m.period === '2026-03' && m.caliber === 'v2');
  assert.equal(marV2.comparable, false);
  assert.equal(marV2.growth, null);
  const febV1 = mom.find((m) => m.period === '2026-02' && m.caliber === 'v1');
  assert.ok(febV1.comparable);
  assert.ok(Math.abs(febV1.growth - (1230000 - 1170000) / 1170000) < 1e-12);
});

test('口径：新旧并存窗口内每个期间两个版本都能取到', () => {
  const dualRows = [];
  for (const month of ['2026-03', '2026-04']) {
    dualRows.push({ month, category: 'goods', amount_cents: 1060000, caliber: 'v2' });
    dualRows.push({ month, category: 'goods', amount_cents: 1060000, caliber: 'v1' });
    dualRows.push({ month, category: 'shipping', amount_cents: 180000, caliber: 'v1' });
  }
  const series = dualCaliberSeries(dualRows);
  assert.deepEqual(series.map((s) => s.period), ['2026-03', '2026-04']);
  assert.equal(series[0].v1, 1240000);
  assert.equal(series[0].v2, 1060000);
});

// ---- 数据层脱敏 ----

test('权限：脱敏在数据层完成，导出 CSV 里没有原值', () => {
  const rep = buildDisclosureReport(incidentDetails, {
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
  assert.ok(rep.audit.ok, rep.audit.checks.filter((c) => !c.ok).map((c) => c.name).join(';'));
  assert.ok(!rep.groupedCsv.includes('13800138000'));
  assert.ok(!rep.groupedCsv.includes('a@example.com'));
  assert.ok(rep.groupedCsv.includes('138****8000'));
  assert.ok(rep.groupedCsv.includes('a***@example.com'));
});

test('权限：展示与导出消费同一份脱敏数据，脱敏只发生一次', () => {
  const rep = buildDisclosureReport(incidentDetails, {
    groupKeys: ['category'],
    maskRules: [{ field: 'phone', strategy: 'phone' }],
  });
  const detailD1 = rep.details.find((r) => r.id === 'D1');
  const exportD1 = rep.groupedExport.find((r) => r.id === 'D1');
  assert.equal(detailD1.phone, '138****8000');
  assert.equal(exportD1.phone, detailD1.phone);
  assert.equal(rep.groupView.viewRows.find((r) => r.id === 'D1').phone, '138****8000');
});

test('权限：姓名策略保留首字，空值字段跳过脱敏', () => {
  const out = maskRowsAtDataLayer([
    { name: '张三', phone: '13800138000', note: null },
    { name: 'O', phone: null, note: '' },
  ], [
    { field: 'name', strategy: 'name' },
    { field: 'phone', strategy: 'phone' },
  ]);
  assert.equal(out[0].name, '张*'); // 两个字的名字：保留姓，名字一个字替换为一颗星
  assert.equal(maskRowsAtDataLayer([{ name: '王小明' }], [{ field: 'name', strategy: 'name' }])[0].name, '王**');
  assert.equal(out[0].phone, '138****8000');
  assert.equal(out[1].name, 'O');
  assert.equal(out[1].phone, null);
});

// ---- 端到端核验 ----

test('端到端：修复后的完整管线审计全部通过', () => {
  const rep = buildDisclosureReport(incidentDetails, { groupKeys: ['category'], pageSize: 5 });
  assert.equal(rep.audit.ok, true);
  assert.ok(rep.audit.checks.length >= 10);
  assert.ok(rep.audit.checks.every((c) => c.ok));
  // 分页导出同样可按类型过滤回正确数字。
  assert.equal(summarizeExport(rep.pagedExport).totalCents, 1000000);
});

test('核验：导出缺少显式 row_type 标记时审计判失败', () => {
  const audit = runDisclosureAudit({
    details: incidentDetails,
    exportRows: [{ amount_cents: 1000000 }],
    keys: [],
  });
  assert.equal(audit.ok, false);
  assert.ok(audit.checks.some((c) => c.name.includes('row_type') && !c.ok));
});

test('核验：导出明细维度留空时审计判失败', () => {
  const exportRows = toExportRows(buildGroupedView(incidentDetails, ['category']), { keys: ['category'] });
  // 人为把一条明细的类别清空，模拟合并单元格漏值。
  const target = exportRows.find((r) => r.id === 'D1');
  target.category = '';
  const audit = runDisclosureAudit({ details: incidentDetails, exportRows, keys: ['category'] });
  assert.equal(audit.ok, false);
  assert.ok(audit.checks.some((c) => c.name.includes('空单元格') && !c.ok));
});

