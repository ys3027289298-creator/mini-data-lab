# kpi

`node --test` 跑自检；`node kpi/verify.mjs` 做故事级核验；`bash verify.sh` 一键验收。

## 经营看板：环比口径、口径版本、快照可复现

按事故发生的顺序修三处，核心实现见 `src/kpi.mjs`（环比原语）与 `src/dashboard.mjs`
（看板模型、口径切换、快照审计）。

### 1. 基数为零不是「没有增长」，是「没有可比对象」

```
环比 = (本月 − 上月) / 上月
```

`momTerm(current, previous, { currentBasis, previousBasis })` 把不可比的情况分开：
`zero_base`（上月 0、本月有收入）、`both_zero`、`missing_base`（上月缺数据，不是 0）、
`missing_current`、`basis_mismatch`（两期口径版本不同）。

聚合 `aggregateMom(terms, { denominator })`：

| 口径 | 分母 | 用途 |
|---|---|---|
| `valid`（默认） | 有效样本数（算出来的项数） | 新看板 |
| `calendar` | 日历月数，不可比项按 0 计 | 复现旧看板 |
| `zero_base_only` | 只把零基数排除，缺失月仍按 0 | 反例：只修一处 |

没有有效样本时均值是 `null`，不是 0。`null` 必须在图表上显示为空，不能画成零。

### 2. 口径变更：带版本并存，或整段回溯

- `BASIS.GROSS=1`（毛收入）、`BASIS.NET=2`（退款后收入）；
- `financeCloseDate(period)` / `cutoverPeriod(approvedAt)`：切换时点由**财务结账周期**定出，
  审批日期只决定「下一个还没结账的账期」是哪个月；
- 每条明细 `{period, channel, gross, refund}` 两个版本都能从同一行算出，缺版本就返回 `null`；
- `basisChangeReading()` 三种做法：`legacy`（接起来，出现假陡降）、`coexist`（带版本，
  切换月判 `basis_mismatch` 不参与均值）、`restate`（历史整段按新口径重算）。

### 3. 快照：存明细或存查询 + 版本水位

`snapshotStoreValue` 只存算好的值；`snapshotStoreQuery` 存查询规范与
`watermark: { correctionsUpTo, basisVersion }`；`snapshotStoreDetail` 存整份明细与修正清单。
`replaySnapshot()` 对 query/detail 按水位重放，`snapshotAudit()` 逐单元格算复现误差。
`chooseSnapshotStrategy()` 先按可复现（误差 ≤ 20%）筛，再按 3 年存储量排序；
`null` 表示「无源可复现」，不当作 0。

### API

```js
momTerm(current, previous, { currentBasis, previousBasis }) // 单项环比，带可比标记
aggregateMom(terms, { denominator })                        // 'valid' | 'calendar' | 'zero_base_only'
buildSeries(periods, values, { basisByPeriod, tagged })     // 看板序列
boardReading({ series, endPeriod, window, denominator })     // 窗口均值和有效样本数
cutoverPeriod(approvedAt)                                    // 由结账日定出的切换账期
basisChangeReading({ endPeriod })                            // legacy / coexist / restate 三种读数
newChannelReviews()                                          // 新渠道三次月度会读数
channelRanking({ endPeriod, denominator })                   // 渠道排名
lostQuarter()                                                // 砍渠道后三个月的损失（模型外推）
partialFixCounterexample()                                   // 只修零基数的反例
snapshotAudit() / chooseSnapshotStrategy() / snapshotCost()  // 快照复现与成本
buildResults() / headline()                                  // 汇总与三个头条结论
```
