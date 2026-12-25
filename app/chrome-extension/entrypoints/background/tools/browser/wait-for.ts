import {
  createErrorResponse,
  createStructuredToolResult,
  type ToolResult,
} from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'aieasybrowser-shared';
import { computerTool } from './computer';
import { javascriptTool } from './javascript';
import { waitForNetworkIdle } from './network-idle';
import type { BrowserToolExecutionContext } from '../browser-session-context';
import { HIDDEN_WAIT_GUIDANCE, readPageVisibility } from '@/utils/page-visibility';

const WAIT_FOR_TOOL_NAME = TOOL_NAMES.BROWSER.WAIT_FOR || 'chrome_wait_for';
const ASSERT_TOOL_NAME = TOOL_NAMES.BROWSER.ASSERT || 'chrome_assert';

type StringMatchMode = 'contains' | 'equals' | 'regex' | 'changed';
type ElementWaitState = 'exists' | 'visible' | 'hidden' | 'clickable';

type WaitCondition =
  | { kind: 'page'; url: string; selector: string }
  | {
      kind: 'element';
      selector?: string;
      ref?: string;
      selectorType?: 'css' | 'xpath';
      state?: ElementWaitState;
    }
  | {
      kind: 'text';
      text: string;
      present?: boolean;
    }
  | {
      kind: 'url';
      value?: string;
      match?: StringMatchMode;
    }
  | {
      kind: 'title';
      value?: string;
      match?: StringMatchMode;
    }
  | {
      kind: 'javascript';
      predicate: string;
    }
  | {
      kind: 'network';
      urlPattern?: string;
      method?: string;
      status?: number;
    }
  | {
      kind: 'networkIdle';
      idleMs?: number;
    }
  | {
      kind: 'download';
      filenameContains?: string;
      waitForComplete?: boolean;
    }
  | {
      kind: 'sleep';
      durationMs: number;
    };

interface WaitForParams {
  condition: WaitCondition;
  timeoutMs?: number;
  pollIntervalMs?: number;
  includeStatic?: boolean;
  tabId?: number;
  windowId?: number;
  frameId?: number;
}

interface WaitEvaluation {
  kind: WaitCondition['kind'];
  tookMs: number;
  observed?: unknown;
  matched?: unknown;
  matchedFrameId?: number;
  match?: StringMatchMode;
  state?: ElementWaitState;
  pageVisibility?: unknown;
  elementState?: unknown;
}

class DelegatedWaitError extends Error {
  constructor(readonly result: ToolResult) {
    const payload = parseJsonResult(result);
    const error = payload?.error;
    super(
      (error && typeof error === 'object' && 'message' in error
        ? String(error.message)
        : undefined) ||
        (typeof error === 'string' ? error : undefined) ||
        getFirstText(result) ||
        'wait_for failed',
    );
  }
}

const PROGRESS_REPORT_INTERVAL_MS = 250;

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  const message = reason instanceof Error ? reason.message : 'Operation cancelled';
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

async function reportProgress(
  executionContext: BrowserToolExecutionContext | undefined,
  progress: number,
  message: string,
): Promise<void> {
  try {
    await executionContext?.reportProgress?.({
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      total: 100,
      message,
    });
  } catch {
    // Progress is advisory and must not change the tool result.
  }
}

function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError(signal));
    };

    const timer = setTimeout(
      () => {
        cleanup();
        resolve();
      },
      Math.max(0, delayMs),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }
  });
}

function raceWithAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;

  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(createAbortError(signal));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    // The operation already exists; consume its eventual rejection even if it cancelled
    // synchronously before we installed this listener.
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

function getFirstText(result: ToolResult): string | undefined {
  const first = result.content?.[0];
  return first && first.type === 'text' ? first.text : undefined;
}

