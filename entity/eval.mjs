
// 对比两种相似判据：按比例 vs 按绝对差，各算一次误合并率和漏合并率
import { groupRecords, evaluate, createAliasTable, byRatio, byAbsDiff } from './src/entity.mjs';
import { records, truth, aliasEntries } from './data.mjs';

const buildAlias = () => {
  const t = createAliasTable();
  for (const [alias, code] of aliasEntries) t.add(alias, code);
  return t;
};

const pct = (x) => (x * 100).toFixed(2) + '%';

for (const [label, similar] of [['比例（距离/较长长度 < 0.2）', byRatio], ['绝对差（距离 ≤ 长度差）', byAbsDiff]]) {
  const groups = groupRecords(records, { similar, aliasTable: buildAlias() });
  const m = evaluate(groups, truth);
  console.log(`\n判据：${label}`);
  console.log(`  分组数 ${groups.length}，TP=${m.tp} FP=${m.fp} FN=${m.fn}`);
  console.log(`  误合并率 ${pct(m.falseMergeRate)}，漏合并率 ${pct(m.missedMergeRate)}`);
  for (const g of groups) console.log(`    [${g.map((r) => r.id).join(', ')}] ${g[0].name}`);
}
