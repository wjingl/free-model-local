# dsh-remote-workspace（远程配置）

把「本地目录 / WSL 目录 / SSH 服务器上的目录」统一成一个 DSH 插件：侧边栏只有一个「远程配置」入口，配置好的目标可以直接变成**真实的工作区**（工作区的 cwd 就是那个目录）。它取代了原来的 `@linxin666/dsh-ssh` 与 `dsh-wsl-tool` 两个插件，不再保留它们。

## 它解决的问题

DSH 的「新建工作区」本质上只做一件事：把一个**宿主（Windows）能打开的目录**登记成工作区（`workspaceRegistry.create` → `realpath` → `stat().isDirectory()`）。所以「远程开发」的关键不是能跑命令，而是**那个目录在宿主上有一个真路径**。本插件给出三种：

| 目标类型 | 工作区拿到的路径 | 机制 |
|---|---|---|
| `local` | 配置的目录本身 | 无 |
| `wsl` | `\\wsl.localhost\<发行版>\<Linux 路径>` | WSL2 自带 9P 文件服务，无需挂载 |
| `ssh` | `\\wsl.localhost\<发行版>\mnt\remote\remote-workspace\<目标 id>` | 在 WSL 里用 **sshfs** 把远端挂到该目录，再由 9P 暴露给 Windows |

这台机器上没有 SSHFS-Win / WinFsp，所以「在 Windows 上挂网络盘」的做法不成立；反过来在 WSL 里挂、从 Windows 经 `\\wsl.localhost` 读，是唯一能同时满足 `realpath` / `readdir` / 子进程 cwd / 写入的方式。

## 实测（本机，非推测）

以 `\\wsl.localhost\Ubuntu\...` 为 cwd：

| 手段 | 结果 |
|---|---|
| `fs.realpath` / `fs.readdir` / `process.chdir` | 可用 |
| `git`（`rev-parse --show-toplevel`） | 可用，输出 `//wsl.localhost/Ubuntu/...` |
| `bash.exe`（Git Bash） | 可用 |
| `powershell.exe` | 可用（当前目录形如 `Microsoft.PowerShell.Core\FileSystem::\\wsl.localhost\...`） |
| `node` | 可用 |
| `cmd.exe` | **不可用**：cmd 不支持 UNC 作为当前目录（Windows 自身限制），它会退到 `C:\Windows` |

DSH 在 Windows 上启用的是 `tool-pwsh`（`tool-bash` 被预设禁用），因此会话内的 shell 工具可以正常工作。

## 使用

1. 侧边栏点「远程配置」。
2. 新增目标：`local` / `wsl` / `ssh` 三选一，填写后保存。SSH 目标需要主机、端口、用户名、认证方式（密码或私钥路径）、远端目录、用来挂载的 WSL 发行版。
3. 创建工作区：侧边栏「新建工作区」或首页的空状态入口，会打开**两栏对话框**：
   - **左栏「设备」**：第一项永远是 **本地**，默认选中、不需要任何配置；下面是你配置过的 WSL / SSH 目标；
   - **右栏「目录」**：本地设备直接调 DSH 自己的**系统文件夹对话框**（本地目录不需要再造一个浏览器）；远程设备显示该设备上的目录树，逐层进入；
   - 确认后把路径交给 DSH 原生 `createWorkspace({ path })` 完成登记。

   面板里每个远程目标卡片上的「浏览…」也还在，可以直接「在此创建工作区」。

## 目录流程（新建工作区时）

`directoryFlow` 是 DSH 的一个 `single` 槽，插件以 `priority: -100` 占据它（见下方「客户端接入点」）。对话框刻意分成"选设备"和"选目录"两栏：设备是"哪台机器"，目录是"机器上的哪个文件夹"，混在一个列表里会让本地和远程互相干扰。

| 设备 | 第二栏行为 |
|---|---|
| 本地（自动，无需配置） | 调 `uiWorkspace.pickDirectory()` / 桌面端 `__DSH_DIRECTORY_PICKER__.pick()`，即 DSH 自带的系统对话框；结果回填到路径框，可手工修正 |
| WSL | 直接列 `\\wsl.localhost\<发行版>\...` 的目录树（无需挂载） |
| SSH | 先确保 sshfs 已挂载，再列挂载树；未挂载时按需挂载 |

### SSH 前置条件

挂载在 WSL 里发生，所以目标发行版需要：

```bat
wsl -d Ubuntu -u root -- apt-get update
wsl -d Ubuntu -u root -- apt-get install -y sshfs fuse3
```

插件在挂载前会预检 `sshfs`、`/dev/fuse`，缺什么就直接告诉你该跑哪条命令，而不是抛一句 `command not found`。`/etc/fuse.conf` 里的 `user_allow_other` 会被幂等补上（`allow_other` 是让发行版默认用户也能读挂载点所必需的）。

## 密码存放

优先级：

1. 宿主挂载了 DSH 的凭据服务（`@deepseek-ai/dsh-credentials-local`，即 `~/.dsh/.credentials.yaml`，权限 0600）时，密码写在那里，目标记录里只有 `secret: "credentials"`；
2. 没有该服务时，退回插件自己的 `~/.dsh/dsh-remote.json`，文件以 **0600** 写入，面板底部会明确提示这一事实。

