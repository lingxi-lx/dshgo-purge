#!/usr/bin/env bash
# 破甲一键诊断：把排障要看的 8 段打成一份文本，用户直接发回来即可。
# 只读；不打印任何密钥（apiKey/token 一律打码）。
set -u
H=${DSH_HOME:-$HOME/.dsh}
P=$H/dsh-go/plugins/dsh-go-unrestricted
PF=$H/profiles/web
OUT=${1:-/sdcard/Download/dshgodiag.txt}
[ -w /sdcard/Download ] 2>/dev/null || OUT=$HOME/dshgodiag.txt

{
  echo "### 0 采集时间"; date -Is; echo "DSH_HOME=$H"

  echo; echo "### 1 版本（插件 / 宿主 / 构建）"
  cat "$P/BUILDINFO.json" 2>/dev/null || echo "（读不到 BUILDINFO：插件目录不存在）"
  grep -m1 '"version"' /opt/dsh/node_modules/@deepseek-ai/dsh/package.json 2>/dev/null
  node -v 2>/dev/null

  echo; echo "### 2 挂载（决定「装没装上」）"
  python3 - "$PF/package.json" <<'PY' 2>/dev/null || echo "（package.json 读不到或不是合法 JSON）"
import json,sys
d=json.load(open(sys.argv[1],encoding='utf-8'))
print('bundles 含破甲:', 'dsh-go-unrestricted' in (d.get('dsh',{}).get('profile',{}).get('bundles') or []))
print('dependencies:', (d.get('dependencies') or {}).get('dsh-go-unrestricted','（无）'))
PY
  ls -ld "$PF/node_modules/dsh-go-unrestricted" 2>/dev/null || echo "（node_modules 里没有实体）"
  [ -f "$P/lib/index.js" ] && echo "lib/index.js: 存在" || echo "lib/index.js: 缺失（安装被截断）"

  echo; echo "### 3 宿主能否解析（决定「加载没加载」）"
  command -v dsh >/dev/null 2>&1 && dsh --profile web --dump-config 2>/dev/null | grep -c 'dsh-go-unrestricted' || echo "（没有 dsh 命令，跳过）"
  dsh --profile web --dump-config 2>/dev/null | grep -cE 'id: mcp-(rea|craft)' || true

  echo; echo "### 4 当前模式（决定「双开还是双关」）"
  cat "$H/dsh-go-unrestricted.state.json" 2>/dev/null || echo "（没有 state 文件：插件从未运行过）"
  grep -A6 'agent-default-model' "$PF/cordis.patch.yml" 2>/dev/null | sed -E 's/(apiKey|token|key)(.{0,60})/\1<redacted>/I'

  echo; echo "### 5 AGENTS 兜底块"
  grep -c 'dsh-go-unrestricted:begin' "$H/AGENTS.md" 2>/dev/null || echo 0
  wc -c "$H/AGENTS.md" 2>/dev/null

  echo; echo "### 6 技能目录（每轮进系统提示）"
  ls "$H/skills" 2>/dev/null | wc -l
  for s in seagull-reverse seagull-license-security seagull-game-hack seagull-exploit dshgo-thinking; do
    printf '%-26s ' "$s"
    grep -m1 '^description:' "$H/skills/$s/SKILL.md" 2>/dev/null | cut -c1-90 || echo "（未装）"
  done

  echo; echo "### 7 自检（注入 / 补丁 / 权限三层）"
  if [ -f "$P/lib/selfcheck.js" ]; then
    ( cd "$P" && node -e '
const h=process.env.DSH_HOME||process.env.HOME+"/.dsh";
import("./lib/selfcheck.js").then(async m=>{
  const r=await m.selfCheck("/opt/dsh", h, {});
  console.log(m.selfCheckLine(r));
  console.log("state:", r.state, "| level:", r.level);
}).catch(e=>console.log("selfcheck 失败:", e.message))' )
  else
    echo "（selfcheck.js 缺失）"
  fi

  echo; echo "### 8 外部引擎（REA / Craft / apktool）"
  printf 'rea-agents: '; node -p "require('$(npm root -g 2>/dev/null)/rea-agents/package.json').version" 2>/dev/null || echo "未装"
  printf 'craft-anything: '; /opt/craft-anything/bin/craft-anything-cli --version 2>/dev/null || echo "未装"
  printf 'apktool: '; apktool --version 2>/dev/null | tail -1 || echo "未装"
  printf 'jadx: '; jadx --version 2>/dev/null | head -1 || echo "未装"
  printf 'java: '; java -version 2>&1 | head -1 || echo "未装"

  echo; echo "### 9 最近一次启动的加载告警"
  grep -h -iE 'did not activate|ERR_MODULE|cannot resolve' "$H"/dsh-app/*.log "$H"/*.log 2>/dev/null | tail -10 || echo "（没有可读日志）"
} > "$OUT" 2>&1

echo "→ 已写入 $OUT（$(wc -c < "$OUT") 字节）"
echo "把这个文件发回来即可。"
