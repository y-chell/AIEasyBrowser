import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { TOOL_SCHEMAS, type BrowserToolResult } from 'aieasybrowser-shared';
import type { NativeMessagingHost } from '../native-messaging-host';
import { BRIDGE_VERSION, SCAN_TRUNCATION_REASONS } from '../constant';
import {
  browserCommandSchema,
  browserFailure,
  BrowserCommandError,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_SCAN_BUDGET,
  SCAN_LIMITS,
  scanBudgetError,
  type ActionStatus,
  type BrowserCommand,
  type BrowserCommandResponse,
  type ScanOptions,
} from './protocol';
import {
  dispatchBrowserTool,
  getBrowserToolDefinition,
  ToolInputError,
  validateBrowserToolArguments,
} from './tool-dispatch';
import { logger, startTimer } from '../util/diag-log';
import { AnalysisError, isAnalysisTool, runAnalysisTool } from '../analysis';
import { DisplayWakeError, withDisplayAwake } from './display-awake';
import { summarizeScanChanges, type ScanObservation } from './scan-changes';

interface ElementTarget {
  ref: string;
  frameId: number;
  documentId: string;
}

interface BrowserSession {
  id: string;
  tabId?: number;
  revision: number;
  refs: Map<string, ElementTarget>;
  documents: Map<number, string>;
  rescanOptions: Omit<ScanOptions, 'find'>;
  observation?: ScanObservation;
  busy: boolean;
}

interface WorkflowState {
  phase: string;
  actionStatus: ActionStatus;
  completed: number;
  failedAction?: number;
  expectation?: unknown;
  navigation?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recovery(code: string, state: WorkflowState, command: BrowserCommand, selected?: number) {
  const tabId =
    command.command === 'call' && typeof command.args.tabId === 'number'
      ? command.args.tabId
      : selected;
  if (
    !tabId ||
    code === 'TARGET_CLOSED' ||
    state.phase === 'open' ||
    (command.command === 'call' && !command.expect && !command.view)
  )
    return undefined;
  const uncertain = state.actionStatus !== 'not_started';
  if (
    !uncertain &&
    !['STALE_REF', 'STALE_DOCUMENT', 'NOT_INTERACTABLE', 'PAGE_HIDDEN', 'TIMEOUT'].includes(code)
  )
    return undefined;
  return {
    tabId,
    next: tabId === selected ? { command: 'scan' } : { command: 'use', tabId },
    ...(uncertain ? { doNotReplay: true } : {}),
    guidance: uncertain
      ? 'Inspect the result before any further input. Do not repeat completed or uncertain actions.'
      : 'Observe the selected tab again. Use only fresh refs from scan or find.',
  };
}

function decodeToolResult(result: BrowserToolResult, toolName: string): unknown {
  let payload: unknown = result.structuredContent;
  if (payload === undefined) {
    const text = result.content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n');
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text || { content: result.content };
    }
  }
  if (
    result.isError ||
    (isRecord(payload) && (payload.success === false || payload.ok === false))
  ) {
    const message =
      typeof payload === 'string'
        ? payload
        : isRecord(payload)
          ? String(
              payload.error?.message || payload.error || payload.message || 'Browser tool failed',
            )
          : 'Browser tool failed';
    const directInteraction =
      toolName === 'chrome_click_element' || toolName === 'chrome_fill_or_select';
    const structuredCode =
      isRecord(payload) &&
      typeof payload.code === 'string' &&
      /^[A-Z][A-Z0-9_]{0,63}$/.test(payload.code)
        ? payload.code
        : undefined;
    const code =
      structuredCode ??
      (/\bSTALE_DOCUMENT:/.test(message)
        ? 'STALE_DOCUMENT'
        : directInteraction && /\bSTALE_REF:/.test(message)
          ? 'STALE_REF'
          : directInteraction && /\bNOT_INTERACTABLE:/.test(message)
            ? 'NOT_INTERACTABLE'
            : /\bTARGET_CLOSED:/.test(message)
              ? 'TARGET_CLOSED'
              : /\bPAGE_HIDDEN:/.test(message) ||
                  (isRecord(payload) && payload.code === 'PAGE_HIDDEN')
                ? 'PAGE_HIDDEN'
                : 'BROWSER_ERROR');
    let details: Record<string, unknown> | undefined =
      isRecord(payload) && payload.pageVisibility
        ? {
            pageVisibility: payload.pageVisibility,
            ...(payload.reason === 'timeout'
              ? { reason: payload.reason, tookMs: payload.tookMs }
              : {}),
            ...(payload.elementState ? { elementState: payload.elementState } : {}),
            ...(payload.guidance ? { guidance: payload.guidance } : {}),
          }
        : undefined;
    if (isRecord(payload) && typeof payload.inputDispatched === 'boolean')
      details = { ...details, inputDispatched: payload.inputDispatched };
    if (toolName === 'chrome_navigate' && isRecord(payload) && isRecord(payload.navigation))
      details = { ...details, navigation: payload.navigation };
    if (
      isRecord(payload) &&
      (toolName === 'chrome_cdp_command' || toolName === 'chrome_cdp_batch')
    ) {
      details = {
        ...details,
        ...(Array.isArray(payload.results)
          ? {
              results: payload.results,
              executedCount: payload.executedCount,
              stoppedAt: payload.stoppedAt,
            }
          : {
              method: payload.method,
              sentAt: payload.sentAt,
              receivedAt: payload.receivedAt,
              elapsedMs: payload.elapsedMs,
            }),
      };
    }
    throw new BrowserCommandError(code, message, details);
  }
  const attachments = result.content.filter((item) => item.type !== 'text');
  return attachments.length ? { data: payload, attachments } : payload;
}

