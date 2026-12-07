
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  movingAverage, seasonal, mape, interval,
  IQR_FACTOR, normalRange, filterNormal,
  splitByCalendar, yoyRates, cleanedPhaseRates, forecastPromo, forecastOne,
  createMonthlyJob, queryRange, forecastVsActual,
  robustLine, rejectManualEdit,
} from '../src/forecast.mjs';

test('简单移动平均', () => {
  assert.deepEqual(movingAverage([1, 2, 3], 3).slice(-1), [2]);
});
test('空序列返回空', () => {
  assert.deepEqual(movingAverage([]), []);
});
test('窗口内首项为自身', () => {
  assert.equal(movingAverage([5, 5, 5], 3)[0], 5);
});
test('按周期分组', () => {
  assert.equal(seasonal([1, 2, 3, 4], 2).length, 2);
});
test('同相位取均值', () => {
  assert.equal(seasonal([1, 3], 2)[0].mean, 1);
});
test('误差计算', () => {
  assert.ok(Math.abs(mape([100], [90]).mape - 0.1) < 1e-9);
});
test('零值被跳过', () => {
  assert.equal(mape([0, 100], [1, 90]).n, 1);
});
test('全零无误差', () => {
  assert.equal(mape([0], [1]).mape, null);
});
test('区间包住点预测', () => {
  const r = interval(100, [0.1, 0.2]);
  assert.ok(r.low <= 100 && r.high >= 100);
});
test('无历史时区间退化', () => {
  assert.equal(interval(100, []).note, 'no_history');
});

// ===== 基线去异常 =====
test('IQR 倍数是命名常量 1.5，不是随手写的魔数', () => {
  assert.equal(IQR_FACTOR, 1.5);
  const r = normalRange([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(r.factor, 1.5);
  assert.ok(r.low < r.high);
});

test('2400 万一次性合同（常规月 6 倍）落在正常区间外被剔除', () => {
  const regular = [400, 420, 380, 410, 390, 405, 395, 415, 400, 408, 392, 402];
  const points = [...regular, 2400].map((value, i) => ({ period: `2025-${String((i % 12) + 1).padStart(2, '0')}`, index: i, value }));
  const { kept, dropped, range } = filterNormal(points);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].value, 2400);
  assert.ok(2400 > range.high);
  assert.equal(kept.length, regular.length);
});

test('剔除后虚低的同比谷消失：被污染基线显著低估，清洗基线回到正常水平', () => {
  // 两年月度数据，去年 3 月（index 2）有一笔 2400 万的一次性合同
  const normalMonth = (m) => 400 + 10 * Math.sin(m / 2);
  const history = [];
  for (let y = 0; y < 2; y++) {
    for (let m = 0; m < 12; m++) {
      const index = y * 12 + m;
      let value = normalMonth(m) * (1 + 0.08 * y);
      if (y === 0 && m === 2) value = 2400; // 去年 3 月的一次性大额合同
      history.push({ period: `202${5 + y}-${String(m + 1).padStart(2, '0')}`, index, value });
    }
  }
  const target = { period: '2027-03', index: 26 };
  const clean = forecastOne(target, history, []);
  const dirtyRate = yoyRates(history, { period: 12 }).get(2);
  // 合同点剔除后 3 月相位只剩一个点算不出相位同比，走全局正常样本的平均增速兜底
  const { rates: cleanRates } = cleanedPhaseRates(filterNormal(history).kept);
  const globalCleanRate = [...cleanRates.values()].reduce((a, b) => a + b, 0) / cleanRates.size;

  assert.ok(clean.dropped.includes('2025-03'));        // 合同月被识别并剔除
  assert.ok(dirtyRate < -0.5);                         // 6 倍基数把污染基线压成深度负增长
  assert.ok(Math.abs(globalCleanRate - 0.08) < 0.05);  // 清洗后的正常样本回到真实增速 ~8%
  assert.equal(clean.rateSource, 'global');            // 断档相位显式标注兜底来源
  assert.ok(Math.abs(clean.rate - globalCleanRate) < 1e-9);
  assert.ok(Math.abs(clean.value - normalMonth(2) * 1.08 ** 2) / clean.value < 0.1);
});

test('相位同比够用时优先用相位，不触发全局兜底', () => {
  // 两年完整的 3 月数据且无异常：相位内有两个点，直接出相位同比
  const history = [
    { period: '2024-03', index: 2, value: 380 },
    { period: '2025-03', index: 14, value: 410.4 },
    { period: '2024-04', index: 3, value: 300 },
    { period: '2025-04', index: 15, value: 330 },
  ];
  const r = forecastOne({ period: '2026-03', index: 26 }, history, []);
  assert.equal(r.rateSource, 'phase');
  assert.ok(Math.abs(r.rate - 0.08) < 1e-9);
});

