
// schema 演进：兼容性判定、迁移生成、版本链
import { createHash } from 'node:crypto';

// 字段形状：{ name, type, nullable, required? }
// 兼容性判据的方向是「新 schema 能否被旧读者解析」——旧读者只认识它当年的字段集合。
export function compatibility(oldFields, newFields) {
  const oldMap = new Map(oldFields.map((f) => [f.name, f]));
  const newMap = new Map(newFields.map((f) => [f.name, f]));
  const breaking = [];
  const compatible = [];
  // 破坏性的排在前面，读的人一眼看到该不该停
  for (const [name, o] of oldMap) {
    const n = newMap.get(name);
    if (!n) { breaking.push({ field: name, kind: 'dropped', breaking: true }); continue; }
    if (n.type !== o.type) breaking.push({ field: name, kind: 'type_changed', breaking: true });
    if (o.nullable === false && n.nullable !== false) compatible.push({ field: name, kind: 'nullable_relaxed', breaking: false });
  }
  for (const [name, n] of newMap) {
    if (oldMap.has(name)) continue;
    if (n.required) breaking.push({ field: name, kind: 'added_required', breaking: true });
    else compatible.push({ field: name, kind: 'added_optional', breaking: false });
  }
  const issues = [...breaking, ...compatible];
  return { issues, breaking: issues.some((i) => i.breaking) };
}

// 三段式迁移：加字段 -> 双写/回填 -> 删旧字段，直接改是 breaking
export function planMigration(from, to) {
  const c = compatibility(from, to);
  if (!c.breaking) return { steps: ['apply'], safe: true };
  const steps = [];
  for (const i of c.issues) {
    if (i.kind === 'added_required') steps.push(`add ${i.field} nullable`, `backfill ${i.field}`, `make ${i.field} required`);
    if (i.kind === 'dropped') steps.push(`stop reading ${i.field}`, `drop ${i.field}`);
    if (i.kind === 'type_changed') steps.push(`add ${i.field}_v2`, `dual write`, `migrate readers`, `drop ${i.field}`);
  }
  return { steps, safe: false };
}

// 版本链：按顺序应用，跳版本要拒绝
export function applyChain(current, target, versions) {
  if (target < current) return { ok: false, reason: 'downgrade' };
  const need = versions.filter((v) => v > current && v <= target).sort((a, b) => a - b);
  return { ok: true, applied: need };
}

// ============================================================
// 结论一：兼容性判据显式化
//   兼容(old, new)  ⇔  新 schema 能被旧读者解析
// 判据锚定「旧读者」，而不是「新代码能跑」：新代码可以读旧数据时
// 给缺失字段补默认值，所以「新代码跑通」不代表旧版本服务不挂。
// ============================================================

export const COMPAT_CRITERION = Object.freeze({
  id: 'new-schema-parseable-by-old-reader',
  formula: 'compatible(oldSchema, newSchema) iff every wire change in old -> new is parseable by the old reader',
  compatibleChanges: ['add_optional（加可选字段）', 'nullable_relaxed（非空放宽为可空）'],
  breakingChanges: ['dropped（删字段）', 'type_changed（改类型）', 'added_required（加必填字段）'],
  antiCriterion: 'new-code-runs（新代码能跑不是判据）',
});

export function isBackwardCompatible(oldFields, newFields) {
  return compatibility(oldFields, newFields).breaking === false;
}

// 可序列化、可哈希的兼容性结论（重放稳定）
export function compatibilityVerdict(oldFields, newFields) {
  const r = compatibility(oldFields, newFields);
  return {
    criterion: COMPAT_CRITERION.id,
    compatible: !r.breaking,
    breaking: r.breaking,
    issues: r.issues.map((i) => ({ field: i.field, kind: i.kind, breaking: i.breaking })),
    breakingKinds: r.issues.filter((i) => i.breaking).map((i) => i.kind),
  };
}

// ============================================================
// 结论二：三阶段迁移划分（expand -> backfill -> contract）
// 针对「把一个新字段最终变成必填」的完整路径，每一步都能独立回滚。
// 与 planMigration 的字符串步骤一一对应，但补上每步的动作/门禁/回滚。
// ============================================================

