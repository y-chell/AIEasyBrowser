import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { Command } from 'commander';
import { BRIDGE_ENV, BRIDGE_VERSION } from '../constant';
import { BrowserCommandService } from './command-service';
import type { NativeMessagingHost } from '../native-messaging-host';
import {
  browserExitCode,
  getBrowserEndpoint,
  parseCliJson,
  parseInteger,
  readCliInput,
  registerBrowserCommands,
  requestBrowserCommand,
  recordRejectedUsage,
} from './cli';
import { readFeedback, readUsage } from './insights';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { getLogFilePath } from '../util/diag-log';
import { usageLogId } from './usage';

jest.mock('./display-awake', () => ({
  ...jest.requireActual<typeof import('./display-awake')>('./display-awake'),
  withDisplayAwake: async (run: () => Promise<unknown>) => run(),
}));

const fetchMock = jest.fn<typeof fetch>();
let stdout: jest.SpiedFunction<typeof process.stdout.write>;
const previousExitCode = process.exitCode;

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ ok: true, result: { fixture: true } }), { status: 200 }),
  );
  jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  process.exitCode = undefined;
});

afterEach(() => {
  jest.restoreAllMocks();
  process.exitCode = previousExitCode;
});

async function parse(argv: string[]) {
  const command = new Command()
    .exitOverride()
    .configureOutput({ writeOut: () => undefined, writeErr: () => undefined });
  registerBrowserCommands(command);
  await command.parseAsync(argv, { from: 'user' });
  return JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
}

function denyLogLock(code: string) {
  const open = fs.openSync.bind(fs);
  jest.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (file === getLogFilePath() + '.lock') throw Object.assign(new Error('denied'), { code });
    return open(file, flags, mode);
  });
}