// A disconnected client must not wait for an uncooperative page Promise or commit its late result.
async function withSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener('abort', aborted);
      reject(signal.reason);
    };
    signal.addEventListener('abort', aborted, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', aborted);
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', aborted);
        reject(error);
      },
    );
    if (signal.aborted) aborted();
  });
}

export class BrowserCommandService {
  private readonly sessions = new Map<string, BrowserSession>();
  /**
   * Correlation id per in-flight command. AsyncLocalStorage keeps it bound to the
   * async call chain, so concurrent commands (including one rejected with
   * SESSION_BUSY) can never overwrite each other's identifier.
   */
  private readonly commandContext = new AsyncLocalStorage<{ id: string }>();

  constructor(private readonly getHost: () => NativeMessagingHost | null) {}

  private currentCommandId(): string {
    return this.commandContext.getStore()?.id ?? 'unknown';
  }

  async execute(
    raw: unknown,
    signal: AbortSignal,
    correlationId?: string,
  ): Promise<BrowserCommandResponse> {
    return this.commandContext.run({ id: correlationId ?? randomUUID() }, () =>
      this.executeInner(raw, signal),
    );
  }

  private async executeInner(raw: unknown, signal: AbortSignal): Promise<BrowserCommandResponse> {
    const parsed = browserCommandSchema.safeParse(raw);
    if (!parsed.success) {
      const message = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
        .join('; ');
      // The request was rejected before validation, so its session and command
      // strings are untrusted. Log only the outcome, never those raw values.
      logger.warn({
        event: 'command.rejected',
        requestId: this.currentCommandId(),
        code: 'INVALID_ARGUMENT',
      });
      const actionIssue = parsed.error.issues.some((issue) => issue.path[0] === 'actions');
      const key = parsed.error.issues[0]?.path[0];
      if ((key === 'limit' || key === 'text') && isRecord(raw)) {
        const error = scanBudgetError(key, raw[key]);
        return browserFailure(error.code, error.message, error.details);
      }
      return browserFailure(
        'INVALID_ARGUMENT',
        actionIssue
          ? `${message}. Each action needs op, e.g. [{"op":"click","ref":"<ref>"}]. See act --help.`
          : message,
      );
    }
    const command = parsed.data;
    const elapsed = startTimer();
    if (signal.aborted) {
      return {
        ...browserFailure(
          signal.reason instanceof BrowserCommandError ? signal.reason.code : 'CANCELLED',
          errorMessage(signal.reason),
        ),
        session: command.session,
        phase: command.command,
        completed: 0,
      };
    }
    const state: WorkflowState = {
      phase: command.command,
      actionStatus: 'not_started',
      completed: 0,
    };
    let session = this.sessions.get(command.session);
    if (command.command === 'session' && command.mode === 'list') {
      return {
        ok: true,
        session: command.session,
        result: [...this.sessions].map(([name, entry]) => ({
          name,
          tabId: entry.tabId,
          refs: entry.refs.size,
          busy: entry.busy,
        })),
      };
    }
    if (command.command === 'session' && command.mode === 'forget' && !session) {
      return { ok: true, session: command.session, result: { forgotten: command.session } };
    }
    if (session?.busy)
      return {
        ...browserFailure('SESSION_BUSY', 'Another command is running in this session'),
        session: command.session,
      };
    if (!session) {
      if (this.sessions.size >= 64)
        return browserFailure(
          'SESSION_LIMIT',
          '64 browser sessions are already in use; forget an unused session',
        );
      session = {
        id: randomUUID(),
        revision: 0,
        refs: new Map(),
        documents: new Map(),
        rescanOptions: DEFAULT_SCAN_BUDGET,
        busy: false,
      };
      this.sessions.set(command.session, session);
    }
    session.busy = true;
    try {
      signal.throwIfAborted();
      const result = await this.run(command, session, state, signal);
      signal.throwIfAborted();
      logger.info({
        event: 'command.done',
        requestId: this.currentCommandId(),
        session: session.id,
        tool: command.command,
        durationMs: elapsed(),
        phase: state.phase,
        actionStatus: state.actionStatus,
        completed: state.completed,
      });
      return { ok: true, session: command.session, result };
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      const message = errorMessage(cause);
      const code =
        cause instanceof BrowserCommandError || cause instanceof DisplayWakeError
          ? cause.code
          : cause instanceof ToolInputError
            ? 'INVALID_ARGUMENT'
            : cause instanceof Error && cause.name === 'AbortError'
              ? 'CANCELLED'
              : /\bSTALE_DOCUMENT:/.test(message)
                ? 'STALE_DOCUMENT'
                : /\bTARGET_CLOSED:/.test(message)
                  ? 'TARGET_CLOSED'
                  : 'BROWSER_ERROR';
      if (
        ([
          'STALE_DOCUMENT',
          'STALE_REF',
          'NOT_INTERACTABLE',
          'TARGET_CLOSED',
          'INVALID_ARGUMENT',
          'NO_TARGET',
          'BRIDGE_UNAVAILABLE',
          'DISPLAY_WAKE_FAILED',
        ].includes(code) ||
          (cause instanceof BrowserCommandError && cause.details?.inputDispatched === false)) &&
        state.actionStatus === 'unknown'
      ) {
        state.actionStatus = state.completed > 0 ? 'partial' : 'not_started';
      }
      logger.warn({
        event: 'command.failed',
        requestId: this.currentCommandId(),
        session: session.id,
        tool: command.command,
        durationMs: elapsed(),
        phase: state.phase,
        actionStatus: state.actionStatus,
        completed: state.completed,
        code,
      });
      const hint = recovery(code, state, command, session.tabId);
      const { navigation, ...progress } = state;
      const details = cause instanceof BrowserCommandError ? cause.details : undefined;
      return {
        ok: false,
        session: command.session,
        error: {
          code,
          message,
          ...(hint || navigation || details
            ? {
                details: {
                  ...details,
                  ...(navigation ? { navigation } : {}),
                  ...(hint ? { recovery: hint } : {}),
                },
              }
            : {}),
        },
        ...progress,
      };
    } finally {
      session.busy = false;
    }
  }