export function migrationPhases(from, to) {
  const c = compatibility(from, to);
  if (!c.breaking) {
    return [{
      phase: 0, key: 'apply', title: '兼容变更直接发布',
      action: '变更本身可被旧读者解析，按常规发布即可',
      gate: '无', rollback: '回退代码版本', independentRollback: true,
    }];
  }
  const phases = [];
  for (const issue of c.issues) {
    if (issue.kind === 'added_required') {
      const f = issue.field;
      phases.push(
        {
          phase: 1, key: 'expand', title: `加可选字段 ${f}（先 nullable）`,
          action: `schema 增加 ${f}（可选/nullable）；新代码写 ${f}，读旧数据缺该字段时用默认值`,
          gate: '新代码已兼容缺失；版本感知消费者已先于生产者上线（消息侧）',
          rollback: '该步向后兼容：回退新代码即可，空列保留也不影响旧读者',
          independentRollback: true,
        },
        {
          phase: 2, key: 'backfill', title: `回填历史数据 ${f}`,
          action: `用权威数据源幂等回填所有历史行的 ${f}，并校验覆盖率`,
          gate: '回填覆盖率 = 100%，无 unresolved 主键',
          rollback: '列仍可空；回填可幂等重跑，失败不影响在线读写',
          independentRollback: true,
        },
        {
          phase: 3, key: 'contract', title: `最后把 ${f} 改成必填`,
          action: '覆盖率 100% 且队列里旧格式消息排空后，标记 required / NOT NULL，生产者保证非空',
          gate: '覆盖率 100% 且旧格式消息剩余 0',
          rollback: '把 required 改回 nullable（放宽约束）即回到阶段 2',
          independentRollback: true,
        },
      );
    } else if (issue.kind === 'dropped') {
      const f = issue.field;
      phases.push(
        {
          phase: 1, key: 'stop-reading', title: `停止读取字段 ${f}`,
          action: '新代码不再依赖该字段；生产者暂时继续写，保留双端缓冲',
          gate: '所有读者（含队列里的旧版本消费者）都已不读该字段',
          rollback: '恢复读取即可', independentRollback: true,
        },
        {
          phase: 2, key: 'drop', title: `删除字段 ${f}`,
          action: '确认无读者后删列/删线字段',
          gate: '队列排空 + 监控无该字段访问',
          rollback: '按原定义重建字段；数据需从备份或回放恢复', independentRollback: false,
        },
      );
    } else if (issue.kind === 'type_changed') {
      const f = issue.field;
      phases.push(
        { phase: 1, key: 'add-v2', title: `新增 ${f}_v2 字段`, action: '新类型字段以可选形式加入', gate: '旧字段仍在', rollback: '删除 _v2 空列', independentRollback: true },
        { phase: 2, key: 'dual-write', title: '双写新旧字段', action: '生产者同时写 f 与 f_v2', gate: '两字段一致性校验通过', rollback: '停止写 _v2', independentRollback: true },
        { phase: 3, key: 'migrate-readers', title: '迁移读者到 f_v2', action: '消费者按版本分支读取新字段', gate: '全部读者切换并观测无错', rollback: '读者切回旧字段', independentRollback: true },
        { phase: 4, key: 'drop-old', title: `删除旧字段 ${f}`, action: '下线旧字段', gate: '旧格式消息排空', rollback: '重建旧字段并从双写期数据恢复', independentRollback: false },
      );
    }
  }
  return phases;
}

// 幂等回填：已有值保留，缺失值由 source(row) 补；source 返回 null/undefined 记为 unresolved
export function runBackfill(rows, field, source) {
  const out = [];
  const unresolved = [];
  let filled = 0;
  for (const row of rows) {
    const has = row[field] !== undefined && row[field] !== null;
    if (has) {
      out.push({ ...row });
      filled += 1;
      continue;
    }
    const value = typeof source === 'function' ? source(row) : (source?.[row.order_id] ?? null);
    if (value === null || value === undefined) {
      unresolved.push(row.order_id);
      out.push({ ...row, [field]: null });
    } else {
      out.push({ ...row, [field]: value });
      filled += 1;
    }
  }
  return { rows: out, filled, unresolved, total: rows.length, coverage: rows.length === 0 ? 1 : filled / rows.length };
}

