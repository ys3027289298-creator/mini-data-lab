// 字段治理：读取方登记、覆盖率、影响分析、变更通知、版本化与废弃判定
//
// 治理只有一个目标：改字段之前能查出「谁在读它」。
// 读取方有两个来源，两个都做，注册为主、日志兜底：
//   - 注册（declared）：下游主动登记读哪些字段。准确，但滞后——靠自觉。
//   - 日志（observed）：从访问日志按 (reader, table, field) 聚合读取行为。及时，但依赖采集覆盖。
// 覆盖率 = 已登记的读取方数 / 日志里出现的读取方数。

const pairKey = (d) => `${d.reader}\u0000${d.table}\u0000${d.field}`;

export function createRegistry() {
  const declared = []; // { reader, table, field }
  const observed = []; // { reader, table, field, at }，at 以天计

  const pick = (list, table, field) => new Set(
    list.filter((d) => d.table === table && d.field === field).map((d) => d.reader),
  );

  return {
    // 下游登记：reader 是下游标识（服务名/任务名），table+field 是它读的字段
    declare(reader, table, field) {
      if (!reader || !table || !field) return { ok: false, reason: 'incomplete_declaration' };
      if (declared.some((x) => pairKey(x) === pairKey({ reader, table, field }))) {
        return { ok: false, reason: 'already_declared' };
      }
      declared.push({ reader, table, field });
      return { ok: true };
    },
    // 访问日志：同一条读取重复记录是正常的，聚合时按 reader 去重
    observe(reader, table, field, at = 0) {
      if (!reader || !table || !field) return { ok: false, reason: 'incomplete_observation' };
      observed.push({ reader, table, field, at });
      return { ok: true };
    },
    readers(table, field, source = 'both') {
      if (source === 'declared') return [...pick(declared, table, field)];
      if (source === 'observed') return [...pick(observed, table, field)];
      return [...new Set([...pick(declared, table, field), ...pick(observed, table, field)])];
    },
    // 覆盖率：已登记的读取方数 / 日志里出现的读取方数。
    // 日志里一个读取方都没有时分母为 0，覆盖率没有定义 → null（不是 0，也不是 1）。
    coverage(table, field) {
      const obs = pick(observed, table, field);
      if (obs.size === 0) {
        return { defined: false, coverage: null, matched: 0, observed: 0, registeredOnly: 0 };
      }
      const dec = pick(declared, table, field);
      let matched = 0;
      for (const r of obs) if (dec.has(r)) matched++;
      // 只登记、日志里没读过的：不进分子，但要露出来，可能是过期登记
      const registeredOnly = [...dec].filter((r) => !obs.has(r)).length;
      return { defined: true, coverage: matched / obs.size, matched, observed: obs.size, registeredOnly };
    },
    get declaredSize() { return declared.length; },
    get observedSize() { return observed.length; },
  };
}

// 影响面：改这个字段会影响哪些读取方。
// 零影响可以随便改；非零要走通知，通知名单取两个来源的并集。
export function impact(registry, table, field) {
  const declaredReaders = registry.readers(table, field, 'declared');
  const observedReaders = registry.readers(table, field, 'observed');
  const affected = [...new Set([...declaredReaders, ...observedReaders])];
  return {
    table,
    field,
    affected,
    declaredReaders,
    observedReaders,
    count: affected.length,
    zero: affected.length === 0,
    // 日志见过但没登记：只按注册通知会漏掉他们，必须先用日志补齐名单
    unregistered: observedReaders.filter((r) => !declaredReaders.includes(r)),
    // 登记了但观测不到：可能已经下线，删除前要确认
    unobserved: declaredReaders.filter((r) => !observedReaders.includes(r)),
  };
}

// 通知提前量由下游的发布周期定，不是统一拍一个天数。
// 每个读取方给出 periodDays；提前量取最长的那个周期——最短也要给完整发布周期。
export function noticeLeadTime(periods) {
  const days = periods.filter((p) => typeof p === 'number' && p > 0);
  if (!days.length) return { ok: false, reason: 'no_periods' };
  return { ok: true, days: Math.max(...days), perReader: days.slice().sort((a, b) => a - b) };
}

// 废弃删字段的天数：由业务周期长度定。
// 月报周期 30 天 → 至少两个月（60 天）没读才能删：一个周期没读可能只是这个周期还没跑到。
export function deprecatedAfterDays(cycleDays, { cycles = 2 } = {}) {
  if (!(cycleDays > 0)) return { ok: false, reason: 'bad_cycle' };
  if (cycles < 1) return { ok: false, reason: 'bad_cycles' };
  return { ok: true, days: cycleDays * cycles, cycleDays, cycles };
}

