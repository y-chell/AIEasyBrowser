import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createErrorResponse, createStructuredToolResult } from '@/common/tool-handler';
import { javascriptTool } from './javascript';
import { computerTool } from './computer';
import { assertTool, waitForTool } from './wait-for';

vi.mock('./computer', () => ({ computerTool: { execute: vi.fn() } }));
vi.mock('./javascript', () => ({ javascriptTool: { execute: vi.fn() } }));

beforeEach(() => {
  vi.stubGlobal('document', { readyState: 'complete' });
  vi.stubGlobal('chrome', {
    tabs: { get: vi.fn(async (id) => ({ id, windowId: 1 })) },
    webNavigation: { getFrame: vi.fn(async () => ({ documentId: 'new' })) },
    scripting: {
      executeScript: vi.fn(async () => {
        throw new Error('Page CSP forbids unsafe-eval');
      }),
    },
  });
  vi.mocked(javascriptTool.execute).mockReset();
  vi.mocked(computerTool.execute).mockReset();
  vi.mocked(javascriptTool.execute).mockImplementation(async ({ code }) => {
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const value = await new AsyncFunction(code)();
      return createStructuredToolResult({ success: true, result: String(value), engine: 'cdp' });
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: false, error: { message: (error as Error).message } }),
          },
        ],
      };
    }
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('observation across document replacement', () => {
  const condition = { kind: 'page' as const, url: '/ready', selector: '#ready' };
  const ready = [
    { frameId: 0, documentId: 'new', result: { urlMatched: true, elementVisible: true } },
  ];
  test.each(['Frame with ID 0 was removed.', 'No frame with id 0 in tab 7.'])(
    'resamples the requested frame after %s',
    async (message) => {
      vi.mocked(chrome.scripting.executeScript)
        .mockRejectedValueOnce(new Error(message))
        .mockResolvedValueOnce(ready as never);
      const result = await waitForTool.execute({
        tabId: 7,
        frameId: 0,
        timeoutMs: 500,
        pollIntervalMs: 50,
        condition,
      });
      expect(result.structuredContent).toMatchObject({ success: true, kind: 'page' });
      expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(2);
      expect(chrome.scripting.executeScript).toHaveBeenLastCalledWith(
        expect.objectContaining({ target: { tabId: 7, frameIds: [0] } }),
      );
    },
  );
  test.each([
    'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.',
    'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received.',
  ])('reattaches a text observation after %s', async (message) => {
    vi.mocked(computerTool.execute)
      .mockResolvedValueOnce(createErrorResponse(`wait_for failed: ${message}`))
      .mockResolvedValueOnce(
        createStructuredToolResult({ success: true, matched: { ref: 'new' } }),
      );
    const result = await waitForTool.execute({
      tabId: 7,
      frameId: 2,
      timeoutMs: 500,
      pollIntervalMs: 50,
      condition: { kind: 'text', text: 'Ready' },
    });
    expect(result.structuredContent).toMatchObject({ success: true, matched: { ref: 'new' } });
    expect(computerTool.execute).toHaveBeenCalledTimes(2);
    const second = vi.mocked(computerTool.execute).mock.calls[1][0];
    expect(second).toMatchObject({ tabId: 7, frameId: 2 });
    expect(second.timeout).toBeLessThan(500);
  });
  const missingReceiver =
    'wait_for failed: Could not establish connection. Receiving end does not exist.';
  const oldFrame = { documentId: 'old' } as chrome.webNavigation.GetFrameResultDetails;
  test.each([
    { kind: 'text', text: 'Ready' },
    { kind: 'element', selector: '#ready' },
  ] as const)('reattaches a $kind wait only after the receiver document changes', async (check) => {
    vi.useFakeTimers();
    vi.mocked(chrome.webNavigation.getFrame).mockResolvedValueOnce(oldFrame);
    vi.mocked(computerTool.execute)
      .mockResolvedValueOnce(createErrorResponse(missingReceiver))
      .mockResolvedValueOnce(createStructuredToolResult({ success: true, matched: 'ready' }));
    const pending = waitForTool.execute({
      tabId: 7,
      frameId: 0,
      timeoutMs: 500,
      pollIntervalMs: 50,
      condition: check,
    });
    await vi.advanceTimersByTimeAsync(50);
    expect((await pending).structuredContent).toMatchObject({ success: true, matched: 'ready' });
    expect(computerTool.execute).toHaveBeenCalledTimes(2);
    expect(vi.mocked(computerTool.execute).mock.calls[1][0]).toMatchObject({
      action: 'wait',
      tabId: 7,
      frameId: 0,
      timeout: 450,
    });
  });
  test.each([
    ['unchanged document', oldFrame, oldFrame, missingReceiver],
    ['missing frame', oldFrame, null, missingReceiver],
    ['unknown initial document', null, oldFrame, missingReceiver],
    [
      'other failure',
      oldFrame,
      { ...oldFrame, documentId: 'new' },
      'wait_for failed: access denied',
    ],
  ] as const)('preserves the observation error for %s', async (_reason, before, after, message) => {
    const getFrame = vi.mocked(chrome.webNavigation.getFrame);
    getFrame.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    vi.mocked(computerTool.execute).mockResolvedValue(createErrorResponse(message));
    const result = await waitForTool.execute({
      tabId: 7,
      frameId: 2,
      condition: { kind: 'text', text: 'Ready' },
    });
    expect(result.content[0]).toMatchObject({ text: message });
    expect(getFrame).toHaveBeenCalledWith({ tabId: 7, frameId: 2 });
    expect(computerTool.execute).toHaveBeenCalledOnce();
  });
  test('does not rebind a ref when a redirect removes its receiver', async () => {
    vi.mocked(chrome.webNavigation.getFrame).mockResolvedValueOnce(oldFrame);
    vi.mocked(computerTool.execute).mockResolvedValue(createErrorResponse(missingReceiver));
    const result = await waitForTool.execute({
      tabId: 7,
      frameId: 2,
      condition: { kind: 'element', ref: 'old' },
    });
    expect(result.structuredContent?.code).toBe('STALE_DOCUMENT');
    expect(computerTool.execute).toHaveBeenCalledOnce();
  });
  test('retries a JavaScript transport failure but preserves the task owner', async () => {
    vi.mocked(javascriptTool.execute).mockResolvedValueOnce({
      ...createErrorResponse('FRAME_CHANGED: document replaced'),
      structuredContent: {
        success: false,
        error: { kind: 'target_error', message: 'FRAME_CHANGED: document replaced' },
      },
    });
    const context = { owner: 'cli:fixture' };
    const result = await waitForTool.execute(
      {
        tabId: 7,
        frameId: 2,
        timeoutMs: 500,
        pollIntervalMs: 50,
        condition: { kind: 'javascript', predicate: 'true' },
      },
      context,
    );
    expect(result.isError).toBe(false);
    expect(javascriptTool.execute).toHaveBeenCalledTimes(2);
    expect(javascriptTool.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabId: 7, frameId: 2 }),
      context,
    );
  });
  test('never replays a predicate whose own exception resembles navigation', async () => {
    vi.mocked(javascriptTool.execute).mockResolvedValue({
      ...createErrorResponse('Frame with ID 0 was removed.'),
      structuredContent: {
        success: false,
        code: 'JAVASCRIPT_RUNTIME_ERROR',
        error: { kind: 'runtime_error', message: 'Frame with ID 0 was removed.' },
      },
    });
    const result = await waitForTool.execute({
      tabId: 7,
      condition: { kind: 'javascript', predicate: 'sideEffect()' },
    });
    expect(result.structuredContent?.code).toBe('JAVASCRIPT_RUNTIME_ERROR');
    expect(javascriptTool.execute).toHaveBeenCalledOnce();
  });
  test.each(['Invalid selector', 'Cannot access contents of url', 'Receiving end does not exist'])(
    'does not retry a permanent error: %s',
    async (message) => {
      vi.mocked(chrome.scripting.executeScript).mockRejectedValue(new Error(message));
      expect((await waitForTool.execute({ tabId: 7, condition })).isError).toBe(true);
      expect(chrome.scripting.executeScript).toHaveBeenCalledOnce();
    },
  );
  test('a ref from the departing document is rejected instead of rebound', async () => {
    vi.mocked(computerTool.execute).mockResolvedValue(
      createErrorResponse('wait_for failed: Frame with ID 0 was removed.'),
    );
    const result = await waitForTool.execute({
      tabId: 7,
      condition: { kind: 'element', ref: 'old', state: 'visible' },
    });
    expect(result.structuredContent?.code).toBe('STALE_DOCUMENT');
    expect(computerTool.execute).toHaveBeenCalledOnce();
  });
  test.each(['before wait', 'during navigation'])(
    'reports a closed target %s without selecting another tab',
    async (when) => {
      if (when === 'during navigation') {
        vi.mocked(chrome.tabs.get).mockResolvedValueOnce({ id: 7, windowId: 1 } as chrome.tabs.Tab);
      }
      vi.mocked(chrome.tabs.get).mockRejectedValue(new Error('No tab with id: 7'));
      vi.mocked(chrome.scripting.executeScript).mockRejectedValue(
        new Error('Frame with ID 0 was removed.'),
      );
      const result = await waitForTool.execute({ tabId: 7, condition });
      expect(result.structuredContent?.code).toBe('TARGET_CLOSED');
      expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(when === 'before wait' ? 0 : 1);
    },
  );
  test('keeps the original deadline when navigation repeatedly interrupts the observation', async () => {
    vi.useFakeTimers();
    vi.mocked(computerTool.execute).mockResolvedValue(
      createErrorResponse('Frame with ID 0 was removed.'),
    );
    const started = Date.now();
    const pending = waitForTool.execute({
      tabId: 7,
      timeoutMs: 120,
      pollIntervalMs: 50,
      condition: { kind: 'text', text: 'Ready' },
    });
    await vi.advanceTimersByTimeAsync(120);
    const result = await pending;
    expect(result.structuredContent?.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBe(120);
    expect(computerTool.execute).toHaveBeenCalledTimes(4);
  });
  test('cancellation while waiting for the new document stops further attempts', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    vi.mocked(computerTool.execute).mockResolvedValue(
      createErrorResponse('Frame with ID 0 was removed.'),
    );
    const pending = waitForTool
      .execute(
        {
          tabId: 7,
          condition: { kind: 'text', text: 'Ready' },
        },
        { signal: controller.signal },
      )
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(computerTool.execute).toHaveBeenCalledOnce();
  });
});

