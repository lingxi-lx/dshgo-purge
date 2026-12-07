#!/usr/bin/env bash
# YG助手 · 宿主版本矩阵：对每个 dsh 版本各装一棵独立宿主树，跑
#   status → apply → selfcheck → drift → revert → status
# 并把结果写进 /tmp/yg-host-matrix/rep-<tag>.txt。
#
#   bash tools/verify-hosts.sh                       # 默认跑 0.2.2-rc.1 起全部版本
#   bash tools/verify-hosts.sh 0.2.2-rc.4 0.2.3-alpha.1
#   KEEP=1 bash tools/verify-hosts.sh 0.2.2-rc.5    # 保留装好的宿主树，便于排查
#
# 依赖：node / npm，能访问 registry.npmmirror.com（可用 NPM_REGISTRY 覆盖）。
# 不改本机宿主、不读 ~/.dsh：每版用独立 DSH_HOME，结束后删树（KEEP=0）。
set -u

REPO=$(cd "$(dirname "$0")/.." && pwd)
ROOT=${ROOT:-/tmp/yg-host-matrix}
REG=${NPM_REGISTRY:-https://registry.npmmirror.com}
KEEP=${KEEP:-0}
VERSIONS=("$@")
if [ ${#VERSIONS[@]} -eq 0 ]; then
  VERSIONS=(0.2.2-rc.1 0.2.2-rc.2 0.2.2-rc.3 0.2.2-rc.4 0.2.2-rc.5 \
            0.2.3-alpha.1 0.2.3-alpha.2 0.2.3-alpha.3 0.2.3-alpha.4)
fi

mkdir -p "$ROOT"
fail=0

for VER in "${VERSIONS[@]}"; do
  TAG=${VER//./_}
  DIR="$ROOT/host-$TAG"
  HOME_DIR="$ROOT/home-$TAG"
  OUT="$ROOT/rep-$TAG.txt"
  rm -rf "$DIR" "$HOME_DIR"; mkdir -p "$DIR" "$HOME_DIR"
  echo "== $VER install ==" >"$OUT"
  ( cd "$DIR" && npm_config_registry="$REG" npm install --ignore-scripts --no-audit --no-fund \
      --no-package-lock "@deepseek-ai/dsh@$VER" >>"$OUT" 2>&1 )
  if [ ! -f "$DIR/node_modules/@deepseek-ai/dsh/package.json" ]; then
    echo "INSTALL_FAIL" >>"$OUT"; echo "✗ $VER 安装失败（看 $OUT）"; fail=1; continue
  fi
  AI="$DIR/node_modules/@deepseek-ai"
  cd "$REPO" || exit 1
  DSH_HOME="$HOME_DIR" node lib/consent-cli.mjs grant --level 3 \
    --ack "我确认在合法授权的范围内使用，知悉沙箱已关闭且安全层不再拦截，并自行承担全部后果" >>"$OUT" 2>&1
  for step in "status" "apply" "selfcheck" "drift" "revert" "status"; do
    echo "== $step ==" >>"$OUT"
    DSH_HOME="$HOME_DIR" timeout 300 node lib/engine.js "$step" "$AI" >>"$OUT" 2>&1
  done
  applied=$(grep -m1 '^引擎层' "$OUT" | tail -1)
  check=$(grep -m1 '^自检' "$OUT")
  verdict=$(grep -c '没有漂移' "$OUT")
  if grep -q '0 未命中' "$OUT" && [ "$verdict" -ge 1 ]; then
    echo "✓ $VER · $check"
  else
    echo "✗ $VER · 有漂移或未命中，看 $OUT"; fail=1
  fi
  [ "$KEEP" = "1" ] || rm -rf "$DIR"
done

echo "报告目录：$ROOT"
exit $fail