// 日志以 { reader, table, field, at } 给出，at 是一天为单位的时间戳
export function lastRead(log, table, field) {
  const hits = log.filter((d) => d.table === table && d.field === field);
  if (!hits.length) return { read: false, lastDay: null, daysSince: null };
  const lastDay = Math.max(...hits.map((d) => d.at));
  return { read: true, lastDay, readers: [...new Set(hits.map((d) => d.reader))] };
}

// 可否删除。asOfDay 是观测截止日。
// 从没读过不能自动判可删：可能是采集没覆盖，按不可删处理，等日志确认。
export function canDrop(log, table, field, { asOfDay, thresholdDays }) {
  if (!(thresholdDays > 0)) return { drop: false, reason: 'bad_threshold' };
  const lr = lastRead(log, table, field);
  if (!lr.read) return { drop: false, reason: 'never_observed', daysSince: null, lastDay: null };
  const daysSince = asOfDay - lr.lastDay;
  if (daysSince < thresholdDays) {
    return { drop: false, reason: 'recently_read', daysSince, lastDay: lr.lastDay, readers: lr.readers };
  }
  return { drop: true, reason: 'window_elapsed', daysSince, lastDay: lr.lastDay, readers: lr.readers };
}

// 变更类型判定：类型变更是不兼容变更，即使运行时能隐式转换。
// 整数 → 字符串在动态语言里自动转换，测试环境不会报错；强类型语言的旧读者会崩。
// 兼容性看下游的解析规则，不看我们的运行时。未登记的类型一律按不兼容处理。
export function classifyChange(change) {
  const kind = change?.kind;
  if (kind === 'add_optional') return { breaking: false, versioned: false, reason: 'compatible' };
  if (kind === 'type_change') return { breaking: true, versioned: true, reason: 'type_change_is_incompatible' };
  if (kind === 'drop') return { breaking: true, versioned: true, reason: 'drop_is_incompatible' };
  return { breaking: true, versioned: true, reason: 'unclassified_is_incompatible' };
}

// 版本化：加新字段而不是改旧字段。旧字段标废，所有读取方迁走且过了废弃窗口才删。
export function planVersionedChange(change, { cycleDays = 30 } = {}) {
  const verdict = classifyChange(change);
  const field = change?.field;
  const dep = deprecatedAfterDays(cycleDays);
  return {
    field,
    to: `${field}_v2`,
    breaking: verdict.breaking,
    versioned: verdict.versioned,
    deprecatedAfterDays: dep.ok ? dep.days : null,
    steps: [
      `add ${field}_v2`,
      'dual write',
      'migrate readers',
      `deprecate ${field}`,
      `drop ${field} after ${dep.ok ? dep.days : 'N'} d unread`,
    ],
  };
}

// 紧急通道：如果所有变更都要求提前通知，紧急修复就没法做。
// 例外不是免检：要有理由、要有工单、事后补通知并登记进历史。
export function emergencyChange({ reason, ticket } = {}) {
  if (!reason) return { ok: false, reason: 'urgency_reason_required' };
  if (!ticket) return { ok: false, reason: 'ticket_required' };
  return {
    ok: true,
    channel: 'emergency',
    reason,
    ticket,
    followUps: [
      'notify all declared readers',
      'record in change log',
      'reconcile observed readers within one period',
    ],
  };
}

// 变更流程：只改数据库、不通知、不留记录，是不允许的路径。
// 有读取方的变更必须：查影响面 → 按下游发布周期提前通知 → 留记录 →（不兼容则版本化）。
// releasePeriods 是各下游自己的发布周期；提前量取其中最长的，缺了就没有依据拍天数。
export function changeFlow({ registry, table, field, change, releasePeriods, cycleDays = 30 }) {
  if (!registry) return { ok: false, reason: 'no_registry' };
  const imp = impact(registry, table, field);
  if (imp.zero) return { ok: true, path: 'free_change', impact: imp, steps: [], reason: 'zero_impact' };
  const lead = noticeLeadTime(releasePeriods ?? []);
  if (!lead.ok) return { ok: false, reason: 'no_release_periods', impact: imp };
  const verdict = classifyChange(change);
  const steps = [
    `notify ${imp.affected.length} reader(s) ${lead.days} d ahead`,
    'record in change log',
  ];
  if (verdict.versioned) steps.push(...planVersionedChange(change, { cycleDays }).steps);
  else steps.push('apply compatible change');
  return {
    ok: true,
    path: 'notified_change',
    impact: imp,
    breaking: verdict.breaking,
    leadTimeDays: lead.days,
    steps,
    reason: verdict.reason,
  };
}
