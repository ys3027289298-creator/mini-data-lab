
// 统一社会信用代码（USCC，GB 32100-2015）：校验位验证、按法人归并主键、挂起确认、报表汇总
//
// 背景：客户主数据的编码由各接入系统自己生成，入库时只做全字段完全相同去重。
// 名称差一个字（如带不带括号、括号里写分公司）就被当成新客户，同一法人被算两遍。
// 归并口径必须按法人，不按名称字面；法人的唯一标识是统一社会信用代码。

// 31 个合法字符：去掉易混的 I、O、Z、S、V
const CHARSET = '0123456789ABCDEFGHJKLMNPQRTUWXY';
const CHAR_INDEX = new Map([...CHARSET].map((c, i) => [c, i]));
// 前 17 位各自的权重，国家标准定死
const WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];

// 由前 17 位算第 18 位校验位：加权求和取模，31 减余数再映射回字符
export function checkDigit(code17) {
  if (typeof code17 !== 'string' || code17.length !== 17) return null;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const v = CHAR_INDEX.get(code17[i]);
    if (v === undefined) return null;
    sum += v * WEIGHTS[i];
  }
  const r = 31 - (sum % 31);
  return CHARSET[r === 31 ? 0 : r];
}

// 校验：长度、字符集、校验位三道关。校验不过的记录不能直接拒，也不能静默丢弃，要挂起让人确认
export function validate(code) {
  if (typeof code !== 'string' || code.trim() === '') return { ok: false, reason: 'missing' };
  if (code.length !== 18) return { ok: false, reason: 'length' };
  for (const c of code) {
    if (!CHAR_INDEX.has(c)) return { ok: false, reason: 'charset' };
  }
  if (checkDigit(code.slice(0, 17)) !== code[17]) return { ok: false, reason: 'checksum' };
  return { ok: true };
}

// 名称规范化只服务展示：去空白、去括号及括号内的分公司说明。
// 注意它绝不能用来做实体匹配——「同名称不同代码」是两个法人，不能归并
export function normalizeName(name) {
  if (typeof name !== 'string') return '';
  return name
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

// 按法人归并：同一 USCC 的多条记录归到同一个黄金主键，保留每个来源的原始编码以便追溯。
// 校验不过的进 suspended 队列（挂起量由历史数据质量决定），不进 golden，也不丢弃。
export function buildGolden(records, { codeField = 'uscc', sourceField = 'source', idField = 'id', nameField = 'name' } = {}) {
  const golden = new Map();
  const suspended = [];
  for (const rec of records) {
    const raw = rec[codeField];
    const v = validate(raw);
    if (!v.ok) {
      suspended.push({ record: rec, reason: v.reason });
      continue;
    }
    const key = `uscc:${raw}`;
    const g = golden.get(key);
    if (g) {
      g.sources.push({ source: rec[sourceField], sourceCode: rec[idField], rawName: rec[nameField] });
    } else {
      golden.set(key, {
        goldenKey: key,
        uscc: raw,
        displayName: normalizeName(rec[nameField]),
        sources: [{ source: rec[sourceField], sourceCode: rec[idField], rawName: rec[nameField] }],
      });
    }
  }
  return {
    golden,
    suspended,
    stats: {
      input: records.length,
      golden: golden.size,
      merged: records.length - suspended.length - golden.size,
      suspended: suspended.length,
    },
  };
}

// 挂起确认：人工核对工商登记后给出正确代码，记录并入对应法人。
// 原始错误代码仍留在 sources 里（带 correctedFrom），追溯链不断。
export function resolveSuspended(state, suspendedIndex, correctedCode, { sourceField = 'source', idField = 'id', nameField = 'name', codeField = 'uscc' } = {}) {
  const item = state.suspended[suspendedIndex];
  if (!item) return { ok: false, reason: 'not-found' };
  const v = validate(correctedCode);
  if (!v.ok) return { ok: false, reason: v.reason };
  const rec = item.record;
  const key = `uscc:${correctedCode}`;
  const g = state.golden.get(key);
  const source = { source: rec[sourceField], sourceCode: rec[idField], rawName: rec[nameField], correctedFrom: rec[codeField] };
  if (g) {
    g.sources.push(source);
    state.stats.merged++;
  } else {
    state.golden.set(key, { goldenKey: key, uscc: correctedCode, displayName: normalizeName(rec[nameField]), sources: [source] });
    state.stats.golden++;
  }
  state.suspended.splice(suspendedIndex, 1);
  state.stats.suspended--;
  return { ok: true, goldenKey: key };
}

// 来源编码 → 黄金主键的映射索引。销售等事实表带的是各系统自己的客户编码，
// 靠它翻译到法人主键，报表才能在同一口径下汇总
export function sourceIndex(golden) {
  const idx = new Map();
  for (const g of golden.values()) {
    for (const s of g.sources) idx.set(`${s.source}:${s.sourceCode}`, g.goldenKey);
  }
  return idx;
}

// 事实表（订单、营收等）按黄金主键汇总。报表口径里只能用主键，名称只做展示。
// 挂起/未知键的事实行不静默丢弃，单独返回，等主数据确认后重跑。
export function aggregateByGoldenKey(facts, golden, { keyField = 'goldenKey', amountField = 'amount' } = {}) {
  const rows = new Map();
  const unmatched = [];
  for (const f of facts) {
    if (!golden.has(f[keyField])) { unmatched.push(f); continue; }
    const cur = rows.get(f[keyField]) ?? { goldenKey: f[keyField], amount: 0, count: 0 };
    cur.amount += f[amountField] ?? 0;
    cur.count++;
    rows.set(f[keyField], cur);
  }
  return {
    rows: [...rows.values()].map((r) => ({ ...r, displayName: golden.get(r.goldenKey).displayName })),
    unmatched,
  };
}
