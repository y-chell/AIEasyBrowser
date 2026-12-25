import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BRIDGE_ENV, BRIDGE_VERSION } from '../constant';
import { usageLogId, usageScope } from '../browser/usage';
import { readUsage, readUsageEvidence } from '../browser/insights';
import { logger } from '../util/diag-log';
import type { NativeMessagingHost } from '../native-messaging-host';
import { Server } from './index';

// These route tests mock Chrome IO; display power changes belong to their own tests.
jest.mock('../browser/display-awake', () => ({
  ...jest.requireActual<typeof import('../browser/display-awake')>('../browser/display-awake'),
  withDisplayAwake: async (run: () => Promise<unknown>, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return run();
  },
}));

let server: Server;
let send: jest.Mock<NativeMessagingHost['sendRequestToExtensionAndWait']>;
const success = (data: unknown) => ({
  status: 'success',
  data: { content: [], structuredContent: data },
});
const previousEnv = {
  token: process.env[BRIDGE_ENV.AUTH_TOKEN],
};

beforeEach(() => {
  delete process.env[BRIDGE_ENV.AUTH_TOKEN];
  send = jest.fn(async (payload) => {
    if (payload.name === 'get_windows_and_tabs')
      return success({ windows: [{ id: 1, tabs: [{ id: 7 }] }] });
    if (payload.name === 'chrome_scan_compact')
      return success({
        tabId: 7,
        frames: [{ frameId: 0, documentId: 'doc-7', elements: [{ ref: 'ref_1' }] }],
      });
    return success({ success: true, schema: { toolCount: 39 } });
  });
  server = new Server();
  server.setNativeHost({ sendRequestToExtensionAndWait: send } as unknown as NativeMessagingHost);
});
afterEach(async () => {
  await server.getInstance().close();
  for (const [key, value] of Object.entries({
    [BRIDGE_ENV.AUTH_TOKEN]: previousEnv.token,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
const post = (
  payload: unknown,
  headers: Record<string, string> = {},
  remoteAddress = '127.0.0.1',
) =>
  server.getInstance().inject({
    method: 'POST',
    url: '/browser',
    headers: { host: '127.0.0.1:12307', ...headers },
    payload,
    remoteAddress,
  });

describe('local CLI usage delivery', () => {
  const record = {
    event: 'usage.command',
    ts: new Date().toISOString(),
    ...usageScope('fixture', 'http://127.0.0.1:12307/browser'),
    tool: 'open',
    version: BRIDGE_VERSION,
    source: 'test',
    ok: false,
    code: 'INVALID_ARGUMENT',
    actionStatus: 'not_started',
    durationMs: 0,
    outputBytes: 123,
    truncated: false,
    checkRequested: false,
  };
  const submit = (payload: unknown, headers: Record<string, string> = {}) =>
    server.getInstance().inject({
      method: 'POST',
      url: '/usage',
      payload,
      headers: { host: '127.0.0.1:12307', 'x-aieasybrowser-log-id': usageLogId(), ...headers },
    });

  test('retains rejected CLI requests for insights without running any browser command', async () => {
    const requestId = randomUUID();
    const response = await submit({ ...record, requestId });
    expect(response.statusCode).toBe(204);
    expect(readUsageEvidence(requestId).command).toMatchObject({
      ...record,
      requestId,
      ts: expect.any(String),
    });
    expect(send).not.toHaveBeenCalled();
  });
  test('rejects raw inputs, invalid values, different directories, and forbidden callers', async () => {
    const row = { ...record, requestId: randomUUID() };
    const before = readUsage().records;
    for (const extra of [
      { message: 'PRIVATE' },
      { event: 'command.done' },
      { workspace: 'a path' },
      { tool: 'PRIVATE' },
      { truncated: true, truncationReasons: ['PRIVATE'] },
    ]) {
      expect((await submit({ ...row, ...extra })).statusCode).toBe(400);
    }
    expect((await submit({ ...row, extra: 'x'.repeat(2048) })).statusCode).toBe(413);
    expect((await submit(row, { 'x-aieasybrowser-log-id': 'wrong' })).statusCode).toBe(409);
    expect((await submit(row, { origin: 'https://fixture.test' })).statusCode).toBe(403);
    expect(readUsage().records).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });
  test('requires configured authorization and acknowledges only a successful log write', async () => {
    await server.getInstance().close();
    process.env[BRIDGE_ENV.AUTH_TOKEN] = 'fixture-local-token';
    server = new Server();
    const row = { ...record, requestId: randomUUID() };
    expect((await submit(row)).statusCode).toBe(401);
    const log = jest.spyOn(logger, 'info').mockReturnValueOnce(new Error('denied'));
    try {
      const response = await submit(row, { authorization: 'Bearer fixture-local-token' });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ code: 'LOG_WRITE_FAILED' });
    } finally {
      log.mockRestore();
    }
  });
});

describe('direct browser HTTP route', () => {
  test.each([
    ['chrome_javascript', {}, 'args/code'],
    ['chrome_switch_tab', { tabId: '7' }, 'args/tabId'],
    ['chrome_screenshot', { savePng: 'false' }, 'args/savePng'],
    ['chrome_clipboard', { action: 'delete' }, 'args/action'],
    ['chrome_wait_for', { condition: { kind: 'text', extra: true } }, 'args/condition/extra'],
    ['chrome_cdp_batch', { commands: [{}] }, 'args/commands/0/method'],
    ['chrome_fill_or_select', { value: null }, 'args/value'],
  ])(
    'returns HTTP 400 for invalid advanced input %s before Native Messaging',
    async (tool, args, pointer) => {
      const response = await post({ command: 'call', tool, args });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining(pointer as string) },
        actionStatus: 'not_started',
        completed: 0,
      });
      expect(send).not.toHaveBeenCalled();
    },
  );

  test('dispatches legal free CDP params unchanged over the HTTP route', async () => {
    const args = {
      method: 'Runtime.evaluate',
      tabId: 7,
      params: { expression: '1', arbitrary: { list: [true, 0, null] } },
    };
    expect((await post({ command: 'call', tool: 'chrome_cdp_command', args })).statusCode).toBe(
      200,
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].args).toEqual(args);
  });

  test('executes JSON commands without an MCP session or initialize/tools/list', async () => {
    const response = await post({ command: 'health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      result: { schema: { toolCount: 39 }, bridge: { transport: 'cli' } },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      name: 'chrome_health',
      context: { transport: 'cli' },
    });
    expect(response.headers['mcp-session-id']).toBeUndefined();
    expect(response.headers['x-aieasybrowser-request-id']).toMatch(/^[a-f0-9-]{36}$/);
  });
  test('rejects a JSON-RPC handshake without creating a session or calling Chrome', async () => {
    const response = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
    expect(response.json()).not.toHaveProperty('jsonrpc');
    expect(response.headers['mcp-session-id']).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    const sessions = await post({ command: 'session', mode: 'list' });
    expect(sessions.json().result).toEqual([]);
  });
  test.each([
    [{ host: 'localhost.evil.test' }, '127.0.0.1', 'Forbidden Host'],
    [{ origin: 'https://fixture.test' }, '127.0.0.1', 'Forbidden Origin'],
    [{}, '192.0.2.10', 'Browser CLI is only available over loopback'],
  ] as const)('rejects a forbidden caller %j/%s', async (headers, remoteAddress, message) => {
    const response = await post({ command: 'health' }, headers, remoteAddress);
    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toBe(message);
    expect(send).not.toHaveBeenCalled();
  });
  test('checks the configured bearer token for local CLI requests', async () => {
    await server.getInstance().close();
    process.env[BRIDGE_ENV.AUTH_TOKEN] = 'fixture-local-token';
    server = new Server();
    server.setNativeHost({ sendRequestToExtensionAndWait: send } as unknown as NativeMessagingHost);
    const rejected = await post({ command: 'health' });
    expect(rejected.statusCode).toBe(401);
    expect(rejected.json()).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
      actionStatus: 'not_started',
    });
    expect(rejected.json()).not.toHaveProperty('jsonrpc');
    expect(send).not.toHaveBeenCalled();
    const accepted = await post(
      { command: 'health' },
      { authorization: 'Bearer fixture-local-token' },
    );
    expect(accepted.statusCode).toBe(200);
  });
  test('accepts IPv6 loopback and reports parameter errors with one JSON response', async () => {
    expect((await post({ command: 'health' }, { host: '[::1]:12307' }, '::1')).statusCode).toBe(
      200,
    );
    const rejected = await post({
      command: 'act',
      actions: [{ op: 'click', ref: 'r', unknown: true }],
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
  });
  test('does not accept an undeclared requestId field on an otherwise valid command', async () => {
    expect((await post({ command: 'health' })).statusCode).toBe(200);
    const callsBefore = send.mock.calls.length;
    const rejected = await post({ command: 'health', requestId: 123 });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(send.mock.calls.length).toBe(callsBefore);
  });

  test('never writes raw session or command values into the diagnostic log', async () => {
    await post({ command: 'health', session: 'FORM_VALUE_FIXTURE' });
    await post({ command: 'CLIPBOARD_VALUE_FIXTURE', session: 'TOKEN_FIXTURE' });

    const logDir = process.env.AIEASYBROWSER_LOG_DIR;
    expect(logDir).toBeTruthy();
    const logFile = path.join(String(logDir), 'native-server.log');
    const raw = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    expect(raw).not.toContain('FORM_VALUE_FIXTURE');
    expect(raw).not.toContain('CLIPBOARD_VALUE_FIXTURE');
    expect(raw).not.toContain('TOKEN_FIXTURE');
  });
  test('times out after an action completed, cancels the extension wait and releases the workflow', async () => {
    await post({ command: 'use', tabId: 7, session: 'task' });
    const ref = (await post({ command: 'scan', session: 'task' })).json().result.elements[0].ref;
    send.mockImplementation(async (payload) => {
      if (payload.name === 'chrome_assert') return new Promise(() => undefined);
      return success({ success: true });
    });
    const response = await post({
      command: 'act',
      session: 'task',
      timeoutMs: 30,
      actions: [{ op: 'fill', ref, value: 'complete' }],
      expect: { kind: 'text', text: 'never' },
    });
    expect(response.statusCode).toBe(504);
    expect(response.json()).toMatchObject({
      error: { code: 'TIMEOUT' },
      phase: 'expect',
      actionStatus: 'completed',
      completed: 1,
    });
    const assertion = send.mock.calls.find(([payload]) => payload.name === 'chrome_assert');
    expect(assertion?.[3]?.signal?.aborted).toBe(true);
    expect((await post({ command: 'health', session: 'task' })).statusCode).toBe(200);
  });
  test('aborts the native request when the real HTTP client disconnects', async () => {
    let started!: () => void;
    const sent = new Promise<void>((resolve) => {
      started = resolve;
    });
    send.mockImplementation(async (payload) => {
      if (payload.name === 'chrome_health') {
        started();
        return new Promise(() => undefined);
      }
      return success({ success: true });
    });
    const endpoint = await server.getInstance().listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const pending = fetch(`${endpoint}/browser`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"command":"health","session":"disconnect"}',
      signal: controller.signal,
    }).catch(() => undefined);
    await sent;
    controller.abort();
    await pending;
    const nativeSignal = send.mock.calls[0][3]?.signal;
    for (let index = 0; index < 50 && !nativeSignal?.aborted; index++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(nativeSignal?.aborted).toBe(true);
    send.mockResolvedValue(success({ success: true }));
    const recovered = await fetch(`${endpoint}/browser`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"command":"health","session":"disconnect"}',
    });
    expect(((await recovered.json()) as any).ok).toBe(true);
  });
});
