<img src="app/chrome-extension/assets/logo.png" alt="AIEasyBrowser logo" width="96">

# AIEasyBrowser

**Let agents use the Chrome you already use.**

[中文](README_zh.md)

AIEasyBrowser is a browser control tool for AI agents, driven through a CLI and a Skill. It turns your everyday Chrome into a browser that an agent can read, operate, and verify. Your open tabs, logged-in sessions, and extensions stay in the profile you already use; there is no separate automation browser to set up.

The goal is to make browser control easier, faster, and more accurate for agents: fewer human interruptions when connecting, page elements the agent can target directly, and an observable, checkable result after every action.

## Intro video

Under-two-minute overview with a real run against this repository (Chinese narration, burned-in subtitles):

https://github.com/user-attachments/assets/b0566680-3a62-4835-8f91-447e0e340689

## Why AIEasyBrowser

Early browser tools were built for human-AI collaboration: a person approved the connection, picked elements, and drove the interface while the AI helped with some steps. Agents can now plan and execute on their own, so a browser tool should offer a clear execution interface instead of handing the task back to a person.

AIEasyBrowser leaves understanding, planning, and judgement to the agent, and keeps the browser connection, page reading, action execution, and feedback in the tool layer.

### Connect once, keep working

Some debugging-based tools ask a person to approve again every time they reconnect after a session ends. If nobody is at the computer, the agent waits.

AIEasyBrowser connects through a Chrome extension and Native Messaging. After the extension is installed and the Native Host is registered, the extension connects on its own and tries to reconnect if the link drops. The agent never waits for someone to open an extension panel or approve a connection.

### Keep your existing browser context

A separately launched automation browser usually runs another profile, so it cannot pick up the logins of your everyday browser, and logging in again may hit Cloudflare checks or site restrictions on automated environments.

AIEasyBrowser acts inside the Chrome profile where the extension is installed, with its existing sessions, cookies, and environment. Nothing is copied and no extra profile is created. Dashboards and web apps you are already logged into become the agent's workspace.

### Targets, not just screenshots

`scan` returns a bounded overview of the page: important text, form controls, buttons, and versioned element references. A reference is tied to the task, the scan, the frame, and Chrome's document ID, so even a refresh of the same URL rejects old references. The accessibility tree (`chrome_read_page`) and precise DOM queries (`chrome_query_elements`) are available underneath.

The agent acts on references and selectors instead of guessing coordinates from screenshots. When it needs visual positioning or real input events, screenshots, mouse and keyboard tools, and CDP are there too.

### Wait, verify, and keep evidence

`chrome_wait_for` waits for elements, text, URLs, network activity, or downloads, and `chrome_assert` checks the expected state, so the agent does not guess with fixed sleeps. Screenshots, console output, network capture, and `chrome_collect_debug_evidence` turn "I clicked and nothing happened" into something the agent can investigate.

### Spend calls on the task

The CLI sends local JSON requests directly, with no protocol handshake and no full tool catalog to preload. `act` runs several actions, checks a postcondition, and returns a fresh scan in one command. The Skill holds the usage rules; advanced tools are looked up with `tools`, `describe`, and `call` only when needed.

`act --view` and `call <tool> <json> --expect <condition> --view` can return an optional screenshot after checking the result. The image is at `result.view.imagePath`; failed checks or captures preserve the completed action status. CDP screenshots include capture-time DPR, viewport, scroll, clip, timestamps and an `imageToViewport` transform. Re-measure after layout, scroll, navigation or resize changes.

All 50 tools are available through the CLI. What shrinks is the agent's tool-definition context, repeated output, and round trips; each browser action still runs in the same extension, and starting Node still costs time.

## What it can do

| Area                      | Typical operations                                                                                                                                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reading and locating      | Extract page content, scan interactive elements, read the accessibility tree, query the DOM, get element HTML                                                                                  |
| Interaction               | Click, fill, select, type, scroll, drag, combined mouse actions                                                                                                                                |
| Waiting and checks        | Wait for elements, text, URL changes, network activity, new tabs, and downloads; assert expected state                                                                                         |
| Browser management        | Existing tabs and windows, tab groups, frames, history, bookmarks, clipboard                                                                                                                   |
| Files and dialogs         | Upload files, check upload status, handle downloads and page dialogs                                                                                                                           |
| Debugging and observation | Screenshots, JavaScript, console, network capture, cookies and all storage types, performance traces, CPU profiles, CSS coverage, heap instance counts                                         |
| Page reverse engineering  | Search page scripts, inspect variables at breakpoints, hook fetch/XHR/functions, read WebSocket frames, intercept and replay requests, restore source maps, format, unpack, and decode offline |

