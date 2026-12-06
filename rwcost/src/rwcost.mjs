
// 读写权衡：索引不是只看读的提速，写放大要按业务读写比一起算
// 总代价 = 写的损失与读的收益按读写比例加权，读写比接近的表加索引得不偿失

// 加权净收益：单位时间内读省的减去写多花的，为负就不该建
export function weightedGain({ reads, writes, readSaveMs, writeExtraMs }) {
  const gain = reads * readSaveMs - writes * writeExtraMs;
  return { gain, worthIt: gain > 0 };
}

// 盈亏平衡读写比：读次数至少是写次数的多少倍才回本
export function breakEvenRatio({ readSaveMs, writeExtraMs }) {
  if (readSaveMs <= 0) return Infinity;
  return writeExtraMs / readSaveMs;
}

// 磁盘读次数：普通索引 = 索引扫描 + 回表；覆盖索引不回表但索引本身更大
export function diskReads({ indexHeight = 3, matched, covering = false, extraIndexPages = 0 }) {
  const back = covering ? 0 : matched;
  return indexHeight + matched + back + extraIndexPages;
}

// 两种索引二选一：覆盖索引多出来的页代价要低于它省下的回表代价
// 增肥页只算在覆盖索引头上，普通索引没有这部分体积
export function chooseIndex(stats) {
  const plain = diskReads({ ...stats, covering: false, extraIndexPages: 0 });
  const cover = diskReads({ ...stats, covering: true, extraIndexPages: stats.extraIndexPages ?? 0 });
  return cover < plain
    ? { plan: 'covering', reads: cover, saved: plain - cover }
    : { plan: 'plain', reads: plain, saved: cover - plain };
}

// 表的读写画像：高读写比才适合为读优化，写多读少优先保写
export function trafficProfile(reads, writes, threshold = 10) {
  if (writes === 0) return { ratio: Infinity, kind: 'read_only' };
  const ratio = reads / writes;
  return { ratio, kind: ratio >= threshold ? 'read_heavy' : ratio <= 1 ? 'write_heavy' : 'balanced' };
}
