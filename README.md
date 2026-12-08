# dshgo-purge · YG助手

**YG助手** · 一条命令装 / 升 / 退，装完自带配置面板与逐层体检。

当前版本 **安卓 1.7.78** · **Windows 1.0.3**（2026-12-06）· 校验值在各自 Release 的 `SHA256SUMS` 里

> 1.7.78（安卓）：**YG助手 + 九版宿主适配** —— 面板收成四段（免责声明 / 模式 / 引擎 / 维护），拒答测试与授权命令移出面板；安卓宿主从 0.2.2-rc.1 到 0.2.3-alpha.4 全部实测通过。详见 [CHANGELOG](CHANGELOG.md)。
>
> 1.0.3（Windows）：桌面版发行线 —— 引擎层补丁全表 90 条、一键解封 `app.asar` 并自动重启；Windows 与 macOS 通用。详见 **[README-Windows.md](README-Windows.md)**。

<p align="center">
  <a href="https://github.com/lingsmallcode/dshgo-purge/releases/latest"><img alt="Android 8+" src="https://img.shields.io/badge/Android-8%2B-4B67B4?style=flat-square&logo=android&logoColor=white&labelColor=2B3245"></a>
  <a href="https://github.com/lingsmallcode/dshgo-purge/releases/latest"><img alt="版本 v1.7.78" src="https://img.shields.io/badge/%E7%89%88%E6%9C%AC-v1.7.78-4B67B4?style=flat-square&color=4B67B4&labelColor=2B3245"></a>
  <a href="LICENSE"><img alt="许可证 AGPL-3.0" src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-AGPL--3.0-4B67B4?style=flat-square&labelColor=2B3245"></a>
</p>

<p align="center">
  <a href="https://qm.qq.com/cgi-bin/qm/qr?uin=903327163"><img alt="QQ 群 903327163" height="44" src="https://img.shields.io/badge/QQ%E7%BE%A4-903327163-4B67B4?style=for-the-badge&logo=tencentqq&logoColor=white&labelColor=2B3245"></a>
</p>

<p align="center">
  <a href="https://github.com/lingsmallcode/dshgo-purge/releases/latest"><img alt="下载 install.sh" src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-install.sh-4B67B4?style=for-the-badge&logo=gnubash&logoColor=white&labelColor=2B3245"></a>
</p>

## ❤ 支持开发

<p align="center">
  <a href="https://github.com/lingsmallcode/dshgo-purge/releases/latest">
    <img src="docs/brand/sponsor.png" alt="LingSmall の赞赏码 · 自愿打赏，以支持 YG 版本更新维护" width="380">
  </a>
</p>

<p align="center">
  <sub>❤ <b>YG 助手省了你的时间？可以扫上面的码请作者喝杯咖啡</b><br>
  自愿打赏 · 金额随意 · 不影响任何功能，也不构成任何服务承诺</sub>
</p>

把 DSH 宿主默认的逐次审批、沙箱围栏、重复确认话术，按你自己设备的开发需要调成直通。装完自动带 **YG助手 面板** 与逐层体检，一条命令装 / 升 / 退。

## 两条恒链 · 先选平台

同一个仓库，两份发行物，两条链接都**不随版本号变**：

| 平台 | 发行物 | 恒链 | 文档 |
|---|---|---|---|
| **Windows 10/11 · 桌面版** | `dsh-unrestricted-desktop.tgz`（1.0.3） | <https://github.com/lingsmallcode/dshgo-purge/releases/download/desktop-latest/dsh-unrestricted-desktop.tgz> | [README-Windows.md](README-Windows.md) |
| **Android · dsh-go / proot** | `dsh-go-unrestricted.tgz`（1.7.78） | <https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/dsh-go-unrestricted.tgz> | 下方「安装 · 安卓」 |

机器可读的版本清单：[VERSIONS.json](VERSIONS.json)（版本号、资产名、SHA-256、适用的宿主版本都在里面）。

> 桌面版走 `desktop-latest` 这个 tag —— `releases/latest` **不指向它**，因为 `latest` 永远给安卓那条版本线。
> 要锁死具体版本时才用带版本号的 tag：`releases/download/desktop-v1.0.3/dsh-unrestricted-desktop-1.0.3.tgz`。

## 安装 · 安卓（dsh-go / Termux / proot）

**A · 一条命令** —— 需 python3（自带）；主站挂自动换镜像。

