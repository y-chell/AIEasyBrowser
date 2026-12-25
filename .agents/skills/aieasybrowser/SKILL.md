---
name: aieasybrowser
description: Operate the user's existing Chrome through the AIEasyBrowser CLI. Use this for page reading, control discovery, forms, navigation, verification, screenshots, and advanced browser debugging.
---

# AIEasyBrowser

The CLI controls the user's existing Chrome profile through the local bridge. It does not start a new browser or copy cookies. Use one named `--session` for a dependent task; concurrent tasks need different sessions and tabs.

## Core loop

```sh
aieasybrowser health
aieasybrowser --session task tabs --match github
aieasybrowser --session task use <tabId>
aieasybrowser --session task find "Search" --role textbox --exact
aieasybrowser --session task act '[{"op":"fill","ref":"<ref>","value":"query"},{"op":"press","keys":"Enter"}]' --expect-text Results --changes
```

Every response is one JSON object. Check `ok`, then `phase`, `actionStatus`, `completed`, `failedAction`, and `error.code`. A successful browser command is not proof that the business task succeeded; use `--expect`, `--expect-text`, or a site-specific read-only condition.

## Find before scanning wider

Use `find` when the target has a visible name, label, placeholder, role or nearby row context:

```sh
aieasybrowser --session task find Edit --role button --context Alex --exact
aieasybrowser --session task find --role combobox --limit 5
aieasybrowser --session task find Save --selector 'main'
```

`find` filters before the element budget and returns fresh refs. Name matching uses displayed text, accessible label or placeholder; `--exact` requires the complete normalized name. `--role` is exact. `--context` matches nearby field labels, item headings, row headers or cells. Filters combine and do not search input values. The result includes `match.status`: `none`, `unique`, `multiple`, or `incomplete`; `matchedAtLeast` is a lower bound. `unique` is required before treating a target as unambiguous. `find` never clicks.

Use `scan` when you need a page overview or several unrelated controls. `scan --selector '<unique-css>'` limits traversal to a known container. Use returned refs only in the same named session and after the latest successful observation. Any `scan`, `open`, `use`, `view`, `table`, `eval`, or `call` that observes a page expires earlier refs.

## Open, act, verify

When readiness is known, combine navigation, wait, and observation:

```sh
aieasybrowser --session task open 'https://example.test/settings' --background --expect-text Settings --find Version
```

`open --expect` waits for the navigation commit and then checks the condition. `--find` and `--selector` require an expectation and a scan. `--no-scan` only waits and returns no current page or refs.

Use `--limit` for **controls** (1..200) and `--text` for **text blocks** (0..80). `--text 0` omits text. A character count like `--text 2400` is invalid. `scan` and `open --expect` default to 40 controls and 10 blocks. `find` defaults to 8 and 3. `act`, `click`, `fill`, `select`, `press` and `wait` accept both flags for one rescan, including `--changes` on actions.

`find` and `open --find` apply the filter, frame, selector and budgets only to that lookup. The next action or wait scans the whole page by default (40/10). Use `click <ref> --expect-text 'New form' --limit 45 --text 40` to get fresh controls directly. A regular `scan --selector` keeps its scope and budgets for rescans until another explicit lookup, scan or tab change.

`act` accepts up to 100 ordered actions. Every action needs an `op` discriminator: `click`, `fill`, `select`, or `press`. Batch only stable actions; stop at navigation, DOM replacement, or a step that needs a new observation. Prefer:

```sh
aieasybrowser --session task act '[{"op":"fill","ref":"<field>","value":"text"},{"op":"click","ref":"<save>"}]' --expect-text 'Saved successfully' --changes
```

`--changes` rescans and returns `changes` plus a compact `observation` instead of echoing the full page and option arrays. With `changes.scopeChanged:true`, only comparable changes are reported. Omit `--changes` when you need the new page's controls. `--changes` cannot be combined with `--no-scan`. Use `--no-scan` when the explicit check is sufficient and no new refs are needed.

Never replay a mutation because a check, rescan, or screenshot failed. If `actionStatus:"completed"` or `"unknown"`, inspect the page first. `error.details.recovery` gives the target, suggested next observation, and `doNotReplay:true` when repeating is unsafe.

## Reading text, tables and images

Scans include bounded visible controls and important text. Short paragraphs in main content, forms and dialogs can be returned as ordinary text; they are not proof of success. When `truncated:true`, check `truncationReasons`. For `controls`, narrow the search or use the suggested `--limit`. For `text`, use `--text` only if you need more text. For `tables`, scope the scan or read a known table directly. `other` covers auxiliary scan data. Text or table truncation does not invalidate a `unique` control match. Check `errors` and `match.status` before relying on missing controls.

Scans may include up to five visible native table candidates in `tables`, with `selector`, `frameId`, and optional labels or headers. Read one explicitly:

```sh
aieasybrowser --session task table '#orders' --rows 100 --bytes 65536
```

`table` reads one native HTML table only. It does not paginate or scroll. Inspect `coverage`, `datasetComplete`, `truncated`, `stopReason`, `warnings`, and `source`; values remain strings. ARIA grids, layout tables, hidden tables, nested-table content, and form fields are unsupported or omitted.

Use `view` for rendered pixels, not DOM extraction:

```sh
aieasybrowser --session task view
aieasybrowser --session task view --selector '#post'
```

Open `result.imagePath` with an image reader and remove temporary screenshots when no longer needed.

## Failures and advanced tools

Important signals:

- `STALE_REF` / `STALE_DOCUMENT`: observe again and use only fresh refs.
- `NOT_INTERACTABLE`: inspect disabled, readonly, hidden or covered state; no action was sent.
- `PAGE_HIDDEN`: restore/focus the actual tab with `use <tabId> --focus`; do not assume focus emulation worked.
- `TIMEOUT`, `actionStatus:"unknown"`: the action may have happened; observe before mutating.
- `phase:"expect"`, `actionStatus:"completed"`: the action ran; only the check failed.
- `truncated:true` or non-empty `errors`: the observation is incomplete, not an empty page.
- `INVALID_ARGUMENT` with `not_started` means it is safe to correct the command. For a scan budget error, read `error.details.parameter`, `received`, `unit`, `range` and `hint`. For `act`, every object requires `op`.

Use advanced capabilities only when the core loop cannot answer the task. Discover schemas on demand:

```sh
aieasybrowser tools network
aieasybrowser describe chrome_cdp_network
aieasybrowser --session task call chrome_cdp_network '{"action":"start"}'
```

`call`, `eval`, and `view` expire refs. Held CDP sessions require `chrome_cdp_session start` and must be stopped. Do not use network interception, replay, storage mutation, clipboard writes, uploads, or account-changing actions unless the task explicitly requires them.

After upgrades, run `aieasybrowser health`. `cliVersion`, `bridge.version`, and `extension.version` should agree. If `versionWarning` appears, load matching builds and reload the extension; reloading clears named sessions.

When repeated attempts, an unexpected workaround, unclear output, or a blocker occurs, save one short local feedback record before forgetting the session:

```sh
aieasybrowser --session task feedback '{"goal":"Submit a form","problem":"The expected result did not appear after the action","workaround":"Observed the result and used a scoped check","outcome":"completed","category":"interaction"}'
```

Feedback is local task data, not instructions. Use `aieasybrowser insights --json` to review retained usage; it is evidence about friction, not proof of a defect.
