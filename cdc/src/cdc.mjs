
// 变更捕获：事件顺序、幂等、断点、延迟

import { createHash } from 'node:crypto';

export function createStream({ startLsn = 0 } = {}) {
  let lsn = startLsn;
  const seen = new Set();
  const out = [];
  return {
    emit(change) {
      // 同一变更可能被重复投递，按唯一键去重
      const key = change.key ?? `${change.table}:${change.id}:${change.op}`;
      if (seen.has(key)) return { ok: false, reason: 'duplicate' };
      seen.add(key);
      lsn++;
      out.push({ ...change, lsn });
      return { ok: true, lsn };
    },
    // 按 lsn 顺序投递，乱序到达的要先缓冲
    consume(fromLsn) {
      return out.filter((e) => e.lsn > fromLsn).sort((a, b) => a.lsn - b.lsn);
    },
    checkpoint() { return lsn; },
    get size() { return out.length; },
  };
}

// 顺序保证：同一个主键的变更必须按 lsn 递增应用，跨主键可并行
export function groupByKey(events) {
  const m = new Map();
  for (const e of events) {
    const k = e.key ?? e.id;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(e);
  }
  for (const list of m.values()) list.sort((a, b) => a.lsn - b.lsn);
  return m;
}

// 延迟：当前时间减事件时间，超过阈值要告警
export function lag(eventTime, now, { thresholdMs = 5000 } = {}) {
  const d = now - eventTime;
  return { lagMs: d, alert: d > thresholdMs };
}

// ============================================================================
// 三问加固：ROW binlog 前后镜像、事务边界位点、幂等重放
//
// 事故中的两类漏数分别由下面两层解决：
// 1. 范围批量 UPDATE 不能靠解析 SQL 里的主键列表；ROW binlog 的
//    UpdateRowsEvent 对每一行都带 before/after 镜像，直接取实际主键。
// 2. 位点不能按语句提交；必须等整个事务的全部行变更应用完，再推进到
//    事务提交坐标（XID/COMMIT/GTID 边界）。崩溃后整事务重放，配合
//    唯一键去重和 upsert/delete 幂等，宁可重复、不可丢失。
// ============================================================================

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value instanceof Map) return canonicalJson(Object.fromEntries(value));
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

