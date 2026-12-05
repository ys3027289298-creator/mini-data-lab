
// 血缘自动采集：从实际执行的 SQL 解析依赖，替代手工维护
// 约定：同一份 SQL 重放两次必须给同样的边 —— 解析是纯函数，输出排序去重

// 规范化：去注释、压空白、统一小写，让「同一份 SQL」不受格式影响
export function normalizeSql(sql) {
  return String(sql)
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// 解析一条 SQL 的血缘：目标表、来源表、字段级读取、表级边
// 动态 SQL（拼接、参数化到看不出表名的）这里采不到，走 ORM 层埋点补
export function parseSqlLineage(sql) {
  const s = normalizeSql(sql);
  const target =
    s.match(/(?:insert\s+into|create\s+table|merge\s+into|update|delete\s+from)\s+([\w.]+)/)?.[1] ?? null;
  const sources = new Set();
  for (const m of s.matchAll(/(?:from|join)\s+([\w.]+)/g)) {
    if (m[1] !== target && !m[1].startsWith('(')) sources.add(m[1]);
  }
  // 字段级：select 列表里 alias.col 归到 alias 对应的表；裸字段在单来源时归该表，多来源记为未知
  const fields = new Set();
  const sel = s.match(/\bselect\b([\s\S]*?)\bfrom\b/)?.[1] ?? '';
  const srcList = [...sources];
  for (const item of sel.split(',')) {
    for (const m of item.matchAll(/\b(\w+)\.(\w+)\b/g)) fields.add(`${m[1]}.${m[2]}`);
    const bare = item.trim().match(/^(\w+)$/);
    if (bare && srcList.length === 1) fields.add(`${srcList[0]}.${bare[1]}`);
  }
  const edges = target
    ? srcList.sort().map((from) => ({ from, to: target }))
    : [];
  return { target, sources: srcList.sort(), fields: [...fields].sort(), edges };
}

// 覆盖率 = 有血缘记录的字段数 / 总字段数
export function fieldCoverage(coveredFields, totalFields) {
  if (!Number.isInteger(totalFields) || totalFields <= 0) return 0;
  return Math.min(1, coveredFields / totalFields);
}

// 两种采集方式对照：sql_text（解析文本，通用但漏动态 SQL）
// 与 engine_meta（执行引擎元数据接口，准确但依赖平台）
// 各算一次覆盖率与接入成本，按覆盖率降序、成本升序排序取第一
export function chooseCollector(methods) {
  const ranked = [...methods]
    .map((m) => ({ ...m, score: m.coverage - m.cost }))
    .sort((a, b) => b.coverage - a.coverage || a.cost - b.cost);
  return { pick: ranked[0]?.name ?? null, ranked };
}

// 结论校验：估计值与实际值误差不超过两成才算数
export function withinTolerance(estimate, actual, tol = 0.2) {
  if (actual === 0) return estimate === 0;
  return Math.abs(estimate - actual) / Math.abs(actual) <= tol;
}

// 时间维度：记录每个字段最后一次被读取的时间
export function createReadTracker() {
  const last = new Map(); // field -> ts
  return {
    record(field, ts) {
      last.set(field, Math.max(last.get(field) ?? -Infinity, ts));
    },
    lastRead(field) { return last.get(field) ?? null; },
    // 废弃判定：超过 maxAge 没被读过（含从未被读过）就算废弃
    deprecated(now, maxAge) {
      const out = [];
      for (const [f, ts] of last) if (now - ts > maxAge) out.push(f);
      return out.sort();
    },
    fields() { return [...last.keys()].sort(); },
  };
}

// 清理：废弃字段连同它们的下游一起从边集里摘掉
export function pruneDeprecated(edges, deprecatedNodes) {
  const dead = new Set(deprecatedNodes);
  let grew = true;
  while (grew) {
    grew = false;
    for (const e of edges) {
      if (dead.has(e.from) && !dead.has(e.to)) { dead.add(e.to); grew = true; }
    }
  }
  return {
    kept: edges.filter((e) => !dead.has(e.from) && !dead.has(e.to)),
    removed: [...dead].sort(),
  };
}
