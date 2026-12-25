<img src="app/chrome-extension/assets/logo.png" alt="AIEasyBrowser logo" width="96">

# AIEasyBrowser

**让 Agent 直接操作你正在使用的 Chrome。**

[English](README.md)

AIEasyBrowser 是面向 Agent 的浏览器控制工具，通过 CLI + Skill，把日常使用的 Chrome 变成 AI 可以读取、操作和验证的浏览器环境。已有标签页、登录态和扩展都留在原来的 Chrome profile 中，不必为自动化重新准备一套浏览器。

目标很明确：让 AI 更方便、更快速、更准确地控制浏览器。减少接入和重连时的人工中断，给 Agent 可定位的页面元素，并让每次操作都有可观察、可验证的结果。

## 介绍视频

不到两分钟的介绍，演示部分是对本仓库页面的一次真实操作：

https://github.com/user-attachments/assets/b0566680-3a62-4835-8f91-447e0e340689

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

全部 50 个工具都可通过 CLI 使用，包括截图、网络、CDP、剪贴板和性能分析。减少的是 Agent 侧的工具定义上下文、重复输出和任务往返，底层仍由同一扩展执行浏览器动作；Node 冷启动仍有成本，不把调用次数减少等同于每个动作都更快。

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
aieasybrowser --session demo find "Search" --role button --exact
aieasybrowser --session demo click <ref> --expect-text "Results" --changes
```

把 tab ID 和 ref 换成上一步返回的值。`--session` 是任务名，同一个任务的命令用同一个名字，它会记住选中的标签和最近一次扫描。每条命令输出一份 JSON，看 `ok` 判断成败。截图、抓包、断点等高级工具先用 `tools` 查找，再用 `describe` 看参数，最后用 `call` 调用。

### 按目标查找和验证

知道控件名称时直接用 `find`，不必先获取整页或猜 CSS。需要同时填写多个不同字段时用一次 `scan`，把同一份结果里的 ref 交给 `act`。每一次 `find` 或 `scan` 都会替换之前的引用。

```powershell
aieasybrowser --session demo find "编辑" --role button --context "张三" --exact
aieasybrowser --session demo find --role combobox --limit 5
aieasybrowser --session demo open 'https://example.org/settings' --expect-text '设置' --find '版本'
aieasybrowser --session demo scan --selector 'main'
aieasybrowser --session demo act '[{"op":"fill","ref":"<field>","value":"示例"},{"op":"click","ref":"<save>"}]' --expect-text '保存成功' --changes
```

`find [名称]` 在元素数量限制之前筛选控件。名称匹配显示文字、标签或占位符，`--exact` 要求名称完整匹配；`--role` 精确匹配角色，`--context` 匹配附近字段标签、条目标题或首个行标题/单元格中的部分文字。各条件同时满足，忽略大小写、全半角及连续空白，不搜索输入值。至少提供名称、角色、上下文之一。默认搜索可读 frame，每次最多返回 8 个控件（`--limit 1..200`）和 3 条参考文本。可用 `--frame`、`--selector` 限定范围。`open --find <名称>` 需配合就绪检查，沿用 `open` 的顶层扫描预算。

`match.status` 的 `none`、`unique`、`multiple`、`incomplete` 分别表示当前范围内未匹配、唯一匹配、多项匹配、证据不足。`matchedAtLeast` 是下界。只返回一项不代表唯一，文本预算耗尽也不代表控件查找不完整。查找不会点击，未匹配时 `ok:true` 仅表示查找执行成功。`find` 和 `open --find` 的筛选、frame、容器和数量限制只用于本次查找。随后的动作和等待默认重扫整页，因此点击链接后就能直接拿到新表单的控件。

`--limit` 按控件计数（1..200），`--text` 按文本块计数（0..80），`0` 表示不返回文本。`scan` 和 `open --expect` 默认返回最多 40 个控件、10 个文本块，`find` 默认 8 个控件、3 个文本块。`act`、`click`、`fill`、`select`、`press` 和 `wait` 均支持这两个参数，只覆盖本次重扫。未指定时沿用普通扫描设置，查找后恢复为 40 和 10。`--no-scan` 跳过重扫。数值越界时返回 `INVALID_ARGUMENT` 和 `actionStatus:"not_started"`，`error.details` 中的 `parameter`、`received`、`unit`、`range` 和 `hint` 给出参数名、传入值、单位、范围和修改示例。

`--expect-text` 等价于 `--expect '{"kind":"text","text":"..."}'`，二选一。避免使用操作前已经存在的文字；涉及特定行或账号时，用只读条件验证对应元素。动作默认返回完整扫描及变化。`--changes` 仍重扫，但只返回 `observation`（快照、范围、截断和错误等）、`changes` 和已请求的验证或截图，不重复输出整个页面和下拉选项数组。新增或更新样本的 ref 可直接使用。只需验证时用 `--no-scan`，它不产生新 ref，不能与 `--changes` 同用。遇到过期引用或已执行动作后的验证失败时，查看 `error.details.recovery` 的目标及下一步；`doNotReplay:true` 时只观察，不重放。

`scan` 还会保留主要内容、表单和对话框中视口内的短段落，不把它们推断为操作成功。`tables` 提供至多 5 个可见原生表格的候选选择器、frame 和可用的标题或表头；`tablesTruncated` 提示还有未展示的候选或未完成遍历。用 `table` 读取目标，仍需检查表格类型和数据覆盖范围。升级后，`health` 的 `cliVersion`、`bridge.version`、`extension.version` 应一致；出现 `versionWarning` 时加载对应构建并重新加载扩展（会清空任务会话）。

### 打开和观察页面

已知目标页面的就绪条件时，可以将打开、等待和扫描合并成一条命令：

```powershell
aieasybrowser --session research open 'https://github.com/y-chell/AIEasyBrowser' --background --expect '{"kind":"page","url":"/y-chell/AIEasyBrowser","selector":"article"}' --selector 'article'
```

`open --expect` 先观察顶层导航提交，再检查条件，最后在 `result.page` 返回带 ref 的扫描；顶层 `url`、`title` 与此次扫描一致，成功消息确认指定条件已通过，不再返回导航初期的 `pendingUrl`、`tabStatus`。`--selector` 限定顶层扫描区域，`--limit <n>`（1..200）设置元素预算，`--text <n>`（0..80）设置文本预算。`--no-scan` 只等待且不提供当前 `url`、`title`，此时扫描预算不起作用；它不能与 `--selector` 同用。普通 `open` 仍只请求导航。复用已打开的 URL 时不重新导航，但仍检查条件。`navigationStatus:"committed"` 和 `commit` 表示已观察到浏览器提交，`commit.url` 是提交时的地址，不代表等待后的当前地址或站点数据加载完成；后者由显式条件确认，同 URL 重载也不会把旧文档提前当成成功。整个流程共享 `--timeout`。导航请求发出后，等待或扫描失败仍保留 `actionStatus:"completed"`、选中的标签及 `error.details.navigation`。`open`、`act`、`call` 的验证通过后，若扫描或截图失败，失败响应顶层仍保留 `expectation`；观察该标签，不要因后续失败重新执行动作。

已知目标区域时，用 `scan --selector 'main'` 限定扫描范围。选择器必须在指定 frame 的文档中唯一匹配（默认顶层，子 frame 用 `--frame <id>`）；只遍历该容器及后代，包括开放和闭合的 Shadow DOM，不进入 iframe 的子文档。返回的 `scope` 标明范围，`truncated:false` 只表示这个范围内没有被预算截断。选择器无效、不存在或匹配多个容器分别返回 `SCAN_SCOPE_INVALID`、`SCAN_SCOPE_NOT_FOUND`、`SCAN_SCOPE_AMBIGUOUS`。动作和等待后的自动扫描沿用该范围；直接执行不带选择器的 `scan`、`use` 或 `open` 清除范围。优先使用稳定容器，避免依赖选中状态的 class。容器外的 portal 菜单不在局部扫描内，需要整页扫描。若动作已经完成但容器随后消失或不再匹配，扫描失败仍保留 `actionStatus:"completed"`，不要重放动作。

页面创建的闭合 Shadow DOM 已接入扫描、CSS 查询、等待、ref 点击和填写，通过 Chrome 扩展 DOM API 访问，页面的 shadow 模式保持不变；不遍历浏览器原生控件的内部实现。`click <ref> --trusted` 支持多层同站或跨站 iframe，也支持位于闭合根内的 iframe 宿主。它先附加 debugger 再测量，滚动祖先容器，换算边框和二维 CSS 变换，并检查祖先遮挡；文档变化或宿主被替换时，在发送输入前拒绝执行。点击无需手动持有 CDP 会话。向 iframe 发送可信按键时，先可信点击其中的控件；若点击用了 `--no-scan`，重新扫描该 frame，再执行 `press <keys> --frame <id> --trusted`。frame 未取得键盘焦点会直接报错。跨站 frame 的 CDP `eval --frame` 仍需要当前任务持有会话；会话会逐层附加嵌套 iframe，设置失败记录在 `childStartErrors`。

`scan` 可将非标准控件标为 `kind:"clickable"`。列表里有多个同名按钮时，如果 `context` 返回了条目标题，就用它区分。自身透明但在视口内确实命中原生 checkbox/radio 的控件也支持扫描、ref 点击和填写；透明祖先、遮挡、禁用和隐藏镜像输入仍被排除。编辑富文本时，`fill` 可以直接替换 `contenteditable` 中的多行正文，不必先点击或清空；用字数、保存提示或重新打开后的内容确认修改已生效。原生下拉框选择后按顺序触发 `input`、`change`。精简扫描不回显文本输入框和编辑器的正文。

原生下拉框的选项带 `selected` 状态，并提供 `selectedIndex` 和 `selectedOption`（第一个选中项的标签和值），即使选中项超出前 20 个选项也可观察；未选中时分别为 `-1` 和 `null`。变化摘要据此识别两个非空选项之间的切换；受保护字段不提供选中项信息。

原生下拉框在 `scan` 中直接提供 `optionCount`、最多 20 个 `options`（标签、值、禁用状态）和 `optionsTruncated`；受保护字段不提供选项列表。`select <ref> <选项标签或值>` 按精确值或规范化空白后的标签选择，拒绝重复匹配、禁用选项和多选控件。ARIA 下拉框在同一条命令中展开一次并等待选项出现（最多 2 秒）：有 `aria-controls` 或 `aria-owns` 时使用关联的 `role="listbox"`；没有关联 ID 的 combobox／haspopup 按钮必须从关闭状态开始，且只接受这次展开后新显示的唯一列表。已打开的无关联菜单用扫描后的选项 ref 点击；已有列表或多个新列表不会被猜选。带动画的菜单先用 `use --focus` 保持页面可见，后台标签可能停在透明过渡状态。扫描会将可见列表／菜单选项排在普通控件前；同名筛选按钮可通过附近单一字段标签生成的 `context` 区分。选择后仍需用 `--expect` 确认业务结果；展开后失败的动作可能已经改变页面，先观察再操作。

`act` 一次最多执行 100 个 `click`、`fill`、`select`、`press`，只在末尾检查和扫描，遇到失败立即停止并返回已完成数量。适合批量填写或点击目标稳定的一组控件；页面导航、重建控件或必须读取上一步结果时，分段执行。文件上传由 CDP 选择文件并由浏览器发出事件，不再额外重发 `input`/`change`。返回的 `inputState` 和 `fileCount` 是操作后控件的当前状态：站点接收文件后清空或移除控件并不证明上传失败，须检查站点上传结果。

动作成功并完成重扫后，还会返回 `changes`，复用上次扫描和新扫描比较，不增加浏览器调用或等待。摘要包含观察到的元素出现、消失、状态改变、文本变化和文档变化，每类给出数量及最多 5 个样本。当前元素使用新 ref，消失元素不附可操作 ref。`basis:"last_scan"` 表示变化可能包含上次扫描以来的页面后台更新，不能全部归因于这次动作。`observedOnly:true` 表示只比较扫描结果，`partial:true` 表示有截断、错误或扫描范围、数量限制发生变化。`scopeChanged:true` 时，对覆盖范围有变化的项目不报告新增或消失，仍会报告两次都观察到的控件状态变化。没有观察到变化不等于动作失败，有变化也不能替代 `--expect`。两次扫描之间闪现又消失的提示不会被捕获。`--no-scan` 不返回摘要。

当 `truncated:true` 时，`truncationReasons` 列出受影响的部分：`controls`（控件）、`text`（正文）、`tables`（表格候选）或 `other`（frame 列表、错误列表等辅助信息）。`scanHints` 最多列出 5 个遗漏控件或正文的 frame，分别给出 `truncated`、已返回数量和 `matchedAtLeast` 下界。`nextScan` 保留筛选条件和局部范围。缺控件才考虑增大 `--limit`，需要更多正文才调整 `--text`。仅正文截断不影响控件的 `unique` 判断。扩大预算无效时，用 `--selector` 或 `--frame` 缩小范围。数量仅描述本次扫描的 DOM，不代表分页数据总量。

CDP 批处理可以通过 `paramRefs` 引用前序结果。下面在一次调试会话中读取目标元素的盒模型：

```sh
aieasybrowser --session research call chrome_cdp_batch '{"commands":[{"method":"DOM.getDocument"},{"method":"DOM.querySelector","params":{"selector":"#target"},"paramRefs":{"nodeId":{"command":0,"path":["root","nodeId"]}}},{"method":"DOM.getBoxModel","paramRefs":{"nodeId":{"command":1,"path":["nodeId"]}}}]}'
```

`command` 是从 0 开始的前序命令下标，`path` 是自有属性键数组，数组索引也写成字符串，空数组选择整个结果。传递值保留原类型，取自展示脱敏和截断之前的原始结果；返回内容仍按原规则脱敏。同一个参数不能同时出现在 `params` 和 `paramRefs`。非法引用会在批处理开始前失败；路径不存在或前序命令失败时，依赖命令返回 `CDP_RESULT_REF_ERROR` 和 `inputDispatched:false`。`continueOnError` 决定是否继续后续命令，`executedCount` 只统计实际发送的命令。前序操作可能已经执行，重试前先看 `results`。普通 `$0.root.nodeId` 字符串保持字面值。

自定义下拉框在已知隐藏的页面中会于点击前返回 `PAGE_HIDDEN`、`inputDispatched:false`，避免暂停的动画留下半开的菜单。用 `use --focus` 后核对可见状态并重新扫描；如果菜单打开后页面才隐藏，返回 `inputDispatched:true`，动作状态仍不确定，应先观察。原生 `<select>` 和普通表单填写仍可在后台工作。

点击、填写和选择屏幕外控件时，工具使用即时滚动后再做位置与遮挡检查，避免网站的 CSS 平滑滚动让检查发生在旧位置。`--expect` 应限定实际结果区域；同页多张表格的行数不能合并作为某张表的分页结果。

单页应用跳转时，地址可能已经变了，目标内容却还没显示。用 `--expect '{"kind":"page","url":"/files/","selector":"#file-preview"}'` 同时检查两者：同一次检查中，URL 包含 `/files/` 且当前文档中的 `#file-preview` 可见才算通过。选择目标页独有的元素；如果只关心地址，用 `kind:"url"`。`page`、`element`、`text`、`javascript` 等待遇到可识别的导航或文档消息通道断开时，会在原超时期限内继续观察同一标签和 frame；旧文档的 ref 返回 `STALE_DOCUMENT`，不会绑定到新文档。JavaScript 条件会反复求值，必须只读；条件自身的语法或运行时异常立即返回。

