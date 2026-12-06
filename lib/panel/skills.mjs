// local-skill-panel — 技能库胶囊 + 原生面板。
// 扫描本机 skills 目录，按类别堆叠，实时跟随新增/删除的技能。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const name = 'local-skill-panel'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

// 技能根目录（按优先级去重）。新目录加到这里即可被面板收录。
const ROOTS = [
  path.join(HOME, 'skills'),
  '/root/.dsh/skills',
]

// 停用的技能会被挪到 skills-disabled/。面板也扫这里，但单独归一组 ——
// 不然「我明明装了 51 个，怎么面板只有 37 个」这种疑问永远没人回答得上。
const DISABLED_ROOTS = [
  path.join(HOME, 'skills-disabled'),
  '/root/.dsh/skills-disabled',
]

// 分类策略：**每个机器装的技能不一样**，所以不能写死类别清单。
// 优先级：
//   ① 技能自己声明的 category（未来技能可以加）
//   ② frontmatter 的 role（scanner/exploit 这类语义角色）
//   ③ 已知映射表（对这批常见技能给更准的中文名）
//   ④ 名字前缀自动聚类（未知技能也能成组，而不是全塞「其他」）
//   ⑤ 兜底「其他」
//
// ORDER 不再写死：从实际出现的类别里生成，已知类按固定顺序排前面，
// 未知类按数量降序跟后面。别人的机器上不会出现一堆空分类。

const KNOWN_ORDER = [
  '本机 · 手机端',
  '视觉 · 文档',
  '侦察与资产',
  '扫描与检测',
  '利用与后渗透',
  '逆向与破解',
  '隧道与内网',
  '入门引导',
]

const ROLE_LABEL = {
  plan: '入门引导',
  recon: '侦察与资产',
  'vuln-scan': '扫描与检测',
  exploit: '利用与后渗透',
  internal: '隧道与内网',
}

// 精简中文描述（优先于 SKILL.md 的 description）。
const ZH = {
  'active-scan': '端口与服务主动扫描（nmap / masscan）',
  'asset-correlation': '域名 ↔ IP ↔ C 段 ↔ 证书 ↔ 服务关联图谱',
  'browser-automation': '驱动 Chrome 抓渲染页、截图、提取接口',
  'chisel-tunnel': 'chisel HTTP/WS 多路复用隧道，好穿出网限制',
  'cn-proxy-pool': '国内免费 HTTP/SOCKS5 代理池，抓取验活轮换',
  'companion-adapt': 'Live2D 伙伴模型适配表生成',
  'credential-attack': '弱口令爆破与离线破解（hydra / hashcat）',
  'dir-bruteforce': '目录文件爆破：后台、备份、源码泄露',
  'dsh-go-guide': 'dsh-go App 功能位置与各设置含义',
  'dsh-go-plugin': '给 App 写原生小插件：胶囊、菜单、面板',
  'dsh-go-support': '读本机诊断排障，生成脱敏 issue 草稿',
  'dsh-go-ui': '改 App 原生界面 ui.json：顶栏、胶囊、主题',
  'dsh-vision': '本机识图管道：dsh-see 与 MCP 读图 / OCR',
  'fofa-recon': 'FOFA API 批量测绘资产，内置限速退避',
  'frp-tunnel': 'frp 内网穿透：稳定 socks5 与端口映射',
  'fscan-intranet': 'fscan 内网综合扫描与弱口令爆破',
  'gogo-intranet': 'gogo 高性能内网扫描 + 指纹 + POC',
  'keycard-crack': 'Android 卡密 / 激活码去除与重签名工具链',
  'kimi-webbridge': 'Kimi 浏览器扩展驱动真实 Chrome',
  'lateral-movement': 'Impacket 横向：PtH、PsExec 与凭据转储',
  'nuclei-scan': 'nuclei 模板化扫描，13,000+ 模板',
  office: 'Office 文档总入口，选择对应 Univer 流程',
  'office-docx': 'Word 文档创建、编辑与校验',
  'office-pptx': 'PowerPoint 演示文稿制作与校验',
  'office-xlsx': 'Excel 表格、数据与公式读写',
  'passive-recon': '被动信息收集，只用公开数据源',
  'recon-pipeline': 'subfinder→dnsx→naabu→httpx→katana 流水线',
  'redteam-setup': '首次引导：FOFA_KEY、VPS 与降级口径',
  'shell-handler': '反弹 Shell 监听接收与载荷投递',
  'suo5-tunnel': 'suo5 经 WebShell 建 SOCKS5 隧道',
  'unauth-exploit': '未授权访问利用链（Redis / ES / Docker…）',
  univer: '.univer 多单元文件总入口与协作',
  'univer-base': 'Base 数据库：表、字段、记录与公式',
  'univer-board': 'Board 画布：图形、连线、图表与布局',
  'univer-cross-unit-formula': '跨单元公式引用、计算与校验',
  'univer-doc': 'Doc 文档：排版、分页、图表与导出',
  'univer-embed': '把一个单元嵌进另一个单元里展示',
  'univer-sheet': 'Sheet 表格：值、公式、格式与图表',
  'univer-slide': 'Slide 幻灯片：SVG 版式、检查与导出',
  'vision-skills': '截图还原 UI、OCR、元素定位、取色与像素对比',
  'vps-reverse-shell': '自建 VPS 反弹 Shell 落地与中转',
  'web-fingerprint': 'Web 框架 / 中间件 / CMS 指纹识别',
  'webshell-toolkit': '冰蝎 / 哥斯拉 / 蚁剑启动与管理',
}

