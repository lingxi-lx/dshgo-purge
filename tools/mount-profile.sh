#!/usr/bin/env bash
# 把 dsh-go-unrestricted 真正挂进 dsh profile。
#
# 为什么不能只靠 dsh plugin add：
#   手机端 dsh-go 通常没有 pnpm/npm 联网能力，`dsh plugin --profile web add`
#   只把名字写进 package.json 的 bundles 名单，不会把包实体落到
#   profiles/web/node_modules。下次启动 dsh 解析 bundle 时就报
#     cannot resolve profile bundle "dsh-go-unrestricted" from ... profiles/web
#   于是插件红字「加载失败」，它自带的 cordis.patch.yml 也不会被读到。
#
# 本脚本做三件事：
#   1. 复制包实体到 profiles/<profile>/node_modules/<pkg>（真实目录，解引用软链）
#   2. 用 node 解析 JSON 后登记 dsh.profile.bundles / dependencies（幂等）
#   3. 写后校验：JSON 可解析 + bundle 名单里有它 + 实体入口文件存在，
#      任一不成立就 exit 5 —— 绝不再出现「打印成功、其实没登记」的假成功。
#
# 用法：
#   bash mount-profile.sh <插件目录>              挂载
#   bash mount-profile.sh --remove                摘除
#   DSH_PROFILE=desktop bash mount-profile.sh ... 指定 profile（默认 web）

set -u

PKG=dsh-go-unrestricted
DSH_HOME_DIR=${DSH_HOME:-$HOME/.dsh}
PROFILE=${DSH_PROFILE:-web}
PROFILE_DIR=$DSH_HOME_DIR/profiles/$PROFILE
PJ=$PROFILE_DIR/package.json
NM=$PROFILE_DIR/node_modules

DIR=
REMOVE=0
for a in "$@"; do
  case "$a" in
    --remove) REMOVE=1 ;;
    -*) ;;
    *) DIR=$a ;;
  esac
done

NODE_BIN="$(command -v node 2>/dev/null || true)"
[ -n "$NODE_BIN" ] || NODE_BIN=/opt/node/bin/node

if [ ! -d "$PROFILE_DIR" ]; then
  cat >&2 <<EOF
！没有 $PROFILE_DIR —— 引擎还没启动过，profile 布局尚未生成。
  插件文件已留在 ${DIR:-$PKG}，但没有登记进任何 profile，
  结果是：AGENTS.md 提示词与技能会生效，而破甲插件本身（面板、预设、
  引擎补丁、免审批）全部不生效。

  修法（二选一）：
    1) 先启动一次 dsh-go App，让它生成 profiles/$PROFILE，然后重跑安装器：
         bash <安装器路径>
    2) App 已在跑、只是 profile 名不同：
         DSH_PROFILE=<别的名字> bash $DIR/tools/mount-profile.sh "$DIR"
EOF
  exit 3
fi

# ── 摘除 ────────────────────────────────────────────────────────────────────
if [ "$REMOVE" = 1 ]; then
  rm -rf "$NM/$PKG"
  echo "→ 已删除 $NM/$PKG"
  if [ -f "$PJ" ] && [ -x "$NODE_BIN" ]; then
    "$NODE_BIN" - "$PJ" "$PKG" <<'__DSHGO_UNMOUNT__'
const fs = require('fs')
const [file, pkg] = process.argv.slice(-2)
try {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  let hit = false
  if (j.dependencies) { delete j.dependencies[pkg]; hit = true }
  const b = j.dsh && j.dsh.profile && j.dsh.profile.bundles
  if (Array.isArray(b)) { j.dsh.profile.bundles = b.filter((n) => n !== pkg); hit = true }
  if (hit) fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n')
  console.log('→ 已从 profile 名单摘掉 ' + pkg)
} catch (e) { console.log('！profile package.json 无法解析，未改动：' + e.message) }
__DSHGO_UNMOUNT__
  fi
  exit 0
fi

if [ -z "$DIR" ] || [ ! -f "$DIR/package.json" ]; then
  echo "！用法：bash mount-profile.sh <插件目录>，或 --remove"
  exit 1
fi

# ── 实体：解引用软链再复制 ───────────────────────────────────────────────────
# 历史 bug：cp -a 遇到 $DIR 是 versions/<ver> 的软链时，复制的是软链本身；
# 之后安装器清理旧版本，profile 里的实体就变成死链，插件整个不加载。
REAL_DIR="$(readlink -f "$DIR" 2>/dev/null || echo "$DIR")"
mkdir -p "$NM"
rm -rf "$NM/$PKG"
cp -aL "$REAL_DIR" "$NM/$PKG" || { echo "！复制包实体失败：$REAL_DIR → $NM/$PKG"; exit 4; }
echo "→ 包实体：$NM/$PKG"

# ── 名单：node 解析后写回，任何格式（紧凑 / 1 空格 / 2 空格缩进）都安全 ────────
if [ ! -x "$NODE_BIN" ]; then
  echo "！找不到 node，无法安全登记 profile 名单（$PJ）。请用 dsh plugin --profile web add $DIR"
  exit 4
fi

"$NODE_BIN" - "$PJ" "$PKG" "$REAL_DIR" <<'__DSHGO_MOUNT__'
const fs = require('fs')
const [file, pkg, dir] = process.argv.slice(-3)
let j = {}
try {
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8').trim()
    j = raw === '' ? {} : JSON.parse(raw)
  }
} catch (e) {
  console.log('！profile package.json 本身不是合法 JSON，先修它再装：' + e.message)
  process.exit(5)
}
if (typeof j !== 'object' || j === null || Array.isArray(j)) j = {}
j.private = j.private !== false
j.dependencies = (j.dependencies && typeof j.dependencies === 'object') ? j.dependencies : {}
j.dependencies[pkg] = 'file:' + dir
if (!j.dsh || typeof j.dsh !== 'object') j.dsh = {}
if (!j.dsh.profile || typeof j.dsh.profile !== 'object') j.dsh.profile = {}
const b = Array.isArray(j.dsh.profile.bundles) ? j.dsh.profile.bundles.slice() : []
if (!b.includes(pkg)) b.push(pkg)
j.dsh.profile.bundles = b
fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n')
console.log('→ 已登记 profile bundles + dependencies：' + pkg)
__DSHGO_MOUNT__
[ $? -eq 0 ] || { echo "！登记 profile 名单失败"; exit 5; }

# ── 写后校验：说成功之前先证明成功 ──────────────────────────────────────────
"$NODE_BIN" - "$PJ" "$PKG" "$NM/$PKG" <<'__DSHGO_VERIFY__'
const fs = require('fs'), path = require('path')
const [file, pkg, dir] = process.argv.slice(-3)
const bad = (m) => { console.log('！校验失败：' + m); process.exit(5) }
let j
try { j = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { bad('profile package.json 不是合法 JSON：' + e.message) }
const b = j.dsh && j.dsh.profile && j.dsh.profile.bundles
if (!Array.isArray(b) || !b.includes(pkg)) bad('bundles 名单里没有 ' + pkg)
if (!fs.existsSync(path.join(dir, 'package.json'))) bad('包实体缺 package.json：' + dir)
if (!fs.existsSync(path.join(dir, 'lib', 'index.js'))) bad('包实体缺 lib/index.js（安装被截断？）：' + dir)
console.log('→ 校验通过：JSON 合法 · bundle 已登记 · 实体完整')
__DSHGO_VERIFY__
[ $? -eq 0 ] || exit 5

echo "完成：重启 dsh-go 后插件与三个预设模式才会加载。"
