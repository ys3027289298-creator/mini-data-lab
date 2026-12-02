
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CDC_CONCLUSIONS,
  CDC_REPLAY_POLICY,
  compareBinlogOrder,
  createCdcConsumer,
  createCheckpointStore,
  createKeySetDedup,
  createRowChangeTarget,
  decodeBinlogChanges,
  parseMutationStatement,
  replayBinlog,
} from '../src/cdc.mjs';
import { createReplayDedupWindow } from '../../dedup/src/dedup.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function orderUpdateTxn(id, commitPos, rows, { commitTs = 1000 } = {}) {
  return {
    id,
    status: 'committed',
    file: 'mysql-bin.000001',
    fileSeq: 1,
    commitPos,
    commitTs,
    events: [{ type: 'update_rows', table: 'orders', pos: commitPos - 80, rows }],
  };
}

test('范围批量 UPDATE 从前后镜像展开全部实际主键', () => {
  const ids = Array.from({ length: 12 }, (_, i) => 11929 + i);
  const txn = orderUpdateTxn('batch-1', 5000, ids.map((id) => ({
    before: { id, pay_status: 'PENDING', updated_at: 1796100000 },
    after: { id, pay_status: 'PAID', updated_at: 1796200000, repair_batch: 'B1' },
  })));

  const changes = decodeBinlogChanges([txn]);
  assert.equal(changes.length, 12);
  assert.deepEqual(changes.map((c) => Number(c.pk)), ids);
  assert.ok(changes.every((c) => c.op === 'update' && c.before.pay_status === 'PENDING'));
  assert.ok(changes.every((c) => c.after.pay_status === 'PAID'));
  assert.match(changes[0].key, /^orders:11929@1:5000:0:0$/);
});

test('语句文本解析会跳过没有主键列表的范围更新', () => {
  const sql = "UPDATE orders SET pay_status='PAID', updated_at=1796200000 WHERE pay_status='PENDING' AND id BETWEEN 11929 AND 11940";
  const parsed = parseMutationStatement(sql);
  assert.equal(parsed.captured, false);
  assert.equal(parsed.reason, 'range_predicate_without_primary_key_list');
  assert.equal(parsed.hasRange, true);

  const explicit = parseMutationStatement('UPDATE orders SET pay_status=\'PAID\' WHERE id=42');
  assert.equal(explicit.captured, true);
  assert.deepEqual(explicit.keys, [42]);

  const inList = parseMutationStatement('UPDATE orders SET x=1 WHERE id IN (7, 3, 7, 9)');
  assert.deepEqual(inList.keys, [3, 7, 9]);
});

test('一个事务中的多条语句/多个行事件全部按事务顺序解码', () => {
  const txn = {
    id: 'payment-txn-1',
    status: 'committed',
    commitPos: 1000,
    events: [
      {
        type: 'update_rows',
        table: 'orders',
        rows: [{ before: { id: 1, pay_status: 'PENDING' }, after: { id: 1, pay_status: 'PAID' } }],
      },
      {
        type: 'write_rows',
        table: 'order_payments',
        rows: [{ after: { payment_id: 'P1', order_id: 1, status: 'SUCCESS' } }],
      },
    ],
  };
  const changes = decodeBinlogChanges([txn], {
    primaryKeys: { orders: 'id', order_payments: 'payment_id' },
  });
  assert.equal(changes.length, 2);
  assert.deepEqual(changes.map((c) => c.table), ['orders', 'order_payments']);
  assert.deepEqual(changes.map((c) => c.pk), ['1', 'P1']);
  assert.equal(changes[1].order.eventIndex, 1);
});

test('没有单调版本时按 binlog 坐标排序，而不是同一秒的 updated_at', () => {
  const sameTime = 1796200000;
  const changes = [
    {
      table: 'orders', pk: '1', op: 'update',
      after: { id: 1, updated_at: sameTime },
      order: { fileSeq: 1, commitPos: 200, eventPos: 190, eventIndex: 0, rowIndex: 1, seq: 1 },
    },
    {
      table: 'orders', pk: '2', op: 'update',
      after: { id: 2, updated_at: sameTime },
      order: { fileSeq: 1, commitPos: 100, eventPos: 90, eventIndex: 0, rowIndex: 0, seq: 0 },
    },
  ];
  const sorted = [...changes].sort(compareBinlogOrder);
  assert.deepEqual(sorted.map((c) => c.pk), ['2', '1']);

  const txns = [
    orderUpdateTxn('late-business-time', 200, [{
      before: { id: 1 }, after: { id: 1, updated_at: 2000 },
    }], { commitTs: 2000 }),
    orderUpdateTxn('early-business-time', 100, [{
      before: { id: 2 }, after: { id: 2, updated_at: 1000 },
    }], { commitTs: 1000 }),
  ];
  const decoded = decodeBinlogChanges(txns);
  assert.deepEqual(decoded.map((c) => c.pk), ['2', '1']);
});

