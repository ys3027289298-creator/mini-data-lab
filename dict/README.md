# dict

数据字典：字段元数据、类型校验、变更比较、敏感标记，以及**从实际表结构生成字典**。

`node --test` 跑自检（24 个测试）。

## 结论

| 项 | 取值 |
|---|---|
| 字典生成方式 | **从实际结构生成**，不读手写文档 |
| 同一份结构两次生成 | **字节相同、SHA-256 相同**（与输入顺序无关） |
| 手写文档 vs 实际结构 | 可检出三类漂移：漏字段、多字段、类型/可空/默认变化 |
| 两种形态排序 | 聚合能力 5 的集中式服务 > 聚合能力 2 的各表注释（维护成本 3 vs 2） |

## 为什么字典要从实际结构生成

手写的字典是一份文档，文档没人维护，就一定和实际表结构漂移。`compareDictionary()` 可复现
这个漂移：拿 5 月的文档对照 6 月 12 日的实际结构（`amount` 由 `int` 改 `string`、删除
`legacy_channel`、新增 `currency`），得到 3 项漂移：

- `missingInDoc: ['currency']` —— 表里有、文档没有；
- `staleInDoc: ['legacy_channel']` —— 文档里有、表里已删；
- `changed: [{field: 'amount', key: 'type', doc: 'int', actual: 'string'}]` —— 类型改了文档没跟上。

生成式字典的漂移恒为 0，因为它就是实际结构的一份投影——生成解决的是「对不上」，
解决不了「谁在用」；后者见 [`../governance/`](../governance/README.md)。

## 生成规则

`generateDictionary(fields)` 只接受实际结构，输出：

```js
{ version: 1, source: 'schema', fields: [{ name, type, nullable, default? }] }
```

- 只保留结构事实：`name`、`type`、`nullable`、`default`。描述与敏感标记是治理注解，
  **不进结构指纹**——否则改一句说明也会被当成结构漂移。
- 字段按名字排序，用 `<` 比较而不是 `localeCompare`：不同机器的 locale 可能给出不同顺序，
  生成结果就不再可复现。
- `canonicalJson()` 递归排序对象键，`dictionaryFingerprint()` 对规范 JSON 取 SHA-256。
  结果里不写生成时间、不写随机 id。

因此同一份结构，正序输入与反序输入：`sameStructureTwiceSameBytes = true`、
`sameStructureTwiceSameHash = true`（`governance-sim` 落盘为证据）。

## 两种字典形态对照

| 形态 | 维护成本（1 低–5 高） | 聚合能力（1 低–5 高） |
|---|---|---|
| `centralized_service` 集中式字典服务 | 3 | 5 |
| `per_table_comments` 各表自带注释 | 2 | 2 |

`rankDictionaryApproaches()` 先按**聚合能力**降序、再按**维护成本**升序、同分按 id 排序，
选集中式服务。集中式要额外维护一个服务，但跨表「谁读这个字段」的聚合是治理刚需；
各表注释更轻便，只适合表少、没有跨表查询的场景。排序函数接受自定义权重表，按这两项重算即可。

## 原有 API

- `define(name, spec)` / `validate(field, value)` —— 字段定义与按类型校验。
- `diff(before, after)` —— 字段级变更，`type` 变化或 `nullable` 收紧记为 `breaking`。
- `sensitiveFields(fields)` —— 导出时需脱敏的字段。

变更的类型判定与版本化在 [`../governance/`](../governance/README.md)（`classifyChange`、
`planVersionedChange`），schema 层的兼容性判定在 [`../schema/`](../schema/README.md)。