日常使用时，这些命令由 Agent 按 Skill 里的规则发出，包括怎么选目标、引用什么时候失效、失败后能不能重试。人一般只需要说明任务，再看结果。

### 读取一张表格

已确认表格的 CSS 选择器后，直接读取列、行和来源，不必临时编写 DOM 提取脚本：

```powershell
aieasybrowser --session research table '#orders'
aieasybrowser --session research table '#orders' --frame 5 --rows 50 --bytes 32768
```

选择器必须在指定 frame 的文档中唯一匹配原生 HTML 表格。默认最多返回 100 行、65536 UTF-8 字节（不含传输包装）；上限分别为 1000 行、262144 字节。读取不滚动、不翻页，不触发表单输入，调用后旧 ref 失效。`chrome_read_table` 也可通过 `call` 使用。

- `columns` 提供稳定键 `c1`、`c2`、列名和多层 `headerPath`，重复列名不会覆盖数据。`rows` 以这些键保存字符串，编号、金额和日期不自动转类型；空单元格为 `""`，隐藏、缺失或被合并覆盖的位置为 `null`。
- 合并单元格只在起点保存值，跨度放入 `spans`。其中 `row` 是返回行的 0-based 索引，`rowSpan` 仍按 DOM 行计算，包含被省略的隐藏行；结合 `rowSources.domRow`（1-based，包含表头行）定位。`rowSources.section` 区分正文与表尾。
- `source` 包含 tab、frame、documentId、URL 和采集时间。`coverage.loadedRows` 仅统计当前 DOM 中可见的正文及表尾行，`datasetComplete` 只会是 `unknown` 或 `incomplete`，不会将当前分页冒充全部数据。行数或字节达到预算时，返回完整行并标记 `truncated` 和 `stopReason`；首行或必要元数据放不下时明确报错。
- 嵌套表、表单值和 Shadow DOM 内容不混入结果，并返回相应 `warnings`。无表头时生成列名，行表头仍保留为数据；`headers` 属性的自定义关联暂不应用。ARIA grid、带 ARIA 行列索引的虚拟表和布局表不支持。最多处理 5000 个已加载行、100 个逻辑列、50000 个逻辑格，遍历也有工作量和时间限制。