// 阶段 3 的必填门禁：回填覆盖率与队列排空两个条件同时满足才允许收紧
export function requiredContractGate({ totalRows, filledRows, queueDrained, oldFormatMessagesRemaining = 0 }) {
  const coverage = totalRows === 0 ? 1 : filledRows / totalRows;
  const blockers = [];
  if (coverage < 1) blockers.push(`回填覆盖率 ${(coverage * 100).toFixed(1)}% < 100%`);
  if (!queueDrained || oldFormatMessagesRemaining > 0) {
    blockers.push(`队列仍有 ${oldFormatMessagesRemaining} 条旧格式消息未排空`);
  }
  return { ready: blockers.length === 0, coverage, blockers };
}

// ============================================================
// 结论三：消息版本号规则 + 消费者按版本分支
// 队列里消息可能滞留数小时，生产者升级后新旧格式长期混存，
// 所以每条消息必须带版本号，消费者按 v 分派到对应适配器；
// 无版本号的历史消息按 v1 处理；不认识的新版本显式拒绝进 DLQ，绝不猜解析。
// ============================================================

export const ORDER_SCHEMA_V1 = Object.freeze([
  { name: 'order_id', type: 'int', nullable: false },
  { name: 'customer', type: 'text', nullable: true },
  { name: 'amount_cents', type: 'int', nullable: false },
]);

// 事故中的变更：新代码往消息里多塞了 coupon_id（可选 int）
export const ORDER_SCHEMA_V2 = Object.freeze([
  ...ORDER_SCHEMA_V1,
  { name: 'coupon_id', type: 'int', nullable: true },
]);

export const MESSAGE_VERSION_RULE = Object.freeze({
  topic: 'orders',
  versionField: 'v',
  envelopeField: 'payload',
  legacyVersion: 1,            // 版本化改造前队列里的裸消息按 v1 解析
  initialVersion: 1,
  currentVersion: 2,           // 加入 coupon_id 后线格式版本 +1
  // 只要线格式形态变化就递增：即使加的是「兼容的可选字段」，
  // 旧严格读者照样会因不认识该字段而抛异常，版本分支是给新消费者用的。
  bumpKinds: ['field_added', 'field_removed', 'type_changed', 'required_added', 'required_tightened'],
  noBumpKinds: ['comment_only', 'constraint_relaxed_no_wire_change'],
  branchRule: '消费者读 envelope.v，分派给该版本的 reader schema + adapter',
  unknownVersionRule: 'unsupported_version -> 死信队列 + 告警，不猜测字段含义',
  legacyRule: '消息缺少 v 字段时视为 v1',
  queueMixRule: '队列滞留窗口内每个在途版本都必须有对应适配器',
});

export function nextMessageVersion(current, changeKind) {
  if (!Number.isInteger(current) || current < 1) throw new Error(`bad current version: ${current}`);
  if (MESSAGE_VERSION_RULE.noBumpKinds.includes(changeKind)) return current;
  if (MESSAGE_VERSION_RULE.bumpKinds.includes(changeKind)) return current + 1;
  throw new Error(`unknown schema change kind: ${changeKind}`);
}

// 统一消息信封：{ topic, v, id, payload }
export function createEnvelope(payload, {
  version = MESSAGE_VERSION_RULE.currentVersion,
  id = null,
  topic = MESSAGE_VERSION_RULE.topic,
} = {}) {
  return { topic, v: version, id, payload };
}

