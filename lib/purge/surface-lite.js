// dsh-purge 的 surface.js 要读桌面安装身份（desktop-identity.js，含 resources/app 探测）。
// dsh-go 只有 web 面（手机/容器内跑 DSH 宿主），adapter 恒为 web，desktop 只在显式声明时保留。
export const SURFACES = Object.freeze(["web", "desktop", "gui", "tui"]);

function norm(value) {
  return String(value || "").trim().toLowerCase();
}

export function detectSurface(input = {}) {
  const env = input.env ?? process.env;
  const forced = norm(env.DSH_SURFACE);
  if (SURFACES.includes(forced)) return forced;
  if (norm(env.DSH_GO_SURFACE) === "desktop") return "desktop";
  return "web";
}

export function adapterFor(kind) {
  return kind === "desktop" ? "desktop" : "web";
}

export function isDesktopSurface(input = {}) {
  return detectSurface(input) === "desktop";
}