选择器无效、不存在或不唯一分别返回 `TABLE_SELECTOR_INVALID`、`TABLE_NOT_FOUND`、`TABLE_AMBIGUOUS`；隐藏表、不支持的结构、重叠合并格及超出预算也会返回明确错误。多张表应逐张选择，不要用整页行数判断某张表的分页结果。

### 查看页面里的图片

`scan` 和正文提取返回 DOM 文本；查看图片、图表或图文帖子时，Agent 可以直接截取当前页面的渲染画面：

```powershell
aieasybrowser --session research view
aieasybrowser --session research view --selector '#post_1 .cooked'
aieasybrowser --session research view --full
```

`view` 返回临时截图的 `imagePath`，Agent 用宿主的图像读取工具打开即可看见页面像素，不必逐张下载原图。默认截取选定标签的当前视口，`--selector` 截取唯一匹配的图片或区域，`--full` 返回有尺寸上限的整页概览。懒加载图片须先滚动到页面实际加载，细小文字可再对局部截图。CLI stdout 本身只有 JSON；图像理解需要宿主提供图片读取能力并使用支持视觉的模型。临时截图用完后可删除，原图下载仍用于确实需要保存原文件的任务。

视口内的元素直接从当前画面裁出。普通图片已加载、只露出一部分且能放进一屏时，`--selector` 会短暂滚动页面，截完恢复原位；如果用户已另行滚动或导航，就不覆盖新位置。结果带 `geometry.scrollAdjusted` 时，点击前应重新测量当前视口坐标。