test('同比按日历月相位分组：各月的季节水平不互相串', () => {
  // 3 月都是 400 量级、6 月都是 900 量级；分组后各自算同比，不会拿 6 月当 3 月的基线
  const history = [
    { period: '2024-03', index: 2, value: 380 },
    { period: '2025-03', index: 14, value: 410 },
    { period: '2024-06', index: 5, value: 850 },
    { period: '2025-06', index: 17, value: 920 },
  ];
  const rates = yoyRates(history, { period: 12 });
  assert.ok(Math.abs(rates.get(2) - (410 - 380) / 380) < 1e-9);
  assert.ok(Math.abs(rates.get(5) - (920 - 850) / 850) < 1e-9);
});

test('小样本下 IQR 围栏会退化：每个相位只有两个点时剔不动，所以围栏必须用全分布定', () => {
  // 两点时 Q1=min、Q3=max，围栏必然包住两点——这是 1.5IQR 的数学边界，不是 bug
  const r = normalRange([400, 2400]);
  assert.ok(r.low <= 400 && r.high >= 2400);
  // 但放进完整月度分布里，同一个 2400 立刻落在围栏外
  const full = Array.from({ length: 23 }, (_, i) => 400 + (i % 5));
  const f = filterNormal([...full.map((value, i) => ({ period: `p${i}`, index: i, value })), { period: 'x', index: 99, value: 2400 }]);
  assert.equal(f.dropped[0].value, 2400);
  assert.equal(f.kept.length, 23);
});

test('全部样本被剔除或输入为空时显式退化，不硬给一个数字', () => {
  assert.equal(filterNormal([]).reason, 'empty');
  const r = filterNormal([
    { period: 'a', index: 0, value: 1 }, { period: 'b', index: 1, value: 1 },
    { period: 'c', index: 2, value: 1 }, { period: 'd', index: 3, value: 1 },
    { period: 'e', index: 4, value: 99999 },
  ]);
  assert.equal(r.kept.length, 4); // 1.5IQR 下 99999 被剔，四个 1 保留
  assert.equal(r.dropped[0].value, 99999);
  const none = forecastOne({ period: 'x', index: 0 }, [], []);
  assert.equal(none.value, null);
  assert.equal(none.reason, 'empty');
});

// ===== 业务日历切分 =====
test('大促节点按运营事先标记切出，不混在普通月度里', () => {
  const points = [
    { period: '2026-06', index: 17, value: 500 },
    { period: '2026-11', index: 22, value: 600 },
  ];
  const marks = [
    { period: '2026-06', node: '618', markedAt: 1000 },
    { period: '2026-11', node: 'double11', markedAt: 1000 },
  ];
  const r = splitByCalendar(points, marks, { now: () => 2000 });
  assert.equal(r.promo.length, 2);
  assert.equal(r.normal.length, 0);
  assert.equal(r.promo[0].node, '618');
});

test('事后补的标记不接受，按普通点处理并留痕', () => {
  const points = [{ period: '2026-06', index: 17, value: 500 }];
  const marks = [{ period: '2026-06', node: '618', markedAt: 3000 }];
  const r = splitByCalendar(points, marks, { now: () => 2000 });
  assert.equal(r.normal.length, 1);
  assert.equal(r.promo.length, 0);
  assert.equal(r.lateMarks[0].node, '618');
});

test('大促月走节点模型：同节点历史均值，不用月度同比', () => {
  const history = [
    { period: '2024-06', index: 5, value: 800, node: '618' },
    { period: '2025-06', index: 17, value: 1000, node: '618' },
  ];
  const r = forecastPromo({ node: '618' }, history);
  assert.equal(r.value, 900);
  assert.equal(r.basedOn, 2);
  assert.equal(forecastPromo({ node: 'unknown' }, history).reason, 'no_promo_history');
});

test('forecastOne 对大促月和普通月分流', () => {
  const history = [
    { period: '2025-06', index: 17, value: 900 },
    { period: '2024-06', index: 5, value: 800 },
    { period: '2025-03', index: 14, value: 400 },
    { period: '2024-03', index: 2, value: 380 },
  ];
  const marks = [
    { period: '2026-06', node: '618', markedAt: 1000 },
    { period: '2025-06', node: '618', markedAt: 900 },
    { period: '2024-06', node: '618', markedAt: 800 },
  ];
  const promo = forecastOne({ period: '2026-06', index: 29 }, history, marks, { now: () => 2000 });
  assert.equal(promo.node, '618');
  assert.equal(promo.value, 850);
  const normal = forecastOne({ period: '2026-03', index: 26 }, history, marks, { now: () => 2000 });
  assert.ok(normal.value > 0);
  assert.equal(normal.lateMarks.length, 0);
});

// ===== 每月 1 号批任务：幂等 + 缓存 =====
function fakeCache() {
  const m = new Map();
  return {
    get: (k) => (m.has(k) ? m.get(k) : null),
    set: (k, v) => m.set(k, v),
    del: (k) => m.delete(k),
    dump: () => new Map(m),
  };
}

test('批任务同月重跑幂等，写表后刷新缓存', async () => {
  let writes = 0;
  const cache = fakeCache();
  const job = createMonthlyJob({
    now: () => 5000,
    cache,
    writePrediction: async () => { writes++; },
  });
  const history = [
    { period: '2025-03', index: 14, value: 400 },
    { period: '2024-03', index: 2, value: 380 },
  ];
  const target = { period: '2026-03', index: 26 };
  const first = await job.run([target], history, []);
  const second = await job.run([target], history, []);
  assert.equal(writes, 1);
  assert.equal(second[0].skipped, 'idempotent');
  assert.equal(cache.get('forecast:2026-03').period, '2026-03');
  assert.equal(first[0].period, '2026-03');
});

