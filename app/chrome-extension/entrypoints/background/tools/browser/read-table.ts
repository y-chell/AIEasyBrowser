import {
  createErrorResponse,
  createStructuredToolResult,
  type ToolResult,
} from '@/common/tool-handler';
import { TOOL_NAMES } from 'aieasybrowser-shared';
import type { BrowserToolExecutionContext } from '../browser-session-context';
import { extractTable } from './table-extractor';

interface ReadTableParams {
  tabId: number;
  selector: string;
  frameId?: number;
  maxRows?: number;
  maxBytes?: number;
}

class ReadTableTool {
  name = TOOL_NAMES.BROWSER.READ_TABLE;

  async execute(args: ReadTableParams, context?: BrowserToolExecutionContext): Promise<ToolResult> {
    try {
      const frameId = args.frameId ?? 0;
      const before = await chrome.webNavigation.getFrame({ tabId: args.tabId, frameId });
      context?.signal?.throwIfAborted();
      if (!before?.documentId)
        return createErrorResponse('FRAME_NOT_FOUND: frame document is unavailable');
      const replies = await chrome.scripting.executeScript({
        target: { tabId: args.tabId, documentIds: [before.documentId] },
        world: 'ISOLATED',
        func: extractTable,
        args: [
          {
            selector: args.selector,
            maxRows: args.maxRows ?? 100,
            maxBytes: args.maxBytes ?? 65536,
          },
          { tabId: args.tabId, frameId, documentId: before.documentId },
        ],
      });
      context?.signal?.throwIfAborted();
      const after = await chrome.webNavigation.getFrame({ tabId: args.tabId, frameId });
      context?.signal?.throwIfAborted();
      if (after?.documentId !== before.documentId)
        return createErrorResponse('FRAME_CHANGED: frame navigated while its table was being read');
      const reply = replies[0];
      if (
        replies.length !== 1 ||
        reply.documentId !== before.documentId ||
        reply.frameId !== frameId ||
        !reply.result
      )
        return createErrorResponse(
          'TABLE_READ_FAILED: no result from the requested frame document',
        );
      if (!reply.result.success)
        return createErrorResponse(
          reply.result.error || 'Table extraction failed',
          reply.result.code,
        );
      return createStructuredToolResult(reply.result);
    } catch (error) {
      return createErrorResponse(
        error instanceof Error ? error.message : String(error),
        context?.signal?.aborted ? 'CANCELLED' : 'TABLE_READ_FAILED',
      );
    }
  }
}

export const readTableTool = new ReadTableTool();
