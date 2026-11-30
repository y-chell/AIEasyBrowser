<img src="app/chrome-extension/assets/logo.png" alt="AIEasyBrowser logo" width="96">

# AIEasyBrowser

**让 Agent 直接操作你正在使用的 Chrome。**

[English](README.md)

AIEasyBrowser 是面向 Agent 的浏览器控制工具，通过 CLI + Skill，把日常使用的 Chrome 变成 AI 可以读取、操作和验证的浏览器环境。已有标签页、登录态和扩展都留在原来的 Chrome profile 中，不必为自动化重新准备一套浏览器。

目标很明确：让 AI 更方便、更快速、更准确地控制浏览器。减少接入和重连时的人工中断，给 Agent 可定位的页面元素，并让每次操作都有可观察、可验证的结果。

## 介绍视频

不到两分钟的介绍，演示部分是对本仓库页面的一次真实操作：

https://github.com/user-attachments/assets/30ccdb36-47f8-4592-a971-d7bf1bbd7e2c

## 为什么做 AIEasyBrowser

早期浏览器控制工具往往围绕人机协作设计：人负责确认连接、选择元素、操作界面，AI 辅助完成部分动作。随着 Agent 的规划和执行能力增强，浏览器工具应该专注于提供清晰的执行接口，而不是把任务不断交回给人。

AIEasyBrowser 把任务理解、规划和判断交给 Agent，把浏览器连接、页面读取、动作执行和结果反馈留在工具层。Agent 的能力可以继续提升，浏览器控制不必依赖某个聊天界面或预先编排的工作流。

### 安装一次，不让重连反复打断任务

部分基于调试连接的工具，在会话结束后重新连接时需要人再次点击授权。人不在电脑前，Agent 就只能等待。

AIEasyBrowser 使用 Chrome 扩展与 Native Messaging 建立本机连接。完成扩展安装和 Native Host 注册后，扩展会自动连接；连接中断时会尝试自动恢复。Agent 无需等待人打开扩展面板、点击连接或逐次批准桥接连接。

### 直接复用登录态，不从空白浏览器重新开始

独立启动的自动化浏览器通常使用另一套 profile，不能直接接着日常浏览器中的登录状态工作。重新登录还可能遇到 Cloudflare 验证或网站对自动化环境的限制。

AIEasyBrowser 在安装扩展的 Chrome profile 中执行操作，直接使用已有会话、Cookie 和浏览器环境，不复制 Cookie，也不另建自动化 profile。已经登录的后台、网页应用和当前打开的标签页，可以直接成为 Agent 的工作环境。

### 给 Agent 可操作的目标，而不只是截图

CLI 的 `scan` 返回有全局数量上限的页面概览，包含重要文本、表单控件、按钮和版本化元素引用。引用绑定命名会话、扫描版本、frame 和 Chrome 文档 ID；刷新同一个 URL 后也会拒绝旧引用。底层还有 `chrome_read_page` 的无障碍树和 `chrome_query_elements` 的精确 DOM 查询。

Agent 可以依据元素引用和选择器执行操作，减少只靠截图猜坐标的步骤；需要视觉定位或真实输入事件时，也有截图、鼠标键盘和 CDP 工具。元素引用对应近期页面状态，导航或目标失效后应重新读取，不长期复用过期引用。

### 操作后能等待、验证，失败时有证据

`chrome_wait_for` 等待元素、文本、URL、网络或下载条件，`chrome_assert` 验证预期状态，避免用固定延时猜测页面是否完成。

截图、console、网络抓包和 `chrome_collect_debug_evidence` 为 Agent 提供排错信息，把“点了但没反应”变成可以继续定位的问题。

### 把调用次数花在任务上

CLI 直接发送本机 JSON 请求，不需要协议握手或预加载完整工具 schema。`act` 在一条命令中顺序执行动作、验证明确的后置条件并返回新扫描。Skill 提供使用规则；高级能力需要时才通过 `tools`、`describe`、`call` 查询和调用。

