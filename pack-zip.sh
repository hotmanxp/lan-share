#!/usr/bin/env bash
# pack-zip.sh — 把 opencc / opencc-web 打包成 zip,供局域网内另一台机器解压合并
#
# 文件选取规则对齐 GitHub 的源码 zip:只收 git 认识的文件,gitignore 的内容(node_modules/、
# dist/、coverage/、.worktrees/ 等)一律不进包。
#
# 与 GitHub zip 的唯一差别:除了已跟踪文件,还收「未跟踪但未被 gitignore 的文件」
# (git ls-files -co --exclude-standard),这样本地还没 commit 的新文件不会丢。
#
# gitignore 之后再叠一层 EXTRA_EXCLUDE,兜住本机运行时产物。这些目录自己也有
# .gitignore,但规则可能变、可能只挡住部分文件,显式列出来更可控。
#
# 用法:
#   ./pack-zip.sh                 # 打包 opencc + opencc-web
#   ./pack-zip.sh opencc-web      # 只打包指定仓库
#   ./pack-zip.sh --out share     # 直接产出到 share/(局域网共享目录)
#   ./pack-zip.sh --no-date       # 产出不带时间戳的 opencc.zip / opencc-web.zip
#
# 仓库参数按目录名解析(相对 ~/code),所以 opencc-web 的桌面端 worktree
# (opencc-web-desktop / opencc-web-electron)也能直接按名字传。
#
# 包名带日期+时分秒,每次打包都是新文件名:同名包不会互相覆盖,浏览器下载
# 也不会命中旧缓存。

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KNOWN_REPOS=(opencc opencc-web)

# 相对仓库根的 glob,gitignore 之后再排一遍。每项要么匹配整条路径,要么匹配某个路径
# 段的开头(自动补 /* 后缀),所以 '.codegraph' 不会误伤 '.codegraph-notes/xxx'。
EXTRA_EXCLUDE=(
  '.codegraph'           # codegraph 的 sqlite 库 / daemon socket / 日志,纯本机产物
  '.hutch'               # electrobun 的 devkit 本地缓存,纯本机产物
)

USE_DATE=1
REPOS=()

usage() { sed -n '2,21p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-date) USE_DATE=0; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "ERROR: 未知选项 $1(用 --help 看用法)" >&2; exit 2 ;;
    *) REPOS+=("$1"); shift ;;
  esac
done

# --out 的相对路径按脚本所在目录解析(默认就在这里),绝对路径原样用
if [[ "$OUT_DIR" != /* ]]; then
  OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$OUT_DIR"
fi
mkdir -p "$OUT_DIR"

# 不传仓库名就全打;传了就只打传的那些,且必须在本工作区内且是 git 仓库
if [[ ${#REPOS[@]} -eq 0 ]]; then
  REPOS=("${KNOWN_REPOS[@]}")
fi

command -v git  >/dev/null || { echo "ERROR: 找不到 git"  >&2; exit 3; }
command -v zip  >/dev/null || { echo "ERROR: 找不到 zip"  >&2; exit 3; }

for repo in "${REPOS[@]}"; do
  [[ -d "$ROOT/$repo" ]] || { echo "ERROR: $ROOT/$repo 不存在" >&2; exit 4; }
  git -C "$ROOT/$repo" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || { echo "ERROR: $repo 不是 git 仓库" >&2; exit 4; }
done

STAMP="$(date +%Y%m%d-%H%M%S)"

# EXTRA_EXCLUDE 里的项按 glob 匹配整条路径;用 bash 的 [[ == ]] 而非 grep -F,
# 因为 grep -F 把 * 当普通字符,模式就永远匹配不上了。
# 裸目录名 '.codegraph' 展开成 '.codegraph' 与 '.codegraph/*' 两条,只吃该目录本身,
# 不会像 '.codegraph*' 那样连带吃掉 '.codegraph-notes/' 这类同名开头的目录。
match_exclude() {
  local f="$1" pat
  for pat in "${EXTRA_EXCLUDE[@]}"; do
    # shellcheck disable=SC2053  # 有意让 $pat 当 glob 展开
    [[ $f == $pat || $f == $pat/* ]] && return 0
    # 嵌套层级也要吃掉(如 apps/desktop-electrobun/.hutch/)
    [[ $f == */$pat || $f == */$pat/* ]] && return 0
  done
  return 1
}

manifest_for() {
  local repo="$1" f
  while IFS= read -r -d '' f; do
    match_exclude "$f" || printf '%s/%s\n' "$repo" "$f"
  done < <(git -C "$ROOT/$repo" ls-files -co --exclude-standard -z)
}

for repo in "${REPOS[@]}"; do
  zip_name="${repo}-${STAMP}.zip"
  [[ $USE_DATE -eq 1 ]] || zip_name="${repo}.zip"
  zip_path="$OUT_DIR/$zip_name"

  head_sha="$(git -C "$ROOT/$repo" rev-parse --short HEAD)"
  branch="$(git -C "$ROOT/$repo" rev-parse --abbrev-ref HEAD)"

  # 先落成清单文件,再喂给 zip -@:这样打印的文件数与实际入包的一致
  manifest="$(mktemp -t pack-zip-manifest)"
  manifest_for "$repo" > "$manifest"
  file_count="$(wc -l < "$manifest" | tr -d ' ')"
  echo "==> $repo  ($branch @ $head_sha, $file_count 个文件)"

  # 打到临时文件再改名:zip 对已存在的同名文件是增量更新(会把已删文件留在包里),
  # 临时名保证每次都是全新包,也不会留下半成品包。
  # -@ 从 stdin 读清单;文件路径带 repo/ 前缀,解压后不会散落
  # -X 去掉 uid/gid 等冗余属性;-y 保留符号链接本身(而非解引用后的内容)
  tmp_zip="$OUT_DIR/.pack-tmp-$$-$STAMP.zip"
  rm -f "$tmp_zip"
  ( cd "$ROOT" && zip -q -X -y "$tmp_zip" -@ ) < "$manifest"
  mv -f "$tmp_zip" "$zip_path"
  rm -f "$manifest"

  [[ -f "$zip_path" ]] || { echo "ERROR: $zip_name 没生成" >&2; exit 5; }

  printf '    -> %s (%s)\n' "$zip_path" "$(du -h "$zip_path" | cut -f1 | tr -d ' ')"
done

echo "完成。解压时选「覆盖合并」,不要选「新建文件夹」。"