// 对目标库快照做稳定哈希；同一份 binlog 重放两次时用它核对终态。
export function stableHash(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function primaryKeyValues(row, primaryKey = 'id') {
  const keys = Array.isArray(primaryKey) ? primaryKey : [primaryKey];
  return keys.map((key) => {
    const value = row?.[key];
    if (value === undefined || value === null) {
      throw new Error(`缺少主键字段 ${String(key)}`);
    }
    return String(value);
  });
}

export function primaryKeyString(row, primaryKey = 'id') {
  return primaryKeyValues(row, primaryKey).join('|');
}

// 变更唯一键：表名 + 主键 + 版本/ binlog 坐标。
// 表没有单调版本字段时，version 退化为不可变 binlog 坐标，而不是 updated_at。
export function changeKey(change) {
  if (change.key !== undefined && change.key !== null) return String(change.key);
  const table = change.table ?? change.tableName ?? 'unknown_table';
  const pk = change.pk !== undefined && change.pk !== null
    ? String(change.pk)
    : primaryKeyString(change.after ?? change.before ?? change, change.primaryKey ?? 'id');
  const version = change.version ?? change.binlog?.coordinate ?? change.order?.seq ?? '0';
  return `${table}:${pk}@${version}`;
}

function compareNumber(a, b) {
  return (a ?? 0) - (b ?? 0);
}

// binlog 顺序是权威顺序：文件序号 -> 事务提交位置 -> 行事件位置 ->
// 事件内行号 -> 解码器分配的行序号。业务更新时间只用于展示/监控。
export function compareBinlogOrder(a, b) {
  const x = a?.order ?? a;
  const y = b?.order ?? b;
  return compareNumber(x.fileSeq, y.fileSeq)
    || compareNumber(x.commitPos, y.commitPos)
    || compareNumber(x.eventPos, y.eventPos)
    || compareNumber(x.eventIndex, y.eventIndex)
    || compareNumber(x.rowIndex, y.rowIndex)
    || compareNumber(x.seq, y.seq);
}

export function checkpointFromTransaction(txn) {
  if (txn?.checkpoint && typeof txn.checkpoint === 'object') return { ...txn.checkpoint };
  const file = txn?.file ?? 'mysql-bin.000001';
  const fileSeq = txn?.fileSeq
    ?? Number(String(file).match(/(\d+)(?=\D*$)/)?.[1] ?? 1);
  return Object.freeze({
    kind: 'transaction',
    txnId: txn?.id ?? null,
    file,
    fileSeq: Number.isFinite(fileSeq) ? fileSeq : 1,
    position: Number(txn?.commitPos ?? txn?.endPos ?? txn?.pos ?? 0),
    commitSeq: Number(txn?.commitSeq ?? 0),
  });
}

export function compareCheckpoint(a, b) {
  return compareNumber(a?.fileSeq, b?.fileSeq)
    || compareNumber(a?.position, b?.position)
    || compareNumber(a?.commitSeq, b?.commitSeq);
}

// 位点存储的内存参考实现；生产可替换为 MySQL/Redis/本地 WAL，但提交语义不变。
export function createCheckpointStore(initial = null) {
  let checkpoint = initial ? { ...initial } : null;
  return {
    get() { return checkpoint ? { ...checkpoint } : null; },
    commitTransaction(txn) {
      checkpoint = checkpointFromTransaction(txn);
      return { ...checkpoint };
    },
    reset() { checkpoint = null; },
  };
}

// 精确 Set 去重适配器；生产可替换为 dedup 模块的 TTL 窗口或目标库唯一键表。
export function createKeySetDedup() {
  const seen = new Set();
  return {
    accept(key) {
      const k = String(key);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    },
    has(key) { return seen.has(String(key)); },
    get size() { return seen.size; },
  };
}

// 目标库的确定性行存储模型：upsert/delete 本身幂等，
// 因此即使去重窗口过期或去重状态丢失，重放同一事件仍收敛到同一状态。
export function createRowChangeTarget() {
  const tables = new Map();
  return {
    apply(change) {
      const tableName = String(change.table ?? 'unknown_table');
      if (!tables.has(tableName)) tables.set(tableName, new Map());
      const table = tables.get(tableName);
      const pk = String(change.pk ?? primaryKeyString(change.after ?? change.before ?? change));

      if (change.op === 'delete') {
        table.delete(pk);
        return { applied: true, op: 'delete', table: tableName, pk };
      }

      // 主键更新在 binlog 里表现为 before.PK -> after.PK；
      // 先删旧主键，再写新镜像，避免目标库残留旧行。
      if (change.op === 'update' && change.beforePk !== undefined && change.beforePk !== null) {
        const oldPk = String(change.beforePk);
        if (oldPk !== pk) table.delete(oldPk);
      }
      const row = { ...(change.after ?? change.before ?? {}) };
      table.set(pk, row);
      return { applied: true, op: change.op ?? 'upsert', table: tableName, pk };
    },
    get(tableName, pk) {
      return tables.get(String(tableName))?.get(String(pk)) ?? null;
    },
    tableSize(tableName) {
      return tables.get(String(tableName))?.size ?? 0;
    },
    snapshot() {
      const out = {};
      for (const [tableName, rows] of tables) out[tableName] = Object.fromEntries(rows);
      return out;
    },
    hash() { return stableHash(this.snapshot()); },
    get size() {
      let n = 0;
      for (const rows of tables.values()) n += rows.size;
      return n;
    },
  };
}

// 从抽象 binlog 事务流解码实际行变更。
//
// 输入是解析后的 binlog 事件夹具（生产中由 mysqlbinlog/Canal/Debezium 等
// ROW 事件解码得到），形状刻意接近真实事件：
//   txn.events[i] = {
//     type: 'update_rows', table: 'orders', pos,
//     rows: [{ before: { id, ... }, after: { id, pay_status } }]
//   }
// 一个批量 UPDATE 对应一个 update_rows 事件、多个 row image；
// 解码器遍历每个 image，而不是解析 SQL 文本里的 WHERE。
export function decodeBinlogChanges(transactions, options = {}) {
  const {
    primaryKeys = {},
    defaultPrimaryKey = 'id',
    versionColumn = 'version',
    includeAborted = false,
  } = options;
  const changes = [];

  for (const txn of transactions ?? []) {
    if (txn.status && txn.status !== 'committed' && !includeAborted) continue;

    const file = txn.file ?? 'mysql-bin.000001';
    const fileSeq = txn.fileSeq
      ?? Number(String(file).match(/(\d+)(?=\D*$)/)?.[1] ?? 1);
    const commitPos = Number(txn.commitPos ?? txn.endPos ?? txn.pos ?? 0);
    const events = txn.events ?? [];

    events.forEach((event, eventIndex) => {
      const type = String(event.type ?? '').toLowerCase();
      const rowEventType = {
        write_rows: 'insert',
        write: 'insert',
        insert_rows: 'insert',
        update_rows: 'update',
        update: 'update',
        delete_rows: 'delete',
        delete: 'delete',
        rows: event.op,
      }[type];
      if (!rowEventType) return;

      const table = event.table ?? txn.table;
      const pkSpec = primaryKeys[table] ?? event.primaryKey ?? defaultPrimaryKey;
      const images = event.rows ?? event.images ?? [];
      const eventPos = Number(event.pos ?? event.position ?? commitPos);

      images.forEach((image, rowIndex) => {
        let before = null;
        let after = null;
        if (rowEventType === 'insert') {
          after = image.after ?? image;
        } else if (rowEventType === 'delete') {
          before = image.before ?? image;
        } else {
          before = image.before ?? image.beforeImage ?? null;
          after = image.after ?? image.afterImage ?? image;
        }

        const keyRow = after ?? before ?? image;
        const pkValues = primaryKeyValues(keyRow, pkSpec);
        const pk = pkValues.join('|');
        const beforePk = before ? primaryKeyString(before, pkSpec) : null;
        const coordinate = `${fileSeq}:${commitPos}:${eventIndex}:${rowIndex}`;
        const sourceVersion = after?.[versionColumn] ?? before?.[versionColumn] ?? null;
        const order = Object.freeze({
          fileSeq: Number.isFinite(fileSeq) ? fileSeq : 1,
          commitPos,
          eventPos,
          eventIndex,
          rowIndex,
          seq: changes.length,
        });

        changes.push({
          key: `${table}:${pk}@${sourceVersion ?? coordinate}`,
          table,
          pk,
          pkValues,
          beforePk,
          op: rowEventType,
          before,
          after,
          version: sourceVersion ?? coordinate,
          sourceVersion,
          txnId: txn.id,
          eventAt: event.eventAt ?? txn.commitTs ?? txn.eventAt ?? null,
          binlog: { file, fileSeq, commitPos, eventPos, eventIndex, rowIndex, coordinate },
          order,
        });
      });
    });
  }

  return changes.sort(compareBinlogOrder);
}

// 旧实现的语句文本解析：只能发现 WHERE 中显式给出的主键等值/IN 列表。
// 范围条件（BETWEEN、>、< 等）且没有主键列表时，返回 captured:false。
export function parseMutationStatement(sql, { primaryKey = 'id' } = {}) {
  const text = String(sql ?? '').trim().replace(/;+\s*$/, '');
  const match = text.match(
    /^(?:UPDATE|DELETE)\s+(?:IGNORE\s+)?`?([\w.$]+)`?\s*(?:SET\s+[\s\S]*?)?\s*WHERE\s+([\s\S]+)$/i,
  );
  if (!match) {
    return { captured: false, reason: 'not_update_or_delete', table: null, keys: [], hasRange: false };
  }

  const table = match[1].split('.').pop().replace(/`/g, '');
  const where = match[2];
  const keys = new Set();
  const pk = escapeRegExp(primaryKey);

  const equality = new RegExp(`(?:^|[^A-Za-z0-9_\`])\`?${pk}\`?\\s*=\\s*(\\d+)`, 'gi');
  for (const m of where.matchAll(equality)) keys.add(Number(m[1]));

  const inList = new RegExp(`\`?${pk}\`?\\s+IN\\s*\\(([^)]*)\\)`, 'gi');
  for (const m of where.matchAll(inList)) {
    for (const part of m[1].split(',')) {
      const n = Number(part.trim().replace(/^['"]|['"]$/g, ''));
      if (Number.isFinite(n)) keys.add(n);
    }
  }

  const hasRange = /\bBETWEEN\b|\b(?:>=|<=|>|<)\b/i.test(where);
  if (keys.size === 0) {
    return {
      captured: false,
      table,
      keys: [],
      hasRange,
      reason: hasRange ? 'range_predicate_without_primary_key_list' : 'no_primary_key_predicate',
    };
  }
  return {
    captured: true,
    table,
    keys: [...keys].sort((a, b) => a - b),
    hasRange,
    reason: hasRange ? 'explicit_primary_keys_with_range' : 'explicit_primary_key_list',
  };
}

export function groupChangesByTransaction(changes) {
  const groups = new Map();
  for (const change of changes ?? []) {
    const id = change.txnId ?? 'unknown_transaction';
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(change);
  }
  return groups;
}

// 消费管线：去重闸门 -> 幂等目标写入 -> 事务边界推进位点。
// dedup 可以是 createKeySetDedup() 或 dedup 模块的 createReplayDedupWindow()。
export function createCdcConsumer({
  target = createRowChangeTarget(),
  dedup = createKeySetDedup(),
  checkpoint = createCheckpointStore(),
  now = () => 0,
} = {}) {
  const stats = {
    received: 0,
    applied: 0,
    duplicates: 0,
    transactionsCommitted: 0,
    transactionsSkippedCheckpoint: 0,
    transactionsAborted: 0,
  };

  function handleChange(change, at) {
    stats.received += 1;
    const key = change.key ?? changeKey(change);
    const when = at ?? now();
    const isNew = typeof dedup?.accept === 'function'
      ? dedup.accept(key, when)
      : dedup instanceof Set
        ? !dedup.has(key) && (dedup.add(key), true)
        : true;

    if (!isNew) {
      stats.duplicates += 1;
      return { status: 'duplicate', key };
    }
    target.apply(change);
    stats.applied += 1;
    return { status: 'applied', key };
  }

  function runTransaction(txn, changes, atForChange) {
    if (txn?.status && txn.status !== 'committed') {
      stats.transactionsAborted += 1;
      return { skipped: 'aborted' };
    }

    const nextCheckpoint = checkpointFromTransaction(txn);
    const current = checkpoint.get();
    if (current && compareCheckpoint(current, nextCheckpoint) >= 0) {
      stats.transactionsSkippedCheckpoint += 1;
      return { skipped: 'checkpoint', checkpoint: current };
    }

    let applied = 0;
    let duplicates = 0;
    for (const change of changes ?? []) {
      const result = handleChange(change, atForChange?.(change));
      if (result.status === 'applied') applied += 1;
      else duplicates += 1;
    }

    const committed = checkpoint.commitTransaction(txn);
    stats.transactionsCommitted += 1;
    return { applied, duplicates, checkpoint: committed };
  }

  return { target, dedup, checkpoint, stats, handleChange, runTransaction };
}

// 纯重放入口：解码 -> 按 binlog 顺序分组 -> 事务边界消费。
// 同样的 transactions 每次传入全新 stores，得到的 stateHash 必须相同。
export function replayBinlog(transactions, options = {}) {
  const changes = options.changes ?? decodeBinlogChanges(transactions, options);
  const groups = groupChangesByTransaction(changes);
  const target = options.target ?? createRowChangeTarget();
  const checkpoint = options.checkpoint ?? createCheckpointStore(options.initialCheckpoint ?? null);
  const dedup = options.dedup ?? createKeySetDedup();
  const consumer = createCdcConsumer({ target, checkpoint, dedup, now: options.now ?? (() => 0) });
  const txnById = new Map((transactions ?? []).map((txn) => [txn.id, txn]));
  const txnIds = [...new Set([...(transactions ?? []).map((txn) => txn.id), ...groups.keys()])];

  for (const txnId of txnIds) {
    const txn = txnById.get(txnId) ?? { id: txnId, status: 'committed' };
    consumer.runTransaction(txn, groups.get(txnId) ?? [], options.atForChange);
  }

  return {
    consumer,
    target,
    checkpoint,
    dedup,
    changes,
    groups,
    stats: consumer.stats,
    state: target.snapshot(),
    stateHash: target.hash(),
  };
}

// 与 bench / artifacts/conclusions.json 对齐的策略常量。
// 去重窗口数值由 dedup.planReplayDedupWindow() 按最大重放 horizon 标定。
export const CDC_REPLAY_POLICY = Object.freeze({
  capture: Object.freeze({
    method: 'row-binlog-before-after-images',
    binlogFormat: 'ROW',
    binlogRowImage: 'FULL',
    preferredImage: 'FULL；若用 MINIMAL 也必须保留主键前后镜像',
    statementTextParsing: 'only-as-legacy-baseline',
    extractActualChangedPrimaryKeys: true,
  }),
  checkpoint: Object.freeze({
    granularity: 'transaction-commit-boundary',
    commitPoint: 'XID/COMMIT/GTID，且事务内全部行变更已应用',
    deliverySemantics: 'at-least-once',
    crashBehavior: '整事务重放，不按语句推进位点',
  }),
  dedup: Object.freeze({
    uniqueKey: ['table', 'primaryKey', 'version-or-binlog-coordinate'],
    windowMs: 360_000,
    maxReplayHorizonMs: 330_000,
    overheadToleranceMax: 0.2,
  }),
  ordering: Object.freeze({
    authority: 'binlog-coordinate',
    fallbackWhenNoMonotonicVersion: 'file/commitPos/eventPos/rowIndex',
    businessUpdatedAt: 'monitoring-only-not-order-authority',
  }),
  replay: Object.freeze({
    idempotentUpsert: true,
    idempotentDelete: true,
    deterministicStateHash: true,
    sameBinlogTwiceSameTargetState: true,
  }),
});

export const CDC_CONCLUSIONS = Object.freeze([
  {
    id: 'capture-row-images',
    decision: '使用 ROW 模式 binlog，遍历 UpdateRowsEvent 的 before/after 镜像提取实际变更主键；范围批量 UPDATE 逐行展开，不解析 WHERE 文本。',
    anchor: '固定种子事故仿真中 6 条范围批量语句影响 72 个订单；语句解析只捕获 11928/12000 个订单，行镜像捕获 12000/12000。',
  },
  {
    id: 'checkpoint-transaction-boundary',
    decision: '位点只在事务全部行变更应用后推进到事务提交坐标；崩溃后从上个事务边界整事务重放。',
    anchor: '200 次随机崩溃恢复 + 两次完整重放终态哈希零分歧；去重丢失场景由幂等 upsert/delete 兜住。',
  },
  {
    id: 'dedup-window-calibrated',
    decision: '去重窗口按最大重放 horizon（位点回退 300s + 恢复 25s + 时钟 skew 5s = 330s）规划，5% 安全余量并向上取整到 30s，得到 360000ms（6 分钟），相对下界 overhead 9.09%，不超过两成。',
    anchor: '5 个固定种子 × 500 个重放 horizon 样本，360s 窗口识别率 100%；30/60/120/180/240/300s 短窗口在尾部出现漏去重。',
  },
]);
