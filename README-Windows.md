# dshgo-purge · Windows 桌面版

**DSH 开发工具箱 · 桌面版** —— 和安卓那份同一个仓库，另一份发行物：包名 `dsh-unrestricted-desktop`，版本线 **1.0.x**。

当前版本 **1.0.3**（2026-12-06）· 构建 `2026-12-06T17:57:19Z` · 校验值见 Release 里的 `SHA256SUMS`

<p align="center">
  <a href="https://github.com/lingsmallcode/dshgo-purge/releases/tag/desktop-latest"><img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%2F11%20%C2%B7%20macOS-4B67B4?style=flat-square&logo=windows11&logoColor=white&labelColor=2B3245"></a>
  <a href="https://github.com/lingsmallcode/dshgo-purge/releases/tag/desktop-latest"><img alt="桌面版 1.0.3" src="https://img.shields.io/badge/%E6%A1%8C%E9%9D%A2%E7%89%88-1.0.3-4B67B4?style=flat-square&color=4B67B4&labelColor=2B3245"></a>
  <a href="LICENSE"><img alt="许可证 AGPL-3.0" src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-AGPL--3.0-4B67B4?style=flat-square&labelColor=2B3245"></a>
  <a href="https://github.com/lingsmallcode/dshgo-purge"><img alt="GitHub 仓库" src="https://img.shields.io/badge/GitHub-dshgo--purge-4B67B4?style=flat-square&logo=github&logoColor=white&labelColor=2B3245"></a>
</p>

一次装完做什么：把 DSH 桌面客户端默认的逐次审批、沙箱围栏、重复确认调成直通，补上三个面板（工具箱 / 技能库 / 模式）与红队演练台，并逐层自检哪一层真通。

---

## 恒链 · 永远最新

```
https://github.com/lingsmallcode/dshgo-purge/releases/download/desktop-latest/dsh-unrestricted-desktop.tgz
```

