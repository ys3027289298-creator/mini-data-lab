
// 两条优化路线对照：改写查询（一次性成本、无维护）与物化视图（持续刷新成本、查询更快）
// 各算一次维护成本与收益，照这两个指标挑一条，不能只看执行计划漂亮

// 物化视图刷新代价：每次刷新的成本乘以单位时间刷新次数
export function refreshCost({ perRefreshMs, refreshesPerHour }) {
  return perRefreshMs * refreshesPerHour;
}

// 总持有成本：改写是一次性投入，物化视图是刷新成本的长期累积
export function totalCost({ rewriteOnceMs, perRefreshMs, refreshesPerHour, hours }) {
  return {
    rewrite: rewriteOnceMs,
    mv: refreshCost({ perRefreshMs, refreshesPerHour }) * hours,
  };
}

// 回本时长：物化视图累计省下的查询时间什么时候抵掉它的刷新成本
export function paybackHours({ querySaveMs, queriesPerHour, perRefreshMs, refreshesPerHour }) {
  const savePerHour = querySaveMs * queriesPerHour;
  const costPerHour = perRefreshMs * refreshesPerHour;
  if (savePerHour <= costPerHour) return Infinity;
  return costPerHour === 0 ? 0 : costPerHour / (savePerHour - costPerHour);
}

// 数据新鲜度：视图刷新间隔越大越旧，超过业务容忍上限就不能用
export function staleness(refreshIntervalMin, toleranceMin = 60) {
  return { staleMinutes: refreshIntervalMin, acceptable: refreshIntervalMin <= toleranceMin };
}

// 选路：两个指标都过线才选物化视图，否则退回查询改写
export function choose({ querySaveMs, queriesPerHour, perRefreshMs, refreshesPerHour, hours, rewriteOnceMs, toleranceMin, refreshIntervalMin }) {
  const c = totalCost({ rewriteOnceMs, perRefreshMs, refreshesPerHour, hours });
  const payback = paybackHours({ querySaveMs, queriesPerHour, perRefreshMs, refreshesPerHour });
  const fresh = staleness(refreshIntervalMin, toleranceMin);
  const pick = payback < hours && fresh.acceptable ? 'materialized_view' : 'rewrite';
  return { pick, costs: c, paybackHours: payback, freshness: fresh };
}
