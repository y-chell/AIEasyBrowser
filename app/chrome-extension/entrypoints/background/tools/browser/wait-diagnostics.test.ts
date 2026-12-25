import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createStructuredToolResult } from '@/common/tool-handler';
import { computerTool } from './computer';
import { javascriptTool } from './javascript';
import { assertTool, waitForTool } from './wait-for';

vi.mock('./interaction', () => ({
  clickTool: { execute: vi.fn() },
  fillTool: { execute: vi.fn() },
}));
vi.mock('./keyboard', () => ({ keyboardTool: { execute: vi.fn() } }));
vi.mock('@/utils/cdp-session-manager', () => ({
  cdpSessionManager: { attach: vi.fn(), detach: vi.fn(), sendCommand: vi.fn() },
}));
vi.mock('./screenshot', () => ({ screenshotTool: { execute: vi.fn() } }));
vi.mock('./javascript', () => ({ javascriptTool: { execute: vi.fn() } }));
vi.mock('./download', () => ({ waitForDownload: vi.fn() }));
vi.mock('./network-capture', () => ({ waitForCapturedRequest: vi.fn() }));

const pageVisibility = { visibilityState: 'hidden', hidden: true, hasFocus: true };
const hiddenTimeout = {
  success: false,
  reason: 'timeout',
  code: 'TIMEOUT',
  pageVisibility,
  elementState: { exists: true, visible: false, hiddenReason: 'ancestor:opacity:0' },
};
beforeEach(() => {
  vi.stubGlobal('chrome', {
    tabs: { get: vi.fn(async (id) => ({ id, windowId: 1 })) },
    webNavigation: {
      getFrame: vi.fn(async () => ({ documentId: 'current' })),
      getAllFrames: vi.fn(async () => [{ frameId: 0 }, { frameId: 2 }]),
    },
    scripting: { executeScript: vi.fn(async () => [{ result: pageVisibility }]) },
  });
  vi.spyOn(computerTool as any, 'injectContentScript').mockResolvedValue(undefined);
  vi.mocked(javascriptTool.execute).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('wait/assert diagnostic propagation', () => {
  test('does not observe the active tab if the wait target closes during a redirect', async () => {
    vi.mocked(chrome.tabs.get)
      .mockResolvedValueOnce({ id: 7, windowId: 1 } as chrome.tabs.Tab)
      .mockRejectedValueOnce(new Error('No tab with id: 7'));
    const result = await waitForTool.execute({
      tabId: 7,
      condition: { kind: 'text', text: 'Ready' },
    });
    expect(result.structuredContent?.code).toBe('TARGET_CLOSED');
    expect((computerTool as any).injectContentScript).not.toHaveBeenCalled();
  });

  test('a ref hidden wait is not rewritten as clickable and succeeds on a hidden page', async () => {
    const send = vi.spyOn(computerTool as any, 'sendMessageToTab').mockResolvedValue({
      success: true,
      matched: null,
      tookMs: 0,
      pageVisibility,
      elementState: hiddenTimeout.elementState,
    });
    const result = await assertTool.execute({
      tabId: 7,
      frameId: 2,
      condition: { kind: 'element', ref: 'ref_1', state: 'hidden' },
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      passed: true,
      state: 'hidden',
      pageVisibility,
      elementState: { exists: true, visible: false },
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      7,
      expect.objectContaining({ action: 'waitForSelector', ref: 'ref_1', visible: false }),
      2,
    );
    expect(result.structuredContent?.code).toBeUndefined();
  });
  test.each(['visible', 'hidden'] as const)(
    'preserves the unmet element state across %s multi-frame aggregation and assert',
    async (state) => {
      vi.spyOn(computerTool as any, 'sendMessageToTab').mockImplementation(
        async (...args: any[]) =>
          args[2] === 2
            ? hiddenTimeout
            : state === 'hidden'
              ? { success: true, tookMs: 0 }
              : { success: false, reason: 'timeout' },
      );
      const result = await assertTool.execute({
        tabId: 7,
        condition: { kind: 'element', selector: '#dialog', state },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject(hiddenTimeout);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('TIMEOUT') });
      expect(result.structuredContent?.guidance).toContain('Check the target and condition');
    },
  );
  test.each([true, false])('text wait reports timeout with hidden=%s', async (hidden) => {
    const visibility = {
      hidden,
      hasFocus: !hidden,
      visibilityState: hidden ? 'hidden' : 'visible',
    };
    vi.spyOn(computerTool as any, 'sendMessageToTab').mockResolvedValue({
      success: false,
      reason: 'timeout',
      pageVisibility: visibility,
    });
    const result = await waitForTool.execute({
      tabId: 7,
      condition: { kind: 'text', text: 'confirmation', present: false },
    });
    expect(result.structuredContent).toMatchObject({
      code: 'TIMEOUT',
      reason: 'timeout',
      pageVisibility: visibility,
      tookMs: expect.any(Number),
    });
    expect(result.structuredContent?.error).toContain('disappear');
    expect(Boolean(result.structuredContent?.guidance)).toBe(hidden);
  });
  test('worker deadline includes injection and expires the original frame observer', async () => {
    vi.useFakeTimers();
    vi.mocked((computerTool as any).injectContentScript).mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 35)),
    );
    let finish!: (value: unknown) => void;
    const send = vi
      .spyOn(computerTool as any, 'sendMessageToTab')
      .mockImplementation(async (...args: any[]) => {
        if (args[1].action === 'expireWait') {
          finish(hiddenTimeout);
          return { success: true };
        }
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
    const pending = waitForTool.execute({
      tabId: 7,
      frameId: 2,
      timeoutMs: 100,
      condition: { kind: 'element', selector: '#dialog' },
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      7,
      expect.objectContaining({
        action: 'waitForSelector',
        timeout: 65,
        waitId: expect.any(String),
      }),
      2,
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenLastCalledWith(
      7,
      { action: 'expireWait', waitId: (send.mock.calls[0][1] as any).waitId },
      2,
    );
    expect((await pending).structuredContent).toMatchObject({ ...hiddenTimeout, tookMs: 100 });
    expect(vi.getTimerCount()).toBe(0);
  });
  test('an immediate text match leaves no deadline message behind', async () => {
    vi.useFakeTimers();
    const send = vi
      .spyOn(computerTool as any, 'sendMessageToTab')
      .mockResolvedValue({ success: true, pageVisibility });
    const result = await waitForTool.execute({
      tabId: 7,
      timeoutMs: 100,
      condition: { kind: 'text', text: 'Ready' },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(result.structuredContent).toMatchObject({ success: true, pageVisibility });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      7,
      expect.objectContaining({ action: 'waitForText' }),
      0,
    );
  });
  test('an all-frame absence check does not mask a frame error with a timeout', async () => {
    vi.spyOn(computerTool as any, 'sendMessageToTab')
      .mockResolvedValueOnce(hiddenTimeout)
      .mockRejectedValueOnce(new Error('frame inaccessible'));
    const failed = await waitForTool.execute({
      tabId: 7,
      condition: { kind: 'element', selector: '#dialog', state: 'hidden' },
    });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]).toMatchObject({
      text: expect.stringContaining('frame inaccessible'),
    });
    expect(failed.structuredContent?.code).not.toBe('TIMEOUT');
  });
  test('diagnoses an unmet JavaScript node-removal condition without replaying an action', async () => {
    vi.mocked(javascriptTool.execute).mockResolvedValue(
      createStructuredToolResult({ success: true, result: 'false' }),
    );
    const result = await assertTool.execute({
      tabId: 7,
      timeoutMs: 10,
      condition: { kind: 'javascript', predicate: '!document.querySelector("#dialog")' },
    });
    expect(result.structuredContent).toMatchObject({
      success: false,
      code: 'TIMEOUT',
      reason: 'timeout',
      tookMs: expect.any(Number),
      pageVisibility,
      guidance: expect.stringContaining('Do not repeat an already completed action'),
    });
  });
  test.each([false, null])(
    'a polled timeout does not suggest hidden rendering with hidden=%s',
    async (hidden) => {
      vi.mocked(chrome.scripting.executeScript).mockResolvedValue(
        hidden === null
          ? []
          : ([{ result: { visibilityState: 'visible', hidden, hasFocus: false } }] as any),
      );
      const result = await waitForTool.execute({
        tabId: 7,
        timeoutMs: 10,
        condition: { kind: 'title', value: 'Missing' },
      });
      expect(result.structuredContent).toMatchObject({
        code: 'TIMEOUT',
        pageVisibility: { hidden },
      });
      expect(result.structuredContent?.guidance).toBeUndefined();
    },
  );
  test('a satisfied business predicate succeeds without a page visibility precondition', async () => {
    vi.mocked(javascriptTool.execute).mockResolvedValue(
      createStructuredToolResult({ success: true, result: 'true' }),
    );
    const result = await assertTool.execute({
      tabId: 7,
      condition: { kind: 'javascript', predicate: 'true' },
    });
    expect(result.structuredContent).toMatchObject({ success: true, passed: true });
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });
  test('exists keeps DOM existence semantics even when the page is hidden', async () => {
    vi.mocked(chrome.scripting.executeScript).mockResolvedValue([
      { result: { success: true, exists: true } },
    ] as any);
    const result = await waitForTool.execute({
      tabId: 7,
      condition: { kind: 'element', selector: '#dialog', state: 'exists' },
    });
    expect(result.structuredContent).toMatchObject({
      success: true,
      state: 'exists',
      observed: { exists: true },
    });
  });
});