describe('page readiness in one document sample', () => {
  test.each(['new URL first', 'new content first'])(
    'waits for both when seeing %s',
    async (order) => {
      let calls = 0;
      vi.mocked(chrome.scripting.executeScript).mockImplementation((async (opts: any) => {
        calls++;
        const visible = order === 'new content first' || calls > 1;
        vi.stubGlobal('location', {
          href:
            order === 'new URL first' || calls > 1
              ? 'https://example.test/details'
              : 'https://example.test/',
        });
        vi.stubGlobal('document', {
          querySelectorAll: (sel: string) =>
            sel === '#details'
              ? [false, visible].map((v) => ({
                  checkVisibility: () => v,
                  getBoundingClientRect: () => ({ width: 100, height: 50 }),
                }))
              : [],
        });
        return [{ result: opts.func(...opts.args) }];
      }) as any);
      const result = await assertTool.execute({
        tabId: 7,
        frameId: 3,
        pollIntervalMs: 50,
        timeoutMs: 1000,
        condition: { kind: 'page', url: '/details', selector: '#details' },
      });
      expect(result.structuredContent).toMatchObject({
        passed: true,
        kind: 'page',
        observed: { urlMatched: true, elementVisible: true },
      });
      expect(calls).toBe(2);
      expect(chrome.scripting.executeScript).toHaveBeenCalledWith(
        expect.objectContaining({ target: { tabId: 7, frameIds: [3] } }),
      );
    },
  );
  test('does not accept a ready URL alone or invalid input', async () => {
    const condition = { kind: 'page' as const, url: '/details', selector: '#absent' };
    vi.mocked(chrome.scripting.executeScript).mockImplementation(async () => [
      { frameId: 0, documentId: 'd', result: { urlMatched: true, elementVisible: false } },
    ]);
    const result = await assertTool.execute({ tabId: 7, timeoutMs: 10, condition });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('"elementVisible":false'),
    });
    const empty = await assertTool.execute({ tabId: 7, condition: { ...condition, url: ' ' } });
    expect(empty.content[0]).toMatchObject({ text: expect.stringContaining('non-empty') });
  });
});

