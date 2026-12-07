// 分层抽样：层定义、配额分配、权重还原、层内一致性
//
// 报表上只有一个数，这个数背后是四层假设：
//   1. 配额之和等于目标数——少补一个名额，样本就不是那一份样本；
//   2. 层的划分按特征而不是按标签——一个层拆成三份，方差按三份涨；
//   3. 总体指标按层的样本占比加权还原——简单平均是另一套权重；
//   4. 层内同质——均值差异不显著的层不该分开。
// 任何一层假设不成立，这个数就只是一个数，不说明任何事情。

function entriesOf(sizes) {
  if (sizes instanceof Map) return [...sizes.entries()];
  if (Array.isArray(sizes)) {
    return sizes.map((s) => [s.id ?? s.key, s.size ?? s.count]);
  }
  if (sizes && typeof sizes === 'object') return Object.entries(sizes);
  return [];
}

function checkInt(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer: ${value}`);
  }
  return value;
}

function compareKey(a, b) {
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

// 按层计数。层的定义由 keyFn 决定，这里只负责数，不判断层分得对不对。
export function layers(rows, keyFn) {
  const out = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

// 配额：按比例分配，整数份额用「层大小 × 目标数」除以总人数，余数精确比较，
// 不用浮点，避免 0.1+0.2 式的假差异。最大余数法补足，补足顺序先按余数降序、
// 余数相同按层编号升序，所以同一份输入重放两次得到同样的配额。
export function quota(sizes, n) {
  const entries = entriesOf(sizes).map(([k, v]) => [k, checkInt(v, `size(${k})`)]);
  const total = entries.reduce((a, [, v]) => a + v, 0);
  if (!entries.length || total === 0) return {};
  checkInt(n, 'n');

  const rows = entries.map(([key, size]) => {
    const product = size * n;
    if (!Number.isSafeInteger(product)) throw new TypeError(`size(${key}) × n exceeds safe integer`);
    const exact = Math.floor(product / total);
    const take = Math.min(size, exact);
    return { key, size, take, rem: product % total };
  });

  let left = n - rows.reduce((a, r) => a + r.take, 0);
  // 余数大的先补；余数相同按编号。每层最多补到该层实际人数。
  const order = [...rows].sort((a, b) => b.rem - a.rem || compareKey(a.key, b.key));
  let rounds = 0;
  while (left > 0 && rounds < order.length + 1) {
    let moved = false;
    for (const r of order) {
      if (left <= 0) break;
      if (r.take < r.size) { r.take += 1; left -= 1; moved = true; }
    }
    if (!moved) break; // 目标数超过总人数，配额只能封顶
    rounds += 1;
  }

  const out = {};
  for (const r of rows) out[r.key] = r.take;
  return out;
}

// 事故路径：逐层下取整，不补足。这是「按比例分配简单但余数处理麻烦」里
// 最省事的那一种写法，缺口等于 Σ floor(exact) 与目标数之差。
export function quotaPlainFloor(sizes, n) {
  const entries = entriesOf(sizes).map(([k, v]) => [k, checkInt(v, `size(${k})`)]);
  const total = entries.reduce((a, [, v]) => a + v, 0);
  if (!entries.length || total === 0) return { quotas: {}, shortfall: 0 };
  checkInt(n, 'n');
  const out = {};
  for (const [key, size] of entries) {
    out[key] = Math.min(size, Math.floor((size * n) / total));
  }
  const sum = Object.values(out).reduce((a, b) => a + b, 0);
  return { quotas: out, shortfall: n - sum };
}

// 事故路径：按服务端任务的分批粒度取整。step 是每批多少个，余数连批一起丢。
// 按 10 个一批时，七个层的缺口合计可以到几十个名额；这些名额没有写回任何一层。
export function quotaFloorOnly(sizes, n, { step = 1 } = {}) {
  const entries = entriesOf(sizes).map(([k, v]) => [k, checkInt(v, `size(${k})`)]);
  const total = entries.reduce((a, [, v]) => a + v, 0);
  if (!entries.length || total === 0) return { quotas: {}, shortfall: 0 };
  checkInt(n, 'n');
  checkInt(step, 'step');
  if (step < 1) throw new TypeError('step must be >= 1');

  const out = {};
  for (const [key, size] of entries) {
    const exact = (size * n) / total;
    out[key] = Math.min(size, Math.floor(exact / step) * step);
  }
  const sum = Object.values(out).reduce((a, b) => a + b, 0);
  return { quotas: out, shortfall: n - sum };
}

// 校验：配额之和必须等于目标数，且每层不超过该层实际人数。
export function verify(quotas, sizes, n) {
  const sizeMap = new Map(entriesOf(sizes));
  const sum = Object.values(quotas).reduce((a, b) => a + b, 0);
  const over = Object.entries(quotas).filter(([k, v]) => v > (sizeMap.get(k) ?? 0));
  const negative = Object.entries(quotas).filter(([, v]) => v < 0);
  const nonInteger = Object.entries(quotas).filter(([, v]) => !Number.isInteger(v));
  return {
    ok: sum === n && over.length === 0 && negative.length === 0 && nonInteger.length === 0,
    sum,
    over: over.map(([k]) => k),
    short: n - sum,
    negative: negative.map(([k]) => k),
    nonInteger: nonInteger.map(([k]) => k),
  };
}

// 小层合并：样本占比低于阈值的层估计方差很大，要并到业务含义最近的层。
// near 是显式映射（层编号 -> 目标层编号），业务含义不能从数字里猜出来；
// 没给映射时退回到人数最多的层，并在 mapping 里记录这一事实。
//
// 映射可以排成一条链：小层 A → 小层 B → 大层 C，A、B 都并进 C（按链走到底）。
// 映射也可以成环：m1 → m2 → m3 → m1 表示这三个层互为近邻（同一家代理商），
// 这时它们合成一个组，组的总人数达到阈值就留成一层，达不到才退到默认大层。
export function mergeSmall(sizes, { minShare = 0.01, near } = {}) {
  const entries = entriesOf(sizes).map(([k, v]) => [k, checkInt(v, `size(${k})`)]);
  const total = entries.reduce((a, [, v]) => a + v, 0);
  if (!total) return { sizes: new Map(), mapping: {}, small: [], below: [] };

  const idSet = new Set(entries.map(([k]) => k));
  const shareOf = (v) => v / total;
  const small = entries.filter(([, v]) => shareOf(v) < minShare)
    .sort((a, b) => a[1] - b[1] || compareKey(a[0], b[0]));
  const smallSet = new Set(small.map(([k]) => k));
  const big = entries.filter(([, v]) => shareOf(v) >= minShare)
    .sort((a, b) => b[1] - a[1] || compareKey(a[0], b[0]));
  const biggest = [...entries].sort((a, b) => b[1] - a[1] || compareKey(a[0], b[0]))[0][0];
  const defaultTarget = big.length ? big[0][0] : biggest;
  const nearOf = (key) => {
    if (typeof near === 'function') return near(key);
    if (near instanceof Map) return near.get(key);
    if (near && typeof near === 'object') return near[key];
    return undefined;
  };

  // 沿映射走：走到大层就并进去；走回已看过的层说明成环，把环连同指向环的尾巴
  // 记成一组；映射缺失或指向不存在的层则退回默认大层。
  const exits = new Map(); // small key -> 大层编号
  const cycleRoots = new Map(); // small key -> 环上编号最小的层
  for (const [key] of small) {
    const seen = [];
    let cur = key;
    let target = null;
    while (true) {
      const next = nearOf(cur);
      if (next === undefined || !idSet.has(next)) { target = defaultTarget; break; }
      if (!smallSet.has(next)) { target = next; break; }
      if (seen.includes(next)) { // 成环：环上编号最小的层当锚点
        const root = [...seen.slice(seen.indexOf(next))].sort(compareKey)[0];
        for (const m of seen) cycleRoots.set(m, root);
        break;
      }
      seen.push(next);
      cur = next;
    }
    if (target !== null) for (const m of [key, ...seen]) exits.set(m, target);
  }

  const out = new Map(entries);
  const mapping = {};
  const move = (from, to) => {
    if (to === from || !out.has(from)) return;
    out.set(to, (out.get(to) ?? 0) + out.get(from));
    out.delete(from);
    mapping[from] = to;
  };

  // 1. 沿链出去的小层并到链尾的达标层
  for (const [key, target] of exits) move(key, target);

  // 2. 环成组：组的总人数达到阈值就留成一层（锚点保留），否则整组退到默认大层
  const groups = new Map();
  for (const [key, root] of cycleRoots) {
    if (!out.has(key)) continue;
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(key);
  }
  const kept = new Set();
  for (const [root, members] of groups) {
    const live = members.filter((m) => out.has(m));
    if (!live.length) continue;
    const groupSize = live.reduce((a, m) => a + out.get(m), 0);
    if (shareOf(groupSize) >= minShare) {
      kept.add(root);
      for (const m of live) move(m, root);
    } else {
      for (const m of live) move(m, defaultTarget);
    }
  }

  // 3. 剩下没有映射的小层退回默认大层；成组保留下来的锚点不动
  for (const [key] of small) {
    if (!out.has(key) || key === defaultTarget || kept.has(key)) continue;
    move(key, defaultTarget);
  }

  const below = [...out.entries()].filter(([, v]) => shareOf(v) < minShare).map(([k]) => k);
  return { sizes: out, mapping, small: small.map(([k]) => k), below };
}

// 均值与方差。样本方差用 n-1；n 小于 2 时方差记 null，不能当 0 用。
function summarize(values) {
  const n = values.length;
  if (!n) return { n: 0, mean: null, variance: null };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const ss = values.reduce((a, b) => a + (b - mean) ** 2, 0);
  if (n < 2) return { n, mean, variance: null };
  return { n, mean, variance: ss / (n - 1) };
}

// 一层的均值。层由多个原渠道合并而来时，均值要按原渠道人数加权，
// 不能把各渠道的样本混在一起平拉——合并前的样本量往往和人数不成比例。
function stratumSummary(s) {
  if (s.components?.length) {
    const withMean = s.components.filter((c) => c.mean !== null && c.n > 0);
    const totalSize = withMean.reduce((a, c) => a + c.size, 0);
    if (!withMean.length || !totalSize) return { n: 0, mean: null, variance: null };
    const mean = withMean.reduce((a, c) => a + (c.size / totalSize) * c.mean, 0);
    return {
      n: s.components.reduce((a, c) => a + c.n, 0),
      mean,
      variance: null, // 合并后层内方差要按层内方差公式另算，不能混入
    };
  }
  if (s.mean !== undefined) {
    return { n: s.n ?? 0, mean: s.mean, variance: s.variance ?? null };
  }
  return summarize(s.values ?? []);
}

// 总体指标按层的样本占比加权还原。简单平均用的是「抽样人数占比」，
// 两者不是同一套权重：偏差 = Σ (层均值 − 总均值) × (总体权重 − 样本权重)。
export function stratifiedEstimate(strata) {
  if (!Array.isArray(strata) || !strata.length) {
    return { mean: null, simpleMean: null, bias: null, complete: false, missing: [], rows: [] };
  }
  const totalSize = strata.reduce((a, s) => a + s.size, 0);
  const totalN = strata.reduce((a, s) => a + stratumSummary(s).n, 0);
  if (!totalSize) throw new TypeError('stratum sizes sum to zero');

  const rows = strata.map((s) => {
    const sum = stratumSummary(s);
    return {
      key: s.id ?? s.key,
      size: s.size,
      n: sum.n,
      mean: sum.mean,
      variance: sum.variance,
      weight: s.size / totalSize,
      sampleWeight: totalN ? sum.n / totalN : 0,
    };
  });

  const covered = rows.filter((r) => r.n > 0 && r.mean !== null);
  const missing = rows.filter((r) => r.n === 0).map((r) => r.key);
  const coveredWeight = covered.reduce((a, r) => a + r.weight, 0);
  const coveredSampleWeight = covered.reduce((a, r) => a + r.sampleWeight, 0);

  let mean = null;
  let simpleMean = null;
  if (covered.length) {
    mean = covered.reduce((a, r) => a + (r.weight / coveredWeight) * r.mean, 0);
    simpleMean = covered.reduce((a, r) => a + (r.sampleWeight / coveredSampleWeight) * r.mean, 0);
  }

  // 偏差逐层拆开，方便指出是哪一层的权重写错了。
  const terms = covered.map((r) => {
    const w = r.weight / coveredWeight;
    const sw = r.sampleWeight / coveredSampleWeight;
    return { key: r.key, diff: (w - sw) * (r.mean - mean), weight: w, sampleWeight: sw };
  });

  return {
    mean,
    simpleMean,
    bias: mean !== null ? mean - simpleMean : null,
    complete: missing.length === 0,
    missing,
    rows,
    terms,
  };
}

// 只算偏差这一项，便于对账。
export function weightBias(strata) {
  const e = stratifiedEstimate(strata);
  return { bias: e.bias, terms: e.terms };
}

// 方差分解：恒等式是「总体方差（按人数算）＝层内方差（按层人数加权）＋层间方差」。
// 样本方差用 n-1，按总体权重合成时换成总体方差口径，否则小层样本方差会系统性偏高。
export function varianceComponents(strata, { fpc = true } = {}) {
  const e = stratifiedEstimate(strata);
  const covered = e.rows.filter((r) => r.n >= 2 && r.variance !== null);
  if (!covered.length) {
    return { within: null, between: null, total: null, estimateVar: null, standardError: null };
  }
  const totalWeight = covered.reduce((a, r) => a + r.weight, 0);
  const mean = covered.reduce((a, r) => a + (r.weight / totalWeight) * r.mean, 0);
  let within = 0;
  let between = 0;
  let estimateVar = 0;
  for (const r of covered) {
    const w = r.weight / totalWeight;
    // 合成方差用的是各层总体方差（按 n 除），不是样本方差（按 n-1 除）
    const popVar = r.variance * (r.n - 1) / r.n;
    within += w * popVar;
    between += w * (r.mean - mean) ** 2;
    const f = fpc ? Math.max(0, 1 - r.n / r.size) : 1;
    estimateVar += (w ** 2) * r.variance / r.n * f;
  }
  return {
    within,
    between,
    total: within + between,
    estimateVar,
    standardError: Math.sqrt(estimateVar),
  };
}

// 标准正态分布函数，用 Abramowitz–Stegun 近似；层样本都在大样本区间。
function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t
    - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return sign * y;
}
function normalCdf(x) { return 0.5 * (1 + erf(x / Math.sqrt(2))); }

// 观测可以是原始样本数组，也可以是已经算好的层（含 components/mean/n/variance）。
function statsOf(x) {
  return Array.isArray(x) ? summarize(x) : stratumSummary(x ?? {});
}

// 两层的均值差异是否显著：Welch t 的统计量，双侧 p 用正态近似。
// minEffect 是业务阈值：十万样本下 0.01 个百分点的差异也会「显著」，
// 显著性回答的是「有没有差异」，不是「差异值不值得分开」。
// 判「相同」要两个条件同时成立：统计上不显著，且点估计落在业务阈值内。
// 只看显著性的反例：400 个样本上 11% 与 14% 的差异 p≈0.24，会被并掉，
// 但这两个层确实差了三个百分点，并掉就把估计拉偏了。
export function sameMean(a, b, { alpha = 0.05, minEffect = 0 } = {}) {
  const sa = statsOf(a);
  const sb = statsOf(b);
  if (sa.n < 2 || sb.n < 2 || sa.mean === null || sb.mean === null || sa.variance === null || sb.variance === null) {
    return { same: null, z: null, pValue: null, diff: null, reason: 'not_enough_samples' };
  }
  const diff = sa.mean - sb.mean;
  // 给了业务阈值就要求两个条件同时成立：统计上不显著，且点估计落在阈值内；
  // 没给阈值就只看显著性。
  const limit = minEffect > 0 ? minEffect : null;
  const withinEffect = limit === null ? true : Math.abs(diff) <= limit;
  const se = Math.sqrt(sa.variance / sa.n + sb.variance / sb.n);
  if (se === 0) {
    const same = limit === null ? diff === 0 : withinEffect;
    return { same, z: null, pValue: same ? 1 : 0, diff, se: 0 };
  }
  const z = diff / se;
  const pValue = 2 * (1 - normalCdf(Math.abs(z)));
  const same = pValue >= alpha && withinEffect;
  return { same, z, pValue, diff, se };
}

// 层内一致性：按均值排序，从最小均值的层开始连续合并，判据是 next 与当前簇的
// 均值差异。不显著就并进来，簇均值更新后再和下一个比——所以等价的是
// 整簇的均值，不是原来的某一层。同一家代理商的三个渠道如果均值几乎一样，
// 会被并成一个层，而不是按标签留成三个。
export function mergeHomogeneous(strata, { alpha = 0.05, minEffect = 0 } = {}) {
  const list = strata.filter((s) => (s.values?.length ?? 0) >= 2)
    .map((s) => ({ key: s.id ?? s.key, size: s.size, values: [...s.values] }))
    .sort((a, b) => summarize(a.values).mean - summarize(b.values).mean
      || compareKey(a.key, b.key));

  const clusters = [];
  for (const s of list) {
    const last = clusters[clusters.length - 1];
    const verdict = last ? sameMean(last.values, s.values, { alpha, minEffect }) : null;
    if (last && verdict?.same) {
      last.members.push(s.key);
      last.size += s.size;
      last.values.push(...s.values);
    } else {
      clusters.push({ members: [s.key], size: s.size, values: [...s.values] });
    }
  }

  for (const c of clusters) {
    c.members.sort(compareKey);
    c.anchor = c.members[0]; // 合并后层的编号取成员里最小的，保证可复现
    const sum = summarize(c.values);
    c.n = sum.n;
    c.mean = sum.mean;
    delete c.values;
  }
  const mapping = {};
  for (const c of clusters) for (const m of c.members) if (m !== c.anchor) mapping[m] = c.anchor;
  return { clusters, mapping };
}

// 固定配额：每层抽相同人数。快，但层占比和总人数占比不再一致，偏差由配额差决定。
export function fixedQuota(sizes, perStratum) {
  const entries = entriesOf(sizes).map(([k, v]) => [k, checkInt(v, `size(${k})`)]);
  checkInt(perStratum, 'perStratum');
  const out = {};
  for (const [k, v] of entries) out[k] = Math.min(perStratum, v);
  return out;
}

// 两条路各算一次：按比例（含最大余数补足）与固定配额，比较最大占比偏差。
export function compareAllocations(sizes, n, { perStratum } = {}) {
  const entries = entriesOf(sizes).map(([k, v]) => [k, checkInt(v, `size(${k})`)]);
  const total = entries.reduce((a, [, v]) => a + v, 0);
  if (!total) return { proportional: {}, fixed: {}, maxDeviation: { proportional: 0, fixed: 0 } };
  const proportional = quota(sizes, n);
  const fixed = fixedQuota(sizes, perStratum ?? Math.floor(n / entries.length));
  const deviation = (q) => {
    const sum = Object.values(q).reduce((a, b) => a + b, 0);
    return Math.max(...entries.map(([k, size]) =>
      Math.abs((sum ? q[k] / sum : 0) - size / total)));
  };
  return {
    proportional,
    fixed,
    maxDeviation: { proportional: deviation(proportional), fixed: deviation(fixed) },
  };
}

// 同质簇的映射：成员里编号最小的当锚点。簇的顺序来自均值排序，锚点则固定，
// 所以两次重放给出同一个层编号。
function homogeneityMapping(clusters) {
  const pairs = [];
  for (const c of clusters) {
    const anchor = [...c.members].sort(compareKey)[0];
    for (const m of c.members) if (m !== anchor) pairs.push([m, anchor]);
  }
  return Object.fromEntries(pairs);
}

// 一次抽样计划：小层合并 → 同质层合并 → 配额 → 加权还原，并核验四层假设。
// 层配置来自数据库，抽样由服务端任务跑，结果写汇总表；这里只产出计划和审计，
// 不碰存储，报表和看板读到的就是同一个计划算出的数。
export function planSample(config, n, { minShare = 0.01, near, alpha = 0.05, minEffect = 0 } = {}) {
  if (!Array.isArray(config) || !config.length) throw new TypeError('config must be a non-empty array');
  const ids = new Set();
  for (const c of config) {
    if (c.id === undefined || ids.has(c.id)) throw new TypeError(`duplicate or missing layer id: ${c.id}`);
    ids.add(c.id);
    checkInt(c.size, `size(${c.id})`);
  }

  // 小层按人数占比合并；被并掉的渠道挂在目标层下面，不再作为独立的抽样单位。
  const small = mergeSmall(config, { minShare, near });
  const afterSmall = [...small.sizes.entries()].map(([id, size]) => {
    const members = config.filter((c) => c.id === id || small.mapping[c.id] === id);
    const components = members.map((c) => ({
      id: c.id,
      size: c.size,
      n: c.values?.length ?? 0,
      mean: summarize(c.values ?? []).mean,
      variance: summarize(c.values ?? []).variance,
    }));
    return { id, size, members: members.map((c) => c.id), components };
  });

  // 同质性：按层均值排序，均值不显著的相邻层并簇。均值按样本人数加权用于检验，
  // 合并后的层均值在最后再按原渠道人数重算，两套权重不混用。
  const withMean = afterSmall.map((s) => ({ ...s, ...stratumSummary(s) }))
    .filter((s) => s.mean !== null && s.n >= 2)
    .sort((a, b) => a.mean - b.mean || compareKey(a.id, b.id));
  const clusters = [];
  for (const s of withMean) {
    const last = clusters[clusters.length - 1];
    const verdict = last ? sameMean(
      { mean: last.mean, n: last.n, variance: last.variance },
      { mean: s.mean, n: s.n, variance: s.variance },
      { alpha, minEffect },
    ) : null;
    if (last && verdict?.same) {
      last.members.push(s.id);
      // 合并方差用 pooled 公式；只留 null 的话，簇永远无法和下第三层比。
      const n = last.n + s.n;
      const mean = (last.mean * last.n + s.mean * s.n) / n;
      const pooled = last.variance !== null && s.variance !== null && n > 1
        ? ((last.n - 1) * last.variance + (s.n - 1) * s.variance
          + (last.n * s.n / n) * (last.mean - s.mean) ** 2) / (n - 1)
        : null;
      last.mean = mean;
      last.variance = pooled;
      last.n = n;
    } else {
      clusters.push({ members: [s.id], size: s.size, n: s.n, mean: s.mean, variance: s.variance });
    }
  }

  const byId = new Map(afterSmall.map((s) => [s.id, s]));
  const finalLayers = [];
  const emitted = new Set();
  for (const s of afterSmall) {
    const cluster = clusters.find((c) => c.members.includes(s.id));
    if (!cluster) { finalLayers.push(s); continue; }
    const anchor = [...cluster.members].sort(compareKey)[0]; // 锚点与均值顺序无关
    if (emitted.has(anchor)) continue;
    emitted.add(anchor);
    const merged = cluster.members.map((m) => byId.get(m)).filter(Boolean);
    finalLayers.push({
      id: anchor,
      size: merged.reduce((a, x) => a + x.size, 0),
      members: merged.flatMap((x) => x.members).sort(compareKey),
      components: merged.flatMap((x) => x.components),
    });
  }
  finalLayers.sort((a, b) => compareKey(a.id, b.id));

  const finalSizes = new Map(finalLayers.map((s) => [s.id, s.size]));
  const quotas = quota(finalSizes, n);
  const verified = verify(quotas, finalSizes, n);
  const estimate = stratifiedEstimate(finalLayers.map((s) => ({
    id: s.id, size: s.size, components: s.components,
  })));
  const replay = quota(new Map([...finalSizes.entries()].reverse()), n);
  const canonical = (q) => JSON.stringify(Object.fromEntries(
    Object.entries(q).sort(([a], [b]) => compareKey(a, b))));
  const reproducible = canonical(quotas) === canonical(replay);
  const withinShare = finalLayers.filter((s) => s.size / [...finalSizes.values()].reduce((a, b) => a + b, 0) < minShare);

  return {
    layers: finalLayers,
    quotas,
    estimate,
    audit: {
      quotaSum: verified,
      smallStrata: { threshold: minShare, before: small.small, mapping: small.mapping, remaining: withinShare.map((s) => s.id) },
      weights: { weighted: true, simpleMean: estimate.simpleMean, bias: estimate.bias },
      homogeneity: { clusters, mapping: homogeneityMapping(clusters) },
      reproducible,
    },
    summary: {
      target: n,
      allocated: verified.sum,
      layers: finalLayers.length,
      weightedMean: estimate.mean,
      simpleMean: estimate.simpleMean,
      bias: estimate.bias,
      assumptionsHold: verified.ok && withinShare.length === 0 && reproducible && estimate.complete,
    },
  };
}

// 报表/看板直接读的汇总行。时间由调用方传入，函数本身不读时钟，重放可复现。
export function summaryRow(plan, { at, experiment } = {}) {
  return {
    at,
    experiment: experiment ?? null,
    layers: plan.layers.map((s) => s.id).sort(compareKey),
    target: plan.quotas ? Object.values(plan.quotas).reduce((a, b) => a + b, 0) : 0,
    conversion: plan.estimate?.mean ?? null,
    simpleAverage: plan.estimate?.simpleMean ?? null,
    bias: plan.estimate?.bias ?? null,
    assumptionsHold: plan.summary.assumptionsHold,
    audit: {
      quotaSum: plan.audit.quotaSum.ok,
      smallStrataRemaining: plan.audit.smallStrata.remaining.length,
      reproducible: plan.audit.reproducible,
    },
  };
}
