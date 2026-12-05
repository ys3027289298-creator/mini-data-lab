#!/usr/bin/env bash
# 小时表/天表聚合一致性任务的一键验证：
#   1) 全仓 node:test 自检（基线 481 项 + rollup 对账模型新增 19 项）
#   2) 重新生成机器可读结果 rollup/rollup-results.json 与 artifacts/ 副本、conclusions.json
#   3) rollup/verify.mjs：产物漂移比对 + 重放确定性 + 三个头条结论锁定
#   4) 端到端 demo 16 项硬性自检 + 同一重放摘要跨两个进程逐字节比对
set -euo pipefail
cd "$(dirname "$0")"

echo "==> [1/4] 全量单元测试 (node --test)"
node --test

echo
echo "==> [2/4] 生成机器可读结果"
node rollup/examples/run-reconcile-demo.mjs --write

echo
echo "==> [3/4] 结果一致性与重放校验 (rollup/verify.mjs)"
node rollup/verify.mjs

echo
echo "==> [4/4] 端到端 demo 自检 + 跨进程重放比对"
node rollup/examples/run-reconcile-demo.mjs > /tmp/rollup-reconcile-demo.out
tail -n 3 /tmp/rollup-reconcile-demo.out
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR" /tmp/rollup-reconcile-demo.out' EXIT
node rollup/examples/run-reconcile-demo.mjs --replay > "$TMP_DIR/replay-1.json"
node rollup/examples/run-reconcile-demo.mjs --replay > "$TMP_DIR/replay-2.json"
cmp "$TMP_DIR/replay-1.json" "$TMP_DIR/replay-2.json"
echo "两次跨进程重放规范摘要逐字节一致（$(wc -c < "$TMP_DIR/replay-1.json") 字节，指纹见 verify 输出）"

echo
echo "verify.sh: 全部通过"