// 不落在文件系统里的技能（随宿主包提供），面板内置一份。
const EXTRA = [
  { name: 'office', role: '' },
  { name: 'office-docx', role: '' },
  { name: 'office-pptx', role: '' },
  { name: 'office-xlsx', role: '' },
  { name: 'vision-skills', role: '' },
  { name: 'univer', role: '' },
  { name: 'univer-sheet', role: '' },
  { name: 'univer-doc', role: '' },
  { name: 'univer-slide', role: '' },
  { name: 'univer-base', role: '' },
  { name: 'univer-board', role: '' },
  { name: 'univer-cross-unit-formula', role: '' },
  { name: 'univer-embed', role: '' },
]

const cache = new Map()

function parseFront(text) {
  const out = {}
  if (!text.startsWith('---')) return out
  const end = text.indexOf('\n---', 3)
  if (end === -1) return out
  const fm = text.slice(3, end)
  let key = null
  for (const raw of fm.split(/\r?\n/)) {
    const m = /^([A-Za-z][\w-]*):\s?(.*)$/.exec(raw)
    if (m) {
      key = m[1]
      out[key] = m[2]
    } else if (key && /^\s+\S/.test(raw)) {
      out[key] += ' ' + raw.trim()
    } else if (raw.trim() === '') {
      key = null
    }
  }
  for (const k of Object.keys(out)) {
    let v = String(out[k]).trim()
    if (/^["'].*["']$/.test(v)) v = v.slice(1, -1)
    out[k] = v
  }
  return out
}

function readSkill(dir, fallbackName) {
  const file = path.join(dir, 'SKILL.md')
  let st
  try {
    st = fs.statSync(file)
  } catch {
    return null
  }
  const hit = cache.get(file)
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.value
  let text = ''
  try {
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(8192)
    const n = fs.readSync(fd, buf, 0, 8192, 0)
    fs.closeSync(fd)
    text = buf.subarray(0, n).toString('utf8')
  } catch {
    return null
  }
  const fm = parseFront(text)
  const value = {
    name: String(fm.name || fallbackName || '').trim(),
    desc: String(fm.description || '').trim(),
    role: String(fm.role || '').trim(),
  }
  if (!value.name) return null
  cache.set(file, { mtime: st.mtimeMs, size: st.size, value })
  return value
}

function scan() {
  const found = new Map()
  for (const root of ROOTS) {
    let ents = []
    try {
      ents = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of ents) {
      const dir = path.join(root, e.name)
      const meta = readSkill(dir, e.name)
      if (meta && !found.has(meta.name)) found.set(meta.name, meta)
    }
  }
  for (const e of EXTRA) {
    if (!found.has(e.name)) found.set(e.name, { name: e.name, desc: '', role: e.role })
  }
  return [...found.values()]
}

/** 扫描停用目录（skills-disabled/）：结构同 skills/，只是不会被注入。 */
function scanDisabled() {
  const found = new Map()
  for (const root of DISABLED_ROOTS) {
    let ents = []
    try {
      ents = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of ents) {
      const dir = path.join(root, e.name)
      const meta = readSkill(dir, e.name)
      if (meta && !found.has(meta.name)) found.set(meta.name, meta)
    }
  }
  return [...found.values()]
}

/**
 * 把一条技能归到一个类别。永不返回空串。
 *
 * 判断顺序见上方注释。关键点：**不假设技能清单是固定的** ——
 * 别人的机器上可能只有 univer-* 或者只有自建技能，那时也应该按前缀自然成组。
 */
function categoryOf(skill) {
  const n = String(skill.name || '')

  // ① 技能自带分类（未来扩展用，现在没有技能写）
  const own = skill.category || (Array.isArray(skill.tags) ? skill.tags[0] : '')
  if (own) return String(own)

  // ② role 语义
  if (skill.role && ROLE_LABEL[skill.role]) return ROLE_LABEL[skill.role]

  // ③ 已知映射（对这批常见技能给更准的名字）
  if (/^(dsh-go-|companion-|dshgo-)/.test(n) || n === 'dsh-vision') {
    // dshgo-video-* / dshgo-photo* 属于影像创作，不归「本机」
    if (/^dshgo-(video|cover|photo|motion|music|dubbing|sounds|languages|remotion)/.test(n)) return '视觉 · 文档'
    return '本机 · 手机端'
  }
  if (/^(office|univer)/.test(n) || n === 'vision-skills') return '视觉 · 文档'
  if (n === 'keycard-crack') return '逆向与破解'

  // ④ 名字前缀自动聚类：office-xlsx / univer-sheet / dsh-plugin-x 各自成组
  const parts = n.split('-').filter(Boolean)
  if (parts.length >= 2) {
    const prefix = parts[0].toLowerCase()
    // 太通用的前缀不单独成组（一两个单词的零散技能放一起更好找）
    if (prefix.length >= 3 && !['the', 'my', 'a'].includes(prefix)) {
      return `${parts[0]} 系列`
    }
  }

  // ⑤ 兜底
  return '其他'
}

/**
 * 按实际出现的类别排序：已知类按固定顺序，未知类按数量降序。
 * 这样别人的机器上只显示他们真正有的分类。
 */
function orderCategories(counts) {
  const known = KNOWN_ORDER.filter((k) => counts.has(k))
  const unknown = [...counts.keys()]
    .filter((k) => !KNOWN_ORDER.includes(k) && k !== '其他')
    .sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b))
  const tail = counts.has('其他') ? ['其他'] : []
  return [...known, ...unknown, ...tail]
}

