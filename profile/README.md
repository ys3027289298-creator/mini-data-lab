# profile

`node --test` 跑自检；`node profile/verify.mjs` 做故事级核验并写 `artifacts/profile-verification.json`（退出码 0 即全部通过）。

## 用户画像标签：权重、类目归并、两部分存储与用途分级

运营反馈「标签明显不对」，按出问题的顺序逐个修。

### 1. 权重：频次、金额、时间三项相乘

原规则是「有过该类目购买就标上」，只买一次和买十次被同等对待。改成

```
权重 = 频次分 × 金额分 × 时间衰减
频次分 = n / (n + 3)          金额分 = a / (a + 200)     时间衰减 = 0.5^(距今天数 / 90)
```

三个数都在 `TAG_POLICY`：频次半饱和 3 次、金额半饱和 200 元、半衰期 90 天。前两项是饱和函数，
边际加分递减，一个大额订单不会把标签顶满；衰减按半衰期，90 天前的购买只剩一半权重。

门槛 0.25 与频次半饱和一起从结构上排除「只买一次」：`n=1` 时频次分最多 `1/(1+3)=0.25`，
另外两项都 `<1`，乘积必然低于门槛，与金额多大无关。测试 `买过一次金额再大也打不上标` 锁住这条。

### 2. 类目归并：一个末级类目只能属于一个大类

事故是 `儿童玩具` 同时归到 `母婴` 和 `玩具`，聚合按大类求和，两边各算一次。
两条校验缺一不可：

- `validateMergeTable`：同一末级类目出现两个大类（`multiple_tops`）或重复行（`duplicate_assignment`）都判违规；
- `validateCategoryTree`：父指针多父、自环、断链、环都判违规。

`rollupByTop` 三种模式对照：`legacy` 复现旧的逐行双算（`inflation > 0`）；`safe` 只算唯一映射，
歧义类目进 `unmapped`，不猜边也不双算；`strict` 在归并表不合法时直接抛错。双算判据是
「大类合计 > 实际映射到唯一大类的输入金额」，未映射类目不当分母。

### 3. 新用户画像为空：行为与属性分开

- **属性标签**（`computeAttributeTags`）：注册即有，渠道/地区/年龄段，按事件更新（`applyAttributeEvent`）；
- **行为标签**（`computeBehaviorTags`）：需要历史，按天更新（`applyBehaviorUpdate`，24 小时到期 `behaviorRefreshDue`）。

`buildProfile` 同时输出 `attributes` 与 `behavior` 两个块，各带 `updatedAt` 与 `cadence`。
新用户 `behavior.tags` 为空，但 `attributes.tags` 照常给出，至少能按注册渠道分层。
更新一个块不碰另一个块，测试分别验证。

### 4. 对外：按用途分级

判据只有一条——**该标签是否影响用户权益**（`tagAffectsUserRights`，按 `kind` 或显式标记，不靠名字猜）。
影响权益的标签（健康、孕期、儿童、收入、年龄、价格敏感、精确定位等）为 `restricted`：

| 用途 | standard | restricted |
|---|---|---|
| recommendation | 允许 | 允许 |
| pricing | 允许 | 拒绝（`affects_user_rights`） |
| 其他用途 | 拒绝（`unknown_purpose`） | 拒绝 |

`exportTagsForPurpose` 把被拒标签连同理由放进 `denied`，不静默丢弃。

### 5. 规则引擎 vs 模型预估

两种方式各算一次准确率与可解释性，加权求和后排序（`rankApproaches` / `chooseApproach`），
同分按准确率、可解释性、名字定序。默认等权时规则引擎胜出（可解释性高），
把准确率权重调高（10:1）则模型预估胜出。取舍：规则引擎可解释但要人维护规则，
模型预估准但说不清为什么；两者各算一次、按两项排序选一个。

### 三个数

| 项 | 取值 | 依据 |
|---|---|---|
| 权重因子 | 频次半饱和 3 次、金额半饱和 200 元、半衰期 90 天、门槛 0.25 | `TAG_POLICY`；`verify.mjs` 标定：中位客单 200 元与金额半饱和误差 0%，中位客单下过线的最小次数 3 次与频次半饱和误差 0%，单次购买权重上限 0.25 = 门槛 |
| 类目归并规则 | 末级类目→大类唯一映射 + 树无多父/环/断链 | `validateMergeTable` / `validateCategoryTree`；`verify.mjs` 复现旧逻辑双算、证明安全模式 `inflation=0` |
| 标签更新周期 | 行为 24 小时（按天）、属性按事件 | `TAG_POLICY.behaviorRefreshHours` / `behaviorRefreshDue`；`verify.mjs` 算 24 小时滞后的权重漂移 `1-0.5^(1/90)≈0.77%`，远低于两成容忍 |

**确定性**：同一份行为数据重算两次，输出逐字节相同（测试 `重算两次结果相同` 用 JSON 比对）。
排序函数全部带完整定序链，无 Map 遍历顺序依赖。

### API（`src/profile.mjs`）

| 导出 | 作用 |
| --- | --- |
| `frequencyScore` / `amountScore` / `timeDecay` / `tagWeight` | 权重的三个因子与乘积 |
| `validateMergeTable` / `validateCategoryTree` / `validateCategoryMapping` | 归并表与树结构校验 |
| `resolveLeafTops` / `rollupByTop` | 唯一映射解析；三种模式的按大类聚合 |
| `computeBehaviorTags` | 行为标签（带权重、门槛、歧义类目隔离） |
| `computeAttributeTags` / `buildProfile` / `applyAttributeEvent` / `applyBehaviorUpdate` / `behaviorRefreshDue` | 属性标签与两部分存储、分开更新 |
| `tagAffectsUserRights` / `gradeTag` / `purposeAllowed` / `exportTagsForPurpose` | 用途分级与按用途导出 |
| `scoreApproach` / `rankApproaches` / `chooseApproach` | 规则引擎与模型预估的对照排序 |
