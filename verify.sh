#!/usr/bin/env bash
# 订单表分区裁剪调优任务的一键验证：
#   1) 全仓 node:test 自检（含 partition 原有 10 项 + 新增 16 项调优模型）
#   2) 重新生成机器可读结果 partition/partition-results.json 与 artifacts/ 副本
#   3) partition/verify.mjs：产物漂移比对 + 重放确定性 + 三个头条结论锁定
#   4) 端到端复盘 demo（10 项硬性自检）+ 同一查询跨进程重放两次逐字节比对
set -euo pipefail
cd "$(dirname "$0")"

echo "==> [1/4] 全量单元测试 (node --test)"
node --test

echo
echo "==> [2/4] 生成机器可读结果"
node partition/examples/run-partition-demo.mjs --write

echo
echo "==> [3/4] 结果一致性与重放校验 (partition/verify.mjs)"
node partition/verify.mjs

echo
echo "==> [4/4] 端到端复盘 demo + 跨进程重放比对"
node partition/examples/run-partition-demo.mjs >/tmp/partition-demo.out
tail -n 6 /tmp/partition-demo.out
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR" /tmp/partition-demo.out' EXIT
node partition/examples/run-partition-demo.mjs --replay > "$TMP_DIR/replay-1.json"
node partition/examples/run-partition-demo.mjs --replay > "$TMP_DIR/replay-2.json"
cmp "$TMP_DIR/replay-1.json" "$TMP_DIR/replay-2.json"
echo "两次重放扫描集合完全一致：$(cat "$TMP_DIR/replay-1.json")"

echo
echo "verify.sh: 全部通过"