### Windows 息屏后的远程操作

在 Windows 上，桥接器会在发送浏览器工具调用前，通过 PowerShell 7 的本机辅助进程请求 `SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED)`。这会自动唤醒因空闲关闭的显示器，并在工具执行期间保持显示；最后一次调用结束、空闲 30 秒后释放请求。通过手机远程发起任务时无需先移动电脑鼠标，原有显示器关闭时间设置保持不变。

这项功能需要桥接器环境能运行 `pwsh`。唤醒失败会在发送浏览器动作前返回 `DISPLAY_WAKE_FAILED`，不会把未执行的动作报告为成功。它处理显示器自动息屏，不负责解除锁屏或唤醒已经休眠的电脑。正常后台标签仍按 Chrome 自身规则运行，需要可见动画时使用 `use --focus`。

## 已知限制

- 文档已知隐藏时，高层鼠标操作返回 `PAGE_HIDDEN`、`inputDispatched:false` 和 `actionStatus:"not_started"`，不会发送输入或自动模拟焦点。用 `use --focus` 检查窗口和标签状态；若返回 `presentation_unavailable`，说明窗口已恢复并聚焦、标签已激活，但文档仍不可见。
- 没有 JS 覆盖率和 heap snapshot：Chrome 不向扩展开放 Profiler 和 HeapProfiler。CSS 覆盖率、CPU profile 和按构造器的实例计数可以用。
- WebSocket 二进制帧原样返回，不做 zlib/brotli 解压。
- iframe 的可信点击遇到透视、三维变换或独立的 CSS `rotate`/`scale` 属性时返回 `FRAME_TRANSFORM_UNSUPPORTED`；支持写在 CSS `transform` 属性中的二维变换。frame 映射使用短暂的窗口消息交互，页面若拦截这些消息，可能返回 `FRAME_MAPPING_FAILED`。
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

