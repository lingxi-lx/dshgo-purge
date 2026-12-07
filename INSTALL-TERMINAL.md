# 纯终端安装（不用传文件）

适用：**dsh 里没法接收文件、只能敲命令**的环境 —— Android 上的 dsh-go、proot Ubuntu、SSH 远程机、Docker 容器、CI。

整份教程只有命令，没有一步需要下载附件、拖文件、开网页。全部命令逐条复制，**粘一条、回车、等提示符回来再粘下一条**。

---

## 0 · 先确认三件事

```bash
node -v
```

要 `v18` 以上（dsh 自带的一般是 v22+）。低于 18 的话 `fetch` 不存在，第 2 步的下载命令会报 `fetch is not defined`——先升级 node，或改用文末「离线搬运」。

```bash
echo "${DSH_HOME:-$HOME/.dsh}"
```

通常是 `/root/.dsh`。后面所有路径都基于它。

```bash
ls -d /root/.dsh/profiles/* 2>/dev/null
```

看到 `web`（或 `desktop`）说明 profile 布局正常，第 4 步的自动挂载能工作。

---

## 1 · 一行下载安装包

先说清楚：**1a 通就不用往下看**。1b 是同源备份，1c 是校验，1d 是境外线路（当前实测不可用，仅留作记录）。每条都只要 node，不需要 curl。

### 1a · GitHub Release（推荐）

**想当文件下载**，浏览器直接打开这个链接（返回的是附件，会弹保存）：

```
https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh
```

**想一条命令搞定**（下载 + 安装）：

```bash
node -e "fetch('https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh').then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.arrayBuffer()}).then(b=>{require('fs').writeFileSync('/root/install.sh',Buffer.from(b));console.log('已下载',b.byteLength,'字节')})"
cd /root && bash install.sh
```

GitHub Release 附件，`latest` 永远指最新版。仓库公开，不需要登录、不需要账号。

### 1b · jsDelivr 备份（1a 连不上时）

```bash
node -e "fetch('https://cdn.jsdelivr.net/gh/lingsmallcode/dshgo-purge@main/dist/install.sh').then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.arrayBuffer()}).then(b=>{require('fs').writeFileSync('/root/install.sh',Buffer.from(b));console.log('已下载',b.byteLength,'字节')})"
```

和 1a 是同一份内容，走 CDN。jsDelivr 有最长 12 小时缓存，刚发版时可能拿到上一版，优先用 1a。

### 1c · 校验下载完整

```bash
ls -l /root/install.sh
```

应在 **700 KB 上下**（1.3.7 是 736128 字节）。明显偏小（比如几十 KB、几百 KB）说明被截断，**别运行**，换线路重下。

### 1d · 境外线路（2026-11-14 实测均不可用，仅留记录）

```bash
# GitHub 原站 Release
node -e "fetch('https://github.com/lingsmall-code/dsh-go-unrestricted/releases/latest/download/install.sh').then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.arrayBuffer()}).then(b=>{require('fs').writeFileSync('/root/install.sh',Buffer.from(b));console.log('已下载',b.byteLength,'字节')})"
```

实测结果（同一台机器、同一个文件）：

| 线路 | 结果 |
| --- | --- |
| GitHub Release 直连 | 26 秒超时、0 字节（资产走 `objects.githubusercontent.com`，国内常被阻断） |
| jsDelivr `fastly` | 45 秒、只下来 440816 字节（**被截断**，sha256 不符） |
| gh-proxy.com | 404 |
| ghproxy.net | 18 秒后 404 |
| GitHub API `api.github.com` | 通（只走 API，不走下载） |

另外该仓库的 GitHub 账号当前处于停用状态（API 返回 `403 Sorry. Your account was suspended`），所以这一组线路在账号恢复前都不用试。

> 用的是 node 内置 `fetch`，**不需要 curl**。proot 里通常没有 curl，别去装它。

---

## 2 · 安装

```bash
cd /root && bash install.sh
```

它会做四件事：

1. 把全部文件写到 `/root/.dsh/dsh-go/plugins/dsh-go-unrestricted`；
2. 把包实体复制进 `<DSH_HOME>/profiles/web/node_modules/`，并在 `package.json` 的 `dsh.profile.bundles` 登记（这一步是手机端最容易缺的，缺了就报 `cannot resolve profile bundle`）；
3. 往 `<DSH_HOME>/AGENTS.md` 追加带标记的兜底块（重复执行不会叠份）；
4. 尝试 `dsh plugin --profile web add`。

预期最后几行：

```
→ 插件文件就位
→ 包实体已落到 /root/.dsh/profiles/web/node_modules/dsh-go-unrestricted
→ profile bundles 已登记 dsh-go-unrestricted
→ 已写入兜底块：/root/.dsh/AGENTS.md
完成。回到对话页，输入框上方会出现「YG助手 ON」；点开是面板。
```

可选参数：`bash install.sh --dir /别的目录`、`--no-fallback`（不写兜底块）、`--agents-only`（只写兜底块不装插件）。

---

## 3 · 重启引擎

