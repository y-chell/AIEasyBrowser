import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor, ContentScriptError } from '../base-browser';
import type { BrowserToolExecutionContext } from '../browser-session-context';
import { TOOL_NAMES } from 'aieasybrowser-shared';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import { TIMEOUTS, ERROR_MESSAGES } from '@/common/constants';
import { dispatchMouseClick, modifierMask, withTrustedInput } from './cdp-input';
import { hiddenInputFailure } from '@/utils/page-visibility';
import { prepareFrameInput } from '@/utils/frame-input';

interface Coordinates {
  x: number;
  y: number;
}

interface ClickToolParams {
  selector?: string; // CSS selector or XPath for the element to click
  selectorType?: 'css' | 'xpath'; // Type of selector (default: 'css')
  ref?: string; // Element ref from accessibility tree (window.__claudeElementMap)
  coordinates?: Coordinates; // Coordinates to click at (x, y relative to viewport)
  waitForNavigation?: boolean; // Whether to wait for navigation to complete after click
  timeout?: number; // Timeout in milliseconds for waiting for the element or navigation
  frameId?: number; // Target frame for ref/selector resolution
  double?: boolean; // Perform double click when true
  trusted?: boolean; // Dispatch trusted CDP mouse input at the element center
  button?: 'left' | 'right' | 'middle';
  bubbles?: boolean;
  cancelable?: boolean;
  modifiers?: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean };
  tabId?: number; // target existing tab id
  windowId?: number; // when no tabId, pick active tab from this window
}

/**
 * Tool for clicking elements on web pages
 */
class ClickTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.CLICK;

  /**
   * Execute click operation
   */
  async execute(
    args: ClickToolParams,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<ToolResult> {
    const documentId = executionContext?.documentId;
    const {
      selector,
      selectorType = 'css',
      coordinates,
      waitForNavigation = false,
      timeout = TIMEOUTS.DEFAULT_WAIT * 5,
      frameId,
      button,
      bubbles,
      cancelable,
      modifiers,
    } = args;

    console.log(`Starting click operation with options:`, args);
    let inputDispatched = false;

    if (!selector && !coordinates && !args.ref) {
      return createErrorResponse(
        ERROR_MESSAGES.INVALID_PARAMETERS + ': Provide ref or selector or coordinates',
      );
    }

    try {
      // Resolve tab
      const explicit = await this.tryGetTab(args.tabId);
      const tab = explicit || (await this.getActiveTabOrThrowInWindow(args.windowId));
      if (!tab.id) {
        return createErrorResponse(ERROR_MESSAGES.TAB_NOT_FOUND + ': Active tab has no ID');
      }

      let finalRef = args.ref;
      let finalSelector = selector;
      let targetFrameId = frameId;

      // If selector is XPath, convert to ref first
      if (selector && selectorType === 'xpath') {
        await this.injectContentScript(
          tab.id,
          ['inject-scripts/accessibility-tree-helper.js'],
          false,
          'ISOLATED',
          typeof frameId !== 'number',
          typeof frameId === 'number' ? [frameId] : undefined,
          documentId,
        );
        try {
          const resolved = await this.sendMessageToTab(
            tab.id,
            {
              action: TOOL_MESSAGE_TYPES.ENSURE_REF_FOR_SELECTOR,
              selector,
              isXPath: true,
            },
            frameId,
            documentId,
          );
          if (resolved && resolved.success && resolved.ref) {
            finalRef = resolved.ref;
            finalSelector = undefined; // Use ref instead of selector
            targetFrameId = this.resolveFrameIdForRef(tab.id, finalRef, frameId);
          } else {
            return createErrorResponse(
              `Failed to resolve XPath selector: ${resolved?.error || 'unknown error'}`,
            );
          }
        } catch (error) {
          return createErrorResponse(
            `Error resolving XPath: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      targetFrameId = this.resolveFrameIdForRef(tab.id, finalRef, targetFrameId);
      if (args.trusted === true) {
        if (coordinates || waitForNavigation) {
          return createErrorResponse(
            ERROR_MESSAGES.INVALID_PARAMETERS +
              ': trusted click takes a ref or selector, without coordinates or waitForNavigation',
          );
        }
        const hidden = await hiddenInputFailure(tab.id);
        if (hidden) return hidden;
      }
      await this.injectContentScript(
        tab.id,
        ['inject-scripts/click-helper.js'],
        false,
        'ISOLATED',
        false,
        typeof targetFrameId === 'number' ? [targetFrameId] : undefined,
        documentId,
      );
      executionContext?.signal?.throwIfAborted();

      if (args.trusted === true) {
        const tabId = tab.id;
        const resolved = await withTrustedInput(tabId, async () => {
          const mapPoint = targetFrameId
            ? await prepareFrameInput(tabId, targetFrameId, documentId)
            : undefined;
          // Attaching the debugger can change viewport layout; resolve only after attach.
          const resolved = await this.sendMessageToTab(
            tabId,
            {
              action: TOOL_MESSAGE_TYPES.CLICK_ELEMENT,
              selector: finalSelector,
              ref: finalRef,
              resolveOnly: true,
            },
            targetFrameId ?? 0,
            documentId,
          );
          executionContext?.signal?.throwIfAborted();
          if (mapPoint) resolved.point = await mapPoint(resolved.point);
          executionContext?.signal?.throwIfAborted();
          inputDispatched = true;
          await dispatchMouseClick(tabId, resolved.point, {
            button,
            clickCount: args.double === true ? 2 : 1,
            modifiers: modifierMask(modifiers),
          });
          return resolved;
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: 'Trusted click dispatched',
                elementInfo: resolved.elementInfo,
                clickMethod: 'trusted',
                point: resolved.point,
              }),
            },
          ],
          isError: false,
        };
      }

      // Send click message to content script
      const result = await this.sendMessageToTab(
        tab.id,
        {
          action: TOOL_MESSAGE_TYPES.CLICK_ELEMENT,
          selector: finalSelector,
          coordinates,
          ref: finalRef,
          waitForNavigation,
          timeout,
          double: args.double === true,
          button,
          bubbles,
          cancelable,
          modifiers,
        },
        targetFrameId,
        documentId,
      );

      const clickMethod =
        typeof result.elementInfo?.clickMethod === 'string'
          ? result.elementInfo.clickMethod
          : coordinates
            ? 'coordinates'
            : finalRef
              ? 'ref'
              : finalSelector
                ? 'selector'
                : 'unknown';

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: result.message || 'Click operation successful',
              elementInfo: result.elementInfo,
              navigationOccurred: result.navigationOccurred,
              clickMethod,
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      console.error('Error in click operation:', error);
      const failure = createErrorResponse(
        `Error performing click: ${error instanceof Error ? error.message : String(error)}`,
      );
      return args.trusted
        ? { ...failure, structuredContent: { ...failure.structuredContent, inputDispatched } }
        : failure;
    }
  }
}

export const clickTool = new ClickTool();

interface FillToolParams {
  selector?: string;
  selectorType?: 'css' | 'xpath'; // Type of selector (default: 'css')
  ref?: string; // Element ref from accessibility tree
  // Accept string | number | boolean for broader form input coverage
  value: string | number | boolean;
  selectOption?: boolean;
  frameId?: number;
  tabId?: number; // target existing tab id
  windowId?: number; // when no tabId, pick active tab from this window
}

/**
 * Tool for filling form elements on web pages
 */
class FillTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.FILL;

  /**
   * Execute fill operation
   */
  async execute(
    args: FillToolParams,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<ToolResult> {
    const documentId = executionContext?.documentId;
    const { selector, selectorType = 'css', ref, value, frameId } = args;

    if (!selector && !ref) {
      return createErrorResponse(ERROR_MESSAGES.INVALID_PARAMETERS + ': Provide ref or selector');
    }

    if (value === undefined || value === null) {
      return createErrorResponse(ERROR_MESSAGES.INVALID_PARAMETERS + ': Value must be provided');
    }

    try {
      const explicit = await this.tryGetTab(args.tabId);
      const tab = explicit || (await this.getActiveTabOrThrowInWindow(args.windowId));
      if (!tab.id) {
        return createErrorResponse(ERROR_MESSAGES.TAB_NOT_FOUND + ': Active tab has no ID');
      }

      let finalRef = ref;
      let finalSelector = selector;
      let targetFrameId = frameId;

      // If selector is XPath, convert to ref first
      if (selector && selectorType === 'xpath') {
        await this.injectContentScript(
          tab.id,
          ['inject-scripts/accessibility-tree-helper.js'],
          false,
          'ISOLATED',
          typeof frameId !== 'number',
          typeof frameId === 'number' ? [frameId] : undefined,
          documentId,
        );
        try {
          const resolved = await this.sendMessageToTab(
            tab.id,
            {
              action: TOOL_MESSAGE_TYPES.ENSURE_REF_FOR_SELECTOR,
              selector,
              isXPath: true,
            },
            frameId,
            documentId,
          );
          if (resolved && resolved.success && resolved.ref) {
            finalRef = resolved.ref;
            finalSelector = undefined; // Use ref instead of selector
            targetFrameId = this.resolveFrameIdForRef(tab.id, finalRef, frameId);
          } else {
            return createErrorResponse(
              `Failed to resolve XPath selector: ${resolved?.error || 'unknown error'}`,
            );
          }
        } catch (error) {
          return createErrorResponse(
            `Error resolving XPath: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      targetFrameId = this.resolveFrameIdForRef(tab.id, finalRef, targetFrameId);
      await this.injectContentScript(
        tab.id,
        ['inject-scripts/fill-helper.js'],
        false,
        'ISOLATED',
        false,
        typeof targetFrameId === 'number' ? [targetFrameId] : undefined,
        documentId,
      );
      executionContext?.signal?.throwIfAborted();

      // Send fill message to content script
      const result = await this.sendMessageToTab(
        tab.id,
        {
          action: TOOL_MESSAGE_TYPES.FILL_ELEMENT,
          selector: finalSelector,
          ref: finalRef,
          value,
          ...(args.selectOption ? { selectOption: true } : {}),
        },
        targetFrameId,
        documentId,
      );

      if (result && result.error) {
        return createErrorResponse(result.error);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: result.message || 'Fill operation successful',
              elementInfo: result.elementInfo,
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      console.error('Error in fill operation:', error);
      if (error instanceof ContentScriptError && error.response.code === 'PAGE_HIDDEN') {
        return {
          ...createErrorResponse(error.message, 'PAGE_HIDDEN'),
          structuredContent: { ...error.response, success: false },
        };
      }
      return createErrorResponse(
        `Error filling element: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const fillTool = new FillTool();