// 按读者 schema 解析 payload。
// strict（严格模式）：出现读者未声明字段立即失败——故障在第一条坏消息处暴露；
// lenient（宽松模式）：忽略未声明字段并登记 droppedFields——可用性高但字段值静默丢失。
export function parseWithReaderSchema(payload, readerFields, mode = 'strict') {
  if (mode !== 'strict' && mode !== 'lenient') throw new Error(`unknown reader mode: ${mode}`);
  const known = new Map(readerFields.map((f) => [f.name, f]));
  const has = (name) => Object.prototype.hasOwnProperty.call(payload, name);
  const unknownFields = Object.keys(payload).filter((k) => !known.has(k));
  const missingFields = readerFields
    .filter((f) => !has(f.name) && (f.required === true || f.nullable === false))
    .map((f) => f.name);

  if (mode === 'strict' && unknownFields.length > 0) {
    return {
      ok: false, code: 'unknown_fields',
      unknownFields, missingFields, droppedFields: [], value: null,
      error: `strict reader rejects unknown field(s): ${unknownFields.join(', ')}`,
    };
  }
  if (missingFields.length > 0) {
    return {
      ok: false, code: 'missing_required',
      unknownFields, missingFields, droppedFields: [], value: null,
      error: `missing required field(s): ${missingFields.join(', ')}`,
    };
  }
  const droppedFields = mode === 'lenient' ? unknownFields : [];
  const value = {};
  for (const f of readerFields) {
    value[f.name] = has(f.name) ? payload[f.name] : (f.default ?? null);
  }
  return { ok: true, code: null, value, unknownFields, droppedFields, missingFields: [], error: null };
}

// 订单各版本 -> 当前内部模型的规范化适配器
export const ORDER_ADAPTERS = Object.freeze({
  1: (p) => ({ order_id: p.order_id, customer: p.customer ?? null, amount_cents: p.amount_cents, coupon_id: null }),
  2: (p) => ({ order_id: p.order_id, customer: p.customer ?? null, amount_cents: p.amount_cents, coupon_id: p.coupon_id ?? null }),
});

// 版本化消费者：readerSchemas/adapters 以版本号为键；mode 控制版本内字段严格度。
export function createVersionedConsumer({ readerSchemas, adapters, mode = 'strict' } = {}) {
  const supportedVersions = Object.keys(readerSchemas).map(Number).sort((a, b) => a - b);
  return {
    mode,
    supportedVersions,
    // message 可以是信封，也可以是升级前的裸 payload（按 v1 处理）
    consume(message) {
      const isEnvelope = message !== null && typeof message === 'object'
        && Object.prototype.hasOwnProperty.call(message, 'v')
        && Object.prototype.hasOwnProperty.call(message, 'payload');
      const version = isEnvelope ? Number(message.v) : MESSAGE_VERSION_RULE.legacyVersion;
      const payload = isEnvelope ? message.payload : message;

      if (!Number.isInteger(version) || version < 1) {
        return { ok: false, stage: 'version', code: 'bad_version', version: message?.v ?? null };
      }
      if (!readerSchemas[version] || !adapters[version]) {
        return {
          ok: false, stage: 'version', code: 'unsupported_version', version,
          supportedVersions, route: 'dead_letter',
          reason: `consumer supports versions [${supportedVersions.join(', ')}] but message is v${version}`,
        };
      }
      const parsed = parseWithReaderSchema(payload, readerSchemas[version], mode);
      if (!parsed.ok) {
        return { ok: false, stage: 'parse', version, code: parsed.code,
          unknownFields: parsed.unknownFields, missingFields: parsed.missingFields,
          droppedFields: parsed.droppedFields, error: parsed.error };
      }
      let data;
      try {
        data = adapters[version](parsed.value);
      } catch (e) {
        return { ok: false, stage: 'adapter', version, code: 'adapter_error', error: e.message };
      }
      return { ok: true, stage: 'done', version, data,
        unknownFields: parsed.unknownFields, droppedFields: parsed.droppedFields };
    },
  };
}

// 批量消费并汇总计数
export function consumeBatch(consumer, messages) {
  const outcomes = messages.map((message, seq) => ({ seq, ...consumer.consume(message) }));
  const byCode = {};
  for (const o of outcomes) {
    if (!o.ok) byCode[o.code] = (byCode[o.code] ?? 0) + 1;
  }
  return {
    outcomes,
    counts: {
      total: outcomes.length,
      ok: outcomes.filter((o) => o.ok).length,
      failed: outcomes.filter((o) => !o.ok).length,
      byCode,
      droppedFieldOccurrences: outcomes.reduce((n, o) => n + (Array.isArray(o.droppedFields) ? o.droppedFields.length : 0), 0),
    },
  };
}

