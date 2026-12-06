// 运行面（surface）判定：这段代码跑在哪种 DSH 宿主形态里。
//
// 判定的唯一用途是过滤补丁表里的 `surfaces: [...]` 声明 —— 比如某条补丁只改
// Electron 主进程，那它在纯 web 宿主上就该是「不适用」，而不是「锚点漂移」。
//
// 判定顺序（先显式、后推断）：
//   1. DSH_SURFACE / DSH_GO_SURFACE 显式指定，直接采信
//   2. Electron 运行时（process.versions.electron）→ desktop
//   3. 宿主目录落在 <resources>/app 下 → desktop（解开 app.asar 后的桌面版布局）
//   4. 其余 → web
//
// 第 3 条是关键：dsh-go 手机端和容器里都是 web，但桌面版解开 asar 之后，
// @deepseek-ai 就在 resources/app 下面，这个证据比任何环境变量都可靠。

export const SURFACES = Object.freeze(["web", "desktop", "gui", "tui"]);

function norm(value) {
  return String(value || "").trim().toLowerCase();
}

/** 从宿主 @deepseek-ai 路径往上找 resources/app，命中就是桌面版解包布局。 */
function aiBaseLooksDesktop(aiBase) {
  if (!aiBase) return false;
  const parts = String(aiBase).replaceAll("\\", "/").split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i].toLowerCase() === "resources" && parts[i + 1].toLowerCase() === "app") return true;
  }
  return false;
}

function electronRuntime(input = {}) {
  const versions = input.versions ?? process.versions;
  if (versions?.electron) return true;
  const resourcesPath = input.resourcesPath ?? process.resourcesPath;
  return Boolean(resourcesPath);
}

/**
 * @param {{env?: object, aiBase?: string, versions?: object, resourcesPath?: string}} [input]
 * @returns {"web"|"desktop"|"gui"|"tui"}
 */
export function detectSurface(input = {}) {
  const env = input.env ?? process.env;
  const forced = norm(env.DSH_SURFACE);
  if (SURFACES.includes(forced)) return forced;
  if (norm(env.DSH_GO_SURFACE) === "desktop") return "desktop";
  if (electronRuntime(input)) return "desktop";
  if (aiBaseLooksDesktop(input.aiBase)) return "desktop";
  return "web";
}

export function adapterFor(kind) {
  return kind === "desktop" ? "desktop" : "web";
}

export function isDesktopSurface(input = {}) {
  return detectSurface(input) === "desktop";
}