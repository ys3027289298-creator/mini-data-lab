# report

对外披露报表的分层管线：数据层、展示层、导出层分开，`node --test` 跑自检，
`node report/verify.mjs` 跑故事级核验并写 `artifacts/report-verification.json`
（17 项核验，退出码 0 即全部通过）。

## 事故背景

一份对外披露的经营数据被财务指出销售额多了一成三（+13%）。根因是报表里的
小计行在出报表时被插进了明细表，而汇总代码直接扫整张表求和，把小计当成了
明细。顺着这条链路还查出七处同类隐患：导出整张展示表导致下游重复汇总、
合并单元格留空、页小计被当成全量总计、元单位浮点换算的几分钱误差、
空值被当成零、口径中途变更未回溯、脱敏只在展示层导致导出原值泄漏。

本模块把这条链路重写为三层，并把每条教训锁成测试与核验项。

## 三层边界

```
数据层  原始明细行（DETAIL）
        │  唯一允许参与计算的集合；金额单位为分（整数）；空值=未知；
        │  口径版本随行；脱敏在这一层完成
        ▼
展示层  buildGroupedView / buildPagedReport
        │  在明细之上临时计算类别小计（SUBTOTAL）、页小计（PAGE_SUBTOTAL）、
        │  总计（GRAND_TOTAL），全部带 row_type / row_label 标记；
        │  汇总行是全新对象，明细行保留原引用；展示产物绝不写回数据层
        ▼
导出层  toExportRows / toCsv
        每行带 row_type 与 row_label；维度列在每条明细上重复，不合并单元格；
        下游用 summarizeExport 或自行过滤 row_type === 'detail' 后再汇总
```

核心不变量由 `runDisclosureAudit` 逐条核验，测试见
[`test/report.test.mjs`](./test/report.test.mjs)（42 个测试）。

## 三个必须定清楚的问题

1. **哪层该算。** 参与计算的记录集合必须等于原始明细集合。`detailRows(rows)`
   只放行 `row_type` 缺失或为 `detail` 的行；`buildGroupedView` 生成的小计行
   只存在于 `viewRows`，审计用对象引用集合证明视图里的明细与源数组是同一批行。
   旧路径 `legacyScanSum` 保留在模块里，只用于复现事故与量化虚增，披露管线
   不调用它。
2. **导出的行算什么。** 导出表每一行都有 `row_type`
   （`detail` / `subtotal` / `page_subtotal` / `grand_total`）和人类可读的
   `row_label`。下游契约是只汇总 `detail`：`summarizeExport(exportRows)`
   返回的 `totalCents` 必须等于披露总计。事故数据集上，正确过滤得到
   1,000,000 分；不过滤把明细、类别小计、总计全加起来得到 3,000,000 分。
3. **空值代表什么。** `null` / `undefined` / `''` 一律表示**未知**，
   与数值 `0` 严格区分。`sumCents` 跳过未知并计数；`averageKnown` 只在已知
   值上求平均，没有已知值时返回 `mean: null`。对照函数
   `legacyAverageZeroFill` 复现旧错误：`[100, null, 300]` 的正确均值是
   200，零填充均值是 133.33。

## 八类问题与对应实现

| 故事里的问题 | 实现 | 锁定的行为 |
| --- | --- | --- |
| 小计混入明细汇总，销售额 +13% | `detailRows`、`buildGroupedView`、`diagnoseMixedTable`、`legacyScanSum` | 固定事故集复现虚增率恰好 0.13；新管线合计 1,000,000 分 |
| 导出展示层整张表，下游再汇总重复 | `toExportRows`、`summarizeExport`、`parseCsvObjects` | CSV 往返后按 `row_type=detail` 汇总仍是 1,000,000 |
| 合并单元格只有首行有值，下游读成空/零 | 导出不合并；维度逐行重复；`fillMergedKeys` 修复历史文件 | 12 条明细的 category 全部有值，electronics 重复 6 次 |
| 分页各有页小计，末页小计被当成全量 | `paginate`、`buildPagedReport`；标签 `页小计（第 x 页 / 共 n 页，仅含本页 k 行）` 与 `总计（全量明细，共 N 行）` | 三页页小计 5300/4500/200 元，和为 10,000 元；末页 200 元 ≠ 总计 |
| 分转元再汇总差几分 | `sumCents`（整数累加）、`yuanToCents`、`formatCents`；元只在展示边界换算 | 20 万条分单位明细整数和与逐条相加完全相等；元浮点路径保留尾数噪声证据 |
| 空值被当零，均值失真 | `isMissingValue`、`sumCents`、`averageKnown`、`legacyAverageZeroFill` | 未知计数单独报告；全空字段均值为 `null` |
| 口径中途变更，切换月假陡降 | `CALIBER_POLICY`（切换月对齐结账周期 `2026-03`）、`tagCaliber`、`restateCaliber`、`caliberMonthlyTotals`、`momByCaliber`、`dualCaliberSeries`、`detectCaliberCliff` | 不回溯时检出 2026-03 陡降 13.82% 并归因 `caliber_switch`；回溯 v2 后无陡降（环比 +0.95%）；并存窗口两版本都可查；跨版本环比标 `comparable: false` |
| 脱敏在展示层，导出是原值 | `maskRowsAtDataLayer`（复用 `mask/` 的手机/邮箱/证件/银行卡策略，另含姓名）、`buildDisclosureReport({ maskRules, secrets })` | 审计核验导出 CSV 不含原值片段、含掩码值；展示与导出消费同一批脱敏对象 |

## 常用 API

```js
import {
  buildDisclosureReport,        // 一条入口：脱敏 -> 视图 -> 导出 -> 审计
  buildGroupedView,             // 分组展示模型（组后插小计 + 总计）
  buildPagedReport,             // 分页模型（每页页小计 + 独立全量总计）
  toExportRows, toCsv, parseCsvObjects, summarizeExport,
  sumCents, averageKnown, formatCents,
  restateCaliber, dualCaliberSeries, detectCaliberCliff,
  maskRowsAtDataLayer, runDisclosureAudit,
} from './src/report.mjs';

const report = buildDisclosureReport(details, {
  groupKeys: ['category'],        // 类别维度，导出时逐行重复
  pageSize: 5,                    // 分页页大小
  amountField: 'amount_cents',    // 金额字段，单位分（整数）
  maskRules: [                    // 数据层脱敏，展示与导出共用结果
    { field: 'phone', strategy: 'phone' },
    { field: 'email', strategy: 'email' },
  ],
  secrets: [{ field: 'phone', raw: '13800138000' }], // 审计用原值，核验导出不泄漏
});

report.audit.ok;          // 11 项不变量全部通过
report.groupedCsv;       // 带 row_type 的导出 CSV
summarizeExport(report.groupedExport); // 下游过滤明细后的合计
```

## 运行

```bash
node --test report/test/report.test.mjs   # 本模块 42 个自检
node report/verify.mjs                    # 17 项故事级核验，写 artifacts/report-verification.json
bash verify.sh                            # 全仓 573 个测试 + 故事核验，一键验收
```

既有 `dimensions` / `aggregate` / `drill` / `pickColumns` 四个函数的契约与
原 9 个测试保持不变；新增能力全部为追加导出。