// ============================================================
// 事故回放：固定时间线 + 固定算术生成的混合队列
// 不读时钟、不用随机数、不访问网络，因此同一份演进重放任意次结论相同。
//
// 时间线（单位：分钟，T0 = 新生产者上线时刻前的队列起点）：
//   240 条消息，每 2 分钟入队一条；T=240 生产者升级，此后消息为 v2（带 coupon_id）
//   => seq 0..119 为 v1（120 条），seq 120..239 为 v2（120 条）
//   旧消费者单条处理 3 分钟（慢于 2 分钟到达），按 FIFO 消费时钟
//   consumedMin(seq) = max(enqueuedMin(seq), consumedMin(seq-1) + 3) = 3*(seq+1)
//   第一条 v2（seq=120）在 T=363 才被旧读者读到 -> 升级后积压排空滞后 123 分钟
// ============================================================

export const INCIDENT_SCENARIO = Object.freeze({
  messageCount: 240,
  enqueueSpacingMin: 2,
  producerSwitchMin: 240,
  serviceMin: 3,
  auditTickMin: 480, // 宽松模式下解析层永不报错，唯一发现手段是 T=480 的字段质量审计
  newField: 'coupon_id',
});

export function buildIncidentMessages(scenario = INCIDENT_SCENARIO) {
  const s = scenario;
  const messages = [];
  let prevConsumed = 0;
  for (let seq = 0; seq < s.messageCount; seq += 1) {
    const enqueuedMin = seq * s.enqueueSpacingMin;
    const format = enqueuedMin >= s.producerSwitchMin ? MESSAGE_VERSION_RULE.currentVersion : MESSAGE_VERSION_RULE.legacyVersion;
    const consumedMin = Math.max(enqueuedMin, prevConsumed + s.serviceMin);
    prevConsumed = consumedMin;

    const order_id = 10_000 + seq;
    const raw = {
      order_id,
      customer: `customer-${(seq % 25) + 1}`,
      amount_cents: 500 + ((seq * 137) % 9500),
    };
    if (format === MESSAGE_VERSION_RULE.currentVersion) {
      raw[s.newField] = 9000 + ((seq * 53) % 900); // 新代码必带的新字段值
    }
    messages.push({
      seq, enqueuedMin, consumedMin, format,
      raw, // 事故现场：没有信封、没有版本号的裸消息
      envelope: createEnvelope(raw, { version: format, id: `ord-${order_id}` }),
    });
  }
  return messages;
}

// 旧版本服务（只有 v1 读者 schema、无版本分支）读同一条混合流
export function replayOldReaderArm(messages, mode) {
  const outcomes = messages.map((m) => {
    const parsed = parseWithReaderSchema(m.raw, ORDER_SCHEMA_V1, mode);
    return { seq: m.seq, format: m.format, enqueuedMin: m.enqueuedMin, consumedMin: m.consumedMin, ...parsed };
  });
  const v2Messages = messages.filter((m) => m.format === MESSAGE_VERSION_RULE.currentVersion);
  const failures = outcomes.filter((o) => !o.ok);
  const firstBad = failures[0] ?? null;
  const droppedFieldOccurrences = outcomes.reduce((n, o) => n + (o.droppedFields?.length ?? 0), 0);
  const silentLostValues = mode === 'lenient'
    ? v2Messages.filter((m) => m.raw[INCIDENT_SCENARIO.newField] !== null && m.raw[INCIDENT_SCENARIO.newField] !== undefined).length
    : 0;

  return {
    mode,
    total: messages.length,
    v1Count: messages.length - v2Messages.length,
    v2Count: v2Messages.length,
    processedOk: outcomes.filter((o) => o.ok).length,
    failures: failures.length,
    rejectedMessages: failures.length, // strict 拒绝的消息进 DLQ/重试，修复后可回放，不是永久丢失
    firstBadSeq: firstBad ? firstBad.seq : null,
    firstBadAtMin: firstBad ? firstBad.consumedMin : null,
    detectionTimeMin: mode === 'strict' && firstBad ? firstBad.consumedMin : null,
    auditDetectionAtMin: mode === 'lenient' ? INCIDENT_SCENARIO.auditTickMin : null,
    droppedFieldOccurrences,
    dataLossFields: mode === 'lenient' ? droppedFieldOccurrences : 0,
    dataLossRecords: mode === 'lenient' ? v2Messages.length : 0,
    silentLostFieldValues: silentLostValues,
    outcomes,
  };
}