function parseJsonResult(result: ToolResult): Record<string, unknown> | undefined {
  if (result.structuredContent) return result.structuredContent;
  const text = getFirstText(result);
  if (typeof text !== 'string') return undefined;

  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function matchStringValue(
  observed: string,
  expected: string | undefined,
  matchMode: StringMatchMode,
  baseline?: string,
): boolean {
  switch (matchMode) {
    case 'equals':
      return typeof expected === 'string' && observed === expected;
    case 'regex':
      return typeof expected === 'string' && new RegExp(expected).test(observed);
    case 'changed':
      return typeof baseline === 'string' ? observed !== baseline : observed.length > 0;
    case 'contains':
    default:
      return typeof expected === 'string' && observed.includes(expected);
  }
}

abstract class WaitToolsBase extends BaseBrowserToolExecutor {
  protected createJsonSuccess(payload: Record<string, unknown>): ToolResult {
    return createStructuredToolResult(payload);
  }

  protected async resolveTargetTab(args: WaitForParams): Promise<chrome.tabs.Tab> {
    const explicit = await this.tryGetTab(args.tabId);
    if (args.tabId !== undefined && !explicit)
      throw new Error(`TARGET_CLOSED: tab ${args.tabId} is not open`);
    return explicit || (await this.getActiveTabOrThrowInWindow(args.windowId));
  }

  protected async waitAcrossNavigation(
    args: WaitForParams,
    tab: chrome.tabs.Tab,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<WaitEvaluation> {
    const startedAt = Date.now();
    const deadline = startedAt + this.getTimeoutMs(args);
    // Only a single-frame helper wait can attribute a missing receiver to a specific document.
    const receiver =
      args.condition.kind === 'text' ||
      (args.condition.kind === 'element' &&
        args.condition.state !== 'exists' &&
        args.frameId !== undefined)
        ? { tabId: tab.id!, frameId: args.frameId ?? 0 }
        : undefined;
    for (;;) {
      throwIfAborted(executionContext?.signal);
      const documentId = receiver && (await chrome.webNavigation.getFrame(receiver))?.documentId;
      throwIfAborted(executionContext?.signal);
      try {
        const result = await this.evaluateCondition(
          { ...args, timeoutMs: Math.max(0, deadline - Date.now()) },
          tab,
          executionContext,
        );
        return { ...result, tookMs: Date.now() - startedAt };
      } catch (error) {
        if (isAbortError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const payload =
          error instanceof DelegatedWaitError ? parseJsonResult(error.result) : undefined;
        const engineError = payload?.error as { kind?: string } | undefined;
        const observation = ['page', 'element', 'text', 'javascript'].includes(args.condition.kind);
        // Only transport/document loss is retryable. A predicate's own exception
        // must not be mistaken for navigation, even if its text looks identical.
        if (
          receiver &&
          documentId &&
          error instanceof DelegatedWaitError &&
          /^(?:wait_for failed: )?(?:Could not establish connection\. )?Receiving end does not exist\.?$/i.test(
            message,
          )
        ) {
          // A redirect can replace the helper between injection and sendMessage. A missing
          // listener in the same document is a real error, not a reason to poll until timeout.
          const current = await chrome.webNavigation.getFrame(receiver);
          if (!current?.documentId || current.documentId === documentId) throw error;
        } else if (
          !observation ||
          ['runtime_error', 'syntax_error'].includes(engineError?.kind || '') ||
          !/(?:\bFRAME_CHANGED:|Frame with ID \d+ was removed|No frame with id \d+|back[- /]forward cache|document (?:was |is )?unloaded|message (?:port|channel) closed)/i.test(
            message,
          )
        )
          throw error;
        if (args.condition.kind === 'element' && args.condition.ref)
          throw new Error(
            'STALE_DOCUMENT: the wait ref belongs to a document that was replaced; scan again',
          );
        try {
          await chrome.tabs.get(tab.id!);
        } catch {
          throw new Error(`TARGET_CLOSED: tab ${tab.id} is not open`);
        }
        throwIfAborted(executionContext?.signal);
        if (Date.now() >= deadline)
          throw new Error(`TIMEOUT: wait_for timed out during navigation. Last error: ${message}`);
        await abortableDelay(
          Math.min(this.getPollIntervalMs(args), deadline - Date.now()),
          executionContext?.signal,
        );
      }
    }
  }

  protected async conditionFailure(
    error: unknown,
    startedAt: number,
    tabId?: number,
    frameId?: number,
    prefix = '',
  ): Promise<ToolResult> {
    if (error instanceof DelegatedWaitError) {
      // Include earlier documents in the elapsed time, not just the last helper attempt.
      const payload = error.result.structuredContent;
      return {
        ...error.result,
        ...(payload?.reason === 'timeout'
          ? { structuredContent: { ...payload, tookMs: Date.now() - startedAt } }
          : {}),
        content: [{ type: 'text', text: prefix + error.message }],
      };
    }
    const message = prefix + (error instanceof Error ? error.message : 'wait_for failed');
    if (typeof tabId !== 'number' || !message.includes('timed out'))
      return createErrorResponse(message);
    const tookMs = Date.now() - startedAt;
    const pageVisibility = await readPageVisibility(tabId, frameId);
    const code = 'TIMEOUT';
    const guidance = pageVisibility.hidden === true ? HIDDEN_WAIT_GUIDANCE : undefined;
    const detail = [code, message, guidance].filter(Boolean).join(': ');
    return {
      ...createErrorResponse(detail),
      structuredContent: {
        success: false,
        error: detail,
        reason: 'timeout',
        code,
        tookMs,
        pageVisibility,
        guidance,
      },
    };
  }

  protected getTimeoutMs(args: WaitForParams): number {
    return Math.max(0, Math.min(Number(args.timeoutMs ?? 10000), 120000));
  }

  protected getPollIntervalMs(args: WaitForParams): number {
    return Math.max(50, Math.min(Number(args.pollIntervalMs ?? 200), 2000));
  }

  protected async delegateComputerWait(
    args: Parameters<typeof computerTool.execute>[0],
    executionContext?: BrowserToolExecutionContext,
  ): Promise<Record<string, unknown>> {
    throwIfAborted(executionContext?.signal);
    await reportProgress(executionContext, 0, 'Waiting for browser condition');
    const operation = executionContext
      ? computerTool.execute(args, executionContext)
      : computerTool.execute(args);
    const result = await raceWithAbort(operation, executionContext?.signal);
    if (result.isError) {
      throw new DelegatedWaitError(result);
    }

    await reportProgress(executionContext, 100, 'Browser condition matched');
    return parseJsonResult(result) || { success: true };
  }

  protected async pollUntil<T>(
    timeoutMs: number,
    pollIntervalMs: number,
    evaluate: () => Promise<{ matched: boolean; observed?: T; detail?: unknown; error?: string }>,
    describeTimeout: (lastObserved?: T) => string,
    executionContext?: BrowserToolExecutionContext,
    progressLabel = 'condition',
  ): Promise<{ tookMs: number; observed?: T; detail?: unknown }> {
    const startedAt = Date.now();
    let lastObserved: T | undefined;
    let lastDetail: unknown;
    let lastError: string | undefined;
    let lastProgress = -1;
    let lastReportedAt = Number.NEGATIVE_INFINITY;

    const reportElapsedProgress = async (force = false) => {
      const now = Date.now();
      const elapsedMs = now - startedAt;
      const progress = timeoutMs > 0 ? Math.min(99, Math.floor((elapsedMs / timeoutMs) * 100)) : 0;
      if (!force && now - lastReportedAt < PROGRESS_REPORT_INTERVAL_MS) {
        return;
      }
      if (progress <= lastProgress) return;

      await reportProgress(executionContext, progress, `Waiting for ${progressLabel}`);
      lastProgress = progress;
      lastReportedAt = now;
    };

    throwIfAborted(executionContext?.signal);
    await reportElapsedProgress(true);

    while (Date.now() - startedAt <= timeoutMs) {
      throwIfAborted(executionContext?.signal);
      const result = await raceWithAbort(evaluate(), executionContext?.signal);
      throwIfAborted(executionContext?.signal);
      lastObserved = result.observed;
      lastDetail = result.detail;
      lastError = result.error;

      if (result.matched) {
        await reportProgress(executionContext, 100, `Matched ${progressLabel}`);
        return {
          tookMs: Date.now() - startedAt,
          observed: lastObserved,
          detail: lastDetail,
        };
      }

      if (Date.now() - startedAt >= timeoutMs) break;
      await reportElapsedProgress();
      const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
      await abortableDelay(Math.min(pollIntervalMs, remainingMs), executionContext?.signal);
    }

    const timeoutMessage = describeTimeout(lastObserved);
    throw new Error(lastError ? `${timeoutMessage}. Last error: ${lastError}` : timeoutMessage);
  }

  protected async waitForDuration(
    durationMs: number,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<number> {
    const startedAt = Date.now();
    throwIfAborted(executionContext?.signal);
    await reportProgress(executionContext, 0, 'Sleeping');

    while (Date.now() - startedAt < durationMs) {
      const remainingMs = durationMs - (Date.now() - startedAt);
      await abortableDelay(
        Math.min(PROGRESS_REPORT_INTERVAL_MS, remainingMs),
        executionContext?.signal,
      );
      const elapsedMs = Date.now() - startedAt;
      const progress =
        durationMs > 0 ? Math.min(99, Math.floor((elapsedMs / durationMs) * 100)) : 0;
      if (elapsedMs < durationMs) {
        await reportProgress(executionContext, progress, 'Sleeping');
      }
    }

    await reportProgress(executionContext, 100, 'Sleep completed');
    return Date.now() - startedAt;
  }

  protected async waitForStringState(
    kind: 'url' | 'title',
    args: WaitForParams,
    tab: chrome.tabs.Tab,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<WaitEvaluation> {
    const condition = args.condition as Extract<WaitCondition, { kind: 'url' | 'title' }>;
    const timeoutMs = this.getTimeoutMs(args);
    const pollIntervalMs = this.getPollIntervalMs(args);
    const currentBaseline = kind === 'url' ? String(tab.url || '') : String(tab.title || '');
    const matchMode = condition.match || (condition.value ? 'contains' : 'changed');

    if (matchMode !== 'changed' && (!condition.value || !String(condition.value).trim())) {
      throw new Error(`${kind} wait requires a non-empty value unless match="changed"`);
    }

    const result = await this.pollUntil(
      timeoutMs,
      pollIntervalMs,
      async () => {
        const currentTab = await chrome.tabs.get(tab.id!);
        const observed = String(kind === 'url' ? currentTab.url || '' : currentTab.title || '');
        return {
          matched: matchStringValue(observed, condition.value, matchMode, currentBaseline),
          observed,
        };
      },
      (lastObserved) =>
        `wait_for timed out after ${timeoutMs}ms for ${kind} (${matchMode})` +
        (typeof lastObserved === 'string' ? `, last observed: ${lastObserved}` : ''),
      executionContext,
      kind,
    );

    return {
      kind,
      match: matchMode,
      observed: result.observed,
      tookMs: result.tookMs,
    };
  }

  protected async waitForJavascript(
    args: WaitForParams,
    tab: chrome.tabs.Tab,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<WaitEvaluation> {
    const condition = args.condition as Extract<WaitCondition, { kind: 'javascript' }>;
    const timeoutMs = this.getTimeoutMs(args);
    const pollIntervalMs = this.getPollIntervalMs(args);
    // Page-world eval/new Function obeys the site's CSP. Use the existing JS execution
    // engine instead, and return only a boolean so sanitization cannot alter the predicate.
    const code = `
const candidate = (() => (${condition.predicate}))();
const value = typeof candidate === 'function' ? candidate() : candidate;
if (value && typeof value.then === 'function') {
  throw new Error('JavaScript predicates must be synchronous: the predicate returned a Promise.');
}
return !!value;
`;

    const result = await this.pollUntil<unknown>(
      timeoutMs,
      pollIntervalMs,
      async () => {
        throwIfAborted(executionContext?.signal);
        // The task owner lets a predicate in a cross-process frame use the task's held session.
        const executed = await javascriptTool.execute(
          {
            tabId: tab.id!,
            frameId: args.frameId,
            code,
            timeoutMs: Math.max(1, timeoutMs),
            maxOutputBytes: 1024,
          },
          executionContext,
        );
        throwIfAborted(executionContext?.signal);
        const payload = parseJsonResult(executed);
        if (executed.isError || payload?.success !== true) {
          throw new DelegatedWaitError(executed);
        }
        if (payload.result !== 'true' && payload.result !== 'false') {
          throw new Error('JavaScript predicate returned no boolean result');
        }
        const observed = payload.result === 'true';
        return {
          matched: observed,
          observed,
        };
      },
      (lastObserved) =>
        `wait_for timed out after ${timeoutMs}ms for javascript predicate` +
        (lastObserved !== undefined ? `, last observed: ${JSON.stringify(lastObserved)}` : ''),
      executionContext,
      'javascript predicate',
    );

    return {
      kind: 'javascript',
      observed: result.observed,
      tookMs: result.tookMs,
    };
  }

  protected async waitForElement(
    args: WaitForParams,
    tab: chrome.tabs.Tab,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<WaitEvaluation> {
    const condition = args.condition as Extract<WaitCondition, { kind: 'element' }>;
    const state = condition.state || 'visible';

    if (state === 'exists') {
      if (!condition.selector || !String(condition.selector).trim()) {
        throw new Error('element wait with state="exists" requires a selector');
      }

      const timeoutMs = this.getTimeoutMs(args);
      const pollIntervalMs = this.getPollIntervalMs(args);
      const selector = String(condition.selector).trim();
      const selectorType = condition.selectorType || 'css';
      const frameIds = typeof args.frameId === 'number' ? [args.frameId] : undefined;

      const result = await this.pollUntil(
        timeoutMs,
        pollIntervalMs,
        async () => {
          const injected = await chrome.scripting.executeScript({
            target: { tabId: tab.id!, frameIds } as chrome.scripting.InjectionTarget,
            world: 'MAIN',
            func: (nextSelector: string, nextSelectorType: 'css' | 'xpath') => {
              try {
                const element =
                  nextSelectorType === 'xpath'
                    ? document.evaluate(
                        nextSelector,
                        document,
                        null,
                        XPathResult.FIRST_ORDERED_NODE_TYPE,
                        null,
                      ).singleNodeValue
                    : document.querySelector(nextSelector);
                return {
                  success: true,
                  exists: !!element,
                };
              } catch (error) {
                return {
                  success: false,
                  error: error instanceof Error ? error.message : String(error),
                };
              }
            },
            args: [selector, selectorType],
          });

          const observed = Array.isArray(injected) ? injected[0]?.result : undefined;
          return {
            matched: !!(observed as any)?.exists,
            observed,
            error:
              observed && typeof observed === 'object' && (observed as any).success === false
                ? String((observed as any).error || 'selector check failed')
                : undefined,
          };
        },
        () => `wait_for timed out after ${timeoutMs}ms for element existence: ${selector}`,
        executionContext,
        'element existence',
      );

      return {
        kind: 'element',
        state,
        observed: result.observed,
        tookMs: result.tookMs,
      };
    }

    const delegated = await this.delegateComputerWait(
      {
        action: 'wait',
        tabId: tab.id,
        frameId: args.frameId,
        ref: condition.ref,
        selector: condition.selector,
        selectorType: condition.selectorType,
        clickable: state === 'clickable',
        visible: state === 'hidden' ? false : true,
        timeout: this.getTimeoutMs(args),
      },
      executionContext,
    );

    return {
      kind: 'element',
      state,
      observed: delegated.matched,
      matched: delegated.matched,
      matchedFrameId:
        typeof delegated.matchedFrameId === 'number' ? delegated.matchedFrameId : undefined,
      tookMs: Number(delegated.tookMs || 0),
      pageVisibility: delegated.pageVisibility,
      elementState: delegated.elementState,
    };
  }

  protected async evaluateCondition(
    args: WaitForParams,
    tab: chrome.tabs.Tab,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<WaitEvaluation> {
    const condition = args.condition;

    switch (condition.kind) {
      case 'page': {
        if (!condition.url?.trim() || !condition.selector?.trim())
          throw new Error('page requires a non-empty url substring and CSS selector');
        const result = await this.pollUntil(
          this.getTimeoutMs(args),
          this.getPollIntervalMs(args),
          async () => {
            // Read both in the same document and poll; a new URL can precede the new view.
            const [sample] = await chrome.scripting.executeScript({
              target: { tabId: tab.id!, frameIds: [args.frameId ?? 0] },
              func: (url: string, selector: string) => {
                try {
                  const elementVisible = Array.from(document.querySelectorAll(selector)).some(
                    (el) => {
                      const rect = el.getBoundingClientRect();
                      return (
                        rect.width > 0 &&
                        rect.height > 0 &&
                        el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
                      );
                    },
                  );
                  return { urlMatched: location.href.includes(url), elementVisible };
                } catch (e) {
                  return { error: String(e) };
                }
              },
              args: [condition.url, condition.selector],
            });
            const observed = sample?.result;
            if (observed?.error) throw new Error(observed.error);
            return { matched: !!(observed?.urlMatched && observed.elementVisible), observed };
          },
          (last) => `wait_for timed out for page, last observed: ${JSON.stringify(last)}`,
          executionContext,
          'destination page',
        );
        return { kind: 'page', ...result };
      }
      case 'element':
        return await this.waitForElement(args, tab, executionContext);
      case 'text': {
        const delegated = await this.delegateComputerWait(
          {
            action: 'wait',
            tabId: tab.id,
            frameId: args.frameId,
            text: condition.text,
            appear: condition.present !== false,
            timeout: this.getTimeoutMs(args),
          },
          executionContext,
        );

        return {
          kind: 'text',
          observed: delegated.matched,
          matched: delegated.matched,
          tookMs: Number(delegated.tookMs || 0),
          pageVisibility: delegated.pageVisibility,
          elementState: delegated.elementState,
        };
      }
      case 'url':
      case 'title':
        return await this.waitForStringState(condition.kind, args, tab, executionContext);
      case 'javascript':
        return await this.waitForJavascript(args, tab, executionContext);
      case 'network': {
        const delegated = await this.delegateComputerWait(
          {
            action: 'wait',
            tabId: tab.id,
            network: true,
            urlPattern: condition.urlPattern,
            method: condition.method,
            status: condition.status,
            includeStatic: args.includeStatic === true,
            timeout: this.getTimeoutMs(args),
          },
          executionContext,
        );

        return {
          kind: 'network',
          observed: delegated.request,
          matched: delegated.request,
          tookMs: Number(delegated.tookMs || 0),
          pageVisibility: delegated.pageVisibility,
          elementState: delegated.elementState,
        };
      }
      case 'networkIdle': {
        const timeoutMs = this.getTimeoutMs(args);
        const idleMs = Math.max(
          200,
          Math.min(Number(condition.idleMs ?? Math.max(500, Math.floor(timeoutMs / 3))), 5000),
        );
        const startedAt = Date.now();
        throwIfAborted(executionContext?.signal);
        await reportProgress(executionContext, 0, 'Waiting for network idle');
        await waitForNetworkIdle({
          tabId: tab.id!,
          timeoutMs,
          idleMs,
          includeStatic: args.includeStatic,
          signal: executionContext?.signal,
        });
        await reportProgress(executionContext, 100, 'Network is idle');
        return {
          kind: 'networkIdle',
          observed: { idleMs },
          tookMs: Date.now() - startedAt,
        };
      }
      case 'download': {
        const delegated = await this.delegateComputerWait(
          {
            action: 'wait',
            tabId: tab.id,
            download: true,
            filenameContains: condition.filenameContains,
            waitForComplete: condition.waitForComplete !== false,
            timeout: this.getTimeoutMs(args),
          },
          executionContext,
        );

        return {
          kind: 'download',
          observed: delegated.download,
          matched: delegated.download,
          tookMs: Number(delegated.tookMs || 0),
          pageVisibility: delegated.pageVisibility,
          elementState: delegated.elementState,
        };
      }
      case 'sleep': {
        const durationMs = Math.max(0, Math.min(Number(condition.durationMs || 0), 30000));
        const tookMs = await this.waitForDuration(durationMs, executionContext);
        return {
          kind: 'sleep',
          observed: { durationMs },
          tookMs,
        };
      }
      default:
        throw new Error(`Unsupported wait condition: ${(condition as WaitCondition).kind}`);
    }
  }
}

class WaitForTool extends WaitToolsBase {
  name = WAIT_FOR_TOOL_NAME;

  async execute(
    args: WaitForParams,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<ToolResult> {
    throwIfAborted(executionContext?.signal);
    if (!args?.condition || typeof args.condition !== 'object') {
      return createErrorResponse('condition is required for chrome_wait_for');
    }

    const startedAt = Date.now();
    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await this.resolveTargetTab(args);
      throwIfAborted(executionContext?.signal);
      const result = await this.waitAcrossNavigation(args, tab, executionContext);
      return this.createJsonSuccess({
        success: true,
        tool: this.name,
        tabId: tab.id,
        ...result,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      return this.conditionFailure(error, startedAt, tab?.id, args.frameId);
    }
  }
}

class AssertTool extends WaitToolsBase {
  name = ASSERT_TOOL_NAME;

  async execute(
    args: WaitForParams,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<ToolResult> {
    throwIfAborted(executionContext?.signal);
    if (!args?.condition || typeof args.condition !== 'object') {
      return createErrorResponse('condition is required for chrome_assert');
    }

    if (args.condition.kind === 'sleep') {
      return createErrorResponse('chrome_assert does not support condition.kind="sleep"');
    }

    const startedAt = Date.now();
    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await this.resolveTargetTab(args);
      throwIfAborted(executionContext?.signal);
      const result = await this.waitAcrossNavigation(args, tab, executionContext);
      return this.createJsonSuccess({
        success: true,
        tool: this.name,
        passed: true,
        tabId: tab.id,
        ...result,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      return this.conditionFailure(error, startedAt, tab?.id, args.frameId, 'assert failed: ');
    }
  }
}

export const waitForTool = new WaitForTool();
export const assertTool = new AssertTool();