test('回滚/未提交事务不产生变更和位点推进', () => {
  const txn = orderUpdateTxn('rolled-back', 999, [{
    before: { id: 1 }, after: { id: 1, pay_status: 'PAID' },
  }]);
  txn.status = 'rolled_back';
  const result = replayBinlog([txn]);
  assert.equal(result.changes.length, 0);
  assert.equal(result.target.size, 0);
  assert.equal(result.stats.transactionsAborted, 1);
  assert.equal(result.checkpoint.get(), null);
});

test('同一份 binlog 两次全新重放得到相同目标状态哈希', () => {
  const log = [
    orderUpdateTxn('normal-1', 1000, [{
      before: { id: 1, pay_status: 'PENDING', updated_at: 100 },
      after: { id: 1, pay_status: 'PAID', updated_at: 200 },
    }]),
    orderUpdateTxn('batch-1', 2000, [3, 4].map((id) => ({
      before: { id, pay_status: 'PENDING', updated_at: 100 },
      after: { id, pay_status: 'PAID', updated_at: 200 },
    }))),
  ];
  const first = replayBinlog(log, { dedup: createReplayDedupWindow({ windowMs: 360_000, now: () => 0 }) });
  const second = replayBinlog(log, { dedup: createReplayDedupWindow({ windowMs: 360_000, now: () => 0 }) });
  assert.equal(first.stateHash, second.stateHash);
  assert.equal(first.target.get('orders', '1').pay_status, 'PAID');
  assert.equal(first.target.tableSize('orders'), 3);
});

test('同一 binlog 重复投递到同一消费管线时去重且终态不变', () => {
  const log = [orderUpdateTxn('t1', 1000, [1, 2].map((id) => ({
    before: { id, pay_status: 'PENDING' },
    after: { id, pay_status: 'PAID' },
  })))];
  const changes = decodeBinlogChanges(log);
  const target = createRowChangeTarget();
  const dedup = createReplayDedupWindow({ windowMs: 360_000, now: () => 0 });
  const checkpoint = createCheckpointStore();
  const consumer = createCdcConsumer({ target, dedup, checkpoint, now: () => 0 });

  for (const change of changes) consumer.handleChange(change, 0);
  const hashAfterFirst = target.hash();
  for (const change of changes) consumer.handleChange(change, 0);

  assert.equal(target.hash(), hashAfterFirst);
  assert.equal(consumer.stats.received, 4);
  assert.equal(consumer.stats.duplicates, 2);
  assert.equal(dedup.stats.hits, 2);
});

test('事务中途崩溃后按事务边界重放，终态与无崩溃参考一致', () => {
  const log = [
    {
      id: 't1', status: 'committed', commitPos: 100,
      events: [
        { type: 'update_rows', table: 'orders', rows: [
          { before: { id: 1 }, after: { id: 1, status: 'PAID' } },
        ] },
        { type: 'write_rows', table: 'order_payments', rows: [
          { after: { payment_id: 'p1', order_id: 1 } },
        ] },
      ],
    },
    {
      id: 't2', status: 'committed', commitPos: 200,
      events: [
        { type: 'update_rows', table: 'orders', rows: [
          { before: { id: 2 }, after: { id: 2, status: 'PAID' } },
        ] },
        { type: 'write_rows', table: 'order_payments', rows: [
          { after: { payment_id: 'p2', order_id: 2 } },
        ] },
      ],
    },
    orderUpdateTxn('t3', 300, [3, 4].map((id) => ({
      before: { id }, after: { id, status: 'PAID' },
    }))),
  ];
  const reference = replayBinlog(log, { primaryKeys: { order_payments: 'payment_id' } });
  const groups = replayBinlog(log, { changes: decodeBinlogChanges(log, {
    primaryKeys: { order_payments: 'payment_id' },
  }) }).groups;

  const target = createRowChangeTarget();
  const dedup = createReplayDedupWindow({ windowMs: 360_000, now: () => 0 });
  const checkpoint = createCheckpointStore();
  const beforeCrash = createCdcConsumer({ target, dedup, checkpoint, now: () => 0 });

  beforeCrash.runTransaction(log[0], groups.get('t1'));
  // t2 已应用第一条，但事务位点尚未提交时崩溃。
  beforeCrash.handleChange(groups.get('t2')[0], 10);

  // 重启：target/dedup/checkpoint 是持久状态，新消费者从旧事务边界恢复。
  const recovered = createCdcConsumer({ target, dedup, checkpoint, now: () => 60_000 });
  const t2Result = recovered.runTransaction(log[1], groups.get('t2'));
  recovered.runTransaction(log[2], groups.get('t3'));

  assert.equal(t2Result.duplicates, 1);
  assert.equal(target.hash(), reference.stateHash);
  assert.equal(checkpoint.get().txnId, 't3');
});

