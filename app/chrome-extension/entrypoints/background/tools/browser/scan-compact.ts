import {
  createErrorResponse,
  createStructuredToolResult,
  type ToolResult,
} from '@/common/tool-handler';
import { ERROR_MESSAGES } from '@/common/constants';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import { rememberRefTargets } from '@/utils/ref-target-store';
import { BaseBrowserToolExecutor } from '../base-browser';
import type { BrowserToolExecutionContext } from '../browser-session-context';
import { TOOL_NAMES } from 'aieasybrowser-shared';

interface ScanCompactParams {
  tabId?: number;
  windowId?: number;
  frameId?: number;
  selector?: string;
  find?: { name?: string; role?: string; context?: string; exact?: boolean };
  maxElements?: number;
  maxTextBlocks?: number;
  includeTextBlocks?: boolean;
  includeIframes?: boolean;
  includeCoordinates?: boolean;
}

interface FrameDescriptor {
  frameId: number;
  url?: string;
  documentId?: string;
}

interface ScanCompactResponse {
  success: boolean;
  find?: ScanCompactParams['find'];
  tables?: unknown[];
  tablesTruncated?: boolean;
  scope?: { selector?: string };
  error?: string;
  title?: string;
  url?: string;
  readyState?: string;
  pageVisibility?: Record<string, unknown>;
  viewport?: Record<string, unknown>;
  counts?: Record<string, number>;
  elements?: unknown[];
  forms?: unknown[];
  overlays?: unknown[];
  iframes?: unknown[];
  textBlocks?: unknown[];
  truncated?: Record<string, boolean>;
  refMap?: Array<{ ref?: string; selector?: string; rect?: unknown; frameId?: number }>;
}

class ScanCompactTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.SCAN_COMPACT;

  private createJsonSuccess(payload: Record<string, unknown>): ToolResult {
    return createStructuredToolResult(payload);
  }

  private clampInt(value: unknown, fallback: number, min: number, max: number): number {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(num)));
  }

  private async getReadableFrames(tabId: number, strict = false): Promise<FrameDescriptor[]> {
    try {
      const frames = await chrome.webNavigation.getAllFrames({ tabId });
      if (Array.isArray(frames) && frames.length > 0) {
        return frames
          .filter((frame) => Number.isInteger(frame.frameId) && frame.frameId >= 0)
          .map((frame) => ({
            frameId: frame.frameId,
            url: frame.url,
            documentId: frame.documentId,
          }));
      }
    } catch (error) {
      if (strict) throw error;
      console.warn('scan_compact: failed to enumerate frames, falling back to top frame', error);
    }

    if (strict) throw new Error('No readable frame documents found');
    return [{ frameId: 0 }];
  }

  private mergeCounts(frames: Array<{ counts?: Record<string, number> }>): Record<string, number> {
    const total: Record<string, number> = {};
    for (const frame of frames) {
      for (const [key, value] of Object.entries(frame.counts || {})) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          total[key] = (total[key] || 0) + value;
        }
      }
    }
    return total;
  }

  async execute(
    args: ScanCompactParams,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<ToolResult> {
    const strict = executionContext?.strictTarget === true;
    const maxElements = this.clampInt(args?.maxElements ?? 80, 80, 1, 200);
    const maxTextBlocks = this.clampInt(args?.maxTextBlocks ?? 20, 20, 0, 80);
    const includeTextBlocks = args?.includeTextBlocks !== false;
    const includeIframes = args?.includeIframes !== false;
    const includeCoordinates = args?.includeCoordinates !== false;
    const selector = args?.selector?.trim();
    if (args?.selector !== undefined && !selector) {
      return createErrorResponse('SCAN_SCOPE_INVALID: selector must not be empty');
    }

    const requestedFrameId =
      args?.frameId === undefined
        ? selector
          ? 0
          : undefined
        : this.clampInt(args.frameId, -1, 0, 1_000_000);
    if (typeof requestedFrameId === 'number' && requestedFrameId < 0) {
      return createErrorResponse(
        `${ERROR_MESSAGES.INVALID_PARAMETERS}: frameId must be a non-negative integer`,
      );
    }

    try {
      const explicit = await this.tryGetTab(args?.tabId);
      const tab = explicit || (await this.getActiveTabOrThrowInWindow(args?.windowId));
      if (!tab.id) {
        return createErrorResponse(ERROR_MESSAGES.TAB_NOT_FOUND + ': Active tab has no ID');
      }

      const allFrames = await this.getReadableFrames(tab.id, strict);
      const frames =
        typeof requestedFrameId === 'number'
          ? allFrames.filter((frame) => frame.frameId === requestedFrameId)
          : allFrames;
      const framesToScan =
        frames.length > 0
          ? frames
          : typeof requestedFrameId === 'number'
            ? [{ frameId: requestedFrameId }]
            : [{ frameId: 0, url: tab.url }];
      const frameIds = framesToScan.map((frame) => frame.frameId);

      if (!strict) {
        await this.injectContentScript(
          tab.id,
          ['inject-scripts/accessibility-tree-helper.js'],
          false,
          'ISOLATED',
          typeof requestedFrameId !== 'number',
          typeof requestedFrameId === 'number' ? [requestedFrameId] : undefined,
        );
      }

      const scannedFrames: Array<Record<string, unknown> & { counts?: Record<string, number> }> =
        [];
      const errors: string[] = [];

      for (const frame of framesToScan) {
        try {
          executionContext?.signal?.throwIfAborted();
          if (strict) {
            if (!frame.documentId) throw new Error('Frame documentId is unavailable');
            await this.injectContentScript(
              tab.id,
              ['inject-scripts/accessibility-tree-helper.js'],
              false,
              'ISOLATED',
              false,
              undefined,
              frame.documentId,
            );
            executionContext?.signal?.throwIfAborted();
          }
          const response = (await this.sendMessageToTab(
            tab.id,
            {
              action: TOOL_MESSAGE_TYPES.SCAN_COMPACT,
              maxElements,
              maxTextBlocks,
              includeTextBlocks,
              includeIframes,
              includeCoordinates,
              ...(args.find ? { find: args.find } : {}),
              ...(selector ? { selector } : {}),
            },
            frame.frameId,
            strict ? frame.documentId : undefined,
          )) as ScanCompactResponse;
          executionContext?.signal?.throwIfAborted();

          if (!response?.success) {
            errors.push(`frame ${frame.frameId}: ${response?.error || 'scan failed'}`);
            continue;
          }
          if (selector && response.scope?.selector !== selector) {
            throw new Error('INVALID_SCAN: page helper did not confirm the requested scope');
          }
          if (
            args.find &&
            (!response.find ||
              (['name', 'role', 'context', 'exact'] as const).some(
                (key) => response.find?.[key] !== args.find?.[key],
              ))
          ) {
            throw new Error(
              'INVALID_SCAN: page helper did not confirm find; reload the extension and page',
            );
          }

          const refMap = Array.isArray(response.refMap)
            ? response.refMap.map((entry) => ({ ...entry, frameId: frame.frameId }))
            : [];
          if (refMap.length > 0) {
            rememberRefTargets(tab.id, refMap);
          }

          scannedFrames.push({
            frameId: frame.frameId,
            documentId: frame.documentId,
            isTopFrame: frame.frameId === 0,
            frameUrl: frame.url || response.url || '',
            title: response.title || '',
            url: response.url || frame.url || '',
            readyState: response.readyState || 'unknown',
            pageVisibility: response.pageVisibility || null,
            viewport: response.viewport || null,
            counts: response.counts || {},
            elements: response.elements || [],
            ...(response.tables
              ? { tables: response.tables, tablesTruncated: response.tablesTruncated }
              : {}),
            forms: response.forms || [],
            overlays: response.overlays || [],
            iframes: response.iframes || [],
            textBlocks: response.textBlocks || [],
            truncated: response.truncated || {},
            refMapCount: refMap.length,
          });
        } catch (error) {
          errors.push(
            `frame ${frame.frameId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (scannedFrames.length === 0) {
        return createErrorResponse(errors[0] || 'No readable frames could be scanned');
      }

      const topFrame = scannedFrames.find((frame) => frame.isTopFrame) || scannedFrames[0];

      return this.createJsonSuccess({
        success: true,
        tool: this.name,
        tabId: tab.id,
        windowId: tab.windowId,
        title: topFrame.title || tab.title || '',
        url: topFrame.url || tab.url || '',
        ...(selector ? { scope: { selector, frameId: requestedFrameId } } : {}),
        ...(args.find ? { find: args.find } : {}),
        viewport: topFrame.viewport || null,
        frameCount: frameIds.length,
        framesScanned: scannedFrames.length,
        counts: this.mergeCounts(scannedFrames),
        limits: {
          maxElements,
          maxTextBlocks,
          includeTextBlocks,
          includeIframes,
          includeCoordinates,
        },
        frames: scannedFrames,
        errors,
        tips: 'Use returned ref values with chrome_click_element/chrome_fill_or_select/chrome_computer. If the target is missing, try chrome_read_page or chrome_screenshot.',
      });
    } catch (error) {
      return createErrorResponse(
        `Error scanning page compactly: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const scanCompactTool = new ScanCompactTool();