describe('browser CLI grammar and HTTP transport', () => {
  test.each([BRIDGE_VERSION, '0.0.1'])(
    'health surfaces CLI skew with bridge %s',
    async (version) => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            result: { bridge: { version }, extension: { version: BRIDGE_VERSION } },
          }),
        ),
      );
      await parse(['health']);
      const result = JSON.parse(stdout.mock.calls[0][0] as string).result;
      expect(result.cliVersion).toBe(BRIDGE_VERSION);
      expect(Boolean(result.versionWarning)).toBe(version !== BRIDGE_VERSION);
    },
  );
  test('uses a single filtered scan and logs find without recording its inputs', async () => {
    const requestId = randomUUID();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          requestId,
          result: { truncated: true, truncationReasons: ['text'] },
        }),
      ),
    );
    expect(
      await parse([
        'find',
        'Edit',
        '--role',
        'button',
        '--context',
        'PrivateRow',
        '--exact',
        '--frame',
        '5',
        '--selector',
        'main',
      ]),
    ).toMatchObject({
      command: 'scan',
      find: { name: 'Edit', role: 'button', context: 'PrivateRow', exact: true },
      frameId: 5,
      selector: 'main',
      limit: 8,
      text: 3,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const record = readUsage().records.find((row) => row.requestId === requestId);
    expect(record).toMatchObject({ tool: 'find', truncated: true, truncationReasons: ['text'] });
    expect(JSON.stringify(record)).not.toContain('PrivateRow');
  });
  test('records change-only truncation and check without requesting a second scan', async () => {
    const requestId = randomUUID();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          requestId,
          result: { observation: { truncated: true, truncationReasons: ['controls', 'tables'] } },
        }),
      ),
    );
    expect(await parse(['click', 'ref', '--changes', '--expect-text', 'Saved'])).toMatchObject({
      command: 'act',
      changesOnly: true,
      scan: true,
      expect: { kind: 'text', text: 'Saved' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readUsage().records.find((row) => row.requestId === requestId)).toMatchObject({
      tool: 'click',
      truncated: true,
      truncationReasons: ['controls', 'tables'],
      checkRequested: true,
    });
  });
  test.each([undefined, 1800, 60_000])(
    'preserves an omitted versus explicit background open deadline: %s',
    async (timeoutMs) => {
      const payload = await parse([
        'open',
        'https://fixture.test/new',
        '--background',
        '--expect-text',
        'Ready',
        ...(timeoutMs === undefined ? [] : ['--timeout', String(timeoutMs)]),
      ]);
      expect(payload.timeoutMs).toBe(timeoutMs);
    },
  );
  test.each([true, false])(
    'open forwards readiness options in one request and records scan truncation: %s',
    async (truncated) => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, result: { actionStatus: 'completed', page: { truncated } } }),
        ),
      );
      const before = new Set(readUsage().records.map((row) => row.requestId));
      expect(
        await parse([
          'open',
          'https://fixture.test/new',
          '--background',
          '--expect',
          '{"kind":"element","selector":"#ready"}',
          '--selector',
          'main',
          '--limit',
          '120',
          '--text',
          '30',
        ]),
      ).toMatchObject({
        command: 'open',
        background: true,
        scan: true,
        expect: { kind: 'element', selector: '#ready' },
        selector: 'main',
        limit: 120,
        text: 30,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readUsage().records.filter((row) => !before.has(row.requestId))).toEqual([
        expect.objectContaining({
          tool: 'open',
          checkRequested: true,
          truncated,
          actionStatus: 'completed',
        }),
      ]);
    },
  );
  test('open --no-scan only waits for its explicit condition', async () => {
    expect(
      await parse([
        'open',
        'https://fixture.test/new',
        '--expect',
        '{"kind":"text","text":"Ready"}',
        '--no-scan',
      ]),
    ).toMatchObject({ command: 'open', scan: false, expect: { kind: 'text', text: 'Ready' } });
  });
  test('table is one bounded read request and records output truncation separately from scans', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { truncated: true, coverage: { stopReason: 'max_rows' } },
        }),
      ),
    );
    const before = new Set(readUsage().records.map((row) => row.requestId));
    expect(
      await parse(['table', '#orders', '--frame', '5', '--rows', '20', '--bytes', '4096']),
    ).toMatchObject({
      command: 'table',
      selector: '#orders',
      frameId: 5,
      maxRows: 20,
      maxBytes: 4096,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readUsage().records.filter((row) => !before.has(row.requestId))).toEqual([
      expect.objectContaining({ tool: 'table', outputTruncated: true, truncated: false }),
    ]);
  });
  test('forwards a scoped scan without requiring an explicit frame', async () => {
    expect(await parse(['scan', '--selector', 'main > section'])).toMatchObject({
      command: 'scan',
      selector: 'main > section',
      limit: 40,
      text: 10,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  test.each([true, false])(
    'records table tool truncation only when reported: %s',
    async (truncated) => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ ok: true, result: { truncated } })),
      );
      const before = new Set(readUsage().records.map((row) => row.requestId));
      await parse(['call', 'chrome_read_table', '{"selector":"#orders"}']);
      const records = readUsage().records.filter((row) => !before.has(row.requestId));
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ tool: 'call:chrome_read_table', truncated: false });
      expect(records[0].outputTruncated).toBe(truncated ? true : undefined);
    },
  );
  test('a locked usage log does not change or replay a completed browser result', async () => {
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const lock = getLogFilePath() + '.lock';
    fs.writeFileSync(lock, 'fixture');
    try {
      await parse(['act', '[{"op":"click","ref":"fixture"}]', '--no-scan']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(stdout.mock.calls[0][0] as string).ok).toBe(true);
      expect(process.exitCode).toBe(0);
      expect(
        stderr.mock.calls.some(([message]) => String(message).includes('log write failed')),
      ).toBe(true);
    } finally {
      fs.unlinkSync(lock);
    }
  });
  test.each(['EPERM', 'EACCES', 'EROFS', 'ERR_ACCESS_DENIED'])(
    'a restricted CLI sends only a sanitized completion to its bridge on %s',
    async (code) => {
      denyLogLock(code);
      const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const requestId = randomUUID();
      fetchMock
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              ok: true,
              requestId,
              result: { actionStatus: 'completed', completed: 1, page: { truncated: true } },
            }),
          ),
        )
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      await parse([
        '--url',
        'http://127.0.0.1:23456',
        '--session',
        'PRIVATE_SESSION',
        'fill',
        'PRIVATE_REF',
        'PRIVATE_VALUE',
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [url, options] = fetchMock.mock.calls[1];
      expect(String(url)).toBe('http://127.0.0.1:23456/usage');
      expect(options).toMatchObject({
        method: 'POST',
        redirect: 'error',
        headers: { 'x-aieasybrowser-log-id': usageLogId() },
      });
      expect(JSON.parse(options?.body as string)).toMatchObject({
        tool: 'fill',
        requestId,
        actionStatus: 'completed',
        completed: 1,
        truncated: true,
        outputBytes: Buffer.byteLength(stdout.mock.calls[0][0] as string),
        source: 'test',
      });
      expect(options?.body).not.toContain('PRIVATE_');
      expect(options?.body).not.toContain(process.cwd());
      expect(stderr).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(0);
    },
  );
  test.each([false, true])(
    'reports an unsuccessful usage write without replaying a click (offline: %s)',
    async (offline) => {
      denyLogLock('EPERM');
      const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      fetchMock.mockResolvedValueOnce(
        new Response('{"ok":true,"result":{"completed":1,"actionStatus":"completed"}}'),
      );
      if (offline) fetchMock.mockRejectedValueOnce(new Error('offline'));
      else fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
      await parse(['click', 'fixture']);
      expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        '/browser',
        '/usage',
      ]);
      expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
        ok: true,
        result: { completed: 1 },
      });
      expect(stderr.mock.calls[0][0]).toContain(offline ? 'offline' : 'HTTP 500');
      expect(process.exitCode).toBe(0);
    },
  );
  test('retains the server correlation ID in CLI output and logs exactly one completion', async () => {
    const requestId = randomUUID();
    fetchMock.mockResolvedValue(
      new Response('{"ok":true,"result":{"truncated":true}}', {
        headers: { 'x-aieasybrowser-request-id': requestId },
      }),
    );
    const before = readUsage().records.length;
    await parse(['scan']);
    expect(JSON.parse(stdout.mock.calls[0][0] as string).requestId).toBe(requestId);
    const rows = readUsage().records;
    expect(rows).toHaveLength(before + 1);
    expect(rows.find((row) => row.requestId === requestId)).toMatchObject({
      tool: 'scan',
      truncated: true,
      source: 'test',
    });
  });
  test('captures connection failures without sending a second request', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    const before = new Set(readUsage().records.map((row) => row.requestId));
    await parse(['health']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readUsage().records.filter((row) => !before.has(row.requestId))).toEqual([
      expect.objectContaining({
        requestId: JSON.parse(stdout.mock.calls[0][0] as string).requestId,
        ok: false,
        code: 'CONNECTION_FAILED',
        actionStatus: 'unknown',
      }),
    ]);
  });
  test('records final screenshot processing failure while preserving completed action and ID', async () => {
    const requestId = randomUUID();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { actionStatus: 'completed', completed: 1, view: { invalid: true } },
        }),
        { headers: { 'x-aieasybrowser-request-id': requestId } },
      ),
    );
    await parse(['act', '[{"op":"click","ref":"fixture"}]', '--view']);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
      requestId,
      ok: false,
      actionStatus: 'completed',
      completed: 1,
      phase: 'view',
    });
    expect(readUsage().records.find((row) => row.requestId === requestId)).toMatchObject({
      ok: false,
      actionStatus: 'completed',
      completed: 1,
      phase: 'view',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  test('feedback and insights work offline and do not add browser calls', async () => {
    const command = new Command().exitOverride();
    registerBrowserCommands(command);
    await command.parseAsync(
      [
        '--session',
        'offline',
        'feedback',
        '{"goal":"submit","problem":"offline bridge","outcome":"blocked"}',
      ],
      { from: 'user' },
    );
    const saved = JSON.parse(stdout.mock.calls[0][0] as string).result;
    expect(readFeedback(saved.id).records[0].feedback.outcome).toBe('blocked');
    const summary = new Command().exitOverride();
    registerBrowserCommands(summary);
    await summary.parseAsync(['insights', '--json', '--source', 'test'], { from: 'user' });
    expect(
      JSON.parse(stdout.mock.calls[1][0] as string).result.feedback.some(
        (note: { id: string }) => note.id === saved.id,
      ),
    ).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  test('captures CLI argument rejection without persisting raw arguments', async () => {
    const command = new Command().exitOverride().configureOutput({ writeErr: () => undefined });
    registerBrowserCommands(command);
    await expect(
      command.parseAsync(['scan', '--limit', 'PRIVATE_INVALID'], { from: 'user' }),
    ).rejects.toThrow();
    await recordRejectedUsage(command, {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'PRIVATE_INVALID' },
      actionStatus: 'not_started',
    });
    expect(
      readUsage().records.some((row) => row.code === 'INVALID_ARGUMENT' && row.tool === 'scan'),
    ).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  test.each(['http://127.0.0.1:23456', 'https://invalid.test/'])(
    'a sandboxed argument error only reports metadata to a validated local URL: %s',
    async (url) => {
      denyLogLock('EPERM');
      const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const command = new Command().exitOverride().configureOutput({ writeErr: () => undefined });
      registerBrowserCommands(command);
      await expect(
        command.parseAsync(['--url', url, 'open', 'https://private.test', '--text', '2400'], {
          from: 'user',
        }),
      ).rejects.toThrow();
      const requestId = randomUUID();
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await recordRejectedUsage(command, {
        ok: false,
        requestId,
        error: { code: 'INVALID_ARGUMENT', message: 'PRIVATE_INVALID' },
        actionStatus: 'not_started',
      });
      if (url.includes('invalid.test')) {
        expect(fetchMock).not.toHaveBeenCalled();
        expect(stderr).toHaveBeenCalled();
        return;
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [target, options] = fetchMock.mock.calls[0];
      expect(String(target)).toBe(`${url}/usage`);
      expect(JSON.parse(options?.body as string)).toMatchObject({
        requestId,
        tool: 'open',
        code: 'INVALID_ARGUMENT',
        actionStatus: 'not_started',
      });
      expect(options?.body).not.toMatch(/private/i);
      expect(stderr).not.toHaveBeenCalled();
    },
  );
  test('does not interpret an arbitrary raw tool view property as a workflow screenshot', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { view: 'page-data' } })),
    );
    await parse(['call', 'chrome_javascript', '{"code":"return {view: \\"page-data\\"}"}']);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toEqual({
      ok: true,
      requestId: expect.any(String),
      result: { view: 'page-data' },
    });
  });
  test.each([
    ['call', 'chrome_computer', '{"action":"left_click","coordinates":{"x":1,"y":2}}'],
    ['act', '[{"op":"click","ref":"r1"}]'],
  ])('parses --expect and --view for %s', async (...args) => {
    const expectCondition = { kind: 'title', value: 'done' };
    expect(
      await parse([...args, '--expect', JSON.stringify(expectCondition), '--view']),
    ).toMatchObject({
      view: true,
      expect: expectCondition,
    });
  });
  test('prints one JSON INVALID_ARGUMENT response and exits 2 for rejected advanced input', async () => {
    const send = jest.fn<NativeMessagingHost['sendRequestToExtensionAndWait']>();
    const service = new BrowserCommandService(
      () => ({ sendRequestToExtensionAndWait: send }) as unknown as NativeMessagingHost,
    );
    fetchMock.mockImplementation(async (_url, options) => {
      const response = await service.execute(
        JSON.parse(options?.body as string),
        new AbortController().signal,
      );
      return new Response(JSON.stringify(response), { status: response.ok ? 200 : 400 });
    });
    await parse(['call', 'chrome_cdp_batch', '{"commands":[{}]}']);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('args/commands/0/method'),
      },
      actionStatus: 'not_started',
      completed: 0,
    });
    expect(process.exitCode).toBe(2);
    expect(send).not.toHaveBeenCalled();
  });

  test.each([
    ['http://127.0.0.1:12307', 'http://127.0.0.1:12307/browser'],
    ['http://localhost:12307/browser', 'http://localhost:12307/browser'],
    ['http://[::1]:12307/', 'http://[::1]:12307/browser'],
    ['http://127.0.0.2:12307', 'http://127.0.0.2:12307/browser'],
  ])('accepts loopback bridge URL %s', (input, expected) => {
    expect(getBrowserEndpoint(input)).toBe(expected);
  });
  test.each([
    'http://localhost.evil.test:12307',
    'http://192.0.2.1:12307',
    'https://localhost:12307',
    'http://user:secret@localhost:12307',
    'http://localhost:12307/mcp?profile=full',
    'not a URL',
  ])('rejects non-CLI URL %s before connecting', (url) => {
    expect(() => getBrowserEndpoint(url)).toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  test('preserves a configured port error instead of disguising it as a --url error', () => {
    const previous = process.env[BRIDGE_ENV.PORT];
    try {
      process.env[BRIDGE_ENV.PORT] = '123abc';
      expect(() => getBrowserEndpoint()).toThrow('AIEASYBROWSER_PORT must be an integer');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(getBrowserEndpoint('http://127.0.0.1:12307')).toBe('http://127.0.0.1:12307/browser');
    } finally {
      if (previous === undefined) delete process.env[BRIDGE_ENV.PORT];
      else process.env[BRIDGE_ENV.PORT] = previous;
    }
  });

  test.each([
    ['0', 0, 80, 0],
    ['200', 1, 200, 200],
    ['01', 1, 200, 1],
  ] as const)('parses an integer %s', (input, min, max, expected) =>
    expect(parseInteger(input, min, max)).toBe(expected),
  );
  test.each(['-1', '1.5', '1ms', ' 1', '+1', '201'])('rejects integer input %j', (value) => {
    expect(() => parseInteger(value, 0, 200)).toThrow();
  });
  test('preserves JSON scalar types, raw strings, and exact file/stdin bytes', () => {
    expect(parseCliJson('false')).toBe(false);
    expect(parseCliJson('"false"')).toBe('false');
    expect(readCliInput('return "\\r\\n"')).toBe('return "\\r\\n"');
    const reader = jest.spyOn(require('node:fs'), 'readFileSync');
    reader.mockReturnValue('{"value":"line\\r\\n\\u4e2d"}');
    expect(parseCliJson('@fixture.json')).toEqual({ value: 'line\r\n\u4e2d' });
    expect(reader).toHaveBeenCalledWith('fixture.json', 'utf8');
    expect(parseCliJson('@-')).toEqual({ value: 'line\r\n\u4e2d' });
    expect(reader).toHaveBeenCalledWith(0, 'utf8');
    reader.mockImplementation(() => {
      throw new Error('ENOENT fixture');
    });
    expect(() => readCliInput('@missing.json')).toThrow('Cannot read input: ENOENT fixture');
    expect(() => parseCliJson('{not-json}')).toThrow('Invalid JSON');
  });

  test('uses one direct request and one JSON stdout response for a whole action/check/scan command', async () => {
    const payload = await parse([
      '--session',
      'github',
      '--url',
      'http://127.0.0.1:12307',
      'act',
      '[{"op":"fill","ref":"v.1.1","value":"search"}]',
      '--expect',
      '{"kind":"text","text":"result"}',
    ]);
    expect(payload).toMatchObject({
      command: 'act',
      session: 'github',
      actions: [{ op: 'fill', value: 'search' }],
      expect: { kind: 'text', text: 'result' },
      scan: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:12307/browser');
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toEqual({
      ok: true,
      requestId: expect.any(String),
      result: { fixture: true },
    });
    expect(process.exitCode).toBe(0);
  });

  test('supports globals after subcommands and distinguishes a string false from a boolean', async () => {
    let payload = await parse(['fill', 'ref', 'false', '--session', 'task']);
    expect(payload.actions[0].value).toBe('false');
    expect(payload.session).toBe('task');
    fetchMock.mockClear();
    payload = await parse(['fill', 'ref', 'false', '--json-value', '--no-scan']);
    expect(payload.actions[0].value).toBe(false);
    expect(payload.scan).toBe(false);
  });
  test.each([
    ['open', 'https://fixture.test/', '--expect-text', 'Ready'],
    ['scan'],
    ['find', 'Edit'],
    ['act', '[{"op":"click","ref":"r"}]', '--expect-text', 'Subject'],
    ['click', 'r'],
    ['fill', 'r', 'value'],
    ['select', 'r', 'value', '--changes'],
    ['press', 'Enter'],
    ['wait', '{"kind":"text","text":"Ready"}'],
  ])('accepts the same scan budget in %s', async (...args) => {
    expect(await parse([...args, '--limit', '45', '--text', '40'])).toMatchObject({
      limit: 45,
      text: 40,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  test.each([
    [['find', 'Edit', '--limit', '1', '--text', '0'], { limit: 1, text: 0 }],
    [
      ['wait', '{"kind":"text","text":"ok"}', '--limit', '200', '--text', '80'],
      { limit: 200, text: 80 },
    ],
    [['press', 'Enter', '--no-scan', '--text', '0'], { scan: false, text: 0 }],
    [['tabs', '--match', 'github'], { command: 'tabs', match: 'github' }],
    [
      ['open', 'https://fixture.test/', '--expect-text', 'Ready', '--find', 'Save'],
      { command: 'open', expect: { kind: 'text', text: 'Ready' }, find: { name: 'Save' } },
    ],
    [
      ['call', 'chrome_get_web_content', '--expect-text', 'Ready'],
      { command: 'call', expect: { kind: 'text', text: 'Ready' } },
    ],
    [
      ['find', '--role', 'textbox', '--limit', '3'],
      { command: 'scan', find: { role: 'textbox' }, limit: 3 },
    ],
    [['use', '7', '--focus'], { command: 'use', tabId: 7, focus: true }],
    [
      ['open', 'https://fixture.test/', '--background'],
      { command: 'open', background: true, current: false },
    ],
    [
      ['scan', '--limit', '2', '--text', '0', '--frame', '5'],
      { command: 'scan', limit: 2, text: 0, frameId: 5 },
    ],
    [
      ['click', 'ref', '--double'],
      { command: 'act', actions: [{ op: 'click', ref: 'ref', double: true }] },
    ],
    [
      ['press', 'Enter', '--frame', '5'],
      { command: 'act', actions: [{ op: 'press', keys: 'Enter', frameId: 5 }] },
    ],
    [
      ['click', 'ref', '--trusted'],
      { command: 'act', actions: [{ op: 'click', ref: 'ref', double: false, trusted: true }] },
    ],
    [
      ['select', 'ref', 'Next version'],
      { command: 'act', actions: [{ op: 'select', ref: 'ref', value: 'Next version' }] },
    ],
    [
      ['press', 'Enter', '--trusted'],
      { command: 'act', actions: [{ op: 'press', keys: 'Enter', trusted: true }] },
    ],
    [
      ['wait', '{"kind":"url","value":"github.com"}', '--no-scan'],
      { command: 'wait', scan: false },
    ],
    [['eval', 'return 1'], { command: 'eval', code: 'return 1' }],
    [['tools', 'network'], { command: 'tools', query: 'network' }],
    [['describe', 'chrome_clipboard'], { command: 'describe', tool: 'chrome_clipboard' }],
    [
      ['call', 'chrome_clipboard', '{"action":"read_text"}'],
      { command: 'call', args: { action: 'read_text' } },
    ],
    [['session', '--forget'], { command: 'session', mode: 'forget' }],
    [['health'], { command: 'health' }],
  ])('maps CLI %j to the direct browser command', async (argv, expected) => {
    expect(await parse(argv as string[])).toMatchObject(expected);
  });
  test.each([
    ['scan', '--limit', '1.5'],
    ['press', 'Enter', '--text', '-1'],
    ['wait', '{}', '--text', '81'],
    ['click', 'r', '--limit', '201'],
    ['find', 'Edit', '--limit', '0'],
    ['open', 'https://fixture.test/', '--expect-text', '  '],
    ['click', 'r', '--expect-text', 'Ready', '--expect', '{}'],
    ['act', '{bad}'],
    ['session', '--list', '--forget'],
    ['use', '-7'],
    ['fill', 'ref', '{}', '--json-value', '--unknown'],
  ])('rejects invalid CLI grammar %j without connecting', async (...argv) => {
    await expect(parse(argv)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  test.each([
    [true, undefined, 0],
    [false, 'INVALID_ARGUMENT', 2],
    [false, 'BROWSER_ERROR', 3],
    [false, 'CONNECTION_FAILED', 4],
    [false, 'FORBIDDEN', 4],
    [false, 'UNAUTHORIZED', 4],
    [false, 'CANCELLED', 130],
    [false, 'TIMEOUT', 3],
  ] as const)('maps result %s/%s to exit %s', (ok, code, expected) => {
    expect(browserExitCode({ ok, ...(code ? { error: { code, message: 'fixture' } } : {}) })).toBe(
      expected,
    );
  });
  test('returns server failure phases instead of hiding completed actions', async () => {
    const failure = {
      ok: false,
      error: { code: 'BROWSER_ERROR', message: 'assert failed' },
      phase: 'expect',
      actionStatus: 'completed',
      completed: 1,
    };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(failure), { status: 422 }));
    expect(await requestBrowserCommand({ command: 'act' }, {})).toEqual(failure);
  });
  test('reports invalid server JSON, security errors, and network failure explicitly', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>not bridge</html>', { status: 404 }));
    expect(await requestBrowserCommand({ command: 'health' }, {})).toMatchObject({
      error: { code: 'INVALID_RESPONSE' },
    });
    fetchMock.mockResolvedValueOnce(
      new Response('{"error":{"message":"Unauthorized"}}', { status: 401 }),
    );
    expect(await requestBrowserCommand({ command: 'health' }, {})).toMatchObject({
      error: { code: 'HTTP_ERROR', message: 'Unauthorized' },
    });
    fetchMock.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await requestBrowserCommand({ command: 'health' }, {})).toMatchObject({
      error: { code: 'CONNECTION_FAILED' },
      actionStatus: 'unknown',
    });
  });
  test.each([
    [401, 'UNAUTHORIZED'],
    [403, 'FORBIDDEN'],
  ])('preserves a local security failure from HTTP %s', async (status, code) => {
    const failure = {
      ok: false,
      error: { code, message: 'Local bridge denied the request' },
      actionStatus: 'not_started',
    };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(failure), { status }));
    const response = await requestBrowserCommand({ command: 'health' }, {});
    expect(response).toEqual(failure);
    expect(browserExitCode(response)).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  test.each([{ ok: true }, { ok: false }, { unexpected: true }])(
    'rejects malformed success/status payload %j',
    async (payload) => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }));
      expect(await requestBrowserCommand({ command: 'health' }, {})).toMatchObject({
        error: { code: 'INVALID_RESPONSE' },
      });
    },
  );
  test('does not report success when an HTTP error contains ok true', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"ok":true,"result":{}}', { status: 500 }));
    expect(await requestBrowserCommand({ command: 'health' }, {})).toMatchObject({
      error: { code: 'HTTP_ERROR' },
    });
  });
  test('passes cancellation to fetch without retrying the request', async () => {
    fetchMock.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    );
    const controller = new AbortController();
    const pending = requestBrowserCommand({ command: 'eval' }, {}, controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({ error: { code: 'CANCELLED' }, actionStatus: 'unknown' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
