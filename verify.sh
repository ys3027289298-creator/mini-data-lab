#!/usr/bin/env bash
# 对外披露报表分层修复任务的一键验证：
#   1) 全仓 node:test 自检（既有 48 个模块 + report 新增回归）
#   2) report 故事级核验（复现一成三虚增，验证分层/导出/分页/精度/空值/口径/脱敏），
#      写 artifacts/report-verification.json
# 任一步失败即非 0 退出。
set -euo pipefail
cd "$(dirname "$0")"

echo "==> [1/2] 全量单元测试 (node --test)"
node --test

echo
echo "==> [2/2] report 故事级核验 (node report/verify.mjs)"
node report/verify.mjs

echo
echo "verify.sh: 全部通过"
