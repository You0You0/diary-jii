#!/usr/bin/env bash
# ============================================================
# 日记姬 — 一键打包脚本
# 将 src/ 目录下所有模块打包为单个文件，
# 直接复制到 Cloudflare Dashboard 在线编辑器即可部署
# ============================================================
set -e

cd "$(dirname "$0")"
echo "📦 打包中..."
npm run build
echo "✅ 打包完成: dist/worker.js ($(wc -c < dist/worker.js) bytes)"

# 如果可复制到剪贴板（Windows 用 clip，Mac 用 pbcopy）
if command -v clip &>/dev/null; then
  cat dist/worker.js | clip
  echo "📋 已复制到剪贴板，去 Cloudflare Dashboard 粘贴即可"
elif command -v pbcopy &>/dev/null; then
  cat dist/worker.js | pbcopy
  echo "📋 已复制到剪贴板，去 Cloudflare Dashboard 粘贴即可"
else
  echo "💡 打开 dist/worker.js 全选复制即可"
fi