test('看板按月份区间查询：缓存未命中才回源并回填', () => {
  const cache = fakeCache();
  let loads = 0;
  const load = (period) => { loads++; return { period, value: 100 }; };
  const r1 = queryRange(cache, load, '2026-01', '2026-03');
  const r2 = queryRange(cache, load, '2026-01', '2026-03');
  assert.equal(r1.length, 3);
  assert.equal(loads, 3);
  assert.equal(r2.length, 3);
  assert.equal(loads, 3); // 第二次全走缓存
});

// ===== 对比报表：按业务日历分组 =====
test('预测 vs 实际报表：整体误差与节点分组误差都给出', () => {
  const rows = [
    { period: '2026-03', forecast: 400, actual: 404 },
    { period: '2026-06', forecast: 900, actual: 990 }, // 大促月误差 10%
  ];
  const marks = [{ period: '2026-06', node: '618', markedAt: 1 }];
  const r = forecastVsActual(rows, marks);
  assert.equal(r.detail.length, 2);
  assert.ok(Math.abs(r.detail[0].ape - 4 / 404) < 1e-9);       // APE 以实际值为分母
  assert.ok(Math.abs(r.nodeMap.get('618').mape - 90 / 990) < 1e-9);  // |900-990|/990
  assert.ok(Math.abs(r.nodeMap.get('normal').mape - 4 / 404) < 1e-9);
  assert.ok(r.mape > 0);
});

// ===== 对照：稳健回归 =====
test('Theil-Sen 稳健回归不被 6 倍异常点撬动', () => {
  const clean = [];
  for (let i = 0; i < 10; i++) clean.push({ index: i, value: 10 + 2 * i });
  const polluted = [...clean.slice(0, 5), { index: 5, value: 2400 }, ...clean.slice(6)];
  const a = robustLine(clean);
  const b = robustLine(polluted);
  assert.ok(Math.abs(a.slope - 2) < 1e-9);
  assert.ok(Math.abs(b.slope - 2) < 1e-9); // 中位数斜率几乎不变
  assert.ok(Math.abs(b.intercept - a.intercept) < 1);
});

// ===== 反例：人工修数 =====
test('预测之后人工修数字一律拒绝，要求回数据层重跑', () => {
  const r = rejectManualEdit({ period: '2026-03', value: 999 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'manual_override_forbidden');
  assert.equal(r.remedy, 'fix_baseline_and_rerun');
  assert.equal(rejectManualEdit({ period: 'x' }).reason, 'bad_edit');
});

// ===== 端到端：脏基线 vs 清洗基线的误差改善 =====
test('端到端：剔除一次性合同后，目标月预测误差从四成量级降到个位数', () => {
  // 两年历史：常规月 ~400、真实年增速 8%；去年 3 月混入 2400 万一次性合同
  const base = (m) => 400 + 8 * Math.sin(m);
  const history = [];
  for (let y = 0; y < 2; y++) for (let m = 0; m < 12; m++) {
    const index = y * 12 + m;
    let value = base(m) * (1 + 0.08 * y);
    if (y === 0 && m === 2) value = 2400;
    history.push({ period: `202${5 + y}-${String(m + 1).padStart(2, '0')}`, index, value });
  }
  const ape = (actual, forecast) => Math.abs(actual - forecast) / actual;
  // 旧系统的做法：直接拿去年同月做同比外推。合同次年（2026）预测 3 月时，
  // 基数正是 2025-03 的 2400 万，虚高基线直接把预测带偏
  const legacyForecast = (m) => {
    const lastYearSameMonth = history.find((p) => p.index === m); // 去年同月，3 月即那笔 2400 万
    return lastYearSameMonth.value * 1.08;
  };
  let cleanSum = 0;
  const months = [2, 5, 10]; // 3 月（合同同月）、6 月、11 月
  for (const m of months) {
    const target = { period: `2026-${String(m + 1).padStart(2, '0')}`, index: 12 + m };
    const actual = base(m) * 1.08; // 2026 年真实值
    const clean = forecastOne(target, history, []);
    cleanSum += ape(actual, clean.value);
  }
  // 受污染的合同同月：旧基线误差按倍计，清洗后回到个位数
  const marchActual = base(2) * 1.08;
  const marchDirty = ape(marchActual, legacyForecast(2));
  const marchClean = ape(marchActual, forecastOne({ period: '2026-03', index: 14 }, history, []).value);
  assert.ok(marchDirty > 0.4, `合同同月脏基线误差应超四成，实际 ${marchDirty}`);
  assert.ok(marchClean < 0.1, `合同同月清洗后误差应为个位数，实际 ${marchClean}`);
  // 未受污染月份两种做法都不偏，清洗没有引入新的误差
  const cleanMape = cleanSum / months.length;
  assert.ok(cleanMape < 0.1);
});
