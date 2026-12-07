
// 一致性级别：读写法定人数、因果、线性一致判定
export function quorum(replicas, { level = 'quorum' } = {}) {
  if (replicas <= 0) return null;
  if (level === 'all') return { read: replicas, write: replicas };
  if (level === 'any') return { read: 1, write: 1 };
  const q = Math.floor(replicas / 2) + 1;
  return { read: q, write: q };
}

// 法定人数相交：R + W > N 才能保证读到最新写
export function guaranteesLatest(read, write, replicas) {
  return read + write > replicas;
}

// 因果：带向量的版本，能判断 a 是否在 b 之前
export function happensBefore(a, b) {
  let le = true, lt = false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const x = a[k] ?? 0, y = b[k] ?? 0;
    if (x > y) le = false;
    if (x < y) lt = true;
  }
  return le && lt;
}

// 相同的向量既不是先后、也不是并发，而是相等
function sameVector(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
  return true;
}

export function concurrent(a, b) {
  if (sameVector(a, b)) return false;
  return !happensBefore(a, b) && !happensBefore(b, a);
}

// 合并：逐分量取最大
export function mergeVector(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}

// ---- 宽表版本一致性：重建加一，缓存版本对不上就穿透 ----

// 版本是否一致：缓存条目自带的版本与宽表元数据当前版本相等才允许用缓存
export function versionsMatch(cachedVersion, tableVersion) {
  return Number.isInteger(cachedVersion) && Number.isInteger(tableVersion) && cachedVersion === tableVersion;
}

// 读路径决策：版本对不上（含缓存没有版本）就要穿透到数据库
export function shouldPassthrough(cachedVersion, tableVersion) {
  return !versionsMatch(cachedVersion, tableVersion);
}

// 宽表元数据里的版本号：每天定时任务重建完宽表之后 +1。
// 离线读的是当天重建完的表（新版本），线上缓存可能还停在昨天的版本；
// 版本号就是两边约定的一致性标尺。
export function createTableVersion({ version = 1, now = () => Date.now() } = {}) {
  let current = version;
  let rebuiltAt = null;
  return {
    get version() { return current; },
    get rebuiltAt() { return rebuiltAt; },
    // 重建完成后调用：版本加一，记录重建时间
    rebuild() {
      current += 1;
      rebuiltAt = now();
      return { version: current, rebuiltAt };
    },
    snapshot() { return { version: current, rebuiltAt }; },
  };
}
