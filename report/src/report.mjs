
// 报表：维度组合、指标聚合、下钻、导出裁剪
//
// 本模块分三层，三层之间的边界由常量与函数强制：
//   数据层  原始明细行。唯一允许参与计算的记录集合，记为 DETAIL。
//   展示层  在明细之上临时算出的类别小计 / 页小计 / 总计，只用于页面与打印，
//           每行带显式 row_type 标记，绝不写回数据层。
//   导出层  把展示模型拍平成表，每行带 row_type 与 row_label，维度列逐行重复，
//           下游按 row_type === 'detail' 过滤后再汇总。
//
// 七条不变量（report/test/report.test.mjs 与 report/verify.mjs 共同锁定）：
//   I1 计算集合恒等于原始明细集合；展示层插入的汇总行不进入任何求和。
//   I2 金额在分（整数）上求和，元只在展示与格式化边界换算。
//   I3 空值含义是「未知」，不折成 0；平均值只在已知值上计算并报告未知条数。
//   I4 导出每行带类型标记；合并单元格被禁止，维度值宁可逐行重复也不留空。
//   I5 页小计只覆盖本页，总计覆盖全量明细；标签文案标明作用域，一眼可分。
//   I6 口径版本随每条数据携带；跨版本比较要么回溯到同一版本，要么分版本并列。
//   I7 脱敏在数据层完成，展示层与导出层消费同一份已脱敏数据，不做二次处理。

import { maskPhone, maskEmail, maskId, maskCard } from '../../mask/src/mask.mjs';

// ---------------------------------------------------------------------------
// 既有基础能力（保持原契约，旧测试不变）
// ---------------------------------------------------------------------------

export function dimensions(rows, keys) {
  const out = new Map();
  for (const r of rows) {
    const k = keys.map((x) => String(r[x] ?? '')).join('|');
    if (!out.has(k)) out.set(k, { key: k, rows: [] });
    out.get(k).rows.push(r);
  }
  return [...out.values()];
}

// 聚合：每个维度组合算一次，汇总行不能混在明细里
export function aggregate(rows, keys, metrics) {
  const groups = dimensions(rows, keys);
  const out = groups.map((g) => {
    const rec = {};
    keys.forEach((k) => { rec[k] = g.rows[0][k]; });
    for (const [name, fn] of Object.entries(metrics)) rec[name] = fn(g.rows);
    return rec;
  });
  const total = {};
  for (const [name, fn] of Object.entries(metrics)) total[name] = fn(rows);
  return { rows: out, total };
}

// 下钻：点某个维度值时给它加一层
export function drill(rows, key, value) {
  return rows.filter((r) => String(r[key]) === String(value));
}

// 导出：列太多会撑破表格，要按「用户选择的列」裁剪而不是全导出
export function pickColumns(rows, columns) {
  return rows.map((r) => {
    const o = {};
    for (const c of columns) if (c in r) o[c] = r[c];
    return o;
  });
}

// ---------------------------------------------------------------------------
// 行类型：数据层与展示层的分界标记
// ---------------------------------------------------------------------------

export const ROW_KIND = Object.freeze({
  DETAIL: 'detail',               // 原始明细：唯一可计算的行
  SUBTOTAL: 'subtotal',           // 类别小计：展示层临时插入
  PAGE_SUBTOTAL: 'page_subtotal', // 页小计：只覆盖当前分页
  GRAND_TOTAL: 'grand_total',     // 总计：覆盖全量明细
});

export const TYPE_COLUMN = 'row_type';
export const LABEL_COLUMN = 'row_label';

const KIND_VALUES = new Set(Object.values(ROW_KIND));

// 没有类型标记的行按原始明细对待：源头明细表本来就没有标记，
// 标记是在展示/导出边界加上的，不能靠猜把脏表里的汇总行过滤掉。
export function rowKind(row) {
  const k = row?.[TYPE_COLUMN];
  return k == null || k === '' ? ROW_KIND.DETAIL : String(k);
}

export function isDetailRow(row) {
  return rowKind(row) === ROW_KIND.DETAIL;
}

// 参与计算的记录集合：只留明细。
export function detailRows(rows) {
  return (rows ?? []).filter(isDetailRow);
}

