import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createErrorResponse, createStructuredToolResult } from '@/common/tool-handler';
import { withNavigationCommit } from './navigation-commit';

function eventSource() {
  const listeners = new Set<(event: any) => void>();
  return {
    addListener: vi.fn((listener: (event: any) => void) => listeners.add(listener)),
    removeListener: vi.fn((listener: (event: any) => void) => listeners.delete(listener)),
    emit: (event: any) => {
      for (const listener of listeners) listener(event);
    },
    listeners,
  };
}
let events: Record<
  'onCommitted' | 'onReferenceFragmentUpdated' | 'onHistoryStateUpdated',
  ReturnType<typeof eventSource>
>;
const navigation = {
  success: true,
  tabId: 7,
  navigationAction: 'navigate',
  navigationStatus: 'requested',
  url: 'https://fixture.test/page',
  tabStatus: 'complete',
};
const commit = { tabId: 7, frameId: 0, url: navigation.url, documentId: 'new-doc' };
beforeEach(() => {
  vi.useFakeTimers();
  events = {
    onCommitted: eventSource(),
    onReferenceFragmentUpdated: eventSource(),
    onHistoryStateUpdated: eventSource(),
  };
  vi.stubGlobal('chrome', { webNavigation: events });
});
afterEach(() => {
  for (const event of Object.values(events)) expect(event.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe('navigation commit observation', () => {
  test('keeps a cached commit that arrives before the new-tab API reply', async () => {
    const result = await withNavigationCommit(async (arm) => {
      arm();
      events.onCommitted.emit(commit);
      return createStructuredToolResult(navigation);
    }, 500);
    expect(result.structuredContent).toMatchObject({ navigationStatus: 'committed', commit });
  });
  test('does not accept an old complete snapshot, pre-dispatch event, subframe or another tab', async () => {
    const pending = withNavigationCommit(async (arm) => {
      events.onCommitted.emit(commit);
      arm();
      events.onCommitted.emit({ ...commit, frameId: 1 });
      events.onCommitted.emit({ ...commit, tabId: 8 });
      return createStructuredToolResult(navigation);
    }, 500);
    const done = vi.fn();
    pending.then(done);
    await vi.advanceTimersByTimeAsync(499);
    expect(done).not.toHaveBeenCalled();
    events.onCommitted.emit({ ...commit, documentId: 'fresh-doc' });
    expect((await pending).structuredContent).toMatchObject({
      commit: { documentId: 'fresh-doc' },
    });
  });
  test.each(['onReferenceFragmentUpdated', 'onHistoryStateUpdated'] as const)(
    'accepts same-document navigation: %s',
    async (type) => {
      const result = await withNavigationCommit(
        async (arm) => {
          arm(navigation.url);
          events[type].emit({ ...commit, url: navigation.url + '#new' });
          return createStructuredToolResult(navigation);
        },
        500,
        undefined,
        type === 'onHistoryStateUpdated' ? 'back' : navigation.url + '#new',
      );
      expect(result.structuredContent?.navigationStatus).toBe('committed');
    },
  );
  test('ignores old-page history and hash events during a full same-URL reload', async () => {
    const pending = withNavigationCommit(
      async (arm) => {
        arm(navigation.url);
        events.onHistoryStateUpdated.emit(commit);
        events.onReferenceFragmentUpdated.emit({ ...commit, url: navigation.url + '#old-page' });
        return createStructuredToolResult(navigation);
      },
      500,
      undefined,
      navigation.url,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect((await pending).structuredContent?.code).toBe('TIMEOUT');
  });
  test('does not accept a different-path hash change as the requested navigation', async () => {
    const pending = withNavigationCommit(
      async (arm) => {
        arm('https://fixture.test/old');
        events.onReferenceFragmentUpdated.emit(commit);
        return createStructuredToolResult(navigation);
      },
      500,
      undefined,
      navigation.url + '#new',
    );
    await vi.advanceTimersByTimeAsync(500);
    expect((await pending).structuredContent?.code).toBe('TIMEOUT');
  });
  test('URL reuse returns without requiring a new navigation event', async () => {
    const result = await withNavigationCommit(
      async () =>
        createStructuredToolResult({
          ...navigation,
          navigationAction: 'reuse',
          navigationStatus: 'not_requested',
        }),
      500,
    );
    expect(result.structuredContent?.navigationStatus).toBe('not_requested');
  });
  test('timeout preserves the dispatched navigation and does not repeat it', async () => {
    const navigate = vi.fn(async (arm) => {
      arm();
      return createStructuredToolResult(navigation);
    });
    const pending = withNavigationCommit(navigate, 500);
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toMatchObject({
      isError: true,
      structuredContent: { code: 'TIMEOUT', inputDispatched: true, navigation },
    });
    expect(navigate).toHaveBeenCalledOnce();
  });
  test('abort during the observation releases listeners', async () => {
    const controller = new AbortController();
    const pending = withNavigationCommit(
      async (arm) => {
        arm();
        return createStructuredToolResult(navigation);
      },
      500,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    expect((await pending).structuredContent?.code).toBe('CANCELLED');
  });
  test('navigation rejection is preserved and releases listeners', async () => {
    const failure = createErrorResponse('TARGET_CLOSED: missing tab');
    expect(await withNavigationCommit(async () => failure, 500)).toEqual(failure);
  });
  test('an elapsed budget prevents late dispatch', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dispatch = vi.fn();
    const pending = withNavigationCommit(async (arm) => {
      await gate;
      arm();
      dispatch();
      return createStructuredToolResult(navigation);
    }, 500);
    await vi.advanceTimersByTimeAsync(500);
    release();
    await expect(pending).rejects.toThrow('TIMEOUT');
    expect(dispatch).not.toHaveBeenCalled();
  });
});