test('去重状态丢失时，幂等 upsert/delete 仍保证崩溃重放收敛', () => {
  const log = [
    orderUpdateTxn('t1', 100, [{ before: { id: 1, status: 'PENDING' }, after: { id: 1, status: 'PAID' } }]),
    {
      id: 't2', status: 'committed', commitPos: 200,
      events: [{ type: 'delete_rows', table: 'orders', rows: [{ before: { id: 2, status: 'PAID' } }] }],
    },
  ];
  const reference = replayBinlog(log);
  const changes = decodeBinlogChanges(log);
  const groups = groupChangesByTransactionSafe(changes);

  const target = createRowChangeTarget();
  const checkpoint = createCheckpointStore();
  const first = createCdcConsumer({ target, dedup: createKeySetDedup(), checkpoint });
  first.runTransaction(log[0], groups.get('t1'));
  first.handleChange(groups.get('t2')[0]); // 删除已执行，checkpoint 未提交

  // 去重账本清空/过期：恢复时整事务重放，删除和 upsert 都必须幂等。
  const recovery = createCdcConsumer({ target, dedup: createKeySetDedup(), checkpoint });
  recovery.runTransaction(log[1], groups.get('t2'));

  assert.equal(target.hash(), reference.stateHash);
  assert.equal(target.get('orders', '2'), null);
  assert.deepEqual(target.get('orders', '1'), { id: 1, status: 'PAID' });
});

function groupChangesByTransactionSafe(changes) {
  const m = new Map();
  for (const c of changes) {
    if (!m.has(c.txnId)) m.set(c.txnId, []);
    m.get(c.txnId).push(c);
  }
  return m;
}

test('主键更新按 before/after 迁移，不残留旧主键行', () => {
  const txn = orderUpdateTxn('pk-change', 100, [{
    before: { id: 1, order_no: 'OLD' },
    after: { id: 2, order_no: 'NEW' },
  }]);
  const result = replayBinlog([txn]);
  assert.equal(result.target.get('orders', '1'), null);
  assert.deepEqual(result.target.get('orders', '2'), { id: 2, order_no: 'NEW' });

  const replayAgain = replayBinlog([txn]);
  assert.equal(replayAgain.stateHash, result.stateHash);
});

test('5 个固定种子的随机 binlog 各重放两次哈希一致', () => {
  for (const seed of [1, 7, 42, 99, 20261203]) {
    const rand = mulberry32(seed);
    const txns = [];
    let pos = 1000;
    for (let t = 0; t < 24; t += 1) {
      const rowCount = 1 + Math.floor(rand() * 5);
      const rows = [];
      for (let i = 0; i < rowCount; i += 1) {
        const id = 1 + Math.floor(rand() * 10);
        rows.push({
          before: { id, updated_at: 1000 + Math.floor(rand() * 10) },
          after: { id, status: rand() < 0.5 ? 'PAID' : 'DONE', updated_at: 1000 + Math.floor(rand() * 10) },
        });
      }
      txns.push(orderUpdateTxn(`random-${seed}-${t}`, pos, rows, { commitTs: 1000 + t }));
      pos += 256;
    }
    const a = replayBinlog(txns);
    const b = replayBinlog(txns);
    const c = replayBinlog(txns);
    assert.equal(b.stateHash, a.stateHash, `seed ${seed} 两次重放不一致`);
    assert.equal(c.stateHash, a.stateHash, `seed ${seed} 第三次重放不一致`);
  }
});

test('策略常量与三结论导出包含题面三个锚点', () => {
  assert.equal(CDC_REPLAY_POLICY.capture.method, 'row-binlog-before-after-images');
  assert.equal(CDC_REPLAY_POLICY.checkpoint.granularity, 'transaction-commit-boundary');
  assert.equal(CDC_REPLAY_POLICY.dedup.windowMs, 360_000);
  assert.equal(CDC_REPLAY_POLICY.replay.sameBinlogTwiceSameTargetState, true);
  assert.equal(CDC_CONCLUSIONS.length, 3);
  assert.ok(CDC_CONCLUSIONS.map((c) => c.id).includes('dedup-window-calibrated'));
});