// 把一张混排行按类型拆开，用于核验与诊断。
export function partitionRows(rows) {
  const p = { detail: [], subtotal: [], page_subtotal: [], grand_total: [], unknown: [] };
  for (const r of rows ?? []) {
    const k = rowKind(r);
    if (KIND_VALUES.has(k)) p[k].push(r);
    else p.unknown.push(r);
  }
  return p;
}

export function countRowKinds(rows) {
  const counts = { detail: 0, subtotal: 0, page_subtotal: 0, grand_total: 0, unknown: 0 };
  for (const r of rows ?? []) {
    const k = rowKind(r);
    counts[KIND_VALUES.has(k) ? k : 'unknown']++;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// 金额精度：分（整数）上求和，元只出现在展示边界
// ---------------------------------------------------------------------------

// 元 -> 分：先乘 100 再四舍五入，杜绝 10.01 * 100 的浮点尾数带进整数账。
export function yuanToCents(yuan) {
  return Math.round(Number(yuan) * 100);
}

// 分 -> 元（数值）。只用于把结果交给展示，禁止把它的返回值再喂回求和。
export function centsToYuan(cents) {
  return Number(cents) / 100;
}

// 分 -> 可读金额字符串，例如 1234567 -> "12,345.67"。
export function formatCents(cents, { grouping = true, sign = false } = {}) {
  const n = Number(cents);
  if (!Number.isFinite(n)) return '';
  const negative = n < 0;
  const abs = Math.abs(Math.trunc(n));
  const yuan = Math.floor(abs / 100);
  const fen = abs % 100;
  let body = String(yuan);
  if (grouping) body = body.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const prefix = negative ? '-' : sign && n > 0 ? '+' : '';
  return `${prefix}${body}.${String(fen).padStart(2, '0')}`;
}

export function isMissingValue(v) {
  return v === null || v === undefined || v === '';
}

// 金额合计的唯一正确入口：在分上做整数累加。
// 空值记为 unknown（未知），不按 0 入账；非整数/非数值记为 invalid，
// 数据契约要求金额字段是整数分，invalid 出现说明上游数据坏了。
export function sumCents(rows, field = 'amount_cents') {
  let value = 0;
  let known = 0;
  let unknown = 0;
  let invalid = 0;
  for (const r of rows ?? []) {
    const v = r?.[field];
    if (isMissingValue(v)) { unknown++; continue; }
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isSafeInteger(n)) { invalid++; continue; }
    value += n;
    known++;
  }
  return { value, known, unknown, invalid };
}

// 找出金额字段里不是整数分的行，供数据质量核验使用。
export function findNonIntegerCents(rows, field = 'amount_cents') {
  const bad = [];
  (rows ?? []).forEach((r, i) => {
    const v = r?.[field];
    if (isMissingValue(v)) return;
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isSafeInteger(n)) bad.push({ index: i, id: r?.id ?? null, value: v });
  });
  return bad;
}

// ---------------------------------------------------------------------------
// 空值语义：未知 != 零
// ---------------------------------------------------------------------------

// 平均值只在已知值上计算；没有任何已知值时 mean 返回 null，
// 调用方必须把「无法计算」展示出来，而不是得到 0。
export function averageKnown(rows, field) {
  let sum = 0;
  let known = 0;
  let unknown = 0;
  for (const r of rows ?? []) {
    const v = r?.[field];
    if (isMissingValue(v)) { unknown++; continue; }
    const n = Number(v);
    if (!Number.isFinite(n)) { unknown++; continue; }
    sum += n;
    known++;
  }
  return { mean: known > 0 ? sum / known : null, sum, known, unknown };
}