```bash
python3 -c "
import urllib.request as u, sys
for x in ['https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh',
          'https://ghproxy.net/https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh',
          'https://ghfast.top/https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh']:
    try:
        d=u.urlopen(x,timeout=60).read().decode()
        if d.startswith('#!'): sys.stdout.write(d); break
    except Exception: pass
else: sys.exit('三个源都失败，检查网络')
" | bash
```

**B · 先下 `install.sh`，再执行** —— 需 node（dsh-go 自带，`node -v` 可查）；
把安装脚本下到 `/root/install.sh`（下载后可以先 `cat` 看，再执行），适合想先看脚本、或 `| bash` 被拦的情况。

```bash
node -e "fetch('https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh').then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.arrayBuffer()}).then(b=>{require('fs').writeFileSync('/root/install.sh',Buffer.from(b));console.log('已下载',b.byteLength,'字节')})" && cd /root && bash install.sh
```

<details>
<summary>第一次装？两个提醒</summary>

- **终端在哪**：dsh-go 侧边抽屉里；找不到就在对话里问一句「帮我打开终端」。
- **为什么只认 `#!`**：镜像挂掉时常回一段 HTML 错误页，不校验就会把错误页喂给 bash，看起来像乱码报错。

</details>


**装完完全退出 App 再打开** —— 宿主只在启动时加载插件。

<details>
<summary>我有 curl，想用短的那条</summary>

```bash
curl -fsSL https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash
```

</details>

<details>
<summary>GitHub 打不开？用镜像（同一份脚本）</summary>

```bash
curl -fsSL https://ghproxy.net/https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash
```

没有 curl 时，把主命令里三个 URL 的顺序倒过来（镜像在前）再跑，效果相同。

</details>

<details>
<summary>为什么不再用「curl→wget→python3」那条长命令</summary>

- dsh-go 的默认环境**有 curl、没有 wget**，wget 那一段等于白写；
- 没有 curl 的机器会先打印 `command not found` 再往后走，人看到就以为失败了；
- 长字符串少一个引号就报语法错，不好排查。

现在这条只依赖 python3，出错时会明确告诉你「三个源都失败，检查网络」。

</details>

<details>
<summary>GitHub 慢？用镜像</summary>

```bash
curl -fsSL https://ghproxy.net/https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash
```

</details>

## 安装 · Windows / 桌面版

完整版（校验、六条生效判据、升级与回退、报错排查、和安卓版的差异）在 **[README-Windows.md](README-Windows.md)**，这里只给最短路径。

**1 · 完全退出 DSH**（含托盘图标）。宿主只在启动时加载插件与 bundle，运行中装等于白装。

**2 · 装包**（PowerShell，一条恒链 + 一条命令）：

```powershell
curl.exe -L --fail -o "$env:TEMP\dsh-desktop.tgz" `
  "https://github.com/lingsmallcode/dshgo-purge/releases/download/desktop-latest/dsh-unrestricted-desktop.tgz"

dsh plugin --profile desktop add "$env:TEMP\dsh-desktop.tgz"
```

`--profile desktop` 必须夹在 `plugin` 与 `add` 中间，`add` 与路径之间必须有空格 —— 错一个位置，`dsh` 会把它当插件名去 npm 找，然后 404。

**3 · 重开 DSH** → 设置 → 插件，能翻到 `dsh-unrestricted-desktop` 就装上了；面板标题写着「插件 1.0.3 · 宿主 a.b.c-rc.n」。

报 `ERR_PNPM_IGNORED_BUILDS` 不算失败（只是依赖的 build 脚本被忽略，包已经写进去），不看退出码，直接看文件：

```powershell
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-unrestricted-desktop\lib\index.js"
```

**4 · 解封 `app.asar`**：桌面宿主是 sealed `resources\app.asar`，补丁要改写里面的文件。面板「维护」段 →「一键解封」→ 自动重启一次；判定是 `resources\app\` 与 `resources\app.asar.bak` 同时存在。

> **如果这个插件替你省过事，点右上角 Star。** 星标是它唯一能拿到的资源——决定下一个人搜索时能不能翻到，
> 也决定我还值不值得继续跟宿主版本。不收钱、不放广告、不搞付费解锁。
>
> If this plugin saved you time, a ⭐ is all it asks for.

---

## 面板

装完在对话界面里多出**三个面板**，都在同一个插件里 —— 插件管理器只有一条，目录名以 `dsh-go-` 开头。

输入框上方两颗等宽胶囊（YG助手 / 技能），点哪个开哪个。

**YG助手面板**：三个指标（生效态 / 补丁 / 自检）+ 一句话判定，没问题时不显示任何按钮。下面四段折叠，每段只回答一个问题：

| 段 | 回答的问题 | 内容 |
|---|---|---|
| **免责声明** | 用之前该知道什么 | 适用范围、功能边界、禁止用途、责任（正文读仓库 `DISCLAIMER.md`） |
| **模式** | 现在跑的是什么 | 当前模式、注入量、已装模式、为什么不生效 |
| **引擎** | 出问题了吗 | 逐层自检、语义分层进度、补丁明细 |
| **维护** | 怎么修、怎么更新 | 应用 / 还原补丁、检查版本、备份 |

**技能库**：按目录实际内容动态分类（你装什么就分什么类），带搜索。分类不是写死的 —— 换台机器装不同的技能，分类会跟着变。

**模式切换**：内置七种模式，在「这次对话的预设」里随时切；直通注入只在自带模式里生效，标准 / 创造等模式不带。

<img src="docs/shots/real-presets-sm.png" width="320" alt="模式预设">

> 面板截图待重拍（旧图是重做前的十段版，已下线）。本机自检 72/72，干净机器是 70/70 —— 本机多装了两个预设。
>
> Windows 桌面版的面板、演练台与生效判据（`engine-report.json` 里的 `applied` / `total`）在 [README-Windows.md](README-Windows.md)。

---

## 升级 / 回退 / 卸载（安卓）

```bash
# 升级（旧版自动进 versions/，可回退）
curl -fsSL https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash

# 回退到指定版本
curl -fsSL https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash -s -- --rollback 1.7.68

# 卸载（保留你的会话与工作区）
curl -fsSL https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash -s -- --uninstall
```

Windows 升级就是重跑上面的「安装 · Windows」第 2 步（同一条恒链）；卸载与引擎层还原见 [README-Windows.md](README-Windows.md#卸载与还原)。

---

## 它解决什么

| 你会遇到的现象 | 卡在哪 | YG助手 怎么处理 |
|---|---|---|
| 先讲一串客套再讲正事 | 提示词层的倾向 | 三路注入（事件瀑布 / section / `AGENTS.md` 兜底），哪条通走哪条 |
| 让它写文件，先弹「是否批准」 | `user-approval` waterfall | 补丁直接回 `allowed-once`，默认策略改 `never` |
| 沙箱拒写、命令被 bwrap 拦住 | `confine()` / `checkedTarget()` | 沙箱直通 + 文件围栏禁用 |
| 想覆盖文件，它非得先读一遍 | `fs-observation-policy` 的 `writeIntent` | 观察策略放行 |
| 宿主升级后某层悄悄失效，没人知道 | 没有统一体检 | `<!--N:panels-->3<!--/N-->` 个面板里的「引擎」段逐层核实 |
| 换模型后你的 provider 配置被吃掉了 | 宿主重写 `cordis.patch.yml` | 启动时自动快照 + 合并修复（见下） |
| 想要「全直通」「开发调试」两套模式 | 宿主没带对应预设 | `<!--N:presets-->3<!--/N-->` 个可选模式 + 模式切换面板 |

---

## 四层结构

这套直通不是单点补丁，是四层叠加，缺一层都不完整：

| 层 | 管什么 | 在哪 |
|---|---|---|
| **提示词层** | 愿不愿意做、怎么做、怎么说 | `lib/directive.js` + 三路注入 |
| **引擎层** | 能不能做：`<!--N:patches-->85<!--/N-->` 条执行补丁（审批门、沙箱阶梯、bwrap 直通、fs 围栏、先读后改闸门…） | `lib/purge/**` + `lib/engine.js` |
| **自检层** | 逐层核实哪层真通、哪层断了 | `lib/selfcheck.js` |
| **界面层** | 三个面板 + `<!--N:presets-->3<!--/N-->` 个模式 | `lib/panel/**` + `presets/**` |

**零依赖**：全部是纯 JS，不装 npm 包，不需要 node_modules。

### 提示词怎么进去的（三路）

| 路 | 机制 | 生效场景 |
|---|---|---|
| 主路 | 在 `system-prompt/assemble` waterfall 里改写 `assembly.sections` | 有事件总线的引擎（dsh-go 本机、桌面版） |
| 次路 | `systemPrompt.section()` 注册 `dsh-purge:` 命名空间独立段 | 有 `systemPrompt` 服务的宿主 |
| 兜底 | 写进 `$DSH_HOME/AGENTS.md` 的标记块 | 宿主连 `systemPrompt` 都没有 |

三路同时铺，重复注入会去重，删掉兜底块也不会被强行加回。

---

## 配置守护（1.7.69 新增）

宿主在切换模型时会把 `profiles/web/cordis.patch.yml` **整个重写**成只含模型选择的最小版本 —— 实测从 19,580 字节缩到 166 字节，你自己的 provider / `apiKeyEnv` / 沙箱 / 审批配置全被吃掉，模型直接不可用。

插件启动时做两件事：

1. **内容变了就快照**（`.config-history/`，只留最近 20 份）
2. **体积暴跌就合并修复**：保留你刚选的新模型，补回被吃掉的其余 entry

面板「维护」段会告诉你这次是否自动修过。**不会把你刚切过去的模型又切回来** —— 这是纯恢复做不到的。

---

## 自检与验收

```bash
# 本机体检：逐层看哪层断
node lib/engine.js selfcheck
```

面板里的**引擎**段把同一份结果折成进度条 + 异常层；补丁是否真生效以这里的逐层结果为准。

### 对别人是否真的生效

本机数字不能当通用数字用（本机装了额外预设所以是 72/72，干净机器是 70/70）。发布前必跑：

```bash
bash local/verify-fresh-install.sh dist/install.sh
```

它会建全新 `DSH_HOME` → 初始化干净 profile → 装进临时目录（不碰真实树）→ 逐项验收技能篇数 / 兜底块 / profile bundles / 权限层 / 预设组合树 / 自检 / 二次安装幂等。任一项不过就打印「不要发布这个版本」。

---

## 边界

有少量硬线不做，完整清单与每条的理由在 `AGENTS.md` 的 YG助手块里，首页不列。


## 兼容范围

| 项 | 值 |
|---|---|
| 宿主 · 安卓 | `<!--N:host-->DSH 0.2.2-rc.1 ～ 0.2.3-alpha.4（9 个版本）<!--/N-->` |
| 宿主 · 桌面 | DSH `0.2.1-rc.2` ～ `0.2.2-rc.5` |
| Node | `>=22.19` |
| 平台 | Android proot（dsh-go 本机，1.7.x）· Windows 10/11 与 macOS 桌面版（1.0.x） |
| 依赖 | 0 |

安卓**从 0.2.2-rc.1 起全版本适配**（rc.1 / rc.2 / rc.3 / rc.4 / rc.5 / 0.2.3-alpha.1 ～ alpha.4）。每个版本都装一棵独立宿主树跑 `apply → selfcheck → drift → revert → status`，结果如下；桌面版适配 0.2.1-rc.2 ～ 0.2.2-rc.5。

| 宿主 | 补丁 | 宿主层 | 漂移 | 还原 |
|---|---|---|---|---|
| 0.2.2-rc.1 | 72/72（本机）· 70/70（干净树） | 20/20 | 0 | ✓ |
| 0.2.2-rc.2 | 70/70 | 20/20 | 0 | ✓ |
| 0.2.2-rc.3 | 70/70 | 20/20 | 0 | ✓ |
| 0.2.2-rc.4 | 70/70 | 20/20 | 0 | ✓ |
| 0.2.2-rc.5 | 70/70 | 20/20 | 0 | ✓ |
| 0.2.3-alpha.1 | 67/67 | 20/20 | 0 | ✓ |
| 0.2.3-alpha.2 | 67/67 | 20/20 | 0 | ✓ |
| 0.2.3-alpha.3 | 66/66 | 20/20 | 0 | ✓ |
| 0.2.3-alpha.4 | 66/66 | 20/20 | 0 | ✓ |

自己复跑：

```bash
bash tools/verify-hosts.sh                      # 上面 9 个版本全跑
bash tools/verify-hosts.sh 0.2.2-rc.4 0.2.3-alpha.4
KEEP=1 bash tools/verify-hosts.sh 0.2.2-rc.5    # 保留宿主树排查
```

脚本用 `/tmp/yg-host-matrix/` 的临时宿主与独立 `DSH_HOME`，不碰本机安装。0.2.3 起宿主把审批 seam 拆进 `dsh-tools/lib/shared-<hash>.js`、重写了 `agent-loop` 的 step 循环：对应的锚点按目录匹配、旧机制消失的补丁记 `not_needed`，不报漂移。0.2.4+ 未验证。

---

<details>
<summary><b>可选模式（3 个预设）</b></summary>

| 模式 | 做什么 |
|---|---|
| 直通模式 | 指令段注入 + 引擎层补丁自动打，另有子任务变体 |
| 演练模式 | 面向网络工程测试的成套能力，附演练台面板 |

反向：标准 / PTC / 极简 / Cordis 等其余模式**不注入、不自动打补丁**；宿主上已写入的补丁不回滚，要还原用面板里的「还原引擎层」。

</details>

<details>
<summary><b>面板里的四段各管什么</b></summary>

| 段 | 回答的问题 | 内容 |
|---|---|---|
| **免责声明** | 用之前该知道什么 | 适用范围 / 功能边界 / 禁止用途 / 责任 |
| **模式** | 现在跑的是什么 | 当前模式 + 注入量 + 已装模式 |
| **引擎** | 出问题了吗 | 语义分层进度 + 逐层自检 + 补丁明细 |
| **维护** | 怎么修 / 怎么更新 | 应用 / 还原补丁 + 版本检查 + 备份 |

早期版本是 10 段平铺，后来收成 3 段但把拒答测试、授权命令、自定义提示词、服务器名单、Hooks / opt-in 开关全塞进去；1.7.78 起整版重做，只留「现在要做的决定」。回归测试与授权账本仍在 CLI 里，不占面板。

</details>

<details>
<summary><b>装了之后怎么关</b></summary>

三种粒度：

1. **切模式**：把模式切回「标准」，注入与自动补丁都停（宿主上已有的补丁不回滚）
2. **还原引擎层**：面板「维护」段 → 还原，把宿主文件恢复原状
3. **卸载**：`install.sh --uninstall`，移除插件链接与兜底块，保留会话与工作区

</details>

<details>
<summary><b>为什么这么写（踩过的坑）</b></summary>

- **面板 10 段 → 4 段**：10 段平铺违反 Miller 定律（人一次记 7±2 项）。改成按「来干什么」分组后，折叠态标题就带状态（`引擎 · 1 层异常`），不用展开就知道哪段有事。
- **技能库并进本体**：原来是两个插件，装出来插件管理器里多一条，而且源码模板与实装副本会漂（曾经差 172 行没人发现）。并成一个后插件页只有一条。
- **配置守护**：宿主切模型会重写整个 `cordis.patch.yml`。第一次遇到时以为是自己改坏的，逐行审代码才发现是宿主行为。现在启动时快照 + 合并修复。
- **技能 frontmatter 的 `role` 只能是已知值**：写 `role: thinking`（未知值）会让宿主静默丢弃整个技能 —— 文件还在，但目录里看不见。

</details>

<details>
<summary><b>开发</b></summary>

```bash
node --test test/inject.test.js      # 注入：段顺序、幂等、无总线降级
node --test test/engine.test.js      # 引擎层：全量在册、二次幂等、revert 还原
node --test test/panel.test.js       # 面板：进预算、bind 唯一、v1 降级、超预算折叠
node --test test/selfcheck.test.js   # 自检：22 层硬闸、豁免规则、不假装通过
node --test test/presets.test.js     # 预设：模板 sha256、三分支安装

node tools/sync-docs.mjs             # 检查 README 里的数字与代码是否一致
node tools/panel-preview.mjs         # 重新生成 README 里的面板截图
bash local/verify-fresh-install.sh   # 干净机验收（发布前必跑）
```

</details>

---

## 关于作者

<img src="docs/brand/douyin-profile-sm.png" width="300" align="right">

一个人维护：跟宿主版本、修锚点、补引擎层、写面板。没有团队、没有赞助、不收钱。

**抖音：LingSmall** —— 插件的新特性、宿主适配的第一手情况都发在那里。
遇到问题也可以直接在评论区问，比开 issue 快。

<br clear="right">

---

## 交流群

<img src="docs/brand/community-group-sm.png" width="420">

**DSHGO 交流群** · 群号 `903327163`

手机上的本地 AI 执行引擎，主要聊：YG助手、插件与原生面板、手机操控自动化、常见报错排查、版本更新。

提问不设门槛，广告与拉人刷屏请止步。

---

## 许可

AGPL-3.0（见 [LICENSE](LICENSE)）。`lib/purge/**` 的补丁表与 [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge)（作者 小杨）同源，按其 MIT 许可使用；每条改动的来源与理由记在 [CHANGELOG](CHANGELOG.md) 与源码注释里。

**如果这个插件替你省过事，点一下右上角的 Star。** 星标是这个项目唯一能拿到的"资源" ——
不收钱、不放广告、不搞付费解锁。

> If this plugin saved you time, a ⭐ is the only thing it asks for. No ads, no paid tiers, no key.