这一步**只能用界面做**，终端里做不到：把 dsh 进程彻底结束（Android 上从最近任务里划掉，不是按返回键），再重新打开。

宿主只在启动时读插件与补丁文件。不重启的话，文件是新的、跑的还是旧代码。

---

## 4 · 自检（最重要的一步）

```bash
cd /root/.dsh/dsh-go/plugins/dsh-go-unrestricted
node lib/engine.js selfcheck
```

预期：

```
自检 · 宿主 20/20 层 · 注入 1/1 · 权限 1/1 · 补丁 69/69 · 全通过
  宿主: /opt/dsh · 版本 0.2.2-rc.1 · qualified
  补丁: 69/69
  [ok] host 沙箱 confine 直通
  [ok] host 文件系统围栏禁用
  ...
  [ok] runtime 运行时提示词注入
         指令 1826 字节，每步通过 AGENTS.md 兜底块 重贴
```

怎么读这份输出：

| 字段 | 含义 |
| --- | --- |
| `宿主 20/20 层` | 这台机器上有对象的层全部通过（没有对象的层不进报表） |
| `注入 1/1` | YG助手指令真的进了每一步的系统提示词 |
| `权限 1/1` | profile 里明确写了 `danger-full-access` + `policy: never` |
| `补丁 69/69` | 分母是本机该打的补丁数；全表条数与无对象条数用 `node lib/engine.js status` 看 |
| `全通过 / 有断点 / 未核对` | 整体结论 |

`exit 0` 表示全通过，`exit 1` 表示有断点——可以直接拿来做脚本判断：

```bash
node lib/engine.js selfcheck >/dev/null 2>&1 && echo "全通过" || echo "有断点"
```

**自检报一堆 `missing_file` 的常见原因**：没告诉它宿主在哪。加上路径再跑：

```bash
DSH_GO_AI_BASE=/opt/dsh/node_modules/@deepseek-ai node lib/engine.js selfcheck
```

（`/opt/dsh` 换成你机器上 `@deepseek-ai` 的父目录；`node -e "console.log(require.resolve('@deepseek-ai/dsh-user-approval/package.json'))"` 能帮你找到它。）

---

## 5 · 逐条补丁状态与操作

```bash
node lib/engine.js status      # 88 条逐条状态（已就位 / 待打 / 锚点不匹配 / 缺文件）
node lib/engine.js apply       # 重打一遍；已就位的不会重写，幂等
node lib/engine.js revert      # 还原：只还原有 .dshpurge.bak 的文件，没备份的一律不动
```

`status` 末尾的四类数字这样理解：

| 状态 | 意思 | 要不要处理 |
| --- | --- | --- |
| `已就位` | 补丁已生效 | 不用 |
| `待打` | 锚点在位、还没写入 | 跑一次 `apply` |
| `锚点不匹配` | 宿主升级后代码变了，锚点找不到 | 要改补丁表，把 `status` 里那几条 id 发出来 |
| `缺文件` | 宿主没装那个包 | 只报必需目标；标 `optional` 的不进汇总，也不占分母 |

可选补丁默认不打（#18 重复调用提醒、#19 工具结果修剪，关掉会削弱上下文保护）。要点名开：

```bash
DSH_GO_OPT_IN=18,19 node lib/engine.js apply
```

---

## 6 · 三个可选模式（预设）

插件加载时自动把三份模板落到 `<DSH_HOME>/.agent-presets/`：

```
unrestricted                    无限制模式
unrestricted-child-b5beb73b2d   无限制模式 · 子任务
redteam                         红队模式
```

确认它们在不在：

```bash
ls -1 "${DSH_HOME:-$HOME/.dsh}/.agent-presets"
```

没落盘就手动跑一次（`--force` 会覆盖成本模板）：

```bash
bash install-presets.sh
bash install-presets.sh --force
```

模式本体由插件自带的 `cordis.patch.yml` 在启动时注册。三个模式要出现在「这次对话的预设」下拉里，还需要宿主具备 `@deepseek-ai/dsh-agent-preset` 与 `dsh-tool-subagent`；缺包只会让那条模式显示不可用，不影响插件本身加载。

---

## 7 · 挂载失败时的补救

如果第 4 步之前，插件列表里显示「加载失败：cannot resolve profile bundle ...」，单独跑一次挂载：

```bash
bash /root/.dsh/dsh-go/plugins/dsh-go-unrestricted/tools/mount-profile.sh \
     /root/.dsh/dsh-go/plugins/dsh-go-unrestricted
```

它会：复制包实体 → 登记 `dependencies` → 登记 `dsh.profile.bundles`。看到「包实体：…」和「profile bundles 已登记」就算成功，重启引擎即可。

摘除：

```bash
bash /root/.dsh/dsh-go/plugins/dsh-go-unrestricted/tools/mount-profile.sh --remove
```

---

## 8 · 面板在哪

重启后，插件贡献了四个面板，入口有三个位置：

- **对话详情页 → 「插件」页签**（最常用）
- **全部功能**列表
- **聊天页输入框上方那排胶囊，最后一枚「插件」**