// 旧口径对照：把空值和非数值一律折成 0 再平均。事故里的错误算法，
// 只用于测试与 verify 量化差异，披露管线不得调用。
export function legacyAverageZeroFill(rows, field) {
  const vals = (rows ?? []).map((r) => {
    const n = Number(r?.[field]);
    return Number.isFinite(n) ? n : 0;
  });
  if (!vals.length) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

// ---------------------------------------------------------------------------
// 披露口径的标准汇总：只吃明细，按分求和，空值显式计数
// ---------------------------------------------------------------------------

export function summarizeDetails(details, groupKeys = [], opts = {}) {
  const amountField = opts.amountField ?? 'amount_cents';
  const groups = dimensions(details, groupKeys);
  const rows = groups.map((g) => {
    const rec = {};
    for (const k of groupKeys) rec[k] = g.rows[0][k];
    const sum = sumCents(g.rows, amountField);
    const avg = averageKnown(g.rows, amountField);
    rec[amountField] = sum.value;
    rec.detail_count = g.rows.length;
    rec.known_amount_rows = sum.known;
    rec.unknown_amount_rows = sum.unknown;
    rec.invalid_amount_rows = sum.invalid;
    rec.avg_amount_cents = avg.mean;
    return rec;
  });
  const total = sumCents(details, amountField);
  const avg = averageKnown(details, amountField);
  return {
    rows,
    total: {
      [amountField]: total.value,
      detail_count: (details ?? []).length,
      known_amount_rows: total.known,
      unknown_amount_rows: total.unknown,
      invalid_amount_rows: total.invalid,
      avg_amount_cents: avg.mean,
    },
  };
}

// ---------------------------------------------------------------------------
// 标签：作用域写进文案，页小计 / 类别小计 / 总计一眼可分
// ---------------------------------------------------------------------------

export function subtotalLabel(groupKeys, firstRow) {
  if (!groupKeys?.length) return '小计（全部分组）';
  const scope = groupKeys.map((k) => `${k}=${firstRow?.[k] ?? '未知'}`).join('，');
  return `小计（${scope}）`;
}

export function pageSubtotalLabel(page, totalPages, count) {
  return `页小计（第 ${page} 页 / 共 ${totalPages} 页，仅含本页 ${count} 行）`;
}

export function grandTotalLabel(detailCount) {
  return `总计（全量明细，共 ${detailCount} 行）`;
}

function defaultRowLabel(kind, row, keys) {
  if (kind === ROW_KIND.DETAIL) return '明细';
  if (row?.[LABEL_COLUMN]) return row[LABEL_COLUMN];
  if (kind === ROW_KIND.SUBTOTAL) return subtotalLabel(keys, row);
  if (kind === ROW_KIND.PAGE_SUBTOTAL) return '页小计';
  if (kind === ROW_KIND.GRAND_TOTAL) return grandTotalLabel(row.detail_count ?? 0);
  return kind;
}

// ---------------------------------------------------------------------------
// 展示层：分组视图（组后插小计）与分页视图（每页页小计 + 独立总计）
// 生成的汇总行是全新标记对象；明细行保留原始引用，便于核验集合相等。
// ---------------------------------------------------------------------------

export function buildGroupedView(details, groupKeys = [], opts = {}) {
  const amountField = opts.amountField ?? 'amount_cents';
  const groups = dimensions(details, groupKeys);
  const viewRows = [];
  const subtotalRows = [];

  for (const g of groups) {
    for (const r of g.rows) viewRows.push(r); // 明细原对象，不复制不改写
    const sum = sumCents(g.rows, amountField);
    const subtotal = {
      [TYPE_COLUMN]: ROW_KIND.SUBTOTAL,
      [LABEL_COLUMN]: opts.subtotalLabel?.(groupKeys, g.rows[0], g) ?? subtotalLabel(groupKeys, g.rows[0]),
      detail_count: g.rows.length,
      unknown_amount_rows: sum.unknown,
      invalid_amount_rows: sum.invalid,
      [amountField]: sum.value,
    };
    for (const k of groupKeys) subtotal[k] = g.rows[0][k];
    viewRows.push(subtotal);
    subtotalRows.push(subtotal);
  }

  const total = sumCents(details, amountField);
  const grandTotal = {
    [TYPE_COLUMN]: ROW_KIND.GRAND_TOTAL,
    [LABEL_COLUMN]: opts.grandTotalLabel?.(details.length) ?? grandTotalLabel(details.length),
    detail_count: details.length,
    known_amount_rows: total.known,
    unknown_amount_rows: total.unknown,
    invalid_amount_rows: total.invalid,
    [amountField]: total.value,
  };
  viewRows.push(grandTotal);

  return { groupKeys: [...groupKeys], viewRows, subtotalRows, grandTotal, groups };
}

// 分页：按固定页大小切片，页大小至少为 1。
export function paginate(items, pageSize) {
  const size = Math.max(1, Math.floor(Number(pageSize) || 1));
  const pages = [];
  for (let i = 0; i < items.length; i += size) {
    const rows = items.slice(i, i + size);
    const page = pages.length + 1;
    pages.push({
      page,
      totalPages: Math.ceil(items.length / size),
      start: i + 1,
      end: i + rows.length,
      rows,
    });
  }
  return pages;
}

export function buildPagedReport(details, opts = {}) {
  const amountField = opts.amountField ?? 'amount_cents';
  const pageSize = opts.pageSize ?? 20;
  const pages = paginate(details, pageSize).map((p) => {
    const sum = sumCents(p.rows, amountField);
    return {
      page: p.page,
      totalPages: p.totalPages,
      start: p.start,
      end: p.end,
      rows: p.rows,
      pageSubtotal: {
        [TYPE_COLUMN]: ROW_KIND.PAGE_SUBTOTAL,
        [LABEL_COLUMN]: opts.pageSubtotalLabel?.(p.page, p.totalPages, p.rows.length)
          ?? pageSubtotalLabel(p.page, p.totalPages, p.rows.length),
        detail_count: p.rows.length,
        unknown_amount_rows: sum.unknown,
        invalid_amount_rows: sum.invalid,
        [amountField]: sum.value,
      },
    };
  });
  const total = sumCents(details, amountField);
  const grandTotal = {
    [TYPE_COLUMN]: ROW_KIND.GRAND_TOTAL,
    [LABEL_COLUMN]: opts.grandTotalLabel?.(details.length) ?? grandTotalLabel(details.length),
    detail_count: details.length,
    known_amount_rows: total.known,
    unknown_amount_rows: total.unknown,
    invalid_amount_rows: total.invalid,
    [amountField]: total.value,
  };
  return { pageSize: Math.max(1, Math.floor(Number(pageSize) || 1)), pages, grandTotal, totalCents: total.value };
}

// 分页展示模型拍平成一张表的行序：本页明细 + 本页页小计，最后是全量总计。
export function pagedViewRows(pagedReport) {
  const out = [];
  for (const p of pagedReport.pages) {
    out.push(...p.rows);
    out.push(p.pageSubtotal);
  }
  out.push(pagedReport.grandTotal);
  return out;
}

// ---------------------------------------------------------------------------
// 导出层：类型标记 + 维度逐行重复 + CSV 序列化
// ---------------------------------------------------------------------------

// 把展示模型或行数组拍平成导出行。
// 输入支持：行数组 / buildGroupedView 结果 / buildPagedReport 结果。
// 明细行的维度键缺失时补「未知」，保证合并单元格式的空格不会出现在新导出里；
// 汇总行的维度键按其作用域携带（类别小计带类别，页小计/总计不带），
// 下游一律先按 row_type 过滤，不依赖空值猜测。
export function toExportRows(input, opts = {}) {
  const keys = opts.keys ?? [];
  const missingKeyLabel = opts.missingKeyLabel ?? '未知';
  let source;
  if (Array.isArray(input)) source = input;
  else if (input?.viewRows) source = input.viewRows;
  else if (Array.isArray(input?.pages)) source = pagedViewRows(input);
  else throw new Error('toExportRows: 输入必须是行数组、分组视图或分页报表');

  return source.map((r) => {
    const kind = rowKind(r);
    const e = { ...r };
    e[TYPE_COLUMN] = kind;
    if (isMissingValue(e[LABEL_COLUMN])) e[LABEL_COLUMN] = defaultRowLabel(kind, r, keys);
    if (kind === ROW_KIND.DETAIL) {
      for (const k of keys) if (isMissingValue(e[k])) e[k] = missingKeyLabel;
    }
    return e;
  });
}

// 下游消费契约：只汇总明细行。返回的 totalCents 必须与披露总计一致。
export function summarizeExport(exportRows, opts = {}) {
  const amountField = opts.amountField ?? 'amount_cents';
  const details = (exportRows ?? []).filter((r) => r[TYPE_COLUMN] === ROW_KIND.DETAIL);
  const sum = sumCents(details, amountField);
  return {
    totalCents: sum.value,
    detailCount: details.length,
    known: sum.known,
    unknown: sum.unknown,
    invalid: sum.invalid,
    rowCounts: countRowKinds(exportRows),
  };
}

export function buildExportColumns(rows, keys = []) {
  const cols = [TYPE_COLUMN, LABEL_COLUMN, ...keys];
  const seen = new Set(cols);
  for (const r of rows ?? []) {
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) { seen.add(k); cols.push(k); }
    }
  }
  return cols;
}