  private invalidate(session: BrowserSession): void {
    session.refs.clear();
    session.documents.clear();
    delete session.observation;
  }

  private target(session: BrowserSession): number {
    if (!session.tabId)
      throw new BrowserCommandError('NO_TARGET', 'Select a tab with use <tabId> or open <url>');
    return session.tabId;
  }

  private async invoke(
    session: BrowserSession,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    documentId?: string,
  ): Promise<any> {
    signal.throwIfAborted();
    validateBrowserToolArguments(name, args);
    const host = this.getHost();
    if (!host) throw new BrowserCommandError('BRIDGE_UNAVAILABLE', 'Native host is not connected');
    const nativeRequestId = randomUUID();
    const elapsed = startTimer();
    const tabId = typeof args.tabId === 'number' ? args.tabId : undefined;
    const frameId = typeof args.frameId === 'number' ? args.frameId : undefined;
    logger.info({
      event: 'tool.start',
      requestId: this.currentCommandId(),
      session: session.id,
      tool: name,
      nativeRequestId,
      tabId,
      frameId,
      hasDocumentId: Boolean(documentId),
    });
    try {
      const result = await withDisplayAwake(
        () =>
          withSignal(
            dispatchBrowserTool(
              host,
              name,
              args,
              {
                transport: 'cli',
                sessionId: `cli:${session.id}`,
                requestId: nativeRequestId,
                documentId,
              },
              { signal, requestId: nativeRequestId },
            ),
            signal,
          ),
        signal,
      );
      signal.throwIfAborted();
      // Decode first: a transport-level success that fails to decode is a tool
      // failure, and must not be logged as tool.ok.
      const decoded = decodeToolResult(result, name);
      signal.throwIfAborted();
      logger.info({
        event: 'tool.ok',
        requestId: this.currentCommandId(),
        session: session.id,
        tool: name,
        nativeRequestId,
        tabId,
        durationMs: elapsed(),
      });
      return decoded;
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      logger[
        cause instanceof BrowserCommandError && cause.code === 'STALE_DOCUMENT' ? 'warn' : 'error'
      ]({
        event: 'tool.failed',
        requestId: this.currentCommandId(),
        session: session.id,
        tool: name,
        nativeRequestId,
        tabId,
        frameId,
        durationMs: elapsed(),
        code:
          cause instanceof BrowserCommandError || cause instanceof DisplayWakeError
            ? cause.code
            : cause instanceof Error && cause.name === 'AbortError'
              ? 'CANCELLED'
              : 'BROWSER_ERROR',
        errorName: cause instanceof Error ? cause.name : undefined,
      });
      throw cause instanceof Error || signal.aborted ? cause : error;
    }
  }

  private async scan(session: BrowserSession, signal: AbortSignal, options: ScanOptions) {
    const page = await this.observe(session, signal, options);
    // A lookup can target a link or container that disappears on the next navigation.
    session.rescanOptions = options.find ? DEFAULT_SCAN_BUDGET : options;
    return page;
  }

  private rescan(
    session: BrowserSession,
    signal: AbortSignal,
    overrides: { limit?: number; text?: number },
  ) {
    const defaults = session.rescanOptions;
    return this.observe(session, signal, {
      ...defaults,
      limit: overrides.limit ?? defaults.limit,
      text: overrides.text ?? defaults.text,
    });
  }

