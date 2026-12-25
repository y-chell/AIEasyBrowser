import { Command, InvalidArgumentError, Option } from 'commander';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import { BRIDGE_VERSION, getBridgeBaseUrl, getBridgeAuthHeaders } from '../constant';
import {
  BrowserCommandError,
  browserFailure,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_SCAN_BUDGET,
  FIND_BUDGET,
  SCAN_LIMITS,
  scanBudgetError,
  type BrowserCommandResponse,
} from './protocol';
import { recordUsage, usageScope, usageSourceSchema, uuidSchema } from './usage';
import {
  collectInsights,
  readFeedback,
  readUsageEvidence,
  renderInsights,
  saveFeedback,
} from './insights';

export const BROWSER_COMMAND_NAMES = new Set([
  'health',
  'tabs',
  'use',
  'open',
  'scan',
  'find',
  'table',
  'view',
  'act',
  'click',
  'fill',
  'select',
  'press',
  'wait',
  'eval',
  'tools',
  'describe',
  'call',
  'session',
  'feedback',
  'insights',
]);

export function parseInteger(value: string, min: number, max: number): number {
  if (!/^\d+$/.test(value))
    throw new InvalidArgumentError(`Expected an integer between ${min} and ${max}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new InvalidArgumentError(`Expected an integer between ${min} and ${max}`);
  }
  return number;
}

function scanBudgetOptions(command: Command, defaults?: typeof DEFAULT_SCAN_BUDGET) {
  for (const key of ['limit', 'text'] as const) {
    const { min, max, unit } = SCAN_LIMITS[key];
    const argument = key === 'limit' ? 'controls' : 'blocks';
    const note = key === 'text' ? ' (0 omits text, counts blocks rather than characters)' : '';
    const inherited = defaults
      ? ''
      : `, defaults to the scan setting or ${DEFAULT_SCAN_BUDGET[key]}`;
    command.option(
      `--${key} <${argument}>`,
      `Maximum ${unit} for this scan, ${min}..${max}${note}${inherited}`,
      (value) => {
        try {
          return parseInteger(value, min, max);
        } catch (error) {
          if (!(error instanceof InvalidArgumentError)) throw error;
          const numeric = /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value));
          throw scanBudgetError(key, numeric ? Number(value) : value);
        }
      },
      defaults?.[key],
    );
  }
  return command;
}

export function readCliInput(value: string): string {
  if (!value.startsWith('@')) return value;
  try {
    return fs.readFileSync(value === '@-' ? 0 : value.slice(1), 'utf8');
  } catch (error) {
    throw new BrowserCommandError(
      'INVALID_ARGUMENT',
      `Cannot read input: ${(error as Error).message}`,
    );
  }
}

export function parseCliJson(value: string): unknown {
  try {
    return JSON.parse(readCliInput(value));
  } catch (error) {
    if (error instanceof BrowserCommandError) throw error;
    throw new BrowserCommandError('INVALID_ARGUMENT', `Invalid JSON: ${(error as Error).message}`);
  }
}

export function getBrowserEndpoint(value?: string): string {
  const endpoint = value ?? getBridgeBaseUrl();
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new BrowserCommandError(
      'INVALID_ARGUMENT',
      '--url must be an absolute loopback HTTP URL',
    );
  }
  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== 'http:' ||
    !(
      hostname === 'localhost' ||
      hostname === '[::1]' ||
      (isIP(hostname) === 4 && hostname.startsWith('127.'))
    ) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['/', '/browser'].includes(url.pathname)
  ) {
    throw new BrowserCommandError(
      'INVALID_ARGUMENT',
      '--url must be a loopback HTTP URL with no credentials, query, or fragment',
    );
  }
  return new URL('/browser', url).href;
}

export function browserExitCode(response: BrowserCommandResponse): number {
  if (response.ok) return 0;
  if (response.error?.code === 'INVALID_ARGUMENT') return 2;
  if (
    [
      'CONNECTION_FAILED',
      'BRIDGE_UNAVAILABLE',
      'HTTP_ERROR',
      'INVALID_RESPONSE',
      'FORBIDDEN',
      'UNAUTHORIZED',
    ].includes(response.error?.code || '')
  )
    return 4;
  if (response.error?.code === 'CANCELLED') return 130;
  return 3;
}

export async function requestBrowserCommand(
  payload: Record<string, unknown>,
  options: { url?: string; timeout?: number },
  signal?: AbortSignal,
): Promise<BrowserCommandResponse> {
  const endpoint = getBrowserEndpoint(options.url);
  const controller = new AbortController();
  const cancelled = () =>
    controller.abort(new BrowserCommandError('CANCELLED', 'CLI command cancelled'));
  signal?.addEventListener('abort', cancelled, { once: true });
  if (signal?.aborted) cancelled();
  // Give the server time to return its phase and completed-action count before the client deadline.
  const timer = setTimeout(
    () =>
      controller.abort(
        new BrowserCommandError(
          'CONNECTION_FAILED',
          'Bridge did not reply before the client deadline; any sent action may have completed',
        ),
      ),
    (options.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS) + 1_500,
  );
  try {
    controller.signal.throwIfAborted();
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getBridgeAuthHeaders() },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await response.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        ...browserFailure('INVALID_RESPONSE', `Bridge returned non-JSON HTTP ${response.status}`),
        actionStatus: 'unknown',
      };
    }
    if (data && typeof data === 'object') {
      const payload = data as BrowserCommandResponse;
      const valid =
        payload.ok === true
          ? Object.prototype.hasOwnProperty.call(payload, 'result')
          : payload.ok === false &&
            typeof payload.error?.code === 'string' &&
            typeof payload.error.message === 'string';
      if (valid && (response.ok || payload.ok === false)) {
        const requestId = uuidSchema.safeParse(response.headers.get('x-aieasybrowser-request-id'));
        return requestId.success ? { ...payload, requestId: requestId.data } : payload;
      }
      if (response.ok) {
        return {
          ...browserFailure('INVALID_RESPONSE', 'Bridge returned an invalid browser response'),
          actionStatus: 'unknown',
        };
      }
    }
    const message = (data as { error?: { message?: string } })?.error?.message;
    return {
      ...browserFailure(
        'HTTP_ERROR',
        message || `Bridge returned HTTP ${response.status} without a browser response`,
      ),
      actionStatus: 'unknown',
    };
  } catch (error) {
    const cause = controller.signal.aborted ? controller.signal.reason : error;
    return {
      ...browserFailure(
        cause instanceof BrowserCommandError ? cause.code : 'CONNECTION_FAILED',
        cause instanceof Error ? cause.message : String(cause),
      ),
      actionStatus: 'unknown',
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancelled);
  }
}

// CLI stdout is text, not an image attachment channel. Keep screenshot bytes out
// of the model's text context and hand the host's image reader a temporary file.
export function materializeView(response: BrowserCommandResponse): BrowserCommandResponse {
  if (!response.ok) return response;
  const result = response.result as Record<string, unknown> | undefined;
  const extensions: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
  };
  const mimeType = typeof result?.mimeType === 'string' ? result.mimeType : '';
  const data = result?.base64Data;
  if (
    !extensions[mimeType] ||
    typeof data !== 'string' ||
    !data.length ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
  ) {
    return {
      ...browserFailure('INVALID_RESPONSE', 'Screenshot returned no supported image bytes'),
      session: response.session,
      phase: 'view',
    };
  }
  let directory: string | undefined;
  try {
    directory = fs.mkdtempSync(join(tmpdir(), 'aieasybrowser-view-'));
    const imagePath = join(directory, `page.${extensions[mimeType]}`);
    fs.writeFileSync(imagePath, Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 });
    const { base64Data: _data, base64Length: _length, ...metadata } = result!;
    return {
      ...response,
      result: {
        ...metadata,
        imagePath,
        temporary: true,
        next: 'Open imagePath with the host image reader to see the page pixels; this is a browser screenshot, not an original-image download.',
      },
    };
  } catch (error) {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    return {
      ...browserFailure(
        'OUTPUT_WRITE_FAILED',
        `Cannot save temporary view: ${(error as Error).message}`,
      ),
      session: response.session,
      phase: 'view',
    };
  }
}

export function materializeWorkflowView(response: BrowserCommandResponse): BrowserCommandResponse {
  const result = response.result as Record<string, unknown> | undefined;
  if (!response.ok || !result?.view) return response;
  const image = materializeView({ ok: true, session: response.session, result: result.view });
  if (!image.ok) {
    return {
      ...image,
      actionStatus: 'completed',
      completed: result.completed as number,
    };
  }
  return { ...response, result: { ...result, view: image.result } };
}

export async function recordRejectedUsage(
  program: Command,
  response: BrowserCommandResponse,
): Promise<void> {
  const name = program.args[0];
  if (!BROWSER_COMMAND_NAMES.has(name) || ['feedback', 'insights'].includes(name)) return;
  response.requestId ??= randomUUID();
  const options = program.opts();
  try {
    let endpoint = 'invalid';
    try {
      endpoint = getBrowserEndpoint(options.url);
    } catch {
      /* No connection was attempted. */
    }
    await recordUsage(
      {
        command: ['click', 'fill', 'select', 'press'].includes(name) ? 'act' : name,
        tool: name === 'call' ? program.args[1] : undefined,
      },
      response,
      {
        session: options.session || 'default',
        endpoint,
        source: options.usageSource === 'test' ? 'test' : 'live',
        durationMs: 0,
        outputBytes: Buffer.byteLength(JSON.stringify(response) + '\n'),
        commandName: name,
      },
    );
  } catch {
    process.stderr.write('[aieasybrowser] usage recording failed; argument error unchanged\n');
  }
}

export function registerBrowserCommands(program: Command): void {
  program
    .option('--session <name>', 'Named browser task session', 'default')
    .addOption(
      new Option('--usage-source <source>', 'Classify usage records')
        .choices(['live', 'test'])
        .env('AIEASYBROWSER_USAGE_SOURCE')
        .default('live'),
    )
    .option('--url <url>', 'Loopback bridge URL (default: configured host/port)')
    .option(
      '--timeout <ms>',
      'Overall deadline, 1..120000 ms (default: 60000; background open readiness: 30000 unless set)',
      (value) => parseInteger(value, 1, 120_000),
    );

  const run = async (command: Command, payload: Record<string, unknown>) => {
    const options = command.optsWithGlobals();
    const started = performance.now();
    const endpoint = getBrowserEndpoint(options.url);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      let response = await requestBrowserCommand(
        { ...payload, session: options.session, timeoutMs: options.timeout },
        options,
        controller.signal,
      );
      const requestId = response.requestId ?? randomUUID();
      if (payload.command === 'health' && response.ok) {
        const health = response.result as {
          bridge?: { version?: string };
          extension?: { version?: string };
        };
        const mismatch = [health?.bridge?.version, health?.extension?.version].some(
          (version) => version && version !== BRIDGE_VERSION,
        );
        response.result = {
          ...health,
          cliVersion: BRIDGE_VERSION,
          ...(mismatch
            ? {
                versionWarning:
                  'CLI, bridge and extension versions differ. Load the matching build and reload the extension before using new commands. Reload clears sessions.',
              }
            : {}),
        };
      }
      if (payload.command === 'view') response = materializeView(response);
      else if (payload.view === true) response = materializeWorkflowView(response);
      response.requestId = requestId;
      const output = `${JSON.stringify(response)}\n`;
      // Usage recording cannot turn a completed browser mutation into a failed action.
      try {
        await recordUsage(payload, response, {
          session: options.session,
          endpoint,
          source: usageSourceSchema.parse(options.usageSource),
          durationMs: performance.now() - started,
          outputBytes: Buffer.byteLength(output),
          commandName: command.name(),
        });
      } catch {
        process.stderr.write('[aieasybrowser] usage recording failed; browser result unchanged\n');
      }
      process.stdout.write(output);
      process.exitCode = browserExitCode(response);
    } finally {
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
  };
  const expectation = (options: { expect?: string; expectText?: string }) => {
    if (options.expect !== undefined && options.expectText !== undefined)
      throw new InvalidArgumentError('Choose either --expect or --expect-text');
    if (options.expectText !== undefined) {
      if (!options.expectText.trim())
        throw new InvalidArgumentError('--expect-text must not be blank');
      return { kind: 'text', text: options.expectText };
    }
    return options.expect === undefined ? undefined : parseCliJson(options.expect);
  };
  const actionOptions = (command: Command) =>
    scanBudgetOptions(command)
      .option('--expect <json>', 'Postcondition JSON or @file/@-')
      .option('--expect-text <text>', 'Wait for visible page text after the action')
      .option('--changes', 'Rescan but return changes instead of a full page; not with --no-scan')
      .option('--view', 'Return a viewport screenshot after the postcondition')
      .option('--no-scan', 'Do not return a new scan; old refs still expire');
  const act = (command: Command, actions: unknown[]) =>
    run(command, {
      command: 'act',
      actions,
      scan: command.opts().scan,
      limit: command.opts().limit,
      text: command.opts().text,
      ...(command.opts().view ? { view: true } : {}),
      ...(command.opts().changes ? { changesOnly: true } : {}),
      expect: expectation(command.opts()),
    });

  program
    .command('health')
    .description('Check the extension and CLI bridge')
    .action((_options, command) => run(command, { command: 'health' }));
  program
    .command('tabs')
    .description('List browser tabs')
    .option('--match <text>', 'Filter title/URL')
    .action((options, command) => run(command, { command: 'tabs', match: options.match }));
  program
    .command('use <tabId>')
    .description('Select an existing tab without changing browser focus')
    .option('--focus', 'Activate the tab and focus its window')
    .action((tabId, options, command) =>
      run(command, {
        command: 'use',
        tabId: parseInteger(tabId, 1, Number.MAX_SAFE_INTEGER),
        focus: Boolean(options.focus),
      }),
    );
  scanBudgetOptions(program.command('open <url>'), DEFAULT_SCAN_BUDGET)
    .description('Open/reuse a URL; --expect waits for readiness and returns a fresh scan')
    .option('--current', 'Navigate the selected tab instead of opening/reusing another tab')
    .option('--background', 'Do not activate the tab or focus its window')
    .option(
      '--expect <json>',
      'After navigation commits, wait for this condition (JSON or @file/@-)',
    )
    .option('--expect-text <text>', 'Wait for page text after navigation commits')
    .option('--find <name>', 'Filter the post-readiness scan by control name before limiting')
    .option('--no-scan', 'Omit the scan after --expect')
    .option('--selector <css>', 'Scan one unique top-frame container after --expect')
    .action((url, options, command) =>
      run(command, {
        command: 'open',
        url,
        current: Boolean(options.current),
        background: Boolean(options.background),
        expect: expectation(options),
        find: options.find === undefined ? undefined : { name: options.find },
        scan: options.scan,
        selector: options.selector,
        limit: options.limit,
        text: options.text,
      }),
    );
  scanBudgetOptions(program.command('find [name]'), FIND_BUDGET)
    .description(
      'Find controls by text or label before limiting. Returns fresh refs, never clicks.',
    )
    .option('--role <role>', 'Exact role, e.g. button, textbox, combobox, link')
    .option('--context <text>', 'Nearby field label, item heading or row header contains text')
    .option('--exact', 'Match the whole name, ignoring case and repeated whitespace')
    .option('--selector <css>', 'Search one unique container in the frame document')
    .option('--frame <id>', 'Search one frame', (value) =>
      parseInteger(value, 0, Number.MAX_SAFE_INTEGER),
    )
    .addHelpText(
      'after',
      '\nExample: aieasybrowser --session demo find Edit --role button --context Alex --exact',
    )
    .action((name, options, command) =>
      run(command, {
        command: 'scan',
        find: { name, role: options.role, context: options.context, exact: options.exact },
        frameId: options.frame,
        selector: options.selector,
        limit: options.limit,
        text: options.text,
      }),
    );
  scanBudgetOptions(program.command('scan'), DEFAULT_SCAN_BUDGET)
    .description('Return bounded page information and versioned refs')
    .option('--selector <css>', 'Scan one unique container in --frame (default: top frame)')
    .option('--frame <id>', 'Scan one frame', (value) =>
      parseInteger(value, 0, Number.MAX_SAFE_INTEGER),
    )
    .action((options, command) =>
      run(command, {
        command: 'scan',
        selector: options.selector,
        limit: options.limit,
        text: options.text,
        frameId: options.frame,
      }),
    );
  program
    .command('table <selector>')
    .description('Read one native HTML table with columns, rows and loaded-DOM coverage')
    .option(
      '--frame <id>',
      'Frame ID (default: top frame)',
      (value) => parseInteger(value, 0, Number.MAX_SAFE_INTEGER),
      0,
    )
    .option(
      '--rows <n>',
      'Maximum complete rows, 1..1000',
      (value) => parseInteger(value, 1, 1000),
      100,
    )
    .option(
      '--bytes <n>',
      'Result UTF-8 byte budget, 1024..262144',
      (value) => parseInteger(value, 1024, 262144),
      65536,
    )
    .action((selector, options, command) =>
      run(command, {
        command: 'table',
        selector,
        frameId: options.frame,
        maxRows: options.rows,
        maxBytes: options.bytes,
      }),
    );
  program
    .command('view')
    .description(
      'See page pixels as a temporary image for the host image reader; no original-image downloads',
    )
    .option('--selector <css>', 'Capture one image or page region using its CSS selector')
    .option('--full', 'Capture the full rendered page (lazy images may still need scrolling)')
    .action((options, command) => {
      if (options.selector && options.full)
        throw new InvalidArgumentError('Choose either --selector or --full');
      return run(command, {
        command: 'view',
        selector: options.selector,
        fullPage: Boolean(options.full),
      });
    });
  actionOptions(
    program
      .command('act <json>')
      .description('Run up to 100 ordered click/fill/select/press actions, check, and rescan')
      .addHelpText(
        'after',
        `\nUse refs from one scan. Each action needs op. Example:\naieasybrowser --session demo act '[{"op":"fill","ref":"<field>","value":"tea"},{"op":"click","ref":"<button>"}]' --expect-text Results --changes`,
      ),
  ).action((json, _options, command) => {
    const parsed = parseCliJson(json);
    return act(command, Array.isArray(parsed) ? parsed : [parsed]);
  });
  actionOptions(program.command('click <ref>').description('Click a ref from the latest scan'))
    .option('--double', 'Double-click the element')
    .option('--trusted', 'Send trusted mouse input to the visible target')
    .action((ref, options, command) =>
      act(command, [
        {
          op: 'click',
          ref,
          double: Boolean(options.double),
          ...(options.trusted ? { trusted: true } : {}),
        },
      ]),
    );
  actionOptions(
    program
      .command('fill <ref> <value>')
      .description('Fill a control; value is a string unless --json-value is used'),
  )
    .option('--json-value', 'Parse value as a JSON string, number, or boolean')
    .action((ref, value, options, command) =>
      act(command, [{ op: 'fill', ref, value: options.jsonValue ? parseCliJson(value) : value }]),
    );
  actionOptions(
    program
      .command('select <ref> <value>')
      .description('Select an exact option value or label in a native or ARIA dropdown'),
  ).action((ref, value, _options, command) => act(command, [{ op: 'select', ref, value }]));
  actionOptions(
    program
      .command('press <keys>')
      .description('Press keys in the scanned frame (for example Enter or Ctrl+A)'),
  )
    .option('--frame <id>', 'Target scanned frame', (value) =>
      parseInteger(value, 0, Number.MAX_SAFE_INTEGER),
    )
    .option('--trusted', 'Send trusted CDP key events to the focused element')
    .action((keys, options, command) =>
      act(command, [
        {
          op: 'press',
          keys,
          frameId: options.frame,
          ...(options.trusted ? { trusted: true } : {}),
        },
      ]),
    );
  scanBudgetOptions(program.command('wait <json>'))
    .description('Wait for an explicit condition and rescan')
    .option('--frame <id>', 'Target frame', (value) =>
      parseInteger(value, 0, Number.MAX_SAFE_INTEGER),
    )
    .option('--no-scan', 'Return only the condition result')
    .action((json, options, command) =>
      run(command, {
        command: 'wait',
        condition: parseCliJson(json),
        frameId: options.frame,
        scan: options.scan,
        limit: options.limit,
        text: options.text,
      }),
    );
  program
    .command('eval <code>')
    .description('Execute JS or @file/@- in the selected tab; expires refs')
    .option('--frame <id>', 'Target frame', (value) =>
      parseInteger(value, 0, Number.MAX_SAFE_INTEGER),
    )
    .action((code, options, command) =>
      run(command, { command: 'eval', code: readCliInput(code), frameId: options.frame }),
    );
  program
    .command('tools [query]')
    .description('Discover advanced tools without loading their schemas')
    .action((query, _options, command) => run(command, { command: 'tools', query }));
  program
    .command('describe <tool>')
    .description('Return one advanced tool schema')
    .action((tool, _options, command) => run(command, { command: 'describe', tool }));
  program
    .command('call <tool> [json]')
    .description('Call an advanced browser tool with JSON or @file/@-; expires refs')
    .option('--expect <json>', 'Postcondition JSON or @file/@- in the tool target tab')
    .option('--expect-text <text>', 'Wait for text in the tool target tab')
    .option('--view', 'Return a viewport screenshot after the postcondition')
    .action((tool, json, options, command) =>
      run(command, {
        command: 'call',
        tool,
        args: json === undefined ? {} : parseCliJson(json),
        expect: expectation(options),
        ...(options.view ? { view: true } : {}),
      }),
    );
  program
    .command('feedback <json>')
    .description('Save local task feedback and recent call evidence (JSON or @file/@-)')
    .action((json, _options, command) => {
      const options = command.optsWithGlobals();
      const result = saveFeedback(
        parseCliJson(json),
        usageScope(options.session, getBrowserEndpoint(options.url)),
        usageSourceSchema.parse(options.usageSource),
      );
      process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
      process.exitCode = 0;
    });
  program
    .command('insights')
    .description('Summarize local browser usage and agent feedback; no browser connection needed')
    .option('--days <n>', 'Look back 1..365 days', (value) => parseInteger(value, 1, 365), 7)
    .addOption(
      new Option('--source <source>', 'Include live, test, or all records')
        .choices(['live', 'test', 'all'])
        .default('live'),
    )
    .option('--this-session', 'Only the current workspace and named session')
    .option(
      '--limit <n>',
      'Maximum finding/feedback groups, 1..200',
      (value) => parseInteger(value, 1, 200),
      20,
    )
    .option('--feedback <id>', 'Read one saved feedback record and its evidence')
    .option('--request <id>', 'Read a retained call and up to ten nearby calls')
    .option('--json', 'Output structured JSON instead of Markdown')
    .action((options, command) => {
      const globals = command.optsWithGlobals();
      if (options.feedback && options.request)
        throw new BrowserCommandError('INVALID_ARGUMENT', 'Choose either --feedback or --request');
      if (options.request) {
        process.stdout.write(
          JSON.stringify({ ok: true, result: readUsageEvidence(options.request) }) + '\n',
        );
      } else if (options.feedback) {
        const result = readFeedback(options.feedback).records[0];
        process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
      } else {
        const result = collectInsights({
          days: options.days,
          source: options.source,
          limit: options.limit,
          session: options.thisSession
            ? usageScope(globals.session, getBrowserEndpoint(globals.url)).session
            : undefined,
        });
        process.stdout.write(
          options.json ? JSON.stringify({ ok: true, result }) + '\n' : renderInsights(result),
        );
      }
      process.exitCode = 0;
    });
  program
    .command('session')
    .description('Inspect or forget named task sessions')
    .option('--list', 'List sessions')
    .option('--forget', 'Forget this session without closing its tab')
    .action((options, command) => {
      if (options.list && options.forget)
        throw new BrowserCommandError(
          'INVALID_ARGUMENT',
          '--list and --forget are mutually exclusive',
        );
      return run(command, {
        command: 'session',
        mode: options.list ? 'list' : options.forget ? 'forget' : 'show',
      });
    });
}