| 项 | 值 |
|---|---|
| Release tag | `desktop-latest` —— tag 不动、资产名不动，只换内容 |
| 资产 | `dsh-unrestricted-desktop.tgz`（1,254,488 字节） |
| SHA-256 | 见同 Release 的 [`SHA256SUMS`](https://github.com/lingsmallcode/dshgo-purge/releases/download/desktop-latest/SHA256SUMS)（每次发版都会变，别背数字） |
| 锁死版本 | `releases/download/desktop-v1.0.3/dsh-unrestricted-desktop-1.0.3.tgz` |
| 机器可读清单 | [VERSIONS.json](VERSIONS.json) |
| 完整文档 | 本页；安卓看 [README.md](README.md) |

> `releases/latest` **不指向桌面版** —— 它永远给安卓那条版本线（1.7.x）。桌面版只认 `desktop-latest`。

---

## 前置条件

- Windows 10 / 11（x64）；macOS 同一个包可用
- DSH 桌面客户端，宿主版本 **0.2.1-rc.2 ～ 0.2.2-rc.5**
- Node `>=22.19`，`dsh` 在 PATH 里（PowerShell 里 `dsh --version` 有输出）
- **不需要管理员权限**：写的是当前用户的 `%USERPROFILE%\.dsh`
- 装之前**完全退出 DSH**（含托盘图标）。宿主只在启动时加载插件与 bundle

---

## 安装

### 1 · 下载并校验

```powershell
$tgz = "$env:TEMP\dsh-desktop.tgz"
$sum = "$env:TEMP\dsh-SHA256SUMS"

curl.exe -L --fail -o $tgz "https://github.com/lingsmallcode/dshgo-purge/releases/download/desktop-latest/dsh-unrestricted-desktop.tgz"
curl.exe -L --fail -o $sum "https://github.com/lingsmallcode/dshgo-purge/releases/download/desktop-latest/SHA256SUMS"

$want = ((Get-Content $sum | Select-String ' dsh-unrestricted-desktop\.tgz$').Line -split '\s+')[0]
$got  = (Get-FileHash $tgz -Algorithm SHA256).Hash.ToLower()
if ($got -eq $want) { "校验通过  $got" } else { "校验失败  want=$want  got=$got" }
```

### 2 · 装包

```powershell
dsh plugin --profile desktop add "$env:TEMP\dsh-desktop.tgz"
```

两个位置不能错：`--profile desktop` 夹在 `plugin` 与 `add` **中间**；`add` 与路径之间**必须有空格**。错一个位置，`dsh` 会把它当插件名拿去 npm 找，然后 404。

报 `ERR_PNPM_IGNORED_BUILDS` 不算失败 —— 那一步只是依赖的 build 脚本被忽略，包本身已经写进去了。别看出局码，直接看文件：

```powershell
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-unrestricted-desktop\lib\index.js"
```

`True` 就是装上了。

### 3 · 重开 DSH

设置 → 插件，能翻到 `dsh-unrestricted-desktop`。

### 4 · 解封 `app.asar`

桌面宿主是 sealed `resources\app.asar`，补丁要改写里面的文件，必须先解包。

面板「维护」段 → **一键解封**：把 `app.asar` 解成 `resources\app\`，原归档改名 `app.asar.bak`（不挪走，Electron 仍然读得到），然后自动重启一次。

判定：`resources\app\` 与 `resources\app.asar.bak` 同时存在。

---

## 确认真的生效

六条判据，全中才算完：

| 判据 | 怎么查 |
|---|---|
| 包文件落地 | `node_modules\dsh-unrestricted-desktop\lib\index.js` 存在 |
| profile 已登记 | profile 的 `package.json` 里 `dsh.profile.bundles` 含包名 |
| 设置页出现插件 | 设置 → 插件搜得到 `dsh-unrestricted-desktop` |
| 引擎报告生成 | `~\.dsh\dsh-go-unrestricted\engine-report.json` 存在 |
| 补丁真的打了 | 报告里 `applied` 等于同一份报告的 `total` |
| asar 已解封 | `resources\app\` 与 `resources\app.asar.bak` 同时存在 |

```powershell
$home = "$env:USERPROFILE\.dsh"

Test-Path "$home\profiles\desktop\node_modules\dsh-unrestricted-desktop\lib\index.js"
Select-String -Path "$home\profiles\desktop\package.json" -Pattern "dsh-unrestricted-desktop"

Test-Path "$home\dsh-go-unrestricted\engine-report.json"
$rep = Get-Content "$home\dsh-go-unrestricted\engine-report.json" -Raw | ConvertFrom-Json
"applied=$($rep.applied)  total=$($rep.total)"
```

`applied == total` 就是真打上了。宿主版本不同，能打的条数不同（rc 差异项与 opt-in 的 #18 / #19 会自动跳过），所以看这两个数的关系，不看绝对值。

面板里「体检」段显示的分层数字（提示词 25/25 · 代码 46/46 · 工具 7/7 这类）是同一份数据的另一种切法，两边对得上才算通过。

---

## 实机截图

<img src="docs/shots/real-armor-win-sm.png" width="360" alt="Windows 配置面板">

<img src="docs/shots/real-redteam-win-sm.png" width="360" alt="Windows 演练台">

> 上：Windows 桌面版「清洗 · 补丁」页，宿主 DSH 0.2.1 —— **81/81 已写入**（提示词 25/25 · 代码 46/46 · 工具 7/7），有备份；`cmd` / `ps1` / `unix` shim 显示「本端不需要」。
> 下：「演练台 · 智能体」页 —— 并发上限 3、六个角色、靶标绑定；截图时还没绑靶标，所以是「暂无靶标」。

---

## 版本怎么查 / 怎么升级

版本号出现在三处，任选其一：

1. 面板顶部：「插件 1.0.3 · 宿主 a.b.c-rc.n」
2. `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-unrestricted-desktop\package.json` 的 `version`
3. 设置 → 插件 里的条目

升级 = 重跑「安装」第 1、2 步（同一条恒链），然后重开 DSH。旧版留在 pnpm 的 store 里，随时可以装回去。

---

## 卸载与还原

**卸载插件**（不回滚已打的引擎补丁）：

```powershell
dsh plugin --profile desktop remove dsh-unrestricted-desktop
```

**还原引擎层**：面板「维护」段 →「还原引擎层」，它按时间戳从 `%USERPROFILE%\.dsh\dsh-go-unrestricted\engine-backup\` 把被改过的宿主文件放回去。

它**不收回 `app.asar`**（解封是可逆的手工步骤）：要彻底回到出厂状态，就把第 4 步反着做一次 —— 确认 `resources\app.asar.bak` 还在，把它改名回 `resources\app.asar`，再删掉 `resources\app\`，然后重启 DSH。

顺序建议：先还原引擎层，再卸载插件。反过来也能用，只是宿主会在一段时间里停在被改状态。

**什么会留下**：会话、工作区不动；装过的技能目录（`%USERPROFILE%\.dsh\skills\`，如果有）也不会被删。要清干净就把 `%USERPROFILE%\.dsh\dsh-go-unrestricted\` 一并删掉（里面有授权记录、演练台设置、引擎备份）。

---

## 常见报错

| 现象 | 原因 | 处理 |
|---|---|---|
| `ERR_PNPM_IGNORED_BUILDS` | 依赖的 build 脚本被忽略 | 不算失败，按「安装第 2 步」用 `Test-Path` 验包文件 |
| `404` / 把路径当包名去 npm 找 | `--profile` / `add` / 空格的位置错了 | 照抄上面的命令，别调顺序 |
| 装完设置里没有插件 | DSH 没完全退出，或没重开 | 托盘图标也退出，再启动一次 |
| 面板在，但补丁「未就位」 | `app.asar` 还没解封 | 面板「维护」→ 一键解封 → 自动重启 |
| `applied < total` | 宿主版本不在适配区间，或有文件被官方更新器换掉 | 看面板「体检」段哪一层红；必要时先还原再重装 |
| 打开面板只见「未能读取 DISCLAIMER.md」 | 装的是残缺包（早期构建） | 用恒链重下 1.0.3 |

---

## 和安卓版的差异

| 项 | 安卓 1.7.x | Windows 1.0.x |
|---|---|---|
| 发行物 | `install.sh`（Release `latest`） | `dsh-unrestricted-desktop.tgz`（Release `desktop-latest`） |
| 安装方式 | 一条命令跑安装器，自动挂 profile | `dsh plugin --profile desktop add <tgz>` |
| 宿主形态 | Electron 打包的 dsh-go App + proot | DSH 桌面客户端 + sealed `app.asar` |
| 额外一步 | 无 | 解封 `app.asar`（面板一键） |
| 面板 | 工具箱 / 技能库 / 模式 | 同三个 + 红队演练台 |
| 回退 | `install.sh --rollback <版本>` | 重装旧 tgz，或「还原引擎层」 |
| 卸载 | `install.sh --uninstall` | `dsh plugin --profile desktop remove …` |

两边的引擎层补丁表同源，桌面版补的是 `app.asar` 解出来的宿主文件，安卓版补的是 App 内 `node_modules` 里的宿主包。

---

## 兼容范围

| 项 | 值 |
|---|---|
| 宿主 | DSH `0.2.1-rc.2` ～ `0.2.2-rc.5` |
| 系统 | Windows 10 / 11（x64）；macOS 同包 |
| Node | `>=22.19` |
| 依赖 | 0（纯 JS，不装 npm 包） |

0.2.3+ 未验证，不会为新版本主动写补丁。宿主大版本升级后先看面板「体检」，别假设它还生效。

---

## 更多

- 主 README（功能全貌、四层结构、配置守护、开发命令）：[README.md](README.md)
- 变更记录：[CHANGELOG.md](CHANGELOG.md)
- 纯终端安装（没有浏览器/传不了文件的环境）：[INSTALL-TERMINAL.md](INSTALL-TERMINAL.md)
- 版本清单（机器可读）：[VERSIONS.json](VERSIONS.json)

---

## 许可

AGPL-3.0（见 [LICENSE](LICENSE)）。`lib/purge/**` 的补丁表与 [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge)（作者 小杨）同源，按其 MIT 许可使用。

**如果这个插件替你省过事，点一下右上角的 Star。** 不收钱、不放广告、不搞付费解锁。