// 按「故障发现时间 + 数据丢失量」两项排序；分数仅用于透明排序，安全项优先
export function rankReaderModes(rows, { lossWeight = 1000, detectionWeight = 1 } = {}) {
  return rows
    .map((r) => ({
      ...r,
      score: r.dataLossFields * lossWeight
        + (r.detectionTimeMin === null || r.detectionTimeMin === undefined || Number.isFinite(r.detectionTimeMin) === false
          ? 1_000_000
          : r.detectionTimeMin) * detectionWeight,
    }))
    .sort((a, b) => a.score - b.score || a.dataLossFields - b.dataLossFields);
}

// strict vs lenient 对照：同一份混合队列各重放一次，各算发现时间与数据丢失量
export function compareReaderModes(messages = buildIncidentMessages()) {
  const strict = replayOldReaderArm(messages, 'strict');
  const lenient = replayOldReaderArm(messages, 'lenient');
  const ranking = rankReaderModes([
    {
      reader: 'strict',
      detectionTimeMin: strict.detectionTimeMin,
      lagAfterSwitchMin: strict.firstBadAtMin === null ? null : strict.firstBadAtMin - INCIDENT_SCENARIO.producerSwitchMin,
      dataLossFields: strict.dataLossFields,
      rejectedMessages: strict.rejectedMessages,
    },
    {
      reader: 'lenient',
      detectionTimeMin: lenient.auditDetectionAtMin, // 解析层无信号，只能靠审计
      lagAfterSwitchMin: lenient.auditDetectionAtMin - INCIDENT_SCENARIO.producerSwitchMin,
      dataLossFields: lenient.dataLossFields,
      rejectedMessages: lenient.rejectedMessages,
    },
  ]);
  return {
    strict: summarizeArm(strict),
    lenient: summarizeArm(lenient),
    ranking,
    chosen: ranking[0].reader,
    rationale: '订单域以数据正确性为先：strict 第一条 v2 消息即暴露故障且零静默丢失；lenient 不报错但 120 个新字段值被静默丢弃。生产形态 = strict 内核 + 版本适配器分支 + 未知版本进 DLQ。',
  };
}

function summarizeArm(a) {
  return {
    mode: a.mode,
    total: a.total,
    v1Count: a.v1Count,
    v2Count: a.v2Count,
    processedOk: a.processedOk,
    failures: a.failures,
    firstBadSeq: a.firstBadSeq,
    firstBadAtMin: a.firstBadAtMin,
    detectionTimeMin: a.detectionTimeMin,
    auditDetectionAtMin: a.auditDetectionAtMin,
    dataLossFields: a.dataLossFields,
    dataLossRecords: a.dataLossRecords,
    silentLostFieldValues: a.silentLostFieldValues,
    rejectedMessages: a.rejectedMessages,
  };
}

// 修复架构回放：信封带版本号，消费者按 v1/v2 分支，strict 仅对未知版本拒绝
export function replayVersionedArm(messages = buildIncidentMessages()) {
  const consumer = createVersionedConsumer({
    readerSchemas: { 1: ORDER_SCHEMA_V1, 2: ORDER_SCHEMA_V2 },
    adapters: ORDER_ADAPTERS,
    mode: 'strict',
  });
  const batch = consumeBatch(consumer, messages.map((m) => m.envelope));
  // 队列里还可能出现消费者尚未实现的 v3（未来版本）——必须显式拒绝
  const futureOutcomes = [3, 4, 5].map((v) => consumer.consume(
    createEnvelope({ order_id: 20_000 + v, amount_cents: 100 }, { version: v, id: `future-${v}` }),
  ));
  // 无信封的历史裸消息按 v1 正常处理
  const legacyOutcome = consumer.consume({ order_id: 30_001, customer: 'legacy', amount_cents: 999 });
  // 抽查 v2 消息的新字段确实到达内部模型
  const v2Sample = batch.outcomes.find((o) => o.ok && o.version === 2);
  const v1Sample = batch.outcomes.find((o) => o.ok && o.version === 1);
  return {
    counts: batch.counts,
    futureOutcomes,
    legacyOutcome,
    v2Sample: v2Sample ? { seq: v2Sample.seq, version: v2Sample.version, data: v2Sample.data } : null,
    v1Sample: v1Sample ? { seq: v1Sample.seq, version: v1Sample.version, data: v1Sample.data } : null,
  };
}

// 反例可执行验证：字段改名 = 对旧读者删旧名 + 加新名，两个方向的伤害叠加
export function simulateRenameRead(oldFields, oldName, newName, payload) {
  if (!oldFields.some((f) => f.name === oldName)) throw new Error(`old field not in schema: ${oldName}`);
  const renamedPayload = { ...payload };
  if (Object.prototype.hasOwnProperty.call(renamedPayload, oldName)) {
    renamedPayload[newName] = renamedPayload[oldName];
    delete renamedPayload[oldName];
  }
  const newFields = oldFields.map((f) => (f.name === oldName ? { ...f, name: newName } : f));
  const verdict = compatibilityVerdict(oldFields, newFields);
  const parse = parseWithReaderSchema(renamedPayload, oldFields, 'strict');
  return { oldName, newName, renamedPayload, newFields, verdict, parse };
}

// 回填数据源（确定性）：真实系统里来自优惠券/订单权威表
export function couponSource(row) {
  return 7000 + ((Number(row.order_id) * 7) % 300);
}

// ============================================================
// 确定性重放：规范化 JSON + sha256；同一演进重放两次必须同结论
// ============================================================

export function canonicalString(value) {
  const sortKeys = (v) => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v !== null && typeof v === 'object') {
      return Object.keys(v).sort().reduce((acc, k) => { acc[k] = sortKeys(v[k]); return acc; }, {});
    }
    return v;
  };
  return JSON.stringify(sortKeys(value));
}

export function sha256Fingerprint(value) {
  return createHash('sha256').update(canonicalString(value), 'utf8').digest('hex');
}

