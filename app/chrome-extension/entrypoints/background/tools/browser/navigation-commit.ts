import {
  createErrorResponse,
  createStructuredToolResult,
  type ToolResult,
} from '@/common/tool-handler';

type Commit = { tabId: number; frameId: number; url: string; documentId?: string };

// Listen before dispatch: a cached page can commit before tabs.create/update resolves.
export async function withNavigationCommit(
  navigate: (arm: (previousUrl?: string) => void) => Promise<ToolResult>,
  timeoutMs: number,
  signal?: AbortSignal,
  navigationUrl?: string,
): Promise<ToolResult> {
  let armed = false;
  let previousUrl: string | undefined;
  const deadline = Date.now() + timeoutMs;
  let target: number | undefined;
  const observed = new Map<number, Commit>();
  let finish!: (value: Commit | undefined) => void;
  const pending = new Promise<Commit | undefined>((resolve) => {
    finish = resolve;
  });
  const onCommit = (event: Commit) => {
    if (!armed || event.frameId !== 0) return;
    const value = { tabId: event.tabId, frameId: 0, url: event.url, documentId: event.documentId };
    observed.set(event.tabId, value);
    if (event.tabId === target) finish(value);
  };
  const onSameDocument = (event: Commit) => {
    // An old SPA can update its own hash/history while a different URL is loading.
    // Such an event must not release the readiness check on the old document.
    if (!navigationUrl) return;
    if (navigationUrl !== 'back' && navigationUrl !== 'forward') {
      if (!previousUrl) return;
      const expected = new URL(navigationUrl);
      const previous = new URL(previousUrl);
      if (event.url !== expected.href || expected.hash === previous.hash) return;
      expected.hash = '';
      previous.hash = '';
      if (expected.href !== previous.href) return;
    }
    onCommit(event);
  };
  const onHistory = (event: Commit) => {
    if (navigationUrl === 'back' || navigationUrl === 'forward') onCommit(event);
  };
  const onAbort = () => {
    armed = false;
    finish(undefined);
  };
  const timer = setTimeout(() => finish(undefined), timeoutMs);
  chrome.webNavigation.onCommitted.addListener(onCommit);
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(onSameDocument);
  chrome.webNavigation.onHistoryStateUpdated.addListener(onHistory);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    const result = await navigate((url) => {
      signal?.throwIfAborted();
      if (Date.now() >= deadline)
        throw new Error('TIMEOUT: Navigation budget expired before dispatch');
      armed = true;
      previousUrl = url;
    });
    if (result.isError) return result;
    const navigation = result.structuredContent;
    if (!navigation || !Number.isInteger(navigation.tabId))
      return createErrorResponse('INVALID_RESULT: Navigation returned no tabId');
    if (navigation.navigationAction === 'reuse') return result;
    target = navigation.tabId as number;
    if (observed.has(target)) finish(observed.get(target));
    if (signal?.aborted) finish(undefined);
    const commit = await pending;
    if (!commit) {
      const code = signal?.aborted ? 'CANCELLED' : 'TIMEOUT';
      const message = `${code}: Navigation was requested, but its commit was not observed; inspect the selected tab before navigating again`;
      return {
        ...createErrorResponse(message, code),
        structuredContent: {
          success: false,
          code,
          error: message,
          navigation,
          inputDispatched: true,
        },
      };
    }
    return createStructuredToolResult({
      ...navigation,
      navigationStatus: 'committed',
      message: 'Navigation committed; site readiness has not been verified',
      commit,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    chrome.webNavigation.onCommitted.removeListener(onCommit);
    chrome.webNavigation.onReferenceFragmentUpdated.removeListener(onSameDocument);
    chrome.webNavigation.onHistoryStateUpdated.removeListener(onHistory);
  }
}