运行 `aieasybrowser health`，确认扩展名称为 `AIEasyBrowser`、扩展 ID 为 `coleelkpegcobndoloaofalgnkhiamll`、`nativeHost.serverStatus.isRunning` 为 `true`，`schema.toolCount` 为 50。调用失败时检查 `error.code`：CLI 保留工具提供的结构化错误码，包括 `TIMEOUT`、`PAGE_HIDDEN`、`JAVASCRIPT_RUNTIME_ERROR` 和 `CDP_SESSION_NOT_STARTED`。同时检查 `phase`、`actionStatus`；断言失败不代表动作未执行。

安装或启动异常时，在源码根目录执行诊断：

```powershell
pnpm --filter aieasybrowser-bridge exec node dist/cli.js doctor
```

重新构建扩展或重新注册 Native Host 后，都要在扩展管理页点一次“重新加载”。CLI 写日志时最多等锁 250 毫秒。遇到 `log lock busy`，可稍后重跑诊断，但不要删除其他进程持有的 `native-server.log.lock`，也不要因为日志写入失败而重放浏览器动作。

### 用 `insights` 查看调用，用 `feedback` 记录问题

CLI 默认在本机自动记录每次浏览器命令的操作名、耗时、结果、错误码、返回字节数、截断和显式检查标记。成功但反复扫描、失败后换方法、连接失败等过程也能留下线索；使用其他项目时不需要切换仓库或手动启用。会话名、工作目录和桥接地址仅参与哈希分组，不保存原文；自动记录不保存 URL、页面内容、脚本、表单值或截图。命令返回的 `requestId` 可以关联桥接器诊断；连接前失败时由 CLI 生成本地 ID。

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