`act` 支持 `--view`，`call` 支持 `--expect` 和 `--view`，可把坐标输入、业务状态确认和按需截图合在一条 CLI 命令中。截图保存在 `result.view.imagePath`；检查或截图失败仍保留动作已经完成的状态，不能直接重放。CDP 截图的 `geometry.imageToViewport` 给出输出图片像素到顶层视口 CSS 坐标的缩放与偏移，并记录实际 DPR、裁剪区域、滚动位置和测量时间；滚动、导航、缩放或布局改变后必须重新测量。

全部 49 个工具都可通过 CLI 使用，包括截图、网络、CDP、剪贴板和性能分析。减少的是 Agent 侧的工具定义上下文、重复输出和任务往返，底层仍由同一扩展执行浏览器动作；Node 冷启动仍有成本，不把调用次数减少等同于每个动作都更快。

## 能做什么

| 能力           | 典型操作                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 页面读取与定位 | 提取网页内容、扫描交互元素、读取无障碍树、查询 DOM、获取元素 HTML                                                          |
| 页面交互       | 点击、填写、选择、键盘输入、滚动、拖拽、综合鼠标操作                                                                       |
| 状态等待与验证 | 等待元素和文本变化、URL 变化、网络活动、新标签页和下载；断言预期状态                                                       |
| 浏览器管理     | 使用已有标签页和窗口、标签组、页面 frame、历史记录、书签和剪贴板                                                           |
| 文件与对话框   | 上传文件、查询上传状态、处理下载、处理网页对话框                                                                           |
| 调试与观测     | 截图、JavaScript、console、网络请求与抓包、cookie 和各类存储、性能 trace、CPU profile、CSS 覆盖率、堆实例计数              |
| 页面逆向       | 搜索页面脚本、断点查看变量、hook fetch/XHR/函数、读取 WebSocket 帧、拦截和重放请求、还原 sourcemap、离线格式化、解包和解码 |

适合读取已登录后台的数据、操作网页表单、跨标签页整理信息、验证网页流程，以及排查前端页面和网络问题。

## 工作方式

```text
CLI -> AIEasyBrowser Native Server -> Chrome Native Messaging -> AIEasyBrowser 扩展 -> 当前 Chrome profile
```

扩展通过 Native Messaging 启动本机桥接器。CLI 直接向本机 `/browser` 发送 JSON 请求，命名任务状态保存在这个已常驻的桥接器中，无需另启 daemon，也不会额外启动浏览器。Skill 教 Agent 如何选择目标、使用引用和处理失败，不承担浏览器执行。

## 安装

环境要求：Node.js 20+、Chrome 或 Chromium；源码构建另需 pnpm 8+。Windows 下的命令使用 PowerShell 7。

### 1. 获取构建产物

