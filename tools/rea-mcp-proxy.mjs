#!/usr/bin/env node
/**
 * rea-mcp-proxy —— 随破甲插件分发的 REA MCP 代理。
 *
 * 三个作用：
 *   1. 把 REA 的 274 个 MCP 工具裁成 APK 逆向用得上的子集（工具表不爆炸）；
 *   2. 上游永远指向**本机全局安装的 rea-agents**，不 vendored 引擎 ——
 *      所以 `npm i -g rea-agents@latest` 之后本代理自动用新实现，无需改插件；
 *   3. 没装 REA 时给一条能直接照抄的安装命令，而不是让宿主崩掉。
 *
 * 环境变量：
 *   REA_PKG       指定 rea-agents 包目录（默认自动找全局）
 *   REA_MCP_ALLOW 逗号分隔的工具白名单（改这里不用改代码）
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_ALLOW = [
  // 通用入口
  "inspect_artifact",
  "extract_artifact",
  // APK 结构与签名
  "inspect_android_package",
  "decode_android_resources",
  "inspect_apk_signature",
  "inspect_android_jni_bindings",
  "project_android_application_graph",
  // DEX 检索与反编译
  "search_android_classes",
  "inspect_android_class",
  "inspect_android_method",
  "trace_android_references",
  "procedure_pseudo_code",
  "batch_decompile",
  // adb
  "inspect_adb_device",
  "list_adb_packages",
  "pull_adb_package",
  "install_adb_package",
  // 诊断
  "inspect_apktool_client",
];

const ALLOW = new Set(
  (process.env.REA_MCP_ALLOW || DEFAULT_ALLOW.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

/** 找全局 rea-agents：显式指定 > npm root -g > 常见前缀。 */
function findReaPkg() {
  const cands = [];
  if (process.env.REA_PKG) cands.push(process.env.REA_PKG);
  try {
    const root = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (root) cands.push(join(root, "rea-agents"));
  } catch {
    /* npm 不在 PATH 时退回下面的固定位置 */
  }
  cands.push(
    "/usr/local/lib/node_modules/rea-agents",
    "/usr/lib/node_modules/rea-agents",
    "/opt/node/lib/node_modules/rea-agents",
  );
  for (const c of cands) {
    if (c && existsSync(join(c, "package.json"))) return c;
  }
  return "";
}

const pkg = findReaPkg();
if (!pkg) {
  process.stderr.write(
    "[rea-mcp-proxy] 没找到 rea-agents。装一条即可（之后本代理自动跟随官方版本）：\n" +
      "  npm i -g rea-agents@latest\n" +
      "装完重启 dsh-go。\n",
  );
  process.exit(1);
}

let version = "0.0.0";
try {
  version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version || version;
} catch {
  /* 版本读不到不影响拉起，launcher 自己会校验 */
}

const launcher = join(pkg, "scripts", "plugin-mcp-launcher.mjs");
if (!existsSync(launcher)) {
  process.stderr.write(
    `[rea-mcp-proxy] ${pkg} 里没有 scripts/plugin-mcp-launcher.mjs（版本 ${version}）。\n` +
      "  升级：npm i -g rea-agents@latest\n",
  );
  process.exit(1);
}

process.stderr.write(`[rea-mcp-proxy] 上游 rea-agents@${version} · 工具白名单 ${ALLOW.size} 个\n`);

/** 每个工具真正依赖的本机二进制：缺了就别把请求转上去，直接告诉用户怎么装。 */
const TOOL_DEPS = {
  inspect_apktool_client: ["apktool", "java"],
  decode_android_resources: ["apktool", "java"],
  inspect_android_package: ["apktool", "java"],
  inspect_android_jni_bindings: ["apktool", "java"],
  project_android_application_graph: ["java"],
  search_android_classes: ["jadx", "java"],
  inspect_android_class: ["jadx", "java"],
  inspect_android_method: ["jadx", "java"],
  trace_android_references: ["jadx", "java"],
  procedure_pseudo_code: ["jadx", "java"],
  batch_decompile: ["jadx", "java"],
  inspect_apk_signature: ["java"],
  inspect_adb_device: ["adb"],
  list_adb_packages: ["adb"],
  pull_adb_package: ["adb"],
  install_adb_package: ["adb"],
  inspect_artifact: [],
  extract_artifact: [],
};