export function csvCell(value) {
  if (value === null || value === undefined) return '';
  const s = typeof value === 'string' ? value : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// 零依赖 CSV 序列化：表头 + 每行，CRLF 行尾，含逗号/引号/换行的字段加引号转义。
export function toCsv(rows, columns) {
  const cols = columns ?? buildExportColumns(rows);
  const lines = [cols.map(csvCell).join(',')];
  for (const r of rows ?? []) lines.push(cols.map((c) => csvCell(r[c])).join(','));
  return lines.join('\r\n');
}

// CSV 解析（状态机，支持引号包裹、"" 转义、CRLF/LF），返回二维单元格数组。
export function parseCsv(text) {
  const table = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { pushField(); table.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      pushField();
    } else if (ch === '\n') {
      pushRow();
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return table;
}

// 解析成对象行：首行为表头；全空行跳过。数值转换由使用方按字段完成。
export function parseCsvObjects(text) {
  const table = parseCsv(text);
  if (table.length === 0) return [];
  const header = table[0];
  return table.slice(1)
    .filter((cells) => cells.some((c) => c !== ''))
    .map((cells) => {
      const o = {};
      header.forEach((h, i) => { o[h] = cells[i] ?? ''; });
      return o;
    });
}

// 旧版合并单元格导出的读取修复：同一维度只在首行有值、其余为空时，
// 按行向下填补最近的非空值。新导出禁止合并，此函数只用于消化历史文件。
export function fillMergedKeys(rows, keys) {
  const last = {};
  return (rows ?? []).map((r) => {
    const out = { ...r };
    for (const k of keys) {
      if (isMissingValue(out[k])) {
        if (!isMissingValue(last[k])) out[k] = last[k];
      } else {
        last[k] = out[k];
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// 口径版本：切换时点由财务结账周期定，历史回溯或新旧并存
// ---------------------------------------------------------------------------

export const CALIBER = Object.freeze({ V1: 'v1', V2: 'v2' });

export const CALIBER_POLICY = Object.freeze({
  switchPeriod: '2026-03',                    // 口径切换月，对齐月度结账周期
  closeCycle: 'monthly-close',
  dualRunPeriods: ['2026-03', '2026-04'],      // 新旧口径并存窗口
  current: CALIBER.V2,
});

// 给一批数据打口径版本标记（已有 caliber 的行保留原值）。
export function tagCaliber(rows, version) {
  return (rows ?? []).map((r) => ({ ...r, caliber: r.caliber ?? version }));
}

// 某期间按结账政策适用的口径：切换月之前 v1，切换月起 v2。
export function caliberForPeriod(period, policy = CALIBER_POLICY) {
  return String(period) < policy.switchPeriod ? CALIBER.V1 : CALIBER.V2;
}

// 口径回溯：用新口径规则重算历史行。
// rule(row) 返回字段补丁对象（合并进原行并把 caliber 改成目标版本），
// 返回 null/undefined 表示该笔在新口径下不再计入（例如运费不再算销售收入）。
export function restateCaliber(rows, rule, targetVersion = CALIBER.V2) {
  const out = [];
  for (const r of rows ?? []) {
    const patch = rule(r);
    if (patch === null || patch === undefined) continue;
    out.push({ ...r, ...patch, caliber: targetVersion, restatedFrom: r.caliber ?? null });
  }
  return out;
}

// 按 期间 + 口径版本 汇总明细，返回按期间、版本排序的序列。
export function caliberMonthlyTotals(rows, opts = {}) {
  const periodField = opts.periodField ?? 'month';
  const amountField = opts.amountField ?? 'amount_cents';
  const map = new Map();
  for (const r of detailRows(rows)) {
    const period = r[periodField];
    const caliber = r.caliber ?? CALIBER.V1;
    const key = `${period}|${caliber}`;
    if (!map.has(key)) map.set(key, { period: String(period), caliber, totalCents: 0, count: 0, unknown: 0 });
    const slot = map.get(key);
    const v = r[amountField];
    if (isMissingValue(v)) { slot.unknown++; continue; }
    const n = Number(v);
    if (Number.isSafeInteger(n)) slot.totalCents += n;
    slot.count++;
  }
  return [...map.values()].sort((a, b) =>
    a.period === b.period ? a.caliber.localeCompare(b.caliber) : a.period.localeCompare(b.period));
}

// 只按期间汇总（不区分口径）——旧看板的取数方式，跨口径切换月会出现假陡降。
export function monthlyTotals(rows, opts = {}) {
  const periodField = opts.periodField ?? 'month';
  const amountField = opts.amountField ?? 'amount_cents';
  const map = new Map();
  for (const r of detailRows(rows)) {
    const period = String(r[periodField]);
    if (!map.has(period)) map.set(period, { period, totalCents: 0, count: 0 });
    const slot = map.get(period);
    const v = r[amountField];
    if (!isMissingValue(v) && Number.isSafeInteger(Number(v))) slot.totalCents += Number(v);
    slot.count++;
  }
  return [...map.values()].sort((a, b) => a.period.localeCompare(b.period));
}

// 环比：只在同一口径版本内计算；相邻期间口径不同时 growth 给 null 并标不可比。
export function momByCaliber(monthly) {
  const byCaliber = new Map();
  for (const m of monthly) {
    if (!byCaliber.has(m.caliber)) byCaliber.set(m.caliber, []);
    byCaliber.get(m.caliber).push(m);
  }
  const out = [];
  for (const list of byCaliber.values()) {
    list.sort((a, b) => a.period.localeCompare(b.period));
    list.forEach((m, i) => {
      const prev = list[i - 1];
      if (!prev) { out.push({ ...m, growth: null, comparable: false, reason: 'first-period' }); return; }
      out.push({
        ...m,
        growth: prev.totalCents ? (m.totalCents - prev.totalCents) / prev.totalCents : null,
        comparable: true,
      });
    });
  }
  return out.sort((a, b) => a.period.localeCompare(b.period) || a.caliber.localeCompare(b.caliber));
}

// 新旧口径并存视图：每个期间给出 v1 / v2 两个合计（缺失版本为 null）。
export function dualCaliberSeries(rows, opts = {}) {
  const monthly = caliberMonthlyTotals(rows, opts);
  const periods = [...new Set(monthly.map((m) => m.period))].sort();
  return periods.map((period) => {
    const slot = { period, v1: null, v2: null };
    for (const m of monthly) {
      if (m.period === period && (m.caliber === CALIBER.V1 || m.caliber === CALIBER.V2)) {
        slot[m.caliber] = m.totalCents;
      }
    }
    return slot;
  });
}

// 识别口径切换造成的陡降：某期间环比跌幅达到阈值，且该期间与上一期间口径版本不同。
export function detectCaliberCliff(monthly, { dropThreshold = 0.1 } = {}) {
  const ordered = [...monthly].sort((a, b) => a.period.localeCompare(b.period));
  const cliffs = [];
  for (let i = 1; i < ordered.length; i++) {
    const cur = ordered[i];
    const prev = ordered[i - 1];
    if (cur.caliber === prev.caliber || !prev.totalCents) continue;
    const drop = (prev.totalCents - cur.totalCents) / prev.totalCents;
    if (drop >= dropThreshold) {
      cliffs.push({
        period: cur.period,
        dropRatio: drop,
        fromCaliber: prev.caliber,
        toCaliber: cur.caliber,
        prevTotalCents: prev.totalCents,
        currentTotalCents: cur.totalCents,
        attributedTo: 'caliber_switch',
      });
    }
  }
  return cliffs;
}

// ---------------------------------------------------------------------------
// 权限：脱敏在数据层完成，展示与导出共用脱敏后的行
// ---------------------------------------------------------------------------

export const MASK_STRATEGIES = Object.freeze({
  phone: maskPhone,
  mobile: maskPhone,
  email: maskEmail,
  idcard: maskId,
  bankcard: maskCard,
  name: (value) => {
    const chars = Array.from(String(value ?? ''));
    if (chars.length <= 1) return chars.join('');
    return chars[0] + '*'.repeat(chars.length - 1);
  },
});

// 在数据层对一行做脱敏，返回新对象；规则形如 { field: 'phone', strategy: 'phone' }
// 或 { field: 'id', fn: (v) => ... }。空值字段跳过（未知不强行打码）。
export function maskRowAtDataLayer(row, rules) {
  const out = { ...row };
  for (const rule of rules ?? []) {
    const field = rule.field;
    if (!field) throw new Error('maskRowAtDataLayer: 脱敏规则缺少 field');
    if (isMissingValue(out[field])) continue;
    const fn = typeof rule.fn === 'function' ? rule.fn : MASK_STRATEGIES[rule.strategy];
    if (!fn) throw new Error(`maskRowAtDataLayer: 未知脱敏策略 ${String(rule.strategy)}（字段 ${field}）`);
    out[field] = fn(out[field]);
  }
  return out;
}

export function maskRowsAtDataLayer(rows, rules) {
  return (rows ?? []).map((r) => maskRowAtDataLayer(r, rules));
}

// ---------------------------------------------------------------------------
// 事故复现（旧路径）与披露前核验
// ---------------------------------------------------------------------------

// 旧取数方式：报表直接扫整张表，遇到什么行加什么，空值经 Number 折成 0。
// 仅用于复现「小计行被当成明细」的虚增，新管线不得调用。
export function legacyScanSum(rows, field = 'amount_cents') {
  return (rows ?? []).reduce((acc, r) => acc + (Number(r?.[field]) || 0), 0);
}

// 量化脏表相对干净明细集的虚增幅度。
export function diagnoseMixedTable(mixedRows, details, { amountField = 'amount_cents' } = {}) {
  const trueTotal = sumCents(details, amountField).value;
  const scanned = legacyScanSum(mixedRows, amountField);
  const overstatement = scanned - trueTotal;
  return {
    trueTotalCents: trueTotal,
    legacyScannedCents: scanned,
    overstatementCents: overstatement,
    inflationRate: trueTotal ? overstatement / trueTotal : null,
  };
}

// 披露前一致性核验：逐条跑不变量，返回结构化结果，不抛异常。
export function runDisclosureAudit(input) {
  const {
    details = [],
    groupView = null,
    pagedReport = null,
    exportRows = null,
    keys = [],
    amountField = 'amount_cents',
    secrets = [],
  } = input ?? {};
  const checks = [];
  const add = (name, ok, detail = {}) => checks.push({ name, ok: Boolean(ok), ...detail });

  const truth = sumCents(details, amountField).value;

  if (groupView) {
    const viewDetails = groupView.viewRows.filter(isDetailRow);
    // 分组会重排顺序，集合相等按「同一批对象引用、不多不少」判定。
    const sourceRefs = new Set(details);
    const sameSet = viewDetails.length === details.length
      && viewDetails.every((r) => sourceRefs.has(r));
    add('I1-计算集合等于原始明细集合', sameSet, {
      detailCount: details.length,
      viewDetailCount: viewDetails.length,
    });
    add('I2-总计等于明细分合计', groupView.grandTotal?.[amountField] === truth, {
      grandTotalCents: groupView.grandTotal?.[amountField],
      detailSumCents: truth,
    });
    const subtotalSum = groupView.subtotalRows.reduce((a, r) => a + (r[amountField] || 0), 0);
    add('I2-类别小计之和等于总计', subtotalSum === truth, { subtotalSumCents: subtotalSum, truthCents: truth });
  }

  if (pagedReport) {
    const pageSum = pagedReport.pages.reduce((a, p) => a + (p.pageSubtotal?.[amountField] || 0), 0);
    add('I5-页小计之和等于全量总计', pageSum === pagedReport.grandTotal[amountField], {
      pageSubtotalSumCents: pageSum,
      grandTotalCents: pagedReport.grandTotal[amountField],
    });
    const lastPage = pagedReport.pages.at(-1);
    add('I5-末页页小计不等于总计（防止把末页当全量）',
      !lastPage || lastPage.pageSubtotal[amountField] !== pagedReport.grandTotal[amountField]
        || pagedReport.pages.length === 1,
      {
        lastPageSubtotalCents: lastPage?.pageSubtotal[amountField] ?? null,
        grandTotalCents: pagedReport.grandTotal[amountField],
        pageCount: pagedReport.pages.length,
      });
    add('I5-页小计标签带页码与作用域',
      pagedReport.pages.every((p) => String(p.pageSubtotal[LABEL_COLUMN]).includes('页小计')
        && String(p.pageSubtotal[LABEL_COLUMN]).includes(`第 ${p.page} 页`)),
      { sample: pagedReport.pages[0]?.pageSubtotal[LABEL_COLUMN] });
    add('I5-总计标签带全量与行数',
      String(pagedReport.grandTotal[LABEL_COLUMN]).includes('总计')
        && String(pagedReport.grandTotal[LABEL_COLUMN]).includes('全量明细')
        && String(pagedReport.grandTotal[LABEL_COLUMN]).includes(`${details.length} 行`),
      { label: pagedReport.grandTotal[LABEL_COLUMN] });
  }

  if (exportRows) {
    // 导出契约要求每一行显式带 row_type 列；缺失标记不能按明细默认放行。
    const validMarkers = exportRows.every((r) => {
      const k = r?.[TYPE_COLUMN];
      return typeof k === 'string' && KIND_VALUES.has(k);
    });
    add('I4-每行都有合法 row_type 标记', validMarkers, { rowCount: exportRows.length, counts: countRowKinds(exportRows) });
    const summary = summarizeExport(exportRows, { amountField });
    add('I4-导出按 detail 过滤后的合计等于总计', summary.totalCents === truth, {
      exportDetailTotalCents: summary.totalCents,
      truthCents: truth,
      rowCounts: summary.rowCounts,
    });
    const blankKeys = exportRows
      .filter((r) => r[TYPE_COLUMN] === ROW_KIND.DETAIL)
      .flatMap((r) => keys.filter((k) => isMissingValue(r[k])).map((k) => ({ id: r.id ?? null, key: k })));
    add('I4-导出明细的维度列无空单元格（不合并单元格）', blankKeys.length === 0, { blankKeys });
    const csvText = toCsv(exportRows, buildExportColumns(exportRows, keys));
    const leaked = secrets.flatMap((s) => {
      const raw = String(s.raw ?? '');
      return raw && csvText.includes(raw) ? [{ field: s.field, raw }] : [];
    });
    add('I7-导出文件不含脱敏前原值', leaked.length === 0, { leaked });
  }

  return { ok: checks.every((c) => c.ok), truthCents: truth, checks };
}

// ---------------------------------------------------------------------------
// 一条入口跑完整条修复后的披露管线
//   原始明细 -> 数据层脱敏（可选）-> 分组视图 / 分页报表 -> 两类导出表 -> 核验
// ---------------------------------------------------------------------------

export function buildDisclosureReport(rawDetails, opts = {}) {
  const amountField = opts.amountField ?? 'amount_cents';
  const keys = opts.groupKeys ?? [];
  const details = opts.maskRules?.length ? maskRowsAtDataLayer(rawDetails, opts.maskRules) : rawDetails;

  const groupView = buildGroupedView(details, keys, { amountField });
  const pagedReport = buildPagedReport(details, { pageSize: opts.pageSize ?? 20, amountField });
  const groupedExport = toExportRows(groupView, { keys, amountField });
  const pagedExport = toExportRows(pagedReport, { keys, amountField });
  const groupedCsv = toCsv(groupedExport, buildExportColumns(groupedExport, keys));

  const audit = runDisclosureAudit({
    details,
    groupView,
    pagedReport,
    exportRows: groupedExport,
    keys,
    amountField,
    secrets: opts.secrets ?? [],
  });

  return { details, groupView, pagedReport, groupedExport, pagedExport, groupedCsv, audit };
}
