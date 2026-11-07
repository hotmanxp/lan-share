#!/usr/bin/env bash
# start.command —— macOS 双击启动 lan-share
#
# 双击时的工作目录是用户主目录,必须先 cd 到脚本所在目录,
# 否则 share/ 与 public/ 都找不到。

cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: 没找到 node。请先安装 Node.js 18 或更高版本:https://nodejs.org"
  echo "按回车键关闭…"
  read -r _
  exit 1
fi

echo "启动 lan-share,按 Control+C 停止。"
echo
node server.js
status=$?

echo
if [[ $status -ne 0 ]]; then
  echo "服务异常退出(状态码 $status)。"
  echo "按回车键关闭…"
  read -r _
fi
exit $status