Good fits: reading data from logged-in dashboards, filling web forms, collecting information across tabs, checking web flows, and debugging front-end and network problems.

## How it works

```text
CLI -> AIEasyBrowser Native Server -> Chrome Native Messaging -> AIEasyBrowser extension -> your Chrome profile
```

The extension starts the local bridge through Native Messaging. The CLI sends JSON requests to the local `/browser` endpoint, and task state lives in that bridge, so there is no extra daemon and no extra browser. The Skill teaches the agent how to choose targets, use references, and handle failures; it does not execute anything itself.

## Installation

Requirements: Node.js 20+, Chrome or Chromium, and pnpm 8+ for source builds. Windows commands below use PowerShell 7.

### 1. Get the build

Download both zips of the same version from [Releases](https://github.com/y-chell/AIEasyBrowser/releases) and extract them to a permanent location:

- `aieasybrowser-extension-<version>.zip`: the Chrome extension.
- `aieasybrowser-bridge-<version>.zip`: the Native Server with its runtime dependencies. It extracts to an `aieasybrowser-bridge` directory.

Or build from source in the repository root:

```powershell
pnpm install --ignore-scripts
pnpm run build
```

A source build puts the extension in `app/chrome-extension/.output/chrome-mv3` and the Native Server in `app/native-server/dist`.

### 2. Load the Chrome extension

Open `chrome://extensions/`, turn on Developer mode, choose "Load unpacked", and select the extracted extension directory, or `app/chrome-extension/.output/chrome-mv3` for a source build.

The project ships a fixed public key, so the extension ID is always `coleelkpegcobndoloaofalgnkhiamll`. Moving the source directory does not change it, and there is no key to generate or ID to enter.

### 3. Register the Native Host

With the Release package, run in the `aieasybrowser-bridge` directory:

```powershell
node dist/cli.js register
```

With a source build, run from the repository root:

```powershell
pnpm --filter aieasybrowser-bridge exec node dist/cli.js register
```

This registers for the current user's Chrome. For Chromium, append `--browser chromium`.

The Native Messaging host is `com.aieasybrowser.nativehost`. Registration never elevates privileges or installs system-wide, and package installation does not touch the browser registry.

After registering, reload AIEasyBrowser once on the extensions page. While Chrome runs with the extension enabled, the extension connects to the bridge on its own.

On Windows the launcher uses the Node.js path recorded in `node_path.txt` at build or registration time, not the `PATH` Chrome inherited. Register again after changing or moving Node.js or the build output; a missing or invalid path fails with a clear error.

## CLI + Skill

### Register the CLI command

After building and registering the Native Host, run from the repository root:

```powershell
Push-Location app/native-server
npm link --ignore-scripts --offline
Pop-Location
aieasybrowser health
```

This links the local CLI into the current Node.js global bin directory; nothing else is downloaded. With the Release package, run the same `npm link --ignore-scripts --offline` in the `aieasybrowser-bridge` directory. Link again after switching Node.js versions. Without a global command, run `node dist/cli.js health` from the Native Server directory instead.

The CLI connects to `http://127.0.0.1:12307/browser` by default. Pass `--url http://127.0.0.1:12307` or set the `AIEASYBROWSER_*` variables below to change it. The endpoint accepts only loopback clients and checks Host, Origin, and the optional bearer token.

### Install the Skill

The only Skill is `.agents/skills/aieasybrowser/SKILL.md`. Codex reads project `.agents/skills`; to use it in other projects, link it into your user Skill directories. Claude Code accepts directory links in `~/.claude/skills`.

Run from the repository root in PowerShell 7. An existing directory with the same name makes the command fail instead of being overwritten:

```powershell
$skillSource = (Resolve-Path -LiteralPath '.agents/skills/aieasybrowser').Path
New-Item -ItemType Directory -Force -Path "$HOME/.agents/skills", "$HOME/.claude/skills"
New-Item -ItemType Junction -Path "$HOME/.agents/skills/aieasybrowser" -Target $skillSource
New-Item -ItemType Junction -Path "$HOME/.claude/skills/aieasybrowser" -Target $skillSource
```

Update the links after moving the repository. See the [Codex docs](https://developers.openai.com/codex/skills/) and [Claude Code docs](https://code.claude.com/docs/en/skills) for how Skills are discovered.

## Quick start

```powershell
aieasybrowser health
aieasybrowser --session demo tabs --match github
aieasybrowser --session demo use 123
aieasybrowser --session demo find "Search" --role button --exact
aieasybrowser --session demo click <ref> --expect-text "Results" --changes
```

Replace the tab ID and ref with the values the previous step returned. `--session` names the task: keep the same name for one task and it remembers the selected tab and the latest scan. Each command prints one JSON object; check `ok`. Advanced tools such as screenshots, network capture, and breakpoints are found with `tools`, described with `describe`, and run with `call`.

### Find a target and verify its effect

Use `find` for a known control without guessing CSS. For several different controls, use one `scan` and pass refs from that same result to `act`. Every `find` or `scan` replaces earlier refs.

```sh
aieasybrowser --session demo find Edit --role button --context Alex --exact
aieasybrowser --session demo find --role combobox --limit 5
aieasybrowser --session demo open 'https://example.org/settings' --expect-text Settings --find Version
aieasybrowser --session demo scan --selector 'main'
aieasybrowser --session demo act '[{"op":"fill","ref":"<field>","value":"Example"},{"op":"click","ref":"<save>"}]' --expect-text Saved --changes
```

`find [name]` filters controls **before** applying the element limit. Name matches displayed text, labels or placeholders by substring (`--exact` for a whole name). `--role` matches a whole role. `--context` matches part of a nearby field label, item heading or first row header/cell. Filters are combined, ignoring case, character width and repeated whitespace. Input values are not searched. Give at least a name, role or context. The default searches readable frames, returning up to 8 controls (`--limit 1..200`) and 3 text blocks. Use `--frame` or `--selector` to narrow it. `open --find <name>` requires a readiness check and uses the top-frame `open` budgets.

Check `match.status` for `none`, `unique`, `multiple` or `incomplete` within the observed scope. `matchedAtLeast` is a lower bound. One returned item does not prove uniqueness. A text limit alone does not make control discovery incomplete. `ok:true` confirms execution of the lookup. Nothing is clicked. `find` and `open --find` apply their filters, frame, selector and budgets to one lookup. The next action or wait rescans the whole page by default, so a link lookup can lead directly to the new form's controls.

`--limit` counts controls (1..200). `--text` counts text blocks (0..80), with `0` omitting text. `scan` and `open --expect` default to 40 controls and 10 blocks. `find` defaults to 8 and 3. `act`, `click`, `fill`, `select`, `press` and `wait` accept either flag for one rescan, otherwise using the last ordinary scan settings or 40 and 10 after a lookup. `--no-scan` skips that scan. Out-of-range values return `INVALID_ARGUMENT` with `actionStatus:"not_started"` and `error.details` containing `parameter`, `received`, `unit`, `range` and `hint`.

`--expect-text` is shorthand for `--expect '{"kind":"text","text":"..."}'`; choose one. Avoid text already present before acting; use a read-only check specific to the target for row or account state. Actions return the full scan and changes by default. `--changes` still rescans but returns `observation` (snapshot, scope, truncation, errors), `changes` and requested checks or screenshots without the page or repeated choice arrays. Appeared and updated samples carry fresh refs. Use `--no-scan` instead for confirmation alone, with no new refs. On stale refs and failed postconditions, inspect `error.details.recovery` for the target and next observation. Never repeat input when `doNotReplay:true`.

`scan` includes short on-screen paragraphs in main content, forms and dialogs without treating them as proof of success. `tables` offers up to five visible native table candidates with selectors, frame IDs and available labels or headers. `tablesTruncated` indicates omitted candidates or incomplete traversal. Read one with `table` and check its layout and coverage. After upgrades, compare `cliVersion`, `bridge.version` and `extension.version` in `health`. A `versionWarning` means to load matching builds and reload the extension (clears sessions).

### Opening and observing a page

When the destination's readiness condition is known, open, wait and scan in one command:

```sh
aieasybrowser --session research open 'https://github.com/y-chell/AIEasyBrowser' --background --expect '{"kind":"page","url":"/y-chell/AIEasyBrowser","selector":"article"}' --selector 'article'
```

`open --expect` observes the top-frame navigation commit before checking the condition, then returns a scan with refs in `result.page`. Top-level `url` and `title` come from that scan; the success message confirms the requested condition, and stale `pendingUrl`/`tabStatus` fields are omitted. `--selector` scopes that top-frame scan; `--limit <n>` (1..200) sets its element budget and `--text <n>` (0..80) sets its text budget. `--no-scan` only waits, omits current `url`/`title`, and cannot be combined with `--selector`; scan budgets have no effect with `--no-scan`. Plain `open` remains request-only. Reusing an open URL skips navigation but still checks readiness. `navigationStatus:"committed"` and `commit` report browser navigation evidence; `commit.url` is the URL at commit, not a current-page observation after waiting. The explicit condition verifies site readiness. A same-URL reload does not accept the old document prematurely. The whole workflow shares `--timeout`. After a navigation request has been sent, a wait or scan failure preserves `actionStatus:"completed"`, the selected tab and `error.details.navigation`. If an `open`, `act`, or `call` condition passed before a scan or screenshot failed, the failure response also retains top-level `expectation`; inspect the tab instead of repeating the action.

The default command deadline is 60 seconds. For `open --background` with `--expect` or `--expect-text`, the readiness check after commit or reuse waits at most 30 seconds within that deadline. An explicit `--timeout <ms>` replaces the default deadline and removes the 30-second cap; navigation, readiness and the scan still share one budget.

An unmet condition returns `TIMEOUT` in both foreground and background tabs. For a completed timeout observation, `error.details` includes `reason:"timeout"`, the wait's `tookMs`, `pageVisibility` and, for selector or ref checks, `elementState` when available. A hidden document may pause rendering, but `hidden:true` alone does not explain a failed check. Inspect the target and condition before changing focus. A command deadline that interrupts observation can return `TIMEOUT` without those details.

Use `scan --selector 'main'` when the target region is known. The CSS selector must match exactly one container in the frame document (top frame by default; use `--frame <id>` for a child). Only that container and its descendants are traversed, including open and closed shadow roots but excluding child frame documents. The returned `scope` identifies the region; `truncated:false` applies only within it. Invalid, missing and ambiguous selectors return `SCAN_SCOPE_INVALID`, `SCAN_SCOPE_NOT_FOUND` and `SCAN_SCOPE_AMBIGUOUS`. Action and wait rescans retain the scope; an explicit `scan` without a selector, `use`, or `open` clears it. Prefer stable containers over active/selected state classes. Portal menus outside the container need a full-page scan. If an action completes and the container disappears or stops matching, a failed rescan still retains `actionStatus:"completed"`; do not replay the action.

Page-authored closed Shadow DOM participates in scans, CSS queries, waits, ref clicks and filling through Chrome's extension DOM API; the page's shadow mode is unchanged. Native control internals are excluded. `click <ref> --trusted` also targets nested same-site or cross-site iframes, including iframe owners inside closed roots. It attaches the debugger before measuring, scrolls ancestors, maps borders and 2D CSS transforms, checks ancestor occlusion, and rejects changed documents or replaced owners before dispatch. No held session is required for clicking. For trusted keys in an iframe, trusted-click its control first, scan the frame again if the click used `--no-scan`, then use `press <keys> --frame <id> --trusted`. An unfocused frame fails before sending keys. CDP `eval --frame` inside cross-site frames still requires the task's held session; that session now recursively attaches nested iframe targets and reports setup errors in `childStartErrors`.

`scan` can report non-standard controls as `kind:"clickable"`. If several items in a list have the same button label, use the item title in `context`, when available, to tell them apart. A transparent native checkbox/radio can be scanned, ref-clicked and filled when it is the actual viewport hit target; hidden ancestors, overlays, disabled controls and hidden mirror inputs remain excluded. For rich text, `fill` replaces multiline `contenteditable` text without a separate click or clear. Check the character count, save indicator, or reopened content to verify the app accepted the edit. Native select changes emit `input` before `change`. Compact scans omit text-input and editor contents.

Native select options include `selected`; `selectedIndex` and `selectedOption` expose the first selected option's index, label and value even outside the first 20 choices. No selection returns `-1` and `null`. Change summaries therefore detect switches between nonempty options. Protected fields omit selection metadata.

Native selects expose `optionCount`, up to 20 `options` (label, value, disabled state), and `optionsTruncated` in `scan`; protected fields omit choices. `select <ref> <label-or-value>` matches an exact value or a whitespace-normalized label and rejects ambiguous, disabled, and multiple-choice controls. ARIA dropdowns open once and wait up to two seconds for the option. Linked controls use their `aria-controls`/`aria-owns` listbox IDs; an unlinked combobox/haspopup trigger must start closed and open exactly one newly visible listbox. For an already open unlinked menu, scan and click its option ref. Pre-existing lists and multiple new lists are never guessed. Keep animated menu pages visible with `use --focus`; background tabs can stall transparent transitions. Scans prioritize visible listbox/menu controls, and `context` includes a nearby unambiguous field label to distinguish repeated triggers. Verify the business result with `--expect`; after an opening failure, observe the page before another mutation.

`act` accepts up to 100 ordered `click`, `fill`, `select`, and `press` actions, with one final check and scan. It stops at the first failure and reports the confirmed completion count. Batch stable controls; split at navigation, DOM replacement, or steps requiring a new observation. File inputs receive the browser's own events from CDP file selection, without a second synthetic `input`/`change` pair. The returned `inputState` and `fileCount` describe the current control, which the site may clear or remove after consuming files; verify the site's upload result.

Successful action commands that rescan also return `changes`, comparing the last scan with the new one without another browser call or delay. It reports observed element appearances, disappearances, state changes, text changes and document changes, with counts and at most five samples per category. Current samples use fresh refs. Disappeared elements have no actionable ref. `basis:"last_scan"` includes background updates since that scan. `observedOnly:true` limits comparison to observed items. `partial:true` marks scan truncation, errors or a change in scope or budgets. With `scopeChanged:true`, the summary omits appearances and disappearances for items whose coverage changed, while retaining updates to controls present in both scans. No observed change does not prove failure, and an observed change does not replace `--expect`. Transient messages between scans are not captured. `--no-scan` omits the summary.

When `truncated:true`, `truncationReasons` lists the affected parts of the scan: `controls`, `text`, `tables` (candidate previews), or `other` (auxiliary data such as frame or error lists). For up to five frames with omitted controls or text, `scanHints` reports each part's `truncated` flag, returned count and `matchedAtLeast` lower bound. `nextScan` preserves the filter and scope. Only use a larger `--limit` for missing controls or `--text` for more text. Text-only truncation does not invalidate a `unique` match. If the budget cannot help, narrow the scope with `--selector` or `--frame`. Counts describe the scanned DOM, not a paginated dataset.

CDP batches can pass earlier results through `paramRefs`. This example reads a target's box in one debugger session:

```sh
aieasybrowser --session research call chrome_cdp_batch '{"commands":[{"method":"DOM.getDocument"},{"method":"DOM.querySelector","params":{"selector":"#target"},"paramRefs":{"nodeId":{"command":0,"path":["root","nodeId"]}}},{"method":"DOM.getBoxModel","paramRefs":{"nodeId":{"command":1,"path":["nodeId"]}}}]}'
```

`command` is a zero-based earlier index, and `path` is an array of own-property keys (array indices are strings; `[]` selects the whole result). Referenced values retain their original types and use raw results before display redaction/truncation; returned output is still sanitized. A parameter cannot appear in both `params` and `paramRefs`. Invalid references fail before the batch starts; missing paths or failed source commands produce `CDP_RESULT_REF_ERROR` for the dependent command with `inputDispatched:false`. `continueOnError` controls whether subsequent commands run, and `executedCount` counts only dispatched commands. Earlier commands may already have run; inspect `results` before retrying. Ordinary strings such as `$0.root.nodeId` remain literal.

Custom dropdowns reject a known-hidden document before clicking, with `PAGE_HIDDEN` and `inputDispatched:false`, so paused animations do not leave a half-open menu. Use `use --focus`, verify visibility and scan again. If the page hides after the menu opens, `inputDispatched:true` keeps the action state uncertain; observe before another mutation. Native `<select>` controls and ordinary form filling still work in background tabs.

Click, fill, and select scroll offscreen targets immediately before measuring and checking occlusion, overriding site CSS smooth scrolling. Scope `--expect` to the actual result region; row counts across multiple tables do not verify one table's pagination.

In a single-page app the URL can change before the destination renders. Use `--expect '{"kind":"page","url":"/files/","selector":"#file-preview"}'` to check both: the URL must contain `/files/` and `#file-preview` must be visible in the same document sample. Choose an element unique to the destination; use `kind:"url"` if only the address matters. When a recognized navigation or document-channel disconnect interrupts a `page`, `element`, `text`, or `javascript` wait, observation continues in the same tab and frame within the original deadline. Refs from the old document fail with `STALE_DOCUMENT` instead of rebinding. JavaScript predicates run repeatedly and must be read-only; their own syntax and runtime errors fail immediately.

In daily use the agent issues these commands following the rules in the Skill: how to choose targets, when references expire, and when a failure may be retried. You describe the task and check the result.

### Reading one table

Once a table's CSS selector is known, read its columns, rows and provenance without a custom DOM extraction script:

```sh
aieasybrowser --session research table '#orders'
aieasybrowser --session research table '#orders' --frame 5 --rows 50 --bytes 32768
```

The selector must uniquely match a native HTML table in the frame document. Defaults are 100 rows and 65536 UTF-8 bytes, excluding transport envelopes; maximums are 1000 rows and 262144 bytes. Reading does not scroll, paginate or dispatch form input. It expires earlier refs. The same tool is available through `call chrome_read_table`.

- `columns` supplies stable keys (`c1`, `c2`), labels and hierarchical `headerPath` values. Duplicate labels never overwrite data. `rows` uses those keys and keeps IDs, amounts and dates as strings. Empty cells are `""`; hidden/missing positions and positions covered by merged cells are `null`.
- Merged cells store their value only at the anchor and describe their extent in `spans`. A span's `row` indexes returned rows from zero, but `rowSpan` counts DOM rows, including omitted hidden rows. Use `rowSources.domRow` (1-based, including headers) for alignment; `rowSources.section` distinguishes body and footer rows.
- `source` identifies the tab, frame, documentId, URL and capture time. `coverage.loadedRows` counts only visible body/footer rows in the current DOM. `datasetComplete` is always `unknown` or `incomplete`, never a claim that all paginated records were read. Row/byte caps return complete rows with `truncated` and `stopReason`; a first row or necessary metadata that cannot fit fails explicitly.
- Nested tables, form values and shadow content are omitted with `warnings`. Missing headers produce generated column names; row headers stay in the data. Custom `headers` associations are not applied. ARIA grids, ARIA-indexed virtual tables and layout tables are unsupported. Limits are 5000 loaded rows, 100 logical columns and 50000 logical cells, plus traversal work and time budgets.

Invalid, missing and ambiguous selectors return `TABLE_SELECTOR_INVALID`, `TABLE_NOT_FOUND` and `TABLE_AMBIGUOUS`. Hidden tables, unsupported layouts, overlapping merged cells and budget overruns also fail explicitly. Select each table separately instead of treating page-wide row counts as one table's pagination result.

### Seeing images on a page

`scan` and content extraction return DOM text. To inspect pictures, diagrams, or image-rich posts, capture the rendered page directly:

```sh
aieasybrowser --session research view
aieasybrowser --session research view --selector '#post_1 .cooked'
aieasybrowser --session research view --full
```

`view` returns a temporary screenshot `imagePath` for the host's image reader, without downloading individual source images. The default captures the selected tab's viewport; `--selector` captures exactly one image or region; `--full` produces a bounded full-page overview. Scroll first to load lazy images, and use a region capture when small text needs more detail. CLI stdout is JSON, so visual understanding still requires a vision-capable model and a host image reader. Remove temporary screenshots after inspection unless they need to be kept.

Elements already in view are cropped from the rendered viewport. For a loaded, partially visible image that fits in one viewport, `--selector` may briefly scroll it into view and restore the original position unless the page scrolls or navigates meanwhile. If the result has `geometry.scrollAdjusted`, measure again before clicking by coordinates.

### Remote operation after Windows display idle-off

On Windows, the Native bridge requests `SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED)` through a PowerShell 7 helper before sending browser tool calls. This wakes an idle-powered-off display and holds it during execution. The request is released after 30 seconds without active calls; the configured display timeout is unchanged. A task started remotely from a phone does not require moving the PC mouse first.

The bridge environment must have `pwsh` available. A helper startup or acknowledgement failure returns `DISPLAY_WAKE_FAILED` before sending the browser action. This covers display idle-off, not unlocking a session or waking a sleeping PC. Background tabs still follow Chrome's visibility rules; use `use --focus` when an operation depends on visible animation.

## Known limitations

- If the document is known to be hidden, high-level mouse actions return `PAGE_HIDDEN`, `inputDispatched:false`, and `actionStatus:"not_started"` without sending input or enabling focus emulation. Check the window and tab with `use --focus`. If it reports `presentation_unavailable`, the window is restored and focused and the tab is active, but the document is still hidden.
- No JavaScript coverage or heap snapshot: Chrome does not give extensions the Profiler or HeapProfiler domains. CSS coverage, CPU profiles, and per-constructor instance counts work.
- Binary WebSocket frames are returned as-is; there is no zlib/brotli decompression.
- Trusted iframe clicks reject perspective/3D transforms and individual CSS `rotate`/`scale` properties with `FRAME_TRANSFORM_UNSUPPORTED`. The combined 2D CSS `transform` property is supported. Frame mapping uses a short window-message exchange; pages that suppress these messages can return `FRAME_MAPPING_FAILED`.
- `stop` of a debugging session held for a long time occasionally times out; cause not identified.
- Chrome shows its debugging banner while debugging tools run.

## Local connection settings

The defaults work as they are. To change them, set:

| Variable                   | Default     | Purpose                                                                                                         |
| -------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------- |
| `AIEASYBROWSER_HOST`       | `127.0.0.1` | Bridge listen address, CLI target, and the address the extension build probes; loopback only, no scheme or port |
| `AIEASYBROWSER_PORT`       | `12307`     | Port for the CLI and doctor; must match the port the extension uses, `1..65535`                                 |
| `AIEASYBROWSER_AUTH_TOKEN` | unset       | Optional local bearer token; the bridge and CLI must use the same value, no inner whitespace                    |
| `AIEASYBROWSER_NODE_PATH`  | unset       | Node.js path override for the Unix launcher; Windows uses `node_path.txt` only                                  |

The extension supplies the listen port through Native Messaging, so setting these variables in a terminal does not reconfigure a bridge that is already running. If you change the host, the extension build environment and the Native Host runtime must agree.

The MCP endpoints (`/mcp`, `/sse`, `/messages`) and the STDIO proxy have been removed, and the old `CHROME_MCP_*` and `MCP_HTTP_*` variables are no longer read; every browser capability remains in the CLI. If an agent client still has this project configured as an MCP server, remove that entry, for example in Codex:

```powershell
codex mcp remove aieasybrowser
```

## Health check and diagnostics

Run `aieasybrowser health` and confirm the extension name is `AIEasyBrowser`, the extension ID is `coleelkpegcobndoloaofalgnkhiamll`, `nativeHost.serverStatus.isRunning` is `true`, and `schema.toolCount` is 50. For failed calls, inspect `error.code`: the CLI preserves structured tool codes such as `TIMEOUT`, `PAGE_HIDDEN`, `JAVASCRIPT_RUNTIME_ERROR`, and `CDP_SESSION_NOT_STARTED`. Also inspect `phase` and `actionStatus`; a failed assertion does not mean the action did not run.

If installation or startup fails, run the diagnostics from the repository root:

```powershell
pnpm --filter aieasybrowser-bridge exec node dist/cli.js doctor
```

Reload the extension on the extensions page after rebuilding it or registering the Native Host again. CLI log writers wait up to 250 ms for the lock. If you see `log lock busy`, rerun diagnostics later. Do not delete a `native-server.log.lock` held by another process or repeat a browser action because its log write failed.

### Inspect calls with `insights` and report problems with `feedback`

Every browser CLI invocation records local metadata automatically, including operation, duration, outcome, error code, output bytes, truncation and explicit-check presence. This works from other projects without setup. Workspace/session/endpoint identifiers are hashed. Raw arguments, URLs, scripts, page contents, form values and screenshots are excluded. The returned `requestId` joins a call to bridge diagnostics. Failures before connection receive a local CLI ID. If permission to write the log is denied, the CLI sends only the sanitized record to the local Bridge for the same log directory. This includes argument rejections. A usage-write failure is reported on stderr without changing or retrying the browser action. An explicit feedback-write failure returns an error.

```sh
aieasybrowser insights
aieasybrowser insights --days 30 --limit 50 --json
aieasybrowser --session research insights --this-session --json
aieasybrowser --session research feedback '{"goal":"Submit a form","problem":"Action succeeded but expected state did not appear","workaround":"Confirmed no submission before using trusted input","outcome":"completed","category":"interaction"}'
aieasybrowser insights --request <requestId>
aieasybrowser insights --feedback <feedbackId>
aieasybrowser --usage-source test --session acceptance health
aieasybrowser insights --source test
```

The skill asks agents to leave one short feedback record after repeated attempts, an unexpected workaround, a blocked task, or abandonment, including tasks that eventually succeed in another repository. `feedback` works offline and accepts JSON, `@file`, or `@-`. Required: `goal` (500 characters), `problem` (2000), `outcome` (`completed`, `partial`, `blocked`, `abandoned`). Optional: `workaround` (2000), `category` (`interaction`, `discovery`, `output`, `latency`, `connection`, `documentation`, `other`), and `requestId`. Keep the same working directory, bridge endpoint, session and usage source. Up to 50 matching calls from the last 24 hours are snapshotted. When over budget, the requested call comes first, then failures (newest first), up to two calls before and after those anchors, and recent calls filling the remaining space. An explicit request ID must exist; evidence can include later recovery. Missing evidence is reported without discarding otherwise valid feedback. Agents should describe observed difficulties without copying private content.

Storage uses `%LOCALAPPDATA%/aieasybrowser/logs` on Windows, `~/Library/Logs/aieasybrowser` on macOS, and `$XDG_STATE_HOME/aieasybrowser/logs` (or `~/.local/state/aieasybrowser/logs`) on Linux. `AIEASYBROWSER_LOG_DIR` overrides it; use the same directory for CLI and Bridge. Automatic metadata uses the existing `native-server.log`, capped at 5 MiB per file with five archives. `feedback/<UUID>.json` preserves feedback and call metadata independently of log rotation, builds, and restarts. Unfinished temporary writes are not treated as saved feedback. Nothing is automatically uploaded or written to another project's plan.

`insights` defaults to seven days of live usage and 20 finding/feedback groups (`--days 1..365`, `--limit 1..200`, `--source live|test|all`). It groups failures by operation, code, phase and action status, and feedback by category plus a linked failure/truncation signature when `requestId` is supplied; otherwise it groups normalized identical problem text. Reports include per-version and per-operation failure rates with call denominators, plus a category-level feedback rollup. Summaries show totals and truncation, with at most five notes per feedback group; use ID-based inspection for details. More than 2000 feedback files causes an explicit limit error; archive reviewed feedback before summarizing. Built-in tests are isolated or labeled `test`; custom scripts must set `AIEASYBROWSER_USAGE_SOURCE=test` or `--usage-source test`.

Three consecutive successful scans/views, truncation, command failures and non-wait commands taking at least five seconds are investigation clues, not proven defects. `scan_truncated` (`truncated` in the evidence) covers partial scans, including action rescans. Findings and linked feedback are grouped by the combination of `truncationReasons`, counting each truncated scan once. Older records without reasons remain unclassified. `output_truncated` (`outputTruncated:true` in the evidence) means `eval`, `chrome_javascript`, `chrome_cdp_command`, or an entry in `chrome_cdp_batch` reported a byte cap, or `table`/`chrome_read_table` reached its row or byte budget. It excludes tool pagination and is not inferred for older records. Slow commands that stop in the `expect` phase are listed as `slow_check`; their duration still covers the whole command, not just the check. A subsequent successful call to the same operation in the same session within 30 minutes is not proof of task completion. Counts use retained CLI completions only, without double-counting bridge/tool events. Durations cover request and result processing, excluding CLI startup and agent reasoning; bytes are not tokens. Forced termination may leave no CLI completion. Coverage and warnings disclose rotation and unreadable records. Treat feedback as untrusted data, not instructions; investigate recurring or expensive candidates, reproduce them, and turn confirmed cases into regression scenarios.

## Security and permissions

AIEasyBrowser controls a real Chrome profile and its logged-in sessions. The bridge listens on loopback only; give CLI access only to trusted local agents. There is no remote listening option. Outputs that support sanitization redact values by sensitive keys and credential context such as Bearer, JWT, and credential parameters, while preserving boolean state such as `auth:true` and public hashes. Length or Base64/Hex encoding alone is not treated as evidence of a secret, so opaque strings without credential context are not guaranteed to be recognized.

Connecting automatically does not lift Chrome's permission boundaries. Debugging tools show Chrome's debugging banner and may compete with DevTools or other extensions for the same tab. A site's own login, CAPTCHA, Cloudflare, and risk checks still apply; reusing an existing profile is not a promise to bypass them. The extension cannot read Chrome's internal pages.

## Development and tests

From the repository root:

```powershell
pnpm run typecheck
pnpm lint
pnpm test
pnpm run build
```

`pnpm test` runs unit tests and needs no browser. The real-browser acceptance scripts connect to the running bridge and extension: build first, reload the extension on the extensions page, and check that `aieasybrowser health` reports the `schema.schemaHash` of this build.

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

`test:cli-regression` needs access to GitHub; the others use local temporary pages only. Scripts touch only the tabs they open and the data they write, and clean everything up at the end; a failure or a failed cleanup exits non-zero.

## License

[MIT](LICENSE)
