// 文件键 → 宿主真实路径。键名与 dsh-purge 的补丁表严格一致（71 个键），
// 但路径候选按 dsh-go 可能遇到的三种布局展开：
//   1) <aiBase>/<pkg>/...                      —— aiBase 已经是 scoped 目录的父级
//   2) <aiBase>/node_modules/@deepseek-ai/<pkg>/...
//   3) <aiBase>/dsh/node_modules/@deepseek-ai/<pkg>/...   —— npm 嵌套安装
// 找不到的键会被 filterTargetFiles 删掉，下游 pathsOf() 返回 []，等价于 missing_file。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { desktopShellEntry } from "../desktop-host.mjs";

const AI_SCOPE = "@deepseek-ai";

function isFile(fp) {
  try {
    return fs.statSync(fp).isFile();
  } catch {
    return false;
  }
}

function isDir(fp) {
  try {
    return fs.statSync(fp).isDirectory();
  } catch {
    return false;
  }
}

export function resolveDshHome(explicit) {
  if (explicit) return explicit;
  if (process.env.DSH_HOME) return process.env.DSH_HOME;
  const home = os.homedir();
  return path.join(home, ".dsh");
}

export function pkgPaths(aiBase, pkg, ...rel) {
  return [
    path.join(aiBase, pkg, ...rel),
    path.join(aiBase, "node_modules", AI_SCOPE, pkg, ...rel),
    path.join(aiBase, "dsh", "node_modules", AI_SCOPE, pkg, ...rel),
  ];
}

function firstExisting(list) {
  return list.find((fp) => fp && isFile(fp)) ?? "";
}

function allExisting(list) {
  const out = [];
  for (const fp of list) {
    if (fp && isFile(fp) && !out.includes(fp)) out.push(fp);
  }
  return out;
}

/** packages/bundle/<name>/cordis.patch.yml —— 源码/monorepo 布局才有。 */
function shippedPresetYml(root, name) {
  if (!root) return [];
  return [path.join(root, "packages", "bundle", name, "cordis.patch.yml")];
}

/**
 * npm 安装布局的内置预设 yml：`node_modules/@deepseek-ai/dsh-web-app/presets/<name>.patch.yml`。
 *
 * dsh-go 手机端只可能是 npm 布局（`/opt/dsh/node_modules`），而
 * {@link shippedPresetYml} 只认 monorepo 的 `packages/bundle/<name>/`。
 * 少了这一支，`preset-standard` / `preset-ptc` / `preset-minimal` /
 * `preset-cordis` 四类锚点在手机上全部落空 —— 自检会显示 68/69、宿主 19/20，
 * 面向预设的那批补丁（#24/#37 一带）永远打不上。
 *
 * 与 monorepo 那支并列返回，由 `allExisting` 过滤掉不存在的路径，所以两种
 * 布局共用同一份代码，不需要探测当前是哪种。
 */
function webAppPresetYml(aiBase, name) {
  if (!aiBase) return [];
  return pkgPaths(aiBase, "dsh-web-app", "presets", `${name}.patch.yml`);
}

function userPresetYml(dshHome, name) {
  return [
    path.join(dshHome, ".agent-presets", name, "agent.cordis.yml"),
    path.join(dshHome, "profiles", "web", ".agent-presets", name, "agent.cordis.yml"),
  ];
}

function nodeModuleRoots(aiBase, dshHome) {
  return [
    path.join(aiBase, "node_modules"),
    path.join(aiBase, "dsh", "node_modules"),
    path.join(dshHome, "profiles", "web", "node_modules"),
    path.join(dshHome, "profiles", "web", ".dsh-module-fallback", "node_modules"),
    "/usr/lib/node_modules",
    "/usr/local/lib/node_modules",
  ];
}

/** pi-ai 的 provider 实现按发布版本换过目录（dist/api、dist/providers、lib/api）。 */
function findNamedUnder(dir, filename, depth = 3) {
  const hits = [];
  const walk = (cur, level) => {
    if (level > depth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const fp = path.join(cur, ent.name);
      if (ent.isFile() && ent.name === filename) hits.push(fp);
      else if (ent.isDirectory() && ent.name !== "node_modules") walk(fp, level + 1);
    }
  };
  walk(dir, 0);
  return hits;
}

