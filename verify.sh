#!/usr/bin/env bash
# schema 演进任务的一键验证：
#   1) 全仓 node:test 自检（24 个既有模块 + schema 演进新增测试）
#   2) 订单 schema 事故端到端复盘 demo（含同一演进重放两次的哈希一致性，产出 artifacts 证据）
#   3) schema 不变量核验 + 复核 demo 落盘的 JSON 证据
# 任一步失败即非 0 退出。
set -euo pipefail
cd "$(dirname "$0")"

echo "==> [1/3] 全量单元测试 (node --test)"
node --test

echo
echo "==> [2/3] schema 演进端到端复盘 demo（确定性重放 + 证据生成）"
node schema/examples/evolution-demo.mjs >/tmp/schema-demo.log 2>&1
tail -n 12 /tmp/schema-demo.log
grep -q "硬性自检: ALL PASS" /tmp/schema-demo.log

echo
echo "==> [3/3] schema 不变量核验 + 证据复核"
node schema/verify.mjs

echo
echo "verify.sh: 全部通过"
