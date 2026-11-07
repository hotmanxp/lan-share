#!/usr/bin/env bash
# pack-lan-share.sh — 把 lan-share 打成 zip,供局域网内另一台设备解压即用
#
# 收哪些文件:
#   server.js / lib/ / public/ / package.json / start.command
#   node_modules/node-pty(原生模块,只带 darwin-arm64 / darwin-x64 两个 prebuild)
#
# 不收:
#   share/         —— 产物目录本身(打包出来的 zip 放回这里)
#   .DS_Store / *.log 等杂项
#
# 用法:
#   ./pack-lan-share.sh              # 产出 share/lan-share-YYYYMMDD.zip
#   ./pack-lan-share.sh --no-date    # 产出 share/lan-share.zip
#   ./pack-lan-share.sh --out <dir>  # 指定输出目录

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
USE_DATE=1
OUT_DIR="$ROOT/share"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-date) USE_DATE=0; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: 未知选项 $1(用 --help 看用法)" >&2; exit 2 ;;
  esac
done

command -v zip >/dev/null || { echo "ERROR: 找不到 zip" >&2; exit 3; }

mkdir -p "$OUT_DIR"
STAMP="$(date +%Y%m%d)"
if [[ $USE_DATE -eq 1 ]]; then
  zip_name="lan-share-${STAMP}.zip"
else
  zip_name="lan-share.zip"
fi
zip_path="$OUT_DIR/$zip_name"

# 用 -@ 从 stdin 读清单,打印的文件数与实际入包的一致。
manifest="$(mktemp -t pack-lan-share-manifest)"
(
  cd "$ROOT"
  {
    [[ -f server.js ]] && echo server.js
    [[ -f package.json ]] && echo package.json
    [[ -f start.command ]] && echo start.command
    [[ -f README.md ]] && echo README.md
    [[ -d lib ]] && find lib -type f ! -name '.DS_Store'
    [[ -d public ]] && find public -type f ! -name '.DS_Store'
    if [[ -d node_modules/node-pty ]]; then
      find node_modules/node-pty -type f ! -name '.DS_Store' \
        ! -path '*/prebuilds/win32-*' ! -path '*/prebuilds/linux-*'
    fi
  }
) > "$manifest"

if [[ ! -s "$manifest" ]]; then
  echo "ERROR: 没有可打包的文件" >&2
  rm -f "$manifest"
  exit 4
fi

file_count="$(wc -l < "$manifest" | tr -d ' ')"
echo "==> lan-share ($file_count 个文件)"

# 旧包删掉再打,避免 zip 增量更新把已删文件留在包里。
# -X 去掉 uid/gid 等冗余属性;-y 保留符号链接本身。
rm -f "$zip_path"
( cd "$ROOT" && zip -q -X -y "$zip_path" -@ ) < "$manifest"
rm -f "$manifest"

[[ -f "$zip_path" ]] || { echo "ERROR: $zip_name 没生成" >&2; exit 5; }
printf '    -> %s (%s)\n' "$zip_path" "$(du -h "$zip_path" | cut -f1 | tr -d ' ')"
echo "解压后双击 start.command 即可启动(需要 Node 18+)。"