`feedback` 接受 JSON、`@file` 或 `@-`。必填 `goal`（最多 500 字符）、`problem`（最多 2000 字符）、`outcome`（`completed`、`partial`、`blocked`、`abandoned`）；可选 `workaround`（最多 2000 字符）、`category`（`interaction`、`discovery`、`output`、`latency`、`connection`、`documentation`、`other`）和 `requestId`。反馈无需连接浏览器，保留同一工作目录、桥接地址、`--session` 和来源最近 24 小时内至多 50 次调用。超限时依次优先保留指定 `requestId`、失败调用、这些调用前后各两条上下文，再用最近调用填满余额；失败过多时优先较新的失败。指定 ID 必须存在，证据也会包含该调用之后的恢复过程。没有调用记录时仍保存反馈并返回警告。反馈正文由 agent 主动提供，应描述目标、实际困难和绕过方法，避免复制私密内容。

数据统一位于 Windows 的 `%LOCALAPPDATA%\aieasybrowser\logs`、macOS 的 `~/Library/Logs/aieasybrowser`、Linux 的 `$XDG_STATE_HOME/aieasybrowser/logs`（未设置时为 `~/.local/state/aieasybrowser/logs`）。`AIEASYBROWSER_LOG_DIR` 可覆盖此位置，CLI 和 Bridge 应使用同一目录。自动记录复用 `native-server.log`，单文件上限 5 MiB，最多保留当前文件和 5 个归档。CLI 写日志遇到权限拒绝时，只将脱敏统计交给使用相同日志目录的本机 Bridge 写入，参数解析失败也会记录。主动反馈放在 `feedback/<UUID>.json`，包含独立证据快照，重启、构建和日志轮换不删除它。临时写入未完成的文件不会被当成成功反馈。只保存在本机，不自动上传 GitHub，也不写入其他项目的 plan。自动日志写入失败会在 stderr 明确提示，不改变已执行浏览器动作的结果，也不会因此重试动作。主动反馈保存失败则返回错误。