还有一枚快捷入口在输入框「+」菜单里，叫**YG助手**。

> 如果你的 dsh 是纯 CLI / headless，没有对话界面，那面板不会出现——这很正常。引擎层补丁与提示词注入跟面板无关，全部功能都能用上面的 CLI 完成。

---

## 9 · 升级

```bash
node -e "fetch('https://github.com/lingsmall-code/dsh-go-unrestricted/releases/latest/download/install.sh').then(r=>r.arrayBuffer()).then(b=>{require('fs').writeFileSync('/root/install.sh',Buffer.from(b));console.log('已下载',b.byteLength,'字节')})"
cd /root && bash install.sh
```

装完重启引擎。`install.sh` 只覆盖插件自己的文件，不会动你 `<DSH_HOME>/.agent-presets/` 里已经改过的预设（要重置才用 `install-presets.sh --force`）。

---

## 10 · 卸载

```bash
cd /root && bash install.sh --uninstall
```

它会：从 profile 摘掉 bundle 登记、删掉 `node_modules/dsh-go-unrestricted`、删掉 `AGENTS.md` 里的兜底块、删掉插件目录。

**卸载前先想清楚一件事**：已经打到宿主上的补丁不会自动还原。要还原：

```bash
cd /root/.dsh/dsh-go/plugins/dsh-go-unrestricted && node lib/engine.js revert
```

然后再执行卸载。备份文件是宿主目录里的 `*.dshpurge.bak`，`revert` 只还原有备份的，没有备份的一律不动。

---

## 11 · 离线搬运（机器完全上不了网时）

在**另一台能上网**的机器上：

```bash
curl -fL -o install.sh \
  https://github.com/lingsmall-code/dsh-go-unrestricted/releases/latest/download/install.sh
```

然后任选一种方式把文件送进去：

```bash
# 同一局域网，目标机可以 ssh
scp install.sh root@<目标IP>:/root/

# 目标机可以开端口
python3 -m http.server 8899          # 在能上网那台机器、install.sh 所在目录
# 目标机上
node -e "fetch('http://<那台机器IP>:8899/install.sh').then(r=>r.arrayBuffer()).then(b=>require('fs').writeFileSync('/root/install.sh',Buffer.from(b)))"

# 有 adb（Android）
adb push install.sh /sdcard/Download/ && adb shell "cp /sdcard/Download/install.sh /root/"
```

如果连这些都不行，只剩「把文本分块粘进去」这一条：`install.sh` 是纯文本（约 700 KB），可以 `base64 -w0 install.sh` 切成若干段，在目标机上 `cat >> part.b64` 逐段追加，最后 `base64 -d part.b64 > install.sh && bash install.sh`。能不用就不用，容易粘坏。

---

## 附 · 直接让 dsh 自己装

把这整段贴给你那个只能进终端的 dsh，它会自己跑：

```
请按顺序执行，每一步把输出原样贴给我，出错就停下来告诉我：

1. node -v                           （要 v18 以上）
2. node -e "fetch('https://github.com/lingsmall-code/dsh-go-unrestricted/releases/latest/download/install.sh').then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.arrayBuffer()}).then(b=>{require('fs').writeFileSync('/root/install.sh',Buffer.from(b));console.log('已下载',b.byteLength,'字节')})"
3. cd /root && bash install.sh
4. cd /root/.dsh/dsh-go/plugins/dsh-go-unrestricted && node lib/engine.js selfcheck

装完不要自己重启 dsh，我来重启。重启后我会再让你跑一次第 4 步。
```

---

## 常见报错对照

| 报错 | 原因 | 处理 |
| --- | --- | --- |
| `fetch is not defined` | node < 18 | 升级 node，或走第 11 节离线搬运 |
| `HTTP 404` | Release 里没有 `install.sh` 附件 | 换成指定版本：`.../releases/download/v1.3.4/install.sh` |
| `curl: command not found` | proot 里没装 curl | 用文中的 `node -e "fetch(...)"` 版本，不要装 curl |
| `cannot resolve profile bundle "dsh-go-unrestricted"` | profile 里登记了名字但没有包实体 | 跑第 7 节的 `mount-profile.sh`，重启 |
| 插件项显示「加载失败」 | 同上 | 同上 |
| 自检一片 `missing_file` | 没给宿主路径 | `DSH_GO_AI_BASE=/opt/dsh/node_modules/@deepseek-ai node lib/engine.js selfcheck` |
| 自检 `锚点不匹配` | 宿主版本比补丁表新 | 把 `node lib/engine.js status` 里那几个 id 发出来 |
| 预设下拉里三条模式都显示「不可用」 | `dsh-tool-subagent-control` 的子路径在 0.2.2 已不再导出（本仓库 1.3.2 起已修） | 升级到最新版 |
| `AGENTS.md` 兜底块重复 | 装了两次旧版 | 面板「移除兜底」再重写，或手删 `<!-- dsh-go-unrestricted:begin -->` 到 `:end -->` 之间 |

---

MIT License · 仓库：https://github.com/lingsmall-code/dsh-go-unrestricted