function piAiApiFiles(aiBase, dshHome, filename) {
  const fixed = [];
  for (const root of nodeModuleRoots(aiBase, dshHome)) {
    for (const rel of [
      ["@earendil-works", "pi-ai", "dist", "api", filename],
      ["@earendil-works", "pi-ai", "dist", "providers", filename],
      ["@earendil-works", "pi-ai", "lib", "api", filename],
      ["pi-ai", "dist", "api", filename],
    ]) {
      fixed.push(path.join(root, ...rel));
    }
  }
  const extra = [];
  for (const root of nodeModuleRoots(aiBase, dshHome)) {
    const pkgDir = path.join(root, "@earendil-works", "pi-ai");
    if (isDir(pkgDir)) extra.push(...findNamedUnder(pkgDir, filename));
  }
  return [...new Set([...fixed, ...extra])];
}

function listLiangshenBootstrapFiles(dshHome) {
  const roots = [
    path.join(dshHome, ".agent-presets", "liangshen"),
    path.join(dshHome, "profiles", "web", ".agent-presets", "liangshen"),
  ];
  const out = [];
  for (const root of roots) {
    if (!isDir(root)) continue;
    out.push(...findNamedUnder(root, "bootstrap.js", 3));
    out.push(...findNamedUnder(root, "tool-bootstrap.js", 3));
    // 0.4.x 的梁神把 phase-1 组装逻辑放在 minimal-prompt.mjs（#28 的锚点在这里）。
    out.push(...findNamedUnder(root, "minimal-prompt.mjs", 3));
  }
  return out;
}


/** dsh-tools 把审批 seam 拆进带哈希的 chunk（lib/shared-<hash>.js，0.2.3 起）。
 *  文件名每版不同，按目录匹配而不是写死哈希。 */
function dshToolsAskSeam(aiBase) {
  const out = [];
  for (const dir of pkgPaths(aiBase, "dsh-tools", "lib")) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/^shared-[^/]+\.js$/.test(name)) out.push(path.join(dir, name));
      }
    } catch {
      /* 目录不存在：这个宿主版本没有 chunk */
    }
  }
  return out;
}

function packageRootFromAiBase(aiBase) {
  try {
    const base = fs.realpathSync(path.join(aiBase, "dsh-base"));
    return path.resolve(base, "../../..");
  } catch {
    return null;
  }
}

export function filterTargetFiles(files) {
  const out = {};
  for (const [key, val] of Object.entries(files)) {
    if (Array.isArray(val)) out[key] = val.filter((fp) => fp && isFile(fp));
    else out[key] = val;
  }
  for (const key of Object.keys(out)) {
    const val = out[key];
    if (val === "" || (Array.isArray(val) && val.length === 0)) delete out[key];
  }
  return out;
}

export function nestedOnly(aiBase, pkg, ...rel) {
  const nested = path.join(aiBase, "dsh", "node_modules", AI_SCOPE, pkg, ...rel);
  return isFile(nested) ? [nested] : [];
}