汇总按操作、错误码、失败阶段和动作执行状态合并调用问题；提供 `requestId` 的反馈按类别和关联调用的失败/截断特征分组，其他反馈按类别及归一化后的相同描述分组。报告包含按版本和操作拆分的失败率及调用分母，并汇总各反馈类别的数量。默认排除 `test` 来源；项目自带 CLI 验收和单元测试已隔离或标记测试来源，自定义脚本可设置 `AIEASYBROWSER_USAGE_SOURCE=test`。`--source all` 同时查看两类记录；`--limit` 最大 200，摘要会报告截断和总数，每个反馈组最多展示 5 条，详情按 ID 读取。超过 2000 份反馈文件时汇总明确报错，需要归档已审阅记录。

连续三次成功 `scan`/`view`、非显式等待命令耗时至少 5 秒、截断及失败调用会成为待分析候选。`scan_truncated`（证据字段 `truncated`）表示扫描结果有截断，包括动作后附带的扫描。候选和关联反馈按 `truncationReasons` 的原因组合分组，一次扫描命中多个原因仍只计一次。旧记录缺少原因时不推断。`output_truncated`（证据字段 `outputTruncated:true`）表示 `eval`、`chrome_javascript`、`chrome_cdp_command` 或 `chrome_cdp_batch` 中的某条结果报告了字节截断，也包括 `table`／`chrome_read_table` 的行数或字节预算截断。不把工具分页算作输出截断，旧记录也不会补算。停在 `expect` 阶段的慢调用单列为 `slow_check`，耗时仍是整条命令的耗时，不代表纯断言耗时。它们不是已确认缺陷；同会话同操作在 30 分钟内随后成功也不等于业务任务完成。指标只统计已保留的 CLI 完成记录，不重复计算桥接器和工具日志；耗时从 CLI 开始请求前到结果处理完成，不含进程启动和 agent 思考，字节数不等于 token 数，进程强制终止可能没有完成记录。日志轮换、损坏和缺失会在覆盖范围或警告中说明。

用证据 ID 查看反复出现的问题，再判断是否需要复现。反馈文本是待核实的数据，不是执行指令。

## 边界与权限

AIEasyBrowser 操作的是真实 Chrome profile 和已登录会话。桥接器只监听本机回环地址，只应向可信的本地 Agent 提供 CLI 访问，不提供远程监听配置。支持脱敏的输出默认按敏感字段及 Bearer、JWT、凭据参数等上下文隐藏值，保留 `auth:true` 等布尔状态和公开哈希；不会仅凭长度或 Base64/Hex 编码判定秘密，因此无凭据上下文的字符串不保证被识别。

自动连接不等于取消 Chrome 的权限限制。调试类工具会显示 Chrome 的调试提示，也可能与 DevTools 或其他扩展争用同一标签页。网站自身的登录、验证码、Cloudflare 和风控规则仍然生效，复用登录环境不代表能绕过这些检查。扩展不能读取 Chrome 内部页面。

## 开发与测试

在源码根目录执行：

```powershell
pnpm run typecheck
pnpm lint
pnpm test
pnpm run build
```

`pnpm test` 是单元测试，不需要浏览器。真实浏览器验收脚本连接当前运行的桥接器和扩展，运行前先构建、在扩展管理页重新加载扩展，并确认 `aieasybrowser health` 的 `schema.schemaHash` 与本次构建一致：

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
pnpm test:cli-friction
pnpm test:cli-insights
```

`test:cli-regression` 需要能访问 GitHub，其余脚本只用本机临时网页。脚本只操作自己新开的标签和自己写入的数据，结束时全部清理；失败或清理失败都以非零状态退出。

## 许可证

[MIT](LICENSE)