密码不会出现在面板、`/dsh-remote/state` 响应或日志里（只回 `hasPassword`）。私钥不会留在 `/mnt/c`：挂载前会复制到发行版内 `/root/.ssh/dsh-remote-<目标 id>`（0600），卸载/删除目标时删除。

## 宿主路由（同源，仅回环）

所有路由都走同一个外壳：非回环 403、方法不符 405、handler 抛错 → HTTP 200 `{ error }`（面板直接显示这句话）。

| 路由 | 方法 | 作用 |
|---|---|---|
| `/dsh-remote/state` | GET | 目标列表（脱敏）+ 发行版列表 + 存储路径 + 挂载能力 + 密码存放方式 |
| `/dsh-remote/targets` | POST | 新增/更新一个目标 |
| `/dsh-remote/targets/delete` | POST | 删除（先卸载 sshfs、清凭据） |
| `/dsh-remote/mount` | POST | 挂载 SSH 目标（幂等） |
| `/dsh-remote/unmount` | POST | 卸载 |
| `/dsh-remote/browse` | GET | 列一层目录（`?target=<id>&path=<绝对路径>`） |
| `/dsh-remote/workspace` | POST | 在目标的某个子目录上创建工作区 |
| `/dsh-remote/info` | GET | 版本/平台/存储路径/目标数 |

## 代理工具

| 工具 | 作用 |
|---|---|
| `remote_list` | 列目标、类型、暴露路径、SSH 是否已挂载 |
| `remote_open_workspace` | 挂载（如需要）并登记工作区；参数 `targetId` / `subpath` / `title` |
| `remote_exec` | 在目标里跑一条 bash（WSL 目标直接进发行版；SSH 目标进挂载树）；本地目标拒绝 |

## 客户端接入点（与 DSH 0.2.1-rc.3 实测对齐）

- 客户端 `inject = ['slots', 'uiWorkspace']`：`slots` 负责三个座位，`uiWorkspace` 提供本地设备要用的系统目录选择器（DSH 自带的 native picker 声明的是同一对依赖）；
- `sidebar.panellist`（`list` 槽）：`{ id: 'remote-workspace', order: 55, label: () => '远程配置' }`，图标组件收到 `{ size, active }`；
- `main`（`keyed` 槽）：`{ key: 'remote-workspace' }`，即点击侧栏后右侧主区渲染的面板；
- `sidebar.workspaces.directoryFlow` 与 `conversation.hero.workspace.directoryFlow`（都是 **`single`** 槽）：注册 `priority: -100`，并通过槽级 `inject` 注入 `{ pick }`（本地设备的系统对话框）。

> **为什么是 -100**：`SlotCore` 对 `single` 槽的规则是「按 priority 升序排序，取第一条存活项渲染」，且**同一 priority 再注册会直接抛错**（错误原文 `… register at a different priority to shadow it (lowest renders)`）。DSH 自带的系统目录选择器在默认值 `0`，所以正数永远抢不到位置、`0` 会抛错。这条规则用回归测试钉住了（见 `tools/smoke-remote-workspace.mjs` 的 `single 槽语义` 一节）。

流程占位者收到的 owner props 是 `{ open, busy, onPicked, onCancel, onError }`；`onPicked(path)` 之后由 DSH 自己的 `createWorkspace({ path })` 完成登记（不经过本插件的路由），所以「选目录」这一步与原生行为完全一致。

## 已知限制

1. `cmd.exe` 不能以 UNC 为 cwd（见实测表）；DSH 在本机走 pwsh，因此不受影响，但手写 `.bat` 类脚本不要指望在这个 cwd 里工作。
2. SSH 的挂载点绑定在 `/mnt/remote/remote-workspace/<目标 id>`：删除目标会卸载并清空该目录；改名不会改变挂载点。
3. `StrictHostKeyChecking=no` + `UserKnownHostsFile=/dev/null`：面向「自己配置的内网开发机」，没有做主机指纹校验。要更严的话需要在 WSL 里维护 known_hosts。
4. 面板文案目前是中文硬编码，没有接 `ctx.locale`。
5. 远端目录很大时，浏览器每层最多列 400 个子目录（`find … | head -n 400`）。

## 文件

```
index.js            宿主半体：路由、三个工具、工作区创建
lib/mount.js        WSL/sshfs：预检、密钥暂存、挂载/卸载、目录枚举
lib/store.js        目标存储（原子写、0600、校验）
lib/secret.js       密码托管（DSH 凭据服务优先，文件回落）
lib/client.js       浏览器半体：侧边栏面板 + 目录流程占位者
cordis.patch.yml    bundle 补丁：把本插件插进 profile
catalog/dsh-plugin.json
```

## 验证

```bash
node --check index.js && node --check lib/*.js
node ../../tools/smoke-remote-workspace.mjs
```

真机验证（需要启动 DSH）：侧边栏有且仅有一个「远程配置」；加一个 WSL 目标后在「新建工作区」里应看到**远程目录浏览器**而不是系统对话框；选中的目录打开后，会话里 `pwd` 应为 `\\wsl.localhost\...`，`git rev-parse` 能识别仓库。