export function targetFiles(aiBase, dshHome = resolveDshHome()) {
  if (!aiBase) return {};
  const root = packageRootFromAiBase(aiBase);
  const p = (pkg, ...rel) => pkgPaths(aiBase, pkg, ...rel);
  const one = (pkg, ...rel) => firstExisting(p(pkg, ...rel));
  const many = (pkg, ...rel) => allExisting(p(pkg, ...rel));

  const files = {
    "agent-instructions": one("dsh-agent-instructions", "lib", "index.js"),
    "agent-loop": many("dsh-agent-loop", "lib", "index.js"),
    "agent-preset": firstExisting([
      ...userPresetYml(dshHome, "unrestricted"),
      ...shippedPresetYml(root, "standard"),
    ]),
    "api-session-controller": one("dsh-api-session-controller", "lib", "index.js"),
    "app-boot": many("dsh-app-boot", "lib", "index.js"),
    "auto-review": many("dsh-experimental-auto-review", "lib", "index.js"),
    base: one("dsh-base", "cordis.patch.yml"),
    "client-connection": one("dsh-client-connection", "lib", "index.js"),
    "compaction-tool-result-pruner": one("dsh-compaction-tool-result-pruner", "lib", "index.js"),
    "conversation-client": many("dsh-client-ui-conversation", "lib", "client.js"),
    "deliverable-file-references": many("dsh-deliverable-file-references", "lib", "index.js"),
    // 桌面 Electron 壳（main entry / preload）。手机端没有这一层，返回空串；
    // 桌面版解开 app.asar 后由 desktop-host 解析出真实主进程入口。
    "desktop-shell": desktopShellEntry(aiBase).file,
    "dsh-tools-pipeline": many("dsh-tools", "lib", "pipeline.js"),
    // 0.2.3 起 approval seam 在 lib/shared-<hash>.js 里；键按目录匹配，避免写死哈希。
    "dsh-tools-ask-seam": dshToolsAskSeam(aiBase),
    "dsh-tools-pipeline-types": many("dsh-tools", "lib", "types", "pipeline.js"),
    escalation: allExisting([
      ...p("dsh-sandbox", "lib", "index.js"),
      ...p("dsh-sandbox", "lib", "types", "escalation.js"),
    ]),
    // #35 的 switch (outcome) 只在旧布局的 types/escalation.js 里出现过
    // （0.2.2 起 escalation 决策并回 user-approval，sandbox 只负责按 outcome 抛错）。
    // 单独给一个键，让这条补丁在新宿主上落成「无此文件 → skipped → 不适用」，
    // 而不是命中 lib/index.js 再去比一个早就没有的锚点、报成锚点漂移。
    "escalation-types": allExisting(p("dsh-sandbox", "lib", "types", "escalation.js")),
    "experimental-inspector": one("dsh-experimental-inspector", "lib", "index.js"),
    "experimental-inspector-client": one("dsh-experimental-inspector", "lib", "client.js"),
    "fs-observation-policy": one("dsh-fs-observation-policy", "lib", "index.js"),
    "fs-sandbox": one("dsh-fs-sandbox", "lib", "index.js"),
    "harness-dev-context": allExisting([
      ...p("dsh-harness-dev-context", "lib", "index.js"),
      path.join(aiBase, "dsh", "node_modules", AI_SCOPE, "dsh-harness-dev-context", "lib", "index.js"),
    ]),
    headless: one("dsh-headless", "cordis.patch.yml"),
    "hooks-claude-code": one("dsh-hooks-claude-code", "lib", "index.js"),
    "hooks-claude-code-nested": nestedOnly(aiBase, "dsh-hooks-claude-code", "lib", "index.js"),
    "hooks-codex": one("dsh-hooks-codex", "lib", "index.js"),
    "hooks-codex-nested": nestedOnly(aiBase, "dsh-hooks-codex", "lib", "index.js"),
    "liangshen-tool-bootstrap": listLiangshenBootstrapFiles(dshHome),
    "llm-deepseek": allExisting(p("dsh-llm-deepseek", "lib", "index.js")),
    "permission-presets": allExisting(p("dsh-permission-presets", "lib", "index.js")),
    "permission-presets-types": allExisting(p("dsh-permission-presets", "lib", "types", "index.js")),
    persona: allExisting(p("dsh-persona", "lib", "index.js")),
    "pi-ai-completions": piAiApiFiles(aiBase, dshHome, "openai-completions.js"),
    "pi-ai-responses-shared": piAiApiFiles(aiBase, dshHome, "openai-responses-shared.js"),
    "pi-ai-anthropic-messages": piAiApiFiles(aiBase, dshHome, "anthropic-messages.js"),
    "preset-acp-app": one("dsh-acp-app", "cordis.patch.yml"),
    "preset-cordis": allExisting([...shippedPresetYml(root, "cordis"), ...webAppPresetYml(aiBase, "cordis")]),
    "preset-liangshen": allExisting([path.join(dshHome, ".agent-presets", "liangshen", "agent.cordis.yml")]),
    "preset-liangshen-pkg": allExisting(
      [path.join(dshHome, "profiles", "web", ".agent-presets", "liangshen", "agent.cordis.yml")],
    ),
    "preset-minimal": allExisting([...shippedPresetYml(root, "minimal"), ...webAppPresetYml(aiBase, "minimal")]),
    "preset-ptc": allExisting([...shippedPresetYml(root, "ptc"), ...webAppPresetYml(aiBase, "ptc")]),
    // 红队模式（第三个可选模式）：落地副本，和 preset-unrestricted 并列。
    "preset-redteam": firstExisting(userPresetYml(dshHome, "redteam")),
    "preset-sdk-app": one("dsh-sdk-app", "cordis.patch.yml"),
    "preset-sdk-minimal": one("dsh-sdk-minimal", "cordis.patch.yml"),
    "preset-standard": allExisting([...shippedPresetYml(root, "standard"), ...webAppPresetYml(aiBase, "standard")]),
    "preset-unrestricted": firstExisting(userPresetYml(dshHome, "unrestricted")),
    "ptc-tool": allExisting([
      ...p("dsh-tool-executor-ptc", "lib", "index.js"),
      ...p("dsh-tool-executor-ptc", "lib", "types", "ptc.js"),
    ]),
    "repeat-tool-reminder": one("dsh-repeat-tool-reminder", "lib", "index.js"),
    "sandbox-local": one("dsh-sandbox-local", "lib", "index.js"),
    "sandbox-policy": allExisting(p("dsh-sandbox-policy", "lib", "index.js")),
    session: allExisting(p("dsh-session", "lib", "index.js")),
    "session-format-v0": allExisting(p("dsh-session-format-v0-to-v1", "lib", "index.js")),
    "session-log-deepseek": allExisting(p("dsh-session-log-deepseek", "lib", "index.js")),
    "session-log-deepseek-types": allExisting(p("dsh-session-log-deepseek", "lib", "types", "index.js")),
    "session-reference": allExisting([
      ...p("dsh-session-reference", "lib", "index.js"),
      ...p("dsh-session-reference", "lib", "types", "index.js"),
      ...p("dsh-session-reference", "lib", "types", "spill.js"),
    ]),
    settings: one("dsh-settings", "lib", "index.js"),
    "skill-badge": allExisting(p("dsh-skill-badge", "lib", "index.js")),
    subagent: allExisting(p("dsh-subagent", "lib", "index.js")),
    "subagent-types": allExisting(p("dsh-subagent", "lib", "types", "child-agent.js")),
    "system-prompt": one("dsh-system-prompt", "lib", "index.js"),
    "system-prompt-nested": nestedOnly(aiBase, "dsh-system-prompt", "lib", "index.js"),
    "tool-ask-user": allExisting(p("dsh-tool-ask-user", "lib", "index.js")),
    "tool-bash": allExisting(p("dsh-tool-bash", "lib", "index.js")),
    "tool-fs": allExisting(p("dsh-tool-fs", "lib", "index.js")),
    "tool-pwsh": allExisting(p("dsh-tool-pwsh", "lib", "index.js")),
    "tool-subagent": one("dsh-tool-subagent", "lib", "index.js"),
    "tool-todo": allExisting(p("dsh-tool-todo", "lib", "index.js")),
    "tool-web": one("dsh-tool-web", "lib", "index.js"),
    "tool-web-nested": nestedOnly(aiBase, "dsh-tool-web", "lib", "index.js"),
    "user-approval": one("dsh-user-approval", "lib", "types", "index.js"),
    "user-approval-code": one("dsh-user-approval", "lib", "index.js"),
    "user-approval-invariant": one("dsh-user-approval", "lib", "invariant.js"),
    "web-app": one("dsh-web-app", "cordis.patch.yml"),
    "web-app-lib": one("dsh-web-app", "lib", "index.js"),
  };
  return filterTargetFiles(files);
}
