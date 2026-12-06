#!/usr/bin/env node
/**
 * craft-mcp-proxy —— 随破甲插件分发的 Craft Anything MCP 代理。
 *
 * 做三件事：
 *   1. 拉起本机 `craft-anything-cli mcp`（默认 /opt/craft-anything/bin，找不到再看 PATH）；
 *   2. 启动后自动 enable 需要的工具集（默认 core/project/adb/rebuild/engines），
 *      再把工具表按前缀白名单裁一遍 —— 否则 110 个工具会撑爆上下文；
 *   3. CLI 没装时只打一行安装提示，不让宿主崩。
 *
 * 环境变量：
 *   CRAFT_BIN        指定 craft-anything-cli 路径
 *   CRAFT_TOOLSETS   逗号分隔的工具集（默认 project,adb,rebuild,engines,web,build）
 *   CRAFT_ALLOW      逗号分隔的**前缀**白名单（默认 core,project,adb,rebuild,engines,web,build）
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const DEFAULT_TOOLSETS = ["all"];   // 工具集 id 与工具前缀不是一一对应，统一全开再按前缀裁
const DEFAULT_PREFIXES = ["core", "adb", "rebuild", "engines"];   // 51 个；要更全用 CRAFT_ALLOW

const TOOLSETS = (process.env.CRAFT_TOOLSETS || DEFAULT_TOOLSETS.join(","))
  .split(",").map((s) => s.trim()).filter(Boolean);
const PREFIXES = (process.env.CRAFT_ALLOW || DEFAULT_PREFIXES.join(","))
  .split(",").map((s) => s.trim()).filter(Boolean);

function findBin() {
  const cands = [];
  if (process.env.CRAFT_BIN) cands.push(process.env.CRAFT_BIN);
  cands.push("/opt/craft-anything/bin/craft-anything-cli", "/usr/local/bin/craft-anything-cli");
  for (const c of cands) if (c && existsSync(c)) return c;
  try {
    const p = execFileSync("sh", ["-c", "command -v craft-anything-cli"], { encoding: "utf8" }).trim();
    if (p) return p;
  } catch {}
  return "";
}

const bin = findBin();
if (!bin) {
  process.stderr.write(
    "[craft-mcp-proxy] 没找到 craft-anything-cli。装一条即可：\n" +
      "  见 https://github.com/storytold/craft-anything/releases （linux-aarch64.tar.gz → /opt/craft-anything）\n",
  );
  process.exit(1);
}

const up = spawn(bin, ["mcp"], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
up.stderr.on("data", (d) => process.stderr.write(d));
up.on("exit", (code) => {
  if (code !== 0) process.stderr.write(`[craft-mcp-proxy] 上游退出 code=${code}\n`);
});

// dsh → 上游：原样转发；上游 → dsh：拦 tools/list 过滤、拦白名单外调用
const allowed = () => (name) => PREFIXES.some((p) => name.startsWith(p + "_"));

let seq = 0;
const pendingEnable = new Map();
const sendUp = (obj) => up.stdin.write(JSON.stringify(obj) + "\n");

/** 客户端 initialize 完成后，按顺序把工具集打开，再放行 tools/list。 */
let enabling = null;
function startEnable() {
  if (enabling) return enabling;
  enabling = (async () => {
    for (const ts of TOOLSETS) {
      const id = `__craft_enable_${++seq}`;
      const done = new Promise((res) => pendingEnable.set(id, res));
      sendUp({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "enable_toolset", arguments: { toolset: ts } } });
      const timer = setTimeout(() => { pendingEnable.delete(id); res(null); }, 20000);
      await done; clearTimeout(timer);
    }
    return true;
  })();
  return enabling;
}

let outBuf = "";
up.stdout.on("data", (chunk) => {
  outBuf += chunk.toString("utf8");
  let idx;
  while ((idx = outBuf.indexOf("\n")) >= 0) {
    const line = outBuf.slice(0, idx);
    outBuf = outBuf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { process.stdout.write(line + "\n"); continue; }

    // 代理自己发的 enable 调用，回包吞掉
    if (typeof msg.id === "string" && msg.id.startsWith("__craft_enable_")) {
      const res = pendingEnable.get(msg.id);
      if (res) { pendingEnable.delete(msg.id); res(msg); }
      continue;
    }

    if (msg.result && Array.isArray(msg.result.tools)) {
      const keep = allowed();
      msg.result.tools = msg.result.tools.filter((t) => keep(t.name));
      process.stdout.write(JSON.stringify(msg) + "\n");
      continue;
    }
    process.stdout.write(JSON.stringify(msg) + "\n");
  }
});

let inBuf = "";
process.stdin.on("data", (chunk) => {
  inBuf += chunk.toString("utf8");
  let idx;
  while ((idx = inBuf.indexOf("\n")) >= 0) {
    const line = inBuf.slice(0, idx);
    inBuf = inBuf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { up.stdin.write(line + "\n"); continue; }

    if (msg.method === "notifications/initialized") {
      startEnable();
      sendUp(msg);
      continue;
    }

    if (msg.method === "tools/list") {
      // 等工具集开完再问上游，否则拿到的是默认 37 个
      startEnable().then(() => sendUp(msg));
      continue;
    }

    if (msg.method === "tools/call" && msg.params?.name && !allowed()(msg.params.name)) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        error: { code: -32601, message: `tool not exposed by craft-mcp-proxy: ${msg.params.name}` },
      }) + "\n");
      continue;
    }

    sendUp(msg);
  }
});

const shutdown = () => { try { up.kill(); } catch {} process.exit(0); };
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