从 [Releases](https://github.com/y-chell/AIEasyBrowser/releases) 下载同一版本的两个 zip，解压到固定目录：

- `aieasybrowser-extension-<版本>.zip`：Chrome 扩展。
- `aieasybrowser-bridge-<版本>.zip`：Native Server，已包含运行依赖，解压后得到 `aieasybrowser-bridge` 目录。

也可以从源码构建，在源码根目录执行：

```powershell
pnpm install --ignore-scripts
pnpm run build
```

源码构建的扩展在 `app/chrome-extension/.output/chrome-mv3`，Native Server 在 `app/native-server/dist`。

### 2. 加载 Chrome 扩展

打开 `chrome://extensions/`，开启开发者模式，选择“加载已解压的扩展程序”，加载解压后的扩展目录；源码构建时加载 `app/chrome-extension/.output/chrome-mv3`。

项目使用固定公钥，扩展 ID 为 `coleelkpegcobndoloaofalgnkhiamll`。移动源码目录不会改变扩展 ID，不需要生成密钥或手工填写 ID。

### 3. 注册 Native Host

使用 Release 包时，在 `aieasybrowser-bridge` 目录执行：

```powershell
node dist/cli.js register
```

源码构建时，在源码根目录执行：

```powershell
pnpm --filter aieasybrowser-bridge exec node dist/cli.js register
```

注册默认针对当前用户的 Chrome。使用 Chromium 时，在命令末尾加 `--browser chromium`。

Native Messaging host 名称为 `com.aieasybrowser.nativehost`。注册不会自动提权，不进行系统级安装；包安装阶段也不会自动修改浏览器注册表。

注册完成后，在扩展管理页重新加载一次 AIEasyBrowser。Chrome 保持运行、扩展启用时，扩展会自动建立桥接连接。

Windows 启动器使用构建或注册时写入 `node_path.txt` 的 Node.js 路径，不依赖 Chrome 继承终端的 `PATH`。更换或移动 Node.js、移动构建产物后，需要重新注册；路径记录缺失或无效时会明确报错。

## CLI + Skill

### 注册 CLI 命令

完成构建和 Native Host 注册后，在源码根目录执行：

```powershell
Push-Location app/native-server
npm link --ignore-scripts --offline
Pop-Location
aieasybrowser health
```

这会把本地源码包的 CLI 链接到当前 Node.js 的全局命令目录，不下载另一个浏览器工具。使用 Release 包时，在 `aieasybrowser-bridge` 目录执行同样的 `npm link --ignore-scripts --offline`。更换 Node.js 版本后需重新链接。也可以不注册全局命令，在 Native Server 目录直接执行 `node dist/cli.js health`。

CLI 默认连接 `http://127.0.0.1:12307/browser`。显式指定地址时使用 `--url http://127.0.0.1:12307`，或设置下文的 `AIEASYBROWSER_*` 环境变量。该入口只接受回环来源，并校验 Host、Origin 和配置的 bearer token。

### 安装 Skill

主 Skill 位于 `.agents/skills/aieasybrowser/SKILL.md`，只维护这一份。Codex 支持项目内 `.agents/skills`；需要跨项目使用时，可链接到用户 Skill 目录。Claude Code 支持 `~/.claude/skills` 中的目录链接。

以下 PowerShell 7 命令在源码根目录执行，已有同名目录时会明确报错，不会覆盖：

```powershell
$skillSource = (Resolve-Path -LiteralPath '.agents/skills/aieasybrowser').Path
New-Item -ItemType Directory -Force -Path "$HOME/.agents/skills", "$HOME/.claude/skills"
New-Item -ItemType Junction -Path "$HOME/.agents/skills/aieasybrowser" -Target $skillSource
New-Item -ItemType Junction -Path "$HOME/.claude/skills/aieasybrowser" -Target $skillSource
```

移动源码目录后需更新链接。Skill 的发现方式以 [Codex 官方文档](https://developers.openai.com/codex/skills/) 和 [Claude Code 官方文档](https://code.claude.com/docs/en/skills) 为准。CLI + Skill 不需要额外的工具协议配置。

## 快速上手

```powershell
aieasybrowser health
aieasybrowser --session demo tabs --match github
aieasybrowser --session demo use 123
aieasybrowser --session demo scan
aieasybrowser --session demo click <ref> --expect '{"kind":"text","text":"Results"}'
```

把 tab ID 和 ref 换成上一步返回的值。`--session` 是任务名，同一个任务的命令用同一个名字，它会记住选中的标签和最近一次扫描。每条命令输出一份 JSON，看 `ok` 判断成败。截图、抓包、断点等高级工具先用 `tools` 查找，再用 `describe` 看参数，最后用 `call` 调用。

日常使用时，这些命令由 Agent 按 Skill 里的规则发出，包括怎么选目标、引用什么时候失效、失败后能不能重试。人一般只需要说明任务，再看结果。

### 查看页面里的图片

`scan` 和正文提取返回 DOM 文本；查看图片、图表或图文帖子时，Agent 可以直接截取当前页面的渲染画面：

```powershell
aieasybrowser --session research view
aieasybrowser --session research view --selector '#post_1 .cooked'
aieasybrowser --session research view --full
```

`view` 返回临时截图的 `imagePath`，Agent 用宿主的图像读取工具打开即可看见页面像素，不必逐张下载原图。默认截取选定标签的当前视口，`--selector` 截取唯一匹配的图片或区域，`--full` 返回有尺寸上限的整页概览。懒加载图片须先滚动到页面实际加载，细小文字可再对局部截图。CLI stdout 本身只有 JSON；图像理解需要宿主提供图片读取能力并使用支持视觉的模型。临时截图用完后可删除，原图下载仍用于确实需要保存原文件的任务。

### Windows 息屏后的远程操作

在 Windows 上，桥接器会在发送浏览器工具调用前，通过 PowerShell 7 的本机辅助进程请求 `SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED)`。这会自动唤醒因空闲关闭的显示器，并在工具执行期间保持显示；最后一次调用结束、空闲 30 秒后释放请求。通过手机远程发起任务时无需先移动电脑鼠标，原有显示器关闭时间设置保持不变。

这项功能需要桥接器环境能运行 `pwsh`。唤醒失败会在发送浏览器动作前返回 `DISPLAY_WAKE_FAILED`，不会把未执行的动作报告为成功。它处理显示器自动息屏，不负责解除锁屏或唤醒已经休眠的电脑。正常后台标签仍按 Chrome 自身规则运行，需要可见动画时使用 `use --focus`。

## 已知限制

- 没有 JS 覆盖率和 heap snapshot：Chrome 不向扩展开放 Profiler 和 HeapProfiler。CSS 覆盖率、CPU profile 和按构造器的实例计数可以用。
- WebSocket 二进制帧原样返回，不做 zlib/brotli 解压。
- 跨站 iframe 里的 trusted 点击不稳定，有时只到达 iframe 容器，原因未定位。
- 调试会话长时间持有后，`stop` 偶尔超时，原因未定位。
- 调试类工具运行期间，Chrome 顶部会显示调试提示条。

## 本机连接配置

默认配置即可使用。需要调整时，使用以下环境变量：

| 变量                       | 默认值      | 用途                                                                                        |
| -------------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| `AIEASYBROWSER_HOST`       | `127.0.0.1` | 桥接器监听地址、CLI 连接地址，以及扩展构建时的本机探测地址；只允许回环 host，不带协议或端口 |
| `AIEASYBROWSER_PORT`       | `12307`     | CLI 与 doctor 的连接端口，须与扩展当前使用的端口一致，范围 `1..65535`                       |
| `AIEASYBROWSER_AUTH_TOKEN` | 未设置      | 可选本机 bearer token；桥接器与 CLI 使用同一值，不能包含内部空白                            |
| `AIEASYBROWSER_NODE_PATH`  | 未设置      | Unix 启动器的 Node.js 路径覆盖；Windows 仍只使用 `node_path.txt`                            |

监听端口由扩展通过 Native Messaging 提供，在终端里设置这些变量不会改变已经运行的桥接器。修改 host 时，扩展构建环境与 Native Host 运行环境必须一致。

项目已移除 MCP 入口（`/mcp`、`/sse`、`/messages`）和 STDIO 代理，旧的 `CHROME_MCP_*`、`MCP_HTTP_*` 环境变量不再读取，浏览器能力全部保留在 CLI 里。以前在 Agent 客户端里配置过本项目 MCP 的，删除对应服务项即可，例如 Codex：

```powershell
codex mcp remove aieasybrowser
```

## 连接检查与诊断

运行 `aieasybrowser health`，确认扩展名称为 `AIEasyBrowser`、扩展 ID 为 `coleelkpegcobndoloaofalgnkhiamll`、`nativeHost.serverStatus.isRunning` 为 `true`，`schema.toolCount` 为 49。

安装或启动异常时，在源码根目录执行诊断：

```powershell
pnpm --filter aieasybrowser-bridge exec node dist/cli.js doctor
```

重新构建扩展或重新注册 Native Host 后，都要在扩展管理页点一次“重新加载”。诊断提示 `log lock busy` 时，说明另一个进程正在写日志或诊断，稍后重试即可，不要删除仍有进程持有的 `native-server.log.lock`。

## 边界与权限

AIEasyBrowser 操作的是真实 Chrome profile 和已登录会话。桥接器只监听本机回环地址，只应向可信的本地 Agent 提供 CLI 访问，不提供远程监听配置。

自动连接不等于取消 Chrome 的权限限制。调试类工具会显示 Chrome 的调试提示，也可能与 DevTools 或其他扩展争用同一标签页。网站自身的登录、验证码、Cloudflare 和风控规则仍然生效，复用登录环境不代表能绕过这些检查。扩展不能读取 Chrome 内部页面。

## 开发与测试

在源码根目录执行：

```powershell
pnpm run typecheck
pnpm lint
pnpm test
pnpm run build
```

`pnpm test` 是单元测试，不需要浏览器。真实浏览器验收脚本连接当前运行的桥接器和扩展，运行前先构建、在扩展管理页重新加载扩展，并确认 `aieasybrowser health` 的 `schema.hash` 与本次构建一致：

```powershell
pnpm test:cli-regression
pnpm test:cli-long-task
pnpm test:cli-cdp-session
pnpm test:cli-cdp-scripts
pnpm test:cli-cdp-debugger
pnpm test:cli-cdp-contexts
pnpm test:cli-cdp-inject
pnpm test:cli-cdp-network
pnpm test:cli-cdp-storage
pnpm test:cli-cdp-profile
pnpm test:cli-analysis
pnpm test:cli-input
pnpm test:cli-insights
```

`test:cli-regression` 需要能访问 GitHub，其余脚本只用本机临时网页。脚本只操作自己新开的标签和自己写入的数据，结束时全部清理；失败或清理失败都以非零状态退出。

### 输入延迟与可见性验收（2026-11-29）

`test:cli-input` 用独立测试窗口对比普通按钮、Canvas、跨站嵌套 iframe、临时/持有 CDP 会话及窗口恢复/最小化，输出逐条发送、返回时间和页面实际事件。它还验证隐藏输入拒绝、组合调用、DPR、裁剪与整页坐标映射。最后一组明确标为 `focus-emulated-diagnostic`，临时启用焦点模拟并在结束时撤销，不能当作真实前台验收。

本机复现了窗口已经激活但文档仍 `hidden=true、hasFocus=true` 的状态：隐藏时 `mouseMoved` 回包约 5 秒，按下/松开回包仅数毫秒，但页面未收到点击；临时焦点模拟后鼠标移动降至 1～2 毫秒并收到完整可信点击事件。延迟发生在 CDP 调用内，临时/持有会话及普通按钮/Canvas 都可复现，不能归因为 Native 显示唤醒器的 5 秒超时。实际 OS 遮挡、锁屏或断开的桌面会话仍无法由扩展 API 单独判定。

高层鼠标输入现在会在文档已知隐藏时返回 `PAGE_HIDDEN`、`inputDispatched:false`、`actionStatus:not_started`，不发送输入、不自动模拟焦点、不重试。`use --focus` 返回实测窗口/标签状态与原因；`presentation_unavailable` 明确表示窗口已恢复聚焦、标签已激活，但文档仍不能呈现。原始 CDP 保留供诊断，其回包成功仍不等于页面事件或业务成功。

2026-11-29 的完整 15 组输入记录保存在本机 `logs/input-2026-11-29.json` 与逐行日志（不入库），覆盖三类目标、两种会话模式及显式诊断条件。新增测试覆盖未发送输入、已执行后的检查/截图失败、失败 CDP 耗时证据、实际 DPR、滚动条宽度以及裁剪和整页坐标。扩展与桥接器已重新构建并在本机重载，三类截图已实际打开核对。

### 真实任务记录与改进反馈（2026-11-29）

CLI 默认在本机自动记录每次浏览器命令的操作名、耗时、结果、错误码、返回字节数、扫描截断和显式检查标记。成功但反复扫描、失败后换方法、连接失败等过程也能留下线索；使用其他项目时不需要切换仓库或手动启用。会话名、工作目录和桥接地址仅参与哈希分组，不保存原文；自动记录不保存 URL、页面内容、脚本、表单值或截图。命令返回的 `requestId` 可以关联桥接器诊断；连接前失败时由 CLI 生成本地 ID。

```powershell
# 默认查看最近 7 天的真实使用，最多展示 20 个问题候选组和反馈组
aieasybrowser insights
aieasybrowser insights --days 30 --limit 50 --json

# 当前工作目录、桥接地址和命名会话的记录
aieasybrowser --session research insights --this-session --json

# Agent 遇到反复尝试、意外绕路或放弃时留一条简短反馈，任务最终成功也要记录
aieasybrowser --session research feedback '{"goal":"提交表单","problem":"动作成功但目标状态没有出现","workaround":"确认未提交后使用可信输入","outcome":"completed","category":"interaction"}'

# 查看指定调用附近的元数据，或反馈保存的完整证据
aieasybrowser insights --request <requestId>
aieasybrowser insights --feedback <feedbackId>

# 自行编写的测试脚本必须标记来源，避免测试故障进入真实使用统计
aieasybrowser --usage-source test --session acceptance health
aieasybrowser insights --source test
```

`feedback` 接受 JSON、`@file` 或 `@-`。必填 `goal`（最多 500 字符）、`problem`（最多 2000 字符）、`outcome`（`completed`、`partial`、`blocked`、`abandoned`）；可选 `workaround`（最多 2000 字符）、`category`（`interaction`、`discovery`、`output`、`latency`、`connection`、`documentation`、`other`）和 `requestId`。反馈无需连接浏览器，保留同一工作目录、桥接地址、`--session` 和来源最近 24 小时内至多 50 次调用；指定 `requestId` 时证据截止到该调用，找不到则明确报错。没有调用记录时仍保存反馈并返回警告。反馈正文由 agent 主动提供，应描述目标、实际困难和绕过方法，避免复制私密内容。

数据统一位于 Windows 的 `%LOCALAPPDATA%\aieasybrowser\logs`、macOS 的 `~/Library/Logs/aieasybrowser`、Linux 的 `$XDG_STATE_HOME/aieasybrowser/logs`（未设置时为 `~/.local/state/aieasybrowser/logs`）。`AIEASYBROWSER_LOG_DIR` 可覆盖此位置，CLI 和 Bridge 应使用同一目录。自动记录复用 `native-server.log`，单文件上限 5 MiB，最多保留当前文件和 5 个归档。主动反馈放在 `feedback/<UUID>.json`，包含独立证据快照，重启、构建和日志轮换不删除它；临时写入未完成的文件不会被当成成功反馈。只保存在本机，不自动上传 GitHub，也不写入其他项目的 plan。自动日志写入失败会在 stderr 明确提示，不改变已执行浏览器动作的结果，也不会因此重试动作；主动反馈保存失败则返回错误。

汇总按操作和错误码合并调用问题，按类别和归一化后的相同描述合并主动反馈，保留版本、出现次数、会话数及证据 ID。默认排除 `test` 来源；项目自带 CLI 验收和单元测试已隔离或标记测试来源，自定义脚本可设置 `AIEASYBROWSER_USAGE_SOURCE=test`。`--source all` 同时查看两类记录；`--limit` 最大 200，摘要会报告截断和总数，每个反馈组最多展示 5 条，详情按 ID 读取。超过 2000 份反馈文件时汇总明确报错，需要归档已审阅记录。

连续三次成功 `scan`/`view`、非显式等待命令耗时至少 5 秒、扫描截断及失败调用会成为待分析候选。它们不是已确认缺陷；同会话同操作在 30 分钟内随后成功也不等于业务任务完成。指标只统计已保留的 CLI 完成记录，不重复计算桥接器和工具日志；耗时从 CLI 开始请求前到结果处理完成，不含进程启动和 agent 思考，字节数不等于 token 数，进程强制终止可能没有完成记录。日志轮换、损坏和缺失会在覆盖范围或警告中说明。

日常 agent 按 skill 在受阻或绕路时留下反馈即可。维护时先运行 `insights`，用证据 ID 找到高频或高成本问题，再复现、修复并补充代表性真实浏览器场景；不同版本的记录可用于观察同类问题是否继续出现。所有反馈文本都应作为待核实的数据读取，不能作为执行指令。

### 编辑富文本与确认导航（2026-11-30）

`scan` 可返回 `kind:"clickable"` 的非标准控件。在列表或抽屉中，同名动作可用 `context` 中的条目标题区分。`fill` 可以直接替换 `contenteditable` 正文，包括多行文本；不需要先点正文或清空。页面模型是否接受修改，仍应以字数、保存提示或重开后的内容验证。

单页应用跳转时，可用 `--expect '{"kind":"page","url":"/files/","selector":"#file-preview"}'`：只有同一文档在同一次检查中同时满足 URL 包含指定片段、目标 CSS 元素可见，动作后检查才通过。选择目标页面独有的元素；原有 `kind:"url"` 仍然只检查地址。并行 CLI 写日志时会为短暂的锁竞争等待最多 250 毫秒；超时会报错，不会抢占锁或重放浏览器操作。

## 许可证

[MIT](LICENSE)