  private async observe(session: BrowserSession, signal: AbortSignal, options: ScanOptions) {
    const tabId = this.target(session);
    this.invalidate(session);
    session.revision += 1;
    const payload = await this.invoke(
      session,
      'chrome_scan_compact',
      {
        tabId,
        frameId: options.frameId,
        ...(options.selector ? { selector: options.selector } : {}),
        ...(options.find ? { find: options.find } : {}),
        maxElements: options.limit,
        maxTextBlocks: options.text,
        includeCoordinates: false,
      },
      signal,
    );
    if (!isRecord(payload) || payload.tabId !== tabId || !Array.isArray(payload.frames)) {
      throw new BrowserCommandError(
        'INVALID_SCAN',
        'The scan did not return the selected tab and frame documents',
      );
    }
    if (
      options.find &&
      (!payload.frames.length ||
        !isRecord(payload.find) ||
        (['name', 'role', 'context', 'exact'] as const).some(
          (key) => options.find?.[key] !== payload.find[key],
        ) ||
        (options.frameId !== undefined &&
          (payload.frames.length !== 1 || payload.frames[0]?.frameId !== options.frameId)))
    ) {
      throw new BrowserCommandError(
        'INVALID_SCAN',
        'Find filter not confirmed; reload the matching extension and scan again',
      );
    }
    if (
      options.selector &&
      (payload.scope?.selector !== options.selector ||
        payload.scope?.frameId !== (options.frameId ?? 0) ||
        payload.frames.length !== 1 ||
        payload.frames[0]?.frameId !== (options.frameId ?? 0))
    ) {
      throw new BrowserCommandError('INVALID_SCAN', 'The scan did not confirm the requested scope');
    }

    const elements: Record<string, unknown>[] = [];
    const text: Record<string, unknown>[] = [];
    const frames: Record<string, unknown>[] = [];
    const tables: Record<string, unknown>[] = [];
    let matchedAtLeast = 0;
    const refs = new Map<string, ElementTarget>();
    const documents = new Map<number, string>();
    const scanHints: Record<string, unknown>[] = [];
    const errors: string[] = Array.isArray(payload.errors) ? payload.errors.slice(0, 10) : [];
    const truncated = {
      controls: false,
      text: false,
      tables: false,
      other: (payload.errors?.length ?? 0) > errors.length || payload.frames.length > 20,
    };
    for (const frame of payload.frames) {
      if (
        !isRecord(frame) ||
        !Number.isInteger(frame.frameId) ||
        typeof frame.documentId !== 'string' ||
        !frame.documentId
      ) {
        throw new BrowserCommandError(
          'INVALID_SCAN',
          'A frame has no documentId; reload the updated extension and scan again',
        );
      }
      documents.set(frame.frameId, frame.documentId);
      truncated.tables ||= frame.tablesTruncated === true;
      for (const table of Array.isArray(frame.tables) ? frame.tables : []) {
        if (tables.length === 5) {
          truncated.tables = true;
          break;
        }
        if (
          !isRecord(table) ||
          typeof table.selector !== 'string' ||
          !table.selector ||
          table.selector.length > 2048
        )
          continue;
        tables.push({
          frameId: frame.frameId,
          selector: table.selector,
          ...(typeof table.label === 'string' ? { label: table.label.slice(0, 83) } : {}),
          ...(Array.isArray(table.headers)
            ? { headers: table.headers.slice(0, 5).map((s: unknown) => String(s).slice(0, 63)) }
            : {}),
        });
      }
      const elementsBefore = elements.length;
      const textBefore = text.length;
      if (frames.length < 20)
        frames.push({
          frameId: frame.frameId,
          url: frame.url,
          readyState: frame.readyState,
          ...(isRecord(frame.pageVisibility) ? { pageVisibility: frame.pageVisibility } : {}),
        });
      for (const element of Array.isArray(frame.elements) ? frame.elements : []) {
        if (!isRecord(element) || typeof element.ref !== 'string') continue;
        if (elements.length >= options.limit) break;
        const ref = `${session.id}.${session.revision}.${elements.length + 1}`;
        refs.set(ref, { ref: element.ref, frameId: frame.frameId, documentId: frame.documentId });
        const attrs = isRecord(element.attrs) ? element.attrs : {};
        elements.push({
          ref,
          frameId: frame.frameId,
          kind: element.kind,
          role: element.role,
          text: typeof element.text === 'string' ? element.text.slice(0, 160) : '',
          ...(typeof element.context === 'string' && element.context
            ? { context: element.context.slice(0, 83) }
            : {}),
          ...(element.enabled === false ? { disabled: true } : {}),
          ...(element.visible === false ? { hidden: true } : {}),
          ...(typeof element.label === 'string' && element.label
            ? { label: element.label.slice(0, 160) }
            : attrs['aria-label']
              ? { label: attrs['aria-label'] }
              : {}),
          ...(attrs.placeholder ? { placeholder: attrs.placeholder } : {}),
          ...(attrs.id ? { id: attrs.id } : {}),
          ...(attrs.href ? { href: attrs.href } : {}),
          ...(typeof attrs.checked === 'boolean'
            ? { checked: attrs.checked }
            : ['true', 'false', 'mixed'].includes(attrs['aria-checked'])
              ? {
                  checked:
                    attrs['aria-checked'] === 'mixed' ? 'mixed' : attrs['aria-checked'] === 'true',
                }
              : {}),
          ...(['true', 'false'].includes(attrs['aria-expanded'])
            ? { expanded: attrs['aria-expanded'] === 'true' }
            : {}),
          ...(['true', 'false'].includes(attrs['aria-selected'])
            ? { selected: attrs['aria-selected'] === 'true' }
            : {}),
          ...(typeof attrs.required === 'boolean' ? { required: attrs.required } : {}),
          ...(typeof attrs.readOnly === 'boolean' ? { readOnly: attrs.readOnly } : {}),
          ...(typeof attrs.hasValue === 'boolean' ? { hasValue: attrs.hasValue } : {}),
          ...(Number.isInteger(attrs.optionCount) && attrs.optionCount >= 0
            ? { optionCount: attrs.optionCount }
            : {}),
          ...(Array.isArray(attrs.options) && !attrs.autofill?.protected
            ? {
                options: attrs.options
                  .slice(0, 20)
                  .filter(isRecord)
                  .map((option) => ({
                    label: String(option.label ?? '').slice(0, 120),
                    value: String(option.value ?? '').slice(0, 120),
                    ...(option.disabled === true ? { disabled: true } : {}),
                    ...(typeof option.selected === 'boolean' ? { selected: option.selected } : {}),
                  })),
                optionsTruncated: attrs.optionsTruncated === true || attrs.options.length > 20,
              }
            : {}),
          ...(!attrs.autofill?.protected &&
          Number.isInteger(attrs.selectedIndex) &&
          attrs.selectedIndex >= -1
            ? { selectedIndex: attrs.selectedIndex }
            : {}),
          ...(!attrs.autofill?.protected &&
          (attrs.selectedOption === null || isRecord(attrs.selectedOption))
            ? {
                selectedOption:
                  attrs.selectedOption === null
                    ? null
                    : {
                        label: String(attrs.selectedOption.label ?? '').slice(0, 120),
                        value: String(attrs.selectedOption.value ?? '').slice(0, 120),
                      },
              }
            : {}),
          ...(attrs.autofill?.protected ? { protected: true } : {}),
        });
      }
      for (const block of Array.isArray(frame.textBlocks) ? frame.textBlocks : []) {
        if (!isRecord(block)) continue;
        if (text.length >= options.text) break;
        text.push({
          frameId: frame.frameId,
          tag: block.tag,
          text: String(block.text || '').slice(0, 300),
          ...(block.kind === 'status'
            ? {
                kind: 'status',
                ...(typeof block.selector === 'string' && block.selector.length <= 300
                  ? { selector: block.selector }
                  : {}),
              }
            : {}),
        });
      }
      const returnedElements = elements.length - elementsBefore;
      const returnedText = text.length - textBefore;
      const lowerBound = (value: unknown, returned: number) =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= returned
          ? value
          : returned;
      const matchedElements = lowerBound(frame.counts?.elements, frame.elements?.length ?? 0);
      matchedAtLeast += matchedElements;
      const matchedText = lowerBound(frame.counts?.textBlocks, frame.textBlocks?.length ?? 0);
      const controlsCut = frame.truncated?.elements === true || matchedElements > returnedElements;
      // Text counts precede filtering and deduplication. Only actual omissions imply a cut.
      const textCut =
        frame.truncated?.textBlocks === true || (frame.textBlocks?.length ?? 0) > returnedText;
      truncated.controls ||= controlsCut;
      truncated.text ||= textCut;
      truncated.other ||= Object.entries(frame.truncated || {}).some(
        ([key, value]) => key !== 'elements' && key !== 'textBlocks' && value === true,
      );
      if (scanHints.length < 5 && (controlsCut || textCut)) {
        const limit = Math.min(SCAN_LIMITS.limit.max, Math.max(options.limit, matchedElements));
        const nextText =
          textCut && options.text > 0
            ? Math.min(SCAN_LIMITS.text.max, Math.max(options.text, matchedText))
            : options.text;
        const guidance: string[] = [];
        if (controlsCut) {
          if (limit > options.limit)
            guidance.push(`Use --limit ${limit} for more controls in this frame.`);
          guidance.push(
            options.find
              ? 'Narrow the control search by name, role, context, --frame or --selector.'
              : 'Target this frame or use --selector to narrow the control scan.',
          );
        }
        if (textCut) {
          if (options.text === 0) guidance.push('Text was omitted by --text 0.');
          else if (nextText > options.text)
            guidance.push(`Use --text ${nextText} only if more text is needed.`);
          else
            guidance.push('For more text, target this frame or narrow the scope with --selector.');
        }
        scanHints.push({
          frameId: frame.frameId,
          elements: {
            returned: returnedElements,
            matchedAtLeast: matchedElements,
            truncated: controlsCut,
          },
          text: { returned: returnedText, matchedAtLeast: matchedText, truncated: textCut },
          nextScan: {
            command: 'scan',
            frameId: frame.frameId,
            limit,
            text: nextText,
            ...(options.selector ? { selector: options.selector } : {}),
            ...(options.find ? { find: options.find } : {}),
          },
          guidance: guidance.join(' '),
        });
      }
    }
    signal.throwIfAborted();
    session.refs = refs;
    session.documents = documents;
    const match = options.find && {
      filter: options.find,
      matchedAtLeast,
      status:
        matchedAtLeast > 1
          ? 'multiple'
          : truncated.controls || errors.length
            ? 'incomplete'
            : matchedAtLeast
              ? 'unique'
              : 'none',
    };
    const truncationReasons = SCAN_TRUNCATION_REASONS.filter((reason) => truncated[reason]);
    const page = {
      tabId,
      title: payload.title,
      url: payload.url,
      snapshot: `${session.id}.${session.revision}`,
      ...(options.selector
        ? { scope: { selector: options.selector, frameId: options.frameId ?? 0 } }
        : {}),
      elements,
      ...(match ? { match } : {}),
      ...(tables.length || truncated.tables ? { tables, tablesTruncated: truncated.tables } : {}),
      text,
      frames,
      truncated: truncationReasons.length > 0,
      ...(truncationReasons.length ? { truncationReasons } : {}),
      errors,
      ...(scanHints.length ? { scanHints } : {}),
    };
    session.observation = { page, options, documents: new Map(documents), targets: new Map(refs) };
    return page;
  }