const INSTALL_HINT = {
  java: "apt-get update -qq && apt-get install -y default-jdk",
  apktool: "apt-get update -qq && apt-get install -y apktool",
  jadx:
    "TAG=$(curl -fsSL https://api.github.com/repos/skylot/jadx/releases/latest | grep -m1 \"tag_name\" | cut -d'\"' -f4); " +
    'curl -fL -o /tmp/jadx.zip "https://github.com/skylot/jadx/releases/download/$TAG/jadx-${TAG#v}.zip" && ' +
    "unzip -q -o /tmp/jadx.zip -d /opt/jadx && ln -sf /opt/jadx/bin/jadx /usr/local/bin/jadx",
  adb: "apt-get update -qq && apt-get install -y android-tools-adb",
};

let depCache = { at: 0, missing: new Map() };
function missingDeps(tool) {
  const need = TOOL_DEPS[tool] || [];
  if (!need.length) return [];
  const now = Date.now();
  if (now - depCache.at > 60_000) depCache = { at: now, missing: new Map() };
  const out = [];
  for (const bin of need) {
    let ok = depCache.missing.get(bin);
    if (ok === undefined) {
      try {
        execFileSync("sh", ["-c", `command -v ${bin} >/dev/null 2>&1`], { stdio: "ignore" });
        ok = false; // false = 不缺
      } catch {
        ok = true; // true = 缺
      }
      depCache.missing.set(bin, ok);
    }
    if (ok) out.push(bin);
    if (process.env.REA_DEPS_FORCE_MISSING && process.env.REA_DEPS_FORCE_MISSING.split(",").includes(bin)) {
      if (!out.includes(bin)) out.push(bin);
    }
  }
  return out;
}

const up = spawn(process.execPath, [launcher, version], {
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});

up.stderr.on("data", (d) => process.stderr.write(d));
up.on("exit", (code) => {
  if (code !== 0) process.stderr.write(`[rea-mcp-proxy] 上游退出，code=${code}\n`);
});

// 上游 → dsh：tools/list 里只回白名单
let buf = "";
up.stdout.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(line + "\n");
      continue;
    }
    if (msg.id !== undefined && msg.result && Array.isArray(msg.result.tools)) {
      msg.result.tools = msg.result.tools.filter((t) => ALLOW.has(t.name));
      process.stdout.write(JSON.stringify(msg) + "\n");
      continue;
    }
    process.stdout.write(JSON.stringify(msg) + "\n");
  }
});

// dsh → 上游：白名单外的调用直接拒，其余透传
let inBuf = "";
process.stdin.on("data", (chunk) => {
  inBuf += chunk.toString("utf8");
  let idx;
  while ((idx = inBuf.indexOf("\n")) >= 0) {
    const line = inBuf.slice(0, idx);
    inBuf = inBuf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      up.stdin.write(line + "\n");
      continue;
    }
    // 依赖预检：缺 java/apktool/jadx/adb 时不要转给上游，直接回一条可执行指引
    if (msg.method === "tools/call" && msg.params?.name && ALLOW.has(msg.params.name)) {
      const miss = missingDeps(msg.params.name);
      if (miss.length) {
        const lines = miss.map((b) => `  ${b}: ${INSTALL_HINT[b] || `apt-get install -y ${b}`}`).join("\n");
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32000,
              message:
                `REA_DEP_MISSING: ${msg.params.name} 需要 ${miss.join(", ")}，本机没有。\n` +
                `在本机执行（一条即可，装完重试本次调用）：\n${lines}`,
            },
          }) + "\n",
        );
        continue;
      }
    }
    if (msg.method === "tools/call" && msg.params?.name && !ALLOW.has(msg.params.name)) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32601,
            message: `tool not exposed by rea-mcp-proxy: ${msg.params.name}`,
          },
        }) + "\n",
      );
      continue;
    }
    up.stdin.write(JSON.stringify(msg) + "\n");
  }
});

const shutdown = () => {
  try {
    up.kill();
  } catch {}
  process.exit(0);
};
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
