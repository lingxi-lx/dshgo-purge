// 当前会话是哪个模式 —— 只读探测，供 lib/index.js 决定「全局破甲段要不要注入」。
//
// 三级兜底（顺序不能换：越靠前越精确）：
//   1) ctx.get('agentPreset') / ctx.get('composedPreset') 上的 current / selected / id
//   2) ctx.get('projectionValues').agentPreset（宿主把会话投影摊平之后的形状）
//   3) 空串 —— 老宿主 / 网页版没有这些服务，探测不到就当「不知道」，由调用方决定怎么兜。
//
// 注意：本模块只导出函数，不 import 任何宿主包，也不 import lib/index.js（避免循环 import：
// selfcheck 反向依赖 index 那次就是这么把 CLI 卡死的）。
import { CHILD_PRESET, REDTEAM_PRESET, UNRESTRICTED_PRESET } from "./files.mjs";

/** 把服务返回值里可能出现的几种形状统一成 id 字符串。 */
function pickId(value) {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  for (const key of ["current", "selected", "id", "presetId"]) {
    const hit = value[key];
    if (typeof hit === "string" && hit.trim() !== "") return hit.trim();
  }
  return "";
}

function tryGet(ctx, key) {
  try {
    return ctx?.get?.(key);
  } catch {
    return undefined;
  }
}

/**
 * @returns {{ id:string, name:string, source:'service'|'projection'|'none', isUnrestricted:boolean, isChild:boolean, isRedteam:boolean }}
 */
export function currentPreset(ctx) {
  const known = {
    [UNRESTRICTED_PRESET]: "无限制模式",
    [CHILD_PRESET]: "无限制模式 · 子任务",
    [REDTEAM_PRESET]: "红队模式",
  };
  let id = "";
  let source = "none";

  const service = tryGet(ctx, "agentPreset") ?? tryGet(ctx, "composedPreset");
  const fromService = pickId(service?.current ?? service?.selected ?? service);
  if (fromService) {
    id = fromService;
    source = "service";
  } else {
    const fromProjection = pickId(tryGet(ctx, "projectionValues")?.agentPreset);
    if (fromProjection) {
      id = fromProjection;
      source = "projection";
    }
  }

  return {
    id,
    name: known[id] ?? "",
    source,
    isUnrestricted: id === UNRESTRICTED_PRESET,
    isChild: id === CHILD_PRESET,
    isRedteam: id === REDTEAM_PRESET,
  };
}

/** 当前会话是不是「本插件注册的任一模式」（子预设也算无限制系）。 */
export function isPresetsMode(ctx) {
  const current = currentPreset(ctx);
  return current.isUnrestricted || current.isChild || current.isRedteam;
}