  private async run(
    command: BrowserCommand,
    session: BrowserSession,
    state: WorkflowState,
    signal: AbortSignal,
  ): Promise<unknown> {
    const timeoutMs = command.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    // Leave time for the tool to return its observations before the outer command
    // deadline aborts it and replaces them with a generic TIMEOUT.
    const waitBudget = () =>
      Math.max(1, deadline - Date.now() - Math.min(1000, Math.ceil(timeoutMs * 0.2)));
    switch (command.command) {
      case 'health': {
        const health = await this.invoke(session, 'chrome_health', {}, signal);
        return {
          ...health,
          bridge: { version: BRIDGE_VERSION, transport: 'cli', sessions: this.sessions.size },
        };
      }
      case 'tabs':
      case 'use': {
        const data = await this.invoke(session, 'get_windows_and_tabs', {}, signal);
        if (!Array.isArray(data?.windows))
          throw new BrowserCommandError('INVALID_RESULT', 'Browser returned no window list');
        const tabs = data.windows.flatMap((window: any) =>
          (Array.isArray(window.tabs) ? window.tabs : []).map((tab: any) => ({
            tabId: tab.tabId ?? tab.id,
            windowId: window.windowId ?? window.id,
            title: tab.title,
            url: tab.url,
            active: tab.active,
          })),
        );
        if (command.command === 'tabs') {
          const match = command.match?.toLowerCase();
          return {
            tabs: match
              ? tabs.filter((tab: any) => `${tab.title} ${tab.url}`.toLowerCase().includes(match))
              : tabs,
          };
        }
        const selected = tabs.find((tab: any) => tab.tabId === command.tabId);
        if (!selected)
          throw new BrowserCommandError('TARGET_CLOSED', `Tab ${command.tabId} is not open`);
        const focused = command.focus
          ? await this.invoke(session, 'chrome_switch_tab', { tabId: command.tabId }, signal)
          : undefined;
        signal.throwIfAborted();
        this.invalidate(session);
        session.tabId = command.tabId;
        session.rescanOptions = DEFAULT_SCAN_BUDGET;
        return {
          ...selected,
          ...(isRecord(focused) && focused.focusVerification
            ? {
                focusVerification: focused.focusVerification,
                active: focused.active ?? selected.active,
              }
            : {}),
        };
      }
      case 'open': {
        if ((command.selector || command.find) && (!command.expect || !command.scan))
          throw new BrowserCommandError(
            'INVALID_ARGUMENT',
            '--selector and --find require a readiness check and a scan',
          );
        const tabId = command.current ? this.target(session) : undefined;
        this.invalidate(session);
        session.rescanOptions = DEFAULT_SCAN_BUDGET;
        state.actionStatus = 'unknown';
        let opened;
        try {
          opened = await this.invoke(
            session,
            'chrome_navigate',
            {
              url: command.url,
              tabId,
              background: command.background,
              ...(command.expect ? { waitForCommit: true, timeoutMs: waitBudget() } : {}),
            },
            signal,
          );
        } catch (error) {
          const navigation =
            error instanceof BrowserCommandError ? error.details?.navigation : undefined;
          if (isRecord(navigation) && Number.isInteger(navigation.tabId)) {
            session.tabId = navigation.tabId;
            state.navigation = navigation;
            state.actionStatus = 'completed';
            state.completed = 1;
          }
          throw error;
        }
        state.actionStatus = 'completed';
        state.completed = 1;
        if (!Number.isInteger(opened?.tabId))
          throw new BrowserCommandError('INVALID_RESULT', 'Navigation returned no tabId');
        session.tabId = opened.tabId;
        // A later deadline replaces the thrown error, but cannot undo a confirmed navigation.
        state.navigation = opened;
        if (!command.expect) return { ...opened, actionStatus: state.actionStatus };
        if (!['committed', 'not_requested'].includes(opened.navigationStatus))
          throw new BrowserCommandError(
            'INVALID_RESULT',
            'Navigation did not confirm a commit or explicit URL reuse',
          );
        state.phase = 'expect';
        // Limit only implicit background readiness, not the commit or an explicit deadline.
        const readinessMs =
          command.background && command.timeoutMs === undefined
            ? Math.min(30_000, waitBudget())
            : waitBudget();
        const expectation = await this.invoke(
          session,
          'chrome_wait_for',
          { tabId: opened.tabId, frameId: 0, condition: command.expect, timeoutMs: readinessMs },
          signal,
        );
        state.expectation = expectation;
        state.phase = 'scan';
        const page = command.scan
          ? await this.scan(session, signal, {
              limit: command.limit,
              text: command.text,
              frameId: 0,
              selector: command.selector,
              find: command.find,
            })
          : undefined;
        // tabs.create/update snapshots may still describe the previous document.
        // Only a completed scan supplies current page metadata; commit stays historical.
        const {
          url: _url,
          title: _title,
          pendingUrl: _pendingUrl,
          tabStatus: _tabStatus,
          ...navigation
        } = opened;
        return {
          ...navigation,
          message: 'Expected page condition satisfied',
          actionStatus: state.actionStatus,
          expectation,
          ...(page ? { url: page.url, title: page.title, page } : {}),
        };
      }
      case 'scan':
        return this.scan(session, signal, {
          find: command.find,
          limit: command.limit,
          text: command.text,
          frameId: command.frameId,
          selector: command.selector,
        });
      case 'table': {
        const tabId = this.target(session);
        this.invalidate(session);
        return this.invoke(
          session,
          'chrome_read_table',
          {
            tabId,
            frameId: command.frameId,
            selector: command.selector,
            maxRows: command.maxRows,
            maxBytes: command.maxBytes,
          },
          signal,
        );
      }
      case 'view': {
        if (command.selector && command.fullPage)
          throw new BrowserCommandError('INVALID_ARGUMENT', 'Choose either --selector or --full');
        const tabId = this.target(session);
        this.invalidate(session);
        return this.invoke(
          session,
          'chrome_screenshot',
          {
            tabId,
            background: true,
            storeBase64: true,
            savePng: false,
            fullPage: command.fullPage,
            ...(command.selector ? { selector: command.selector } : {}),
            imageFormat: 'image/jpeg',
            quality: 0.9,
            maxOutputWidth: 1600,
            maxOutputHeight: command.fullPage ? 3200 : 1600,
          },
          signal,
        );
      }
      case 'act': {
        if (command.changesOnly && !command.scan)
          throw new BrowserCommandError('INVALID_ARGUMENT', 'Choose either --changes or --no-scan');
        const tabId = this.target(session);
        const before = session.observation;
        // Resolve the whole batch before sending any action, so malformed/foreign refs cannot cause partial execution.
        const actions = command.actions.map((action) => {
          if (action.op === 'press') {
            const frameId = action.frameId ?? 0;
            const documentId = session.documents.get(frameId);
            if (!documentId)
              throw new BrowserCommandError(
                'STALE_REF',
                'Scan the target frame before pressing keys',
              );
            return {
              name: 'chrome_keyboard',
              args: {
                tabId,
                frameId,
                keys: action.keys,
                ...(action.trusted ? { trusted: true } : {}),
              },
              documentId,
            };
          }
          const target = session.refs.get(action.ref);
          if (!target)
            throw new BrowserCommandError(
              'STALE_REF',
              `Unknown or expired ref ${action.ref}; use refs from this session's latest scan`,
            );
          return {
            name: action.op === 'click' ? 'chrome_click_element' : 'chrome_fill_or_select',
            args: {
              tabId,
              frameId: target.frameId,
              ref: target.ref,
              ...(action.op === 'click'
                ? { double: action.double, ...(action.trusted ? { trusted: true } : {}) }
                : {
                    value: action.value,
                    ...(action.op === 'select' ? { selectOption: true } : {}),
                  }),
            },
            documentId: target.documentId,
          };
        });
        this.invalidate(session);
        for (const [index, action] of actions.entries()) {
          state.phase = 'action';
          state.failedAction = index;
          state.actionStatus = 'unknown';
          await this.invoke(session, action.name, action.args, signal, action.documentId);
          state.completed += 1;
          state.actionStatus = state.completed === actions.length ? 'completed' : 'partial';
        }
        delete state.failedAction;
        let expectation: unknown;
        if (command.expect) {
          state.phase = 'expect';
          expectation = await this.invoke(
            session,
            'chrome_assert',
            { tabId, condition: command.expect, timeoutMs: waitBudget() },
            signal,
          );
          state.expectation = expectation;
        }
        state.phase = 'scan';
        const page = command.scan ? await this.rescan(session, signal, command) : undefined;
        const changes =
          before && page && session.observation
            ? summarizeScanChanges(before, session.observation, command.changesOnly)
            : undefined;
        let view: unknown;
        if (command.view) {
          state.phase = 'view';
          view = await this.captureView(session, signal);
        }
        return {
          actionStatus: 'completed',
          completed: state.completed,
          ...(expectation === undefined ? {} : { expectation }),
          ...(page === undefined
            ? {}
            : command.changesOnly
              ? {
                  observation: {
                    snapshot: page.snapshot,
                    truncated: page.truncated,
                    truncationReasons: page.truncationReasons,
                    errors: page.errors,
                    scope: page.scope,
                    ...(page.truncated || page.errors.length
                      ? { next: 'Use find or scan for full current targets.' }
                      : {}),
                  },
                }
              : { page }),
          ...(changes === undefined ? {} : { changes }),
          ...(view === undefined ? {} : { view }),
        };
      }
      case 'wait': {
        const tabId = this.target(session);
        state.phase = 'wait';
        const observed = await this.invoke(
          session,
          'chrome_wait_for',
          {
            tabId,
            frameId: command.frameId,
            condition: command.condition,
            timeoutMs: waitBudget(),
          },
          signal,
        );
        state.phase = 'scan';
        return {
          observed,
          ...(command.scan ? { page: await this.rescan(session, signal, command) } : {}),
        };
      }
      case 'eval': {
        const tabId = this.target(session);
        this.invalidate(session);
        state.actionStatus = 'unknown';
        const result = await this.invoke(
          session,
          'chrome_javascript',
          {
            tabId,
            frameId: command.frameId,
            code: command.code,
            timeoutMs,
            maxOutputBytes: 16_384,
          },
          signal,
        );
        state.actionStatus = 'completed';
        return result;
      }
      case 'tools': {
        const query = command.query?.toLowerCase();
        return TOOL_SCHEMAS.filter(
          (tool) => !query || `${tool.name} ${tool.description}`.toLowerCase().includes(query),
        ).map((tool) => ({
          name: tool.name,
          description: tool.description?.split('\n')[0].slice(0, 160),
        }));
      }
      case 'describe':
        return getBrowserToolDefinition(command.tool);
      case 'call': {
        const tool = getBrowserToolDefinition(command.tool);
        const args = { ...command.args };
        if ((command.expect || command.view) && isAnalysisTool(command.tool)) {
          throw new BrowserCommandError(
            'INVALID_ARGUMENT',
            'Analysis tools do not support --expect or --view',
          );
        }
        if (isAnalysisTool(command.tool)) {
          // Analysis runs in this process; only scriptId input touches the browser.
          if (
            args.scriptId !== undefined &&
            args.tabId === undefined &&
            session.tabId !== undefined
          )
            args.tabId = session.tabId;
          validateBrowserToolArguments(command.tool, args);
          try {
            return await runAnalysisTool(command.tool, args, {
              invoke: (name, toolArgs) => this.invoke(session, name, toolArgs, signal),
              signal,
            });
          } catch (error) {
            if (error instanceof AnalysisError)
              throw new BrowserCommandError(error.code, error.message);
            throw error;
          }
        }
        if (
          'tabId' in (tool.inputSchema.properties || {}) &&
          args.tabId === undefined &&
          session.tabId !== undefined
        )
          args.tabId = session.tabId;
        validateBrowserToolArguments(command.tool, args);
        if (
          (command.expect || command.view) &&
          (!Number.isInteger(args.tabId) || !('tabId' in (tool.inputSchema.properties || {})))
        ) {
          throw new BrowserCommandError(
            'INVALID_ARGUMENT',
            '--expect and --view require a tool with a target tabId',
          );
        }
        if (
          command.tool === 'chrome_close_tabs' &&
          args.tabIds === undefined &&
          args.url === undefined
        )
          args.tabIds = [this.target(session)];
        this.invalidate(session);
        state.actionStatus = 'unknown';
        const result = await this.invoke(session, command.tool, args, signal);
        state.actionStatus = 'completed';
        if (!command.expect && !command.view) return result;
        state.completed = 1;
        let expectation: unknown;
        if (command.expect) {
          state.phase = 'expect';
          expectation = await this.invoke(
            session,
            'chrome_assert',
            { tabId: args.tabId, condition: command.expect, timeoutMs: waitBudget() },
            signal,
          );
          state.expectation = expectation;
        }
        let view: unknown;
        if (command.view) {
          state.phase = 'view';
          view = await this.captureView(session, signal, args.tabId as number);
        }
        return {
          result,
          actionStatus: 'completed',
          completed: 1,
          ...(expectation === undefined ? {} : { expectation }),
          ...(view === undefined ? {} : { view }),
        };
      }
      case 'session':
        if (command.mode === 'forget') {
          this.sessions.delete(command.session);
          return { forgotten: command.session };
        }
        return {
          name: command.session,
          tabId: session.tabId,
          refs: session.refs.size,
          snapshot: `${session.id}.${session.revision}`,
        };
    }
  }

  private captureView(session: BrowserSession, signal: AbortSignal, tabId = this.target(session)) {
    return this.invoke(
      session,
      'chrome_screenshot',
      {
        tabId,
        background: true,
        storeBase64: true,
        savePng: false,
        fullPage: false,
        imageFormat: 'image/jpeg',
        quality: 0.9,
        maxOutputWidth: 1600,
        maxOutputHeight: 1600,
      },
      signal,
    );
  }
}
