#!/usr/bin/env bash
# 字段变更治理任务的一键验证：
#   1) 全仓 node:test 自检
#   2) governance 固定时间线仿真（字典生成、依赖覆盖率、废弃阈值、变更流程），写 artifacts 证据
#   3) governance 不变量核验 + 复核仿真证据 + 重跑两次比对哈希
# 任一步失败即非 0 退出。
set -euo pipefail
cd "$(dirname "$0")"

echo "==> [1/3] 全量单元测试 (node --test)"
node --test

echo
echo "==> [2/3] governance 仿真（确定性，写 artifacts/governance-sim.json）"
node governance/examples/governance-sim.mjs

echo
echo "==> [3/3] governance 不变量核验 + 证据复核"
node governance/verify.mjs

echo
echo "verify.sh: 全部通过"