// 一次完整的 schema 演进复盘：三个结论 + 事故双模式对照 + 版本化修复 + 改名反例 + 回填门禁
export function replaySchemaEvolution(options = {}) {
  const oldFields = options.oldFields ?? ORDER_SCHEMA_V1;
  const newFields = options.newFields ?? ORDER_SCHEMA_V2;
  const scenario = { ...INCIDENT_SCENARIO, ...(options.scenario ?? {}) };
  const messages = buildIncidentMessages(scenario);

  const verdict = compatibilityVerdict(oldFields, newFields);
  const plan = planMigration(oldFields, newFields);
  const phases = migrationPhases(oldFields, newFields);

  // 题目结论二的完整路径：事故当天的变更是「加可选 coupon_id」（兼容、一步可发），
  // 但要把该字段最终变成必填，必须走 expand -> backfill -> contract 三阶段。
  const requiredEndFields = ORDER_SCHEMA_V2.map((f) => (f.name === scenario.newField
    ? { ...f, nullable: false, required: true }
    : f));
  const requiredPlan = planMigration(ORDER_SCHEMA_V1, requiredEndFields);
  const requiredPhases = migrationPhases(ORDER_SCHEMA_V1, requiredEndFields);

  const strictArm = replayOldReaderArm(messages, 'strict');
  const lenientArm = replayOldReaderArm(messages, 'lenient');
  const comparison = compareReaderModes(messages);
  const versioned = replayVersionedArm(messages);

  const rename = simulateRenameRead(ORDER_SCHEMA_V1, 'customer', 'customer_name', {
    order_id: 10_001, customer: 'alice', amount_cents: 1500,
  });

  // 阶段二回填：以 120 条 v1 历史订单为回填对象
  const historicalRows = messages.filter((m) => m.format === 1).map((m) => ({ ...m.raw }));
  const backfill = runBackfill(historicalRows, scenario.newField, couponSource);
  const gateBefore = requiredContractGate({
    totalRows: historicalRows.length, filledRows: 0, queueDrained: false,
    oldFormatMessagesRemaining: messages.filter((m) => m.format === 1).length,
  });
  const gateAfter = requiredContractGate({
    totalRows: backfill.rows.length, filledRows: backfill.filled, queueDrained: true,
    oldFormatMessagesRemaining: 0,
  });

  const firstV2 = messages.find((m) => m.format === MESSAGE_VERSION_RULE.currentVersion);

  return {
    criterion: COMPAT_CRITERION,
    conclusion1_compatibility: {
      verdict,
      explanation: '事故里的变更是「加可选字段 coupon_id」，按判据在 schema 层兼容；线上报错来自旧严格读者把未知字段当异常，且消息没有版本分支——属于发布顺序与读者策略问题，不是兼容性判据本身的反例。',
    },
    conclusion2_migration: {
      // 事故当天的实际变更：加可选字段 -> 兼容性层面一步 apply
      incidentOptionalChange: { planSteps: plan.steps, phaseCount: phases.length },
      // 目标终态：把 coupon_id 变成必填 -> 题目要求的三阶段
      requiredEndState: {
        targetFields: requiredEndFields,
        planSteps: requiredPlan.steps,
        phaseCount: requiredPhases.length,
        phases: requiredPhases,
      },
      backfill: { filled: backfill.filled, total: backfill.total, unresolved: backfill.unresolved.length, coverage: backfill.coverage },
      requiredGateBeforeBackfill: gateBefore,
      requiredGateAfterBackfillAndDrain: gateAfter,
    },
    conclusion3_versioning: {
      rule: MESSAGE_VERSION_RULE,
      versionBumpExample: { change: 'field_added', from: 1, to: nextMessageVersion(1, 'field_added') },
      versionedQueue: {
        total: versioned.counts.total,
        ok: versioned.counts.ok,
        failed: versioned.counts.failed,
        byCode: versioned.counts.byCode,
        v2Sample: versioned.v2Sample,
        v1Sample: versioned.v1Sample,
        legacyOutcome: { ok: versioned.legacyOutcome.ok, version: versioned.legacyOutcome.version },
        futureVersionOutcomes: versioned.futureOutcomes.map((o) => ({ ok: o.ok, code: o.code, version: o.version, route: o.route })),
      },
    },
    incident_replay: {
      scenario,
      stream: {
        total: messages.length,
        v1Count: messages.filter((m) => m.format === 1).length,
        v2Count: messages.filter((m) => m.format === 2).length,
        producerSwitchMin: scenario.producerSwitchMin,
        firstV2Seq: firstV2.seq,
        firstV2EnqueuedMin: firstV2.enqueuedMin,
        firstV2ConsumedMin: firstV2.consumedMin,
        detectionLagAfterSwitchMin: firstV2.consumedMin - scenario.producerSwitchMin,
      },
      strict_old_reader: summarizeArm(strictArm),
      lenient_old_reader: summarizeArm(lenientArm),
      modeComparison: { ranking: comparison.ranking, chosen: comparison.chosen, rationale: comparison.rationale },
      renameCounterexample: {
        oldName: rename.oldName,
        newName: rename.newName,
        compatible: rename.verdict.compatible,
        breakingKinds: rename.verdict.breakingKinds,
        strictParseCode: rename.parse.code,
        strictUnknownFields: rename.parse.unknownFields,
      },
    },
  };
}

// 重放两次并比对规范化哈希——题目要求「同一份 schema 演进重放两次给同样的兼容性结论」
export function replayTwice(options = {}) {
  const traceA = replaySchemaEvolution(options);
  const traceB = replaySchemaEvolution(options);
  const hashA = sha256Fingerprint(traceA);
  const hashB = sha256Fingerprint(traceB);
  return {
    identical: canonicalString(traceA) === canonicalString(traceB),
    hashA,
    hashB,
    hash: hashA,
    trace: traceA,
  };
}
