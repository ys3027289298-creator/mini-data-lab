#!/usr/bin/env bash
# 周末报表修复任务的一键验证：
#   1) 全仓 node:test 自检（含新增 schedule / backfill 模块）
#   2) 端到端事故复盘 demo（含 9 项硬性自检，失败时退出码非 0）
set -euo pipefail
cd "$(dirname "$0")"

echo "==> [1/2] 全量单元测试 (node --test)"
node --test

echo
echo "==> [2/2] 周末事故端到端复盘 demo"
node schedule/examples/run-demo.mjs

echo
echo "verify.sh: 全部通过"
