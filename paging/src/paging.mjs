
// 分页：先排序再 offset 与按键范围取数，在排序键和主键不一致时结果可能不同
// 这个差异小数据量看不出来，要到百万行级别才显形，压测量级必须贴近生产

// offset 分页：按排序键稳定排序，排序键相同用主键兜底，深翻页代价随 offset 线性增长
export function offsetPage(rows, { page = 1, size = 20, sortBy, tiebreaker = 'id', order = 'asc' } = {}) {
  const dir = order === 'asc' ? 1 : -1;
  const sorted = [...rows].sort((a, b) => {
    if (a[sortBy] !== b[sortBy]) return a[sortBy] > b[sortBy] ? dir : -dir;
    return a[tiebreaker] > b[tiebreaker] ? dir : a[tiebreaker] < b[tiebreaker] ? -dir : 0;
  });
  return sorted.slice((page - 1) * size, page * size);
}

// 范围分页：沿排序键走游标，要求排序键与游标一致，否则取到的不是同一批行
export function keysetPage(rows, { cursor = null, size = 20, sortBy, order = 'asc' } = {}) {
  const dir = order === 'asc' ? 1 : -1;
  const filtered = cursor === null
    ? rows
    : rows.filter((r) => (dir === 1 ? r[sortBy] > cursor : r[sortBy] < cursor));
  return [...filtered]
    .sort((a, b) => (a[sortBy] > b[sortBy] ? dir : a[sortBy] < b[sortBy] ? -dir : 0))
    .slice(0, size);
}

// 两种分页取同一页时是否稳定一致：不一致说明排序键与主键不匹配
export function stable({ rows, sortBy, tiebreaker = 'id', page, size }) {
  const byOffset = offsetPage(rows, { page, size, sortBy, tiebreaker });
  const prev = offsetPage(rows, { page: page - 1, size, sortBy, tiebreaker });
  const cursor = prev.length ? prev[prev.length - 1][sortBy] : null;
  const byKeyset = keysetPage(rows, { cursor, size, sortBy });
  const same = byOffset.length === byKeyset.length
    && byOffset.every((r, i) => r[tiebreaker] === byKeyset[i]?.[tiebreaker]);
  return { stable: same, offsetRows: byOffset.map((r) => r[tiebreaker]), keysetRows: byKeyset.map((r) => r[tiebreaker]) };
}

// 压测量级门槛：行数没到生产规模，分页与排序的差异根本不会显形
export function loadAdequate(testRows, prodRows, { minRatio = 0.1, hardFloor = 1e6 } = {}) {
  const byRatio = testRows >= prodRows * minRatio;
  const byFloor = testRows >= hardFloor;
  return { adequate: byRatio && byFloor, reasons: { ratioMet: byRatio, floorMet: byFloor } };
}