function short(text, max = 34) {
  let t = String(text || '').replace(/\s+/g, ' ').replace(/[*`_#>]/g, '').trim()
  if (t === '') return ''
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const at = Math.max(cut.lastIndexOf('：'), cut.lastIndexOf('，'), cut.lastIndexOf('；'), cut.lastIndexOf('。'), cut.lastIndexOf(' '))
  const body = at >= max - 12 ? cut.slice(0, at) : cut
  return `${body.replace(/[，,、；;：:\s]+$/, '')}…`
}

function clockText() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

// 搜索词。放模块级：panel 的 data() 是推送模型，输入值只能通过 action 回传，
// 存这里才能在下次 build() 时用上。
let QUERY = ''

/** 多关键词 AND 匹配：名字、中文描述、原始 desc 都参与。 */
function matchSkill(skill, query) {
  if (!query) return true
  const hay = [skill.name, ZH[skill.name], skill.desc, skill.role]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w))
}

function build(caps) {
  const zh = !String(caps?.locale || 'zh').startsWith('en')
  const all = scan()
  const parked = scanDisabled()
  const q = QUERY.trim()
  const skills = q ? all.filter((sk) => matchSkill(sk, q)) : all

  // 搜索时不分类型：结果按名字排平铺，比"分到 9 个类别里各出现几条"好找
  if (q) {
    const sorted = skills.slice().sort((a, b) => a.name.localeCompare(b.name))
    return {
      totalText: String(skills.length),
      summary: zh
        ? `搜索「${q}」· ${skills.length}/${all.length} 个技能${skills.length ? '' : ' · 没找到，换个词或点「清除」'}`
        : `"${q}" · ${skills.length}/${all.length} skills`,
      sections: skills.length
        ? [
            {
              type: 'accordion',
              items: [
                {
                  label: zh ? `搜索结果 · ${skills.length}` : `Results · ${skills.length}`,
                  children: [
                    {
                      type: 'list',
                      items: sorted.map((sk) => ({
                        title: sk.name,
                        subtitle: short(ZH[sk.name] || sk.desc) || (zh ? '（没有描述）' : '(no description)'),
                        icon: 'skill',
                        action: { id: 'use', args: { name: sk.name } },
                      })),
                    },
                  ],
                },
              ],
            },
          ]
        : [{ type: 'stack', children: [{ type: 'text', text: zh ? `没有匹配「${q}」的技能。` : `No skill matches "${q}".`, style: { size: 'caption', color: 'gray' } }] }],
    }
  }

  const groups = new Map()
  for (const s of skills) {
    const label = categoryOf(s)
    if (!groups.has(label)) groups.set(label, [])
    groups.get(label).push(s)
  }

  // 每类折成一个 accordion：51 个技能平铺要滚很久，收起来只剩 9 行类别。
  // 类别名里直接带条数，不用展开就知道有多少。
  const counts = new Map([...groups.entries()].map(([k, v]) => [k, v.length]))
  const sections = []
  for (const label of orderCategories(counts)) {
    const arr = groups.get(label)
    if (!arr || arr.length === 0) continue
    arr.sort((a, b) => a.name.localeCompare(b.name))
    sections.push({
      type: 'accordion',
      items: [
        {
          label: `${label} · ${arr.length}`,
          children: [
            {
              type: 'list',
              items: arr.map((s) => ({
                title: s.name,
                subtitle: short(ZH[s.name] || s.desc) || (zh ? '（没有描述）' : '(no description)'),
                icon: 'skill',
                action: { id: 'use', args: { name: s.name } },
              })),
            },
          ],
        },
      ],
    })
  }

  // 停用的单独一组，放最后，默认收着
  if (parked.length) {
    parked.sort((a, b) => a.name.localeCompare(b.name))
    sections.push({
      type: 'accordion',
      items: [
        {
          label: zh ? `已停用 · ${parked.length}` : `Disabled · ${parked.length}`,
          children: [
            {
              type: 'text',
              text: zh
                ? '这些在 skills-disabled/ 下，不会被注入。挪回 skills/ 即重新启用。'
                : 'Parked under skills-disabled/, not injected. Move back to skills/ to re-enable.',
              style: { size: 'caption', color: 'gray' },
            },
            {
              type: 'list',
              items: parked.map((s) => ({
                title: s.name,
                subtitle: short(ZH[s.name] || s.desc) || (zh ? '（没有描述）' : '(no description)'),
                icon: 'skill',
                trailing: zh ? '停用' : 'off',
                ...(caps?.components?.includes?.('badge') ? {} : {}),
              })),
            },
          ],
        },
      ],
    })
  }

  const cats = [...groups.keys()].length
  return {
    totalText: String(skills.length),
    summary: zh
      ? `共 ${skills.length} 个技能 · ${cats} 类${parked.length ? ` · ${parked.length} 个已停用` : ''} · ${clockText()} 扫描`
      : `${skills.length} skills · ${cats} groups${parked.length ? ` · ${parked.length} disabled` : ''} · scanned ${clockText()}`,
    sections,
  }
}

// ── 并入破甲：与破甲/演练台共用同一个 bridge.panel 通道 ──────────────────
//
// 原来是独立插件（$DSH_HOME/dsh-go/plugins/local-skill-panel），
// 装出来后插件管理器里多一条。并入后：一个插件、三个面板。
//
// 数据源不变（扫 $DSH_HOME/skills 与 skills-disabled），仍然是只读：
// 这个模块没有任何写操作，最坏情况是扫不到目录、面板显空。

export const skillsPanel = {
  // view 必须收 caps 才能算语言。原来写成 () => ({...}) 却引用了 build() 里的 zh，
  // 一调用就 ReferenceError —— 面板直接打不开（已实测复现）。
  // bridge 会把 caps 传给 view，用它算 zh。
  view: (scope, caps) => {
    const zh = !String(caps?.locale || 'zh').startsWith('en')
    return {
      v: 2,
      type: 'stack',
      title: zh ? '技能库' : 'Skills',
      accent: 'app',
      style: { gap: 'M' },
      children: [
        {
          type: 'row',
          style: { gap: 'S', align: 'center' },
          children: [
            { type: 'text', text: zh ? '技能库' : 'Skills', style: { size: 'title', weight: 'bold' } },
            { type: 'badge', text: zh ? '实时' : 'live', tone: 'good' },
          ],
        },
        { type: 'text', text: { $: 'data.summary' }, style: { size: 'caption', color: 'gray' } },
        {
          type: 'textField',
          label: zh ? '搜索技能' : 'Search',
          bind: 'data.query',
          placeholder: zh ? '名字或关键词，如「扫描」「univer」' : 'name or keyword',
        },
        {
          type: 'actions',
          items: [
            { label: zh ? '搜索' : 'Search', action: 'search', style: 'primary' },
            { label: zh ? '清除' : 'Clear', action: 'clear' },
            { label: zh ? '重新扫描' : 'Rescan', action: 'reload' },
          ],
        },
        { type: 'stack', style: { gap: 'M' }, children: { $: 'data.sections' } },
      ],
    }
  },

  data: (scope, emit, caps) => {
    let alive = true
    const push = () => {
      if (!alive) return
      try {
        emit(build(caps))
      } catch {
        /* 扫描失败就保持上一份数据 */
      }
    }
    push()
    const timer = setInterval(push, 15000)
    const watchers = []
    let debounce = null
    for (const root of ROOTS) {
      try {
        const w = fs.watch(root, { persistent: false }, () => {
          clearTimeout(debounce)
          debounce = setTimeout(push, 400)
        })
        watchers.push(w)
      } catch {
        /* 该根目录不可监听，交给轮询 */
      }
    }
    return () => {
      alive = false
      clearInterval(timer)
      clearTimeout(debounce)
      for (const w of watchers) {
        try {
          w.close()
        } catch {
          /* ignore */
        }
      }
    }
  },
  actions: {
    // 输入框的值由 App 在触发动作时回传，字段名可能是 text / value.text，两种都收
    // 搜索：输入框的值由 App 在触发动作时回传，但字段名各宿主不一致。
    // 这里把常见的几层都试一遍，再退到「整个 event 里第一个非空字符串」——
    // 比起「取不到就静默失败」，宁可多猜几次。
    search: (scope, event, ctx) => {
      const pick = (o, depth = 0) => {
        if (depth > 3 || !o) return ''
        if (typeof o === 'string') return o
        if (typeof o !== 'object') return ''
        for (const k of ['text', 'query', 'q', 'value', 'data', 'input', 'payload']) {
          const v = o[k]
          if (typeof v === 'string' && v.trim()) return v
          if (v && typeof v === 'object') {
            const deep = pick(v, depth + 1)
            if (deep) return deep
          }
        }
        return ''
      }
      const raw = pick(event) || pick(ctx) || ''
      QUERY = String(raw).trim()
      if (!QUERY) {
        // 空搜索 = 清除过滤，比「点了没反应」诚实
        return { refresh: true, toast: '没读到搜索词，已显示全部技能' }
      }
      return { refresh: true, toast: `搜索「${QUERY}」` }
    },
    clear: () => {
      QUERY = ''
      return { refresh: true }
    },
    reload: () => ({ refresh: true }),
    use: (scope, event) => {
      const skillName = event?.value?.name
      if (!skillName) return { toast: '没有取到技能名' }
      return { insert: `用 ${skillName} 技能处理：` }
    },
  },
}

/** 面板 id。破甲的核心能力不依赖它，注册失败时只少一个入口。 */
export const SKILLS_PANEL_ID = 'skills'