describe('JavaScript condition execution', () => {
  test.each([
    'document.readyState === "complete"',
    '() => document.readyState === "complete"',
    'function () { return true; }',
    '({ready: true}).ready',
    '"await is just text"',
  ])('evaluates %s without page-world string eval', async (predicate) => {
    const result = await assertTool.execute({
      tabId: 7,
      timeoutMs: 500,
      condition: { kind: 'javascript', predicate },
    });
    expect(result.structuredContent).toMatchObject({ passed: true, observed: true });
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(javascriptTool.execute).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 7, maxOutputBytes: 1024 }),
      undefined,
    );
  });
  test('does not interpret the string output "false" as truthy', async () => {
    const failed = await waitForTool.execute({
      tabId: 7,
      timeoutMs: 10,
      condition: { kind: 'javascript', predicate: 'false' },
    });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]).toMatchObject({
      text: expect.stringContaining('last observed: false'),
    });
  });
  test('polls a false predicate until it becomes true and retains explicit frame targeting', async () => {
    vi.mocked(javascriptTool.execute).mockResolvedValueOnce(
      createStructuredToolResult({ success: true, result: 'false' }),
    );
    // The task owner reaches chrome_javascript so a cross-process frame can use the held session.
    const context = { owner: 'cli:A' };
    const passed = await waitForTool.execute(
      {
        tabId: 7,
        frameId: 5,
        timeoutMs: 500,
        pollIntervalMs: 50,
        condition: { kind: 'javascript', predicate: 'true' },
      },
      context,
    );
    expect(passed.isError).toBe(false);
    expect(javascriptTool.execute).toHaveBeenCalledTimes(2);
    expect(javascriptTool.execute).toHaveBeenCalledWith(
      expect.objectContaining({ frameId: 5 }),
      context,
    );
  });
  test.each(['Promise.resolve(true)', 'async () => true'])(
    'rejects asynchronous predicates with an explicit error: %s',
    async (predicate) => {
      const failed = await assertTool.execute({
        tabId: 7,
        timeoutMs: 10,
        condition: { kind: 'javascript', predicate },
      });
      expect(failed.isError).toBe(true);
      expect(failed.content[0]).toMatchObject({
        text: expect.stringContaining('must be synchronous'),
      });
    },
  );
  test('rejects top-level await rather than awaiting it inside the JS tool wrapper', async () => {
    const failed = await assertTool.execute({
      tabId: 7,
      timeoutMs: 10,
      condition: { kind: 'javascript', predicate: 'await Promise.resolve(true)' },
    });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]).toMatchObject({ text: expect.stringContaining('assert failed') });
  });
  test('reports execution/serialization failure instead of treating absent output as a match', async () => {
    vi.mocked(javascriptTool.execute).mockResolvedValue(
      createStructuredToolResult({ success: true, result: 'redacted' }),
    );
    const failed = await assertTool.execute({
      tabId: 7,
      timeoutMs: 10,
      condition: { kind: 'javascript', predicate: 'true' },
    });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]).toMatchObject({
      text: expect.stringContaining('returned no boolean result'),
    });
    expect(javascriptTool.execute).toHaveBeenCalledOnce();
  });
  test('fails immediately on an engine error instead of converting it into a false predicate', async () => {
    vi.mocked(javascriptTool.execute).mockResolvedValue({
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ success: false, error: { message: 'Engine CSP error' } }),
        },
      ],
    });
    const failed = await assertTool.execute({
      tabId: 7,
      timeoutMs: 10_000,
      condition: { kind: 'javascript', predicate: 'true' },
    });
    expect(failed.content[0]).toMatchObject({ text: 'assert failed: Engine CSP error' });
    expect(javascriptTool.execute).toHaveBeenCalledOnce();
  });
  test('does not start another poll or return success after cancellation', async () => {
    const controller = new AbortController();
    vi.mocked(javascriptTool.execute).mockImplementation(async () => {
      controller.abort();
      return createStructuredToolResult({ success: true, result: 'true' });
    });
    await expect(
      waitForTool.execute(
        { tabId: 7, condition: { kind: 'javascript', predicate: 'true' } },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(javascriptTool.execute).toHaveBeenCalledOnce();
  });
  test('consumes a late predicate rejection after cancellation', async () => {
    let reject!: (error: Error) => void;
    const controller = new AbortController();
    vi.mocked(javascriptTool.execute).mockReturnValue(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    const pending = waitForTool
      .execute(
        { tabId: 7, condition: { kind: 'javascript', predicate: 'true' } },
        { signal: controller.signal },
      )
      .catch((error) => error);
    await vi.waitFor(() => expect(javascriptTool.execute).toHaveBeenCalledOnce());
    controller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    reject(new Error('late predicate failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
