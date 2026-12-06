#!/usr/bin/env bash
# 经营看板三项修复的一键验证：
#   1) 全仓 node:test 自检
#   2) 重新生成 kpi/results.json 与 artifacts/ 证据
#   3) kpi/verify.mjs：产物漂移比对 + 重放一致性 + 三个结论锁定
#   4) 同一份明细跨进程重放两次，规范摘要逐字节比对
set -euo pipefail
cd "$(dirname "$0")"

echo "==> [1/4] 全量单元测试 (node --test)"
node --test

echo
echo "==> [2/4] 生成机器可读结果"
node kpi/examples/run-dashboard-demo.mjs --write >/tmp/kpi-demo.log 2>&1
tail -n 3 /tmp/kpi-demo.log

echo
echo "==> [3/4] 产物与结论校验 (kpi/verify.mjs)"
node kpi/verify.mjs

echo
echo "==> [4/4] 跨进程重放比对"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR" /tmp/kpi-demo.log' EXIT
node kpi/examples/run-dashboard-demo.mjs --replay > "$TMP_DIR/replay-1.json"
node kpi/examples/run-dashboard-demo.mjs --replay > "$TMP_DIR/replay-2.json"
cmp "$TMP_DIR/replay-1.json" "$TMP_DIR/replay-2.json"
echo "两次跨进程重放逐字节一致（$(wc -c < "$TMP_DIR/replay-1.json") 字节）"

echo
echo "verify.sh: 全部通过"
