// #76 的歧义跳过（skipped）在原地没法静态判断——它取决于当前 profile 自己那份预设正文。
// 这里只读该 profile 自己的文件，不 fallback 到别的目录：读不准就报 unknown，绝不猜成「已生效」。
//
// 与 dsh-purge 的差别：那边用真 YAML 解析（parseDocument），注释在解析时被丢掉；这里没有
// yaml 依赖，所以必须自己把整行注释剥掉再判，否则模板里一行 `# {{model}} 的说明` 就会被
// 当成「含动态表达式」误判成 unknown。
import fs from "node:fs";
import path from "node:path";

const IDENTITY_LEFTOVER = /You\s+are\s+a\s+(?:coding\s+agent\s+powered\s+by|helpful\s+software\s+engineer\s+assistant)/i;
const PERSONA_NAME = /^name:\s*['"]?@deepseek-ai\/dsh-persona['"]?\s*$/;
const PERSONA_ID = /^id:\s*['"]?persona['"]?\s*$/;
const BLOCK_HEADER = /^(prefix|text|suffix):\s*[|>][+-]?\s*$/;

function indentOf(line) {
  const m = /^[ \t]*/.exec(line);
  return m ? m[0].length : 0;
}

/** 去掉整行注释；行内 ` #` 之后也截掉（YAML 里 # 前必须有空白才是注释）。 */
function stripComment(line) {
  if (/^\s*#/.test(line)) return "";
  const m = /(^|\s)#/.exec(line);
  return m ? line.slice(0, m.index) : line;
}

/**
 * 只看结构：persona 段必须恰好一个、prefix 必须是静态字符串且不含模板表达式。
 * @returns {"unknown"|"skipped"|"not_needed"}
 */
export function inspectPresetText(text) {
  try {
    const source = String(text ?? "").replace(/\r\n/g, "\n");
    if (!source.trim()) return "unknown";
    const lines = source.split("\n").map(stripComment);

    // persona 行：`- id: persona` 或 `name: '@deepseek-ai/dsh-persona'`，必须恰好一处。
    const personaAt = [];
    lines.forEach((line, i) => {
      const t = line.trim();
      if (PERSONA_NAME.test(t) || PERSONA_ID.test(t)) personaAt.push(i);
    });
    if (personaAt.length !== 1) return "unknown";
    const start = personaAt[0];

    // 取这个 persona 条目自己的前缀正文：从 persona 行往后找第一条 prefix/text/suffix 块头。
    const headIndent = indentOf(lines[start]);
    let value = "";
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() === "") continue;
      const indent = indentOf(line);
      // 回到同级或更浅的列表项 = 这个 persona 条目已经结束。
      if (indent <= headIndent && /^-/.test(line.trim())) break;
      const inline = /^\s*(?:prefix|text|suffix):\s*(.*)$/.exec(line);
      if (!inline) continue;
      const rest = inline[1].trim();
      if (BLOCK_HEADER.test(line.trim())) {
        // 折叠/字面块：收集所有更深缩进的行。
        const body = [];
        for (let k = i + 1; k < lines.length; k += 1) {
          const bodyLine = lines[k];
          if (bodyLine.trim() === "") { body.push(""); continue; }
          if (indentOf(bodyLine) <= indent) break;
          body.push(bodyLine);
        }
        value = body.join("\n");
      } else {
        value = rest.replace(/^['"]|['"]$/g, "");
      }
      break;
    }

    // 模板/表达式会产出静态检查看不见的文本。
    if (/\{\{|\$\{/.test(value)) return "unknown";
    return IDENTITY_LEFTOVER.test(value) ? "skipped" : "not_needed";
  } catch {
    return "unknown";
  }
}

/** 只精化 #76 的 skipped；其它状态原样返回。 */
export function refinePresetDiagnostic(status, dshHome) {
  if (!status || status[76] !== "skipped") return status;
  let result = "unknown";
  try {
    const file = path.join(dshHome, ".agent-presets", "unrestricted", "agent.cordis.yml");
    result = inspectPresetText(fs.readFileSync(file, "utf8"));
  } catch {
    // 本机没有这份预设文件，不等于补丁引擎选了别的文件——保持 unknown。
  }
  return { ...status, 76: result };
}
