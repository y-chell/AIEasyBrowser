import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'aieasybrowser-shared';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import {
  canvasToDataURL,
  createImageBitmapFromUrl,
  cropAndResizeImage,
  stitchImages,
  compressImage,
} from '../../../../utils/image-utils';
import { screenshotContextManager } from '@/utils/screenshot-context';
import type { BrowserToolExecutionContext } from '../browser-session-context';
import { waitForDownload } from './download';
import { readPageVisibility, PAGE_HIDDEN_GUIDANCE } from '@/utils/page-visibility';

function boundedScreenshotStep<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      reject(signal?.reason || new Error('Screenshot cancelled'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error('SCREENSHOT_TIMEOUT: Chrome did not produce screenshot data within 15000ms'),
      );
    }, 15000);
    signal?.addEventListener('abort', abort, { once: true });
    pending.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
    if (signal?.aborted) abort();
  });
}

// Screenshot-specific constants
const SCREENSHOT_CONSTANTS = {
  SCROLL_DELAY_MS: 350, // Time to wait after scroll for rendering and lazy loading
  CAPTURE_STITCH_DELAY_MS: 50, // Small delay between captures in a scroll sequence
  MAX_CAPTURE_PARTS: 50, // Maximum number of parts to capture (for infinite scroll pages)
  MAX_CAPTURE_HEIGHT_PX: 50000, // Maximum height in pixels to capture
  PIXEL_TOLERANCE: 1,
  SCRIPT_INIT_DELAY: 100, // Delay for script initialization
  SAVE_TIMEOUT_MS: 60_000, // Maximum wait for the PNG download to finish on disk
} as {
  readonly SCROLL_DELAY_MS: number;
  CAPTURE_STITCH_DELAY_MS: number; // This one is mutable
  readonly MAX_CAPTURE_PARTS: number;
  readonly MAX_CAPTURE_HEIGHT_PX: number;
  readonly PIXEL_TOLERANCE: number;
  readonly SCRIPT_INIT_DELAY: number;
  readonly SAVE_TIMEOUT_MS: number;
};

// Adjust CAPTURE_STITCH_DELAY_MS to respect Chrome's capture rate if available in runtime
// Some TS typings don't expose MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND; use a safe cast with a sane fallback.
const __MAX_CAP_RATE: number | undefined = (chrome.tabs as any)
  ?.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND;
if (typeof __MAX_CAP_RATE === 'number' && __MAX_CAP_RATE > 0) {
  // Minimum interval between consecutive captureVisibleTab calls (ms)
  const minIntervalMs = Math.ceil(1000 / __MAX_CAP_RATE);
  // Our capture loop already waits SCROLL_DELAY_MS between scroll and capture; add any extra delay needed
  const requiredExtraDelay = Math.max(0, minIntervalMs - SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS);
  SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS = Math.max(
    requiredExtraDelay,
    SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS,
  );
}

interface ScreenshotToolParams {
  name: string;
  selector?: string;
  tabId?: number;
  background?: boolean;
  windowId?: number;
  width?: number;
  height?: number;
  storeBase64?: boolean;
  fullPage?: boolean;
  savePng?: boolean;
  imageFormat?: 'image/jpeg' | 'image/webp';
  quality?: number;
  maxOutputWidth?: number;
  maxOutputHeight?: number;
  maxHeight?: number; // Maximum height to capture in pixels (for infinite scroll pages)
}

type ScreenshotCaptureKind = 'viewport' | 'element' | 'fullPage';

/** Page details returned by screenshot-helper content script */
interface ScreenshotPageDetails {
  totalWidth: number;
  totalHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  currentScrollX: number;
  currentScrollY: number;
}

type ScreenshotRect = { x: number; y: number; width: number; height: number };

function containsRect(outer: ScreenshotRect, inner: ScreenshotRect) {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

interface CdpScreenshotResult {
  dataUrl: string;
  widthCss: number;
  heightCss: number;
  pageDetails: ScreenshotPageDetails;
  truncated?: boolean;
  geometry: {
    measuredAt: number;
    captureStartedAt: number;
    captureFinishedAt: number;
    document: { url: string; timeOrigin: number };
    cssViewport: { width: number; height: number };
    scroll: { x: number; y: number };
    devicePixelRatio: number;
    clip: ScreenshotRect;
    scrollAdjusted?: true;
  };
}

const PAGE_DETAILS_REQUIRED_FIELDS: Array<keyof ScreenshotPageDetails> = [
  'totalWidth',
  'totalHeight',
  'viewportWidth',
  'viewportHeight',
  'devicePixelRatio',
  'currentScrollX',
  'currentScrollY',
];

/**
 * Validates and asserts that the response from content script contains valid page details
 */
function assertValidPageDetails(details: unknown): ScreenshotPageDetails {
  if (!details || typeof details !== 'object') {
    throw new Error(
      'Screenshot helper did not respond. The content script may not be injected or cannot run on this page.',
    );
  }

  const candidate = details as Partial<ScreenshotPageDetails>;
  const invalidFields = PAGE_DETAILS_REQUIRED_FIELDS.filter(
    (field) => typeof candidate[field] !== 'number' || !Number.isFinite(candidate[field]),
  );

  if (invalidFields.length > 0) {
    throw new Error(
      `Screenshot helper returned invalid page details (missing/invalid: ${invalidFields.join(', ')}).`,
    );
  }

  return candidate as ScreenshotPageDetails;
}

/**
 * Tool for capturing screenshots of web pages
 */
class ScreenshotTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.SCREENSHOT;

  private getCaptureKind(args: ScreenshotToolParams): ScreenshotCaptureKind {
    if (args.selector) return 'element';
    if (args.fullPage === true) return 'fullPage';
    return 'viewport';
  }

  private getBase64CompressionProfile(kind: ScreenshotCaptureKind) {
    switch (kind) {
      case 'element':
        return { quality: 0.82, maxOutputWidth: 1200, maxOutputHeight: 1200 };
      case 'fullPage':
        return { quality: 0.72, maxOutputWidth: 1280, maxOutputHeight: 2400 };
      case 'viewport':
      default:
        return { quality: 0.78, maxOutputWidth: 1400, maxOutputHeight: 1400 };
    }
  }

  private normalizeQuality(value: unknown, fallback: number): number {
    const quality = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    return Math.max(0.3, Math.min(quality, 0.95));
  }

  private async captureWithCdp(
    tabId: number,
    args: ScreenshotToolParams,
    signal?: AbortSignal,
  ): Promise<CdpScreenshotResult> {
    signal?.throwIfAborted();
    const { cdpSessionManager } = await import('@/utils/cdp-session-manager');

    return await cdpSessionManager.withSession(tabId, 'screenshot', async () => {
      // Reject inside the owner callback so withSession's finally releases it.
      // Bounding the outer withSession promise would leave a pending CDP owner.
      const send = (method: string, params: object) => {
        signal?.throwIfAborted();
        return boundedScreenshotStep(cdpSessionManager.sendCommand(tabId, method, params), signal);
      };
      const metrics: any = await send('Page.getLayoutMetrics', {});
      const layoutViewport = metrics?.cssLayoutViewport || metrics?.layoutViewport || {};
      const visualViewport = metrics?.cssVisualViewport || metrics?.visualViewport || {};
      const contentSize = metrics?.cssContentSize || metrics?.contentSize || {};
      const viewportWidth = Math.max(
        1,
        Math.round(layoutViewport.clientWidth || visualViewport.clientWidth || 800),
      );
      const viewportHeight = Math.max(
        1,
        Math.round(layoutViewport.clientHeight || visualViewport.clientHeight || 600),
      );
      const totalWidth = Math.max(1, Math.ceil(contentSize.width || viewportWidth));
      const totalHeight = Math.max(1, Math.ceil(contentSize.height || viewportHeight));
      const captureParams: Record<string, unknown> = {
        format: 'png',
        fromSurface: true,
      };
      let widthCss = viewportWidth;
      let heightCss = viewportHeight;
      let truncated = false;
      let clip: ScreenshotRect | undefined;
      let canAlignImage = false;

      const elementExpression = args.selector
        ? `(() => {
            const matches = document.querySelectorAll(${JSON.stringify(args.selector)});
            if (matches.length !== 1) throw new Error('Screenshot selector must match exactly one element; found ' + matches.length);
            const element = matches[0];
            const rect = element.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) throw new Error('Screenshot element has no rendered area');
            let canAlign = element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0;
            for (let node = element; node; node = node.parentElement) {
              const style = getComputedStyle(node);
              if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
                throw new Error('Screenshot element is hidden');
              if (style.position === 'fixed' || style.position === 'sticky') canAlign = false;
            }
            return {x: rect.left + scrollX, y: rect.top + scrollY, width: rect.width, height: rect.height, canAlign};
          })()`
        : undefined;
      if (elementExpression) {
        const geometry: any = await send('Runtime.evaluate', {
          expression: elementExpression,
          returnByValue: true,
        });
        if (geometry?.exceptionDetails)
          throw new Error(
            geometry.exceptionDetails.exception?.description ||
              geometry.exceptionDetails.text ||
              'Cannot locate screenshot element',
          );
        const rect = geometry?.result?.value;
        if (
          !rect ||
          !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(rect[key])) ||
          rect.width <= 0 ||
          rect.height <= 0
        )
          throw new Error('Screenshot element returned invalid geometry');
        const x = Math.max(0, rect.x);
        const y = Math.max(0, rect.y);
        widthCss = Math.min(rect.x + rect.width, totalWidth) - x;
        heightCss = Math.min(rect.y + rect.height, totalHeight) - y;
        if (widthCss <= 0 || heightCss <= 0)
          throw new Error('Screenshot element is outside the document');
        truncated = heightCss > SCREENSHOT_CONSTANTS.MAX_CAPTURE_HEIGHT_PX;
        heightCss = Math.min(heightCss, SCREENSHOT_CONSTANTS.MAX_CAPTURE_HEIGHT_PX);
        clip = { x, y, width: widthCss, height: heightCss };
        canAlignImage = rect.canAlign === true;
      } else if (args.fullPage === true) {
        widthCss = totalWidth;
        heightCss = Math.min(totalHeight, SCREENSHOT_CONSTANTS.MAX_CAPTURE_HEIGHT_PX);
        truncated = totalHeight > heightCss;
        clip = { x: 0, y: 0, width: widthCss, height: heightCss };
      }

      const measurement: any = await send('Runtime.evaluate', {
        expression:
          '({devicePixelRatio, scrollX, scrollY, width: innerWidth, height: innerHeight, url: location.href, timeOrigin: performance.timeOrigin, measuredAt: Date.now()})',
        returnByValue: true,
      });
      const geometry = measurement?.result?.value;
      if (
        measurement?.exceptionDetails ||
        !geometry ||
        ![
          'devicePixelRatio',
          'scrollX',
          'scrollY',
          'width',
          'height',
          'timeOrigin',
          'measuredAt',
        ].every((key) => Number.isFinite(geometry[key])) ||
        geometry.devicePixelRatio <= 0
      ) {
        throw new Error('Screenshot viewport returned invalid geometry');
      }
      // Unclipped captures include scrollbars; CDP's layout clientWidth excludes them.
      if (!clip) {
        widthCss = geometry.width;
        heightCss = geometry.height;
      }
      const viewport = {
        x: visualViewport.pageX ?? geometry.scrollX,
        y: visualViewport.pageY ?? geometry.scrollY,
        width: geometry.width,
        height: geometry.height,
      };
      // Native clip resizes the compositor surface, which can return an unpainted frame.
      const unzoomed =
        (visualViewport.scale ?? 1) === 1 &&
        Math.abs(viewport.x - geometry.scrollX) < 1 &&
        Math.abs(viewport.y - geometry.scrollY) < 1;
      let cropViewport = !!(elementExpression && clip && unzoomed && containsRect(viewport, clip));
      const originalX = geometry.scrollX;
      const originalY = geometry.scrollY;
      let alignY: number | undefined;
      if (
        !cropViewport &&
        clip &&
        unzoomed &&
        canAlignImage &&
        clip.height + 2 <= viewport.height &&
        clip.y < viewport.y + viewport.height &&
        clip.y + clip.height > viewport.y &&
        clip.x >= viewport.x &&
        clip.x + clip.width <= viewport.x + viewport.width
      ) {
        const target =
          clip.y < viewport.y ? clip.y - 1 : clip.y + clip.height - viewport.height + 1;
        const top = Math.max(0, Math.min(totalHeight - viewport.height, target));
        if (containsRect({ ...viewport, y: top }, clip)) alignY = top;
      }
      const sameDocument = `(performance.timeOrigin === ${geometry.timeOrigin} && location.href === ${JSON.stringify(geometry.url)})`;
      let captureStartedAt: number;
      let captureFinishedAt: number;
      let dataUrl: string;
      let movedScroll: { x: number; y: number } | undefined;
      let captureError: unknown;
      try {
        if (alignY !== undefined) {
          signal?.throwIfAborted();
          // Get the scroll receipt before honoring cancellation so cleanup knows where we moved.
          const aligned: any = await boundedScreenshotStep(
            cdpSessionManager.sendCommand(tabId, 'Runtime.evaluate', {
              expression: `(() => {
                if (!${sameDocument} || scrollX !== ${originalX} || scrollY !== ${originalY}) return null;
                scrollTo({left: ${originalX}, top: ${alignY}, behavior: 'instant'});
                const position = { x: scrollX, y: scrollY, w: innerWidth, h: innerHeight, measuredAt: Date.now() };
                try { return { ...position, clip: ${elementExpression} }; }
                catch { return position; }
              })()`,
              returnByValue: true,
            }),
          );
          const moved = aligned?.result?.value;
          if (
            aligned?.exceptionDetails ||
            !moved ||
            !Number.isFinite(moved.x) ||
            !Number.isFinite(moved.y)
          )
            throw new Error('Could not align the image with the screenshot viewport');
          if (moved.x !== originalX || moved.y !== originalY)
            movedScroll = { x: moved.x, y: moved.y };
          viewport.x = geometry.scrollX = moved.x;
          geometry.scrollY = viewport.y = moved.y;
          geometry.measuredAt = moved.measuredAt;
          clip = moved.clip;
          if (
            moved.w !== viewport.width ||
            moved.h !== viewport.height ||
            !clip ||
            !containsRect(viewport, clip)
          )
            throw new Error('Image layout changed while aligning the screenshot viewport');
          widthCss = clip.width;
          heightCss = clip.height;
          cropViewport = true;
        }
        if (clip && !cropViewport) {
          captureParams.captureBeyondViewport = true;
          captureParams.clip = { ...clip, scale: 1 };
        }
        captureStartedAt = Date.now();
        const shot: any = await send('Page.captureScreenshot', captureParams).catch((error) => {
          if (signal?.aborted) throw error;
          throw new Error(
            `CDP Page.captureScreenshot failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
        captureFinishedAt = Date.now();
        const base64Data = typeof shot?.data === 'string' ? shot.data : '';
        if (!base64Data) throw new Error('CDP Page.captureScreenshot returned empty data');
        dataUrl = `data:image/png;base64,${base64Data}`;
      } catch (error) {
        captureError = error;
        throw error;
      } finally {
        if (movedScroll) {
          // Roll back on timeout too, without moving a page the user has since scrolled.
          await boundedScreenshotStep(
            cdpSessionManager.sendCommand(tabId, 'Runtime.evaluate', {
              expression: `(() => {
                if (${sameDocument} && scrollX === ${movedScroll.x} && scrollY === ${movedScroll.y}) {
                  scrollTo({left: ${originalX}, top: ${originalY}, behavior: 'instant'});
                  return Math.abs(scrollX - ${originalX}) < 1 && Math.abs(scrollY - ${originalY}) < 1;
                }
                return true;
              })()`,
              returnByValue: true,
            }),
          )
            .then((restored: any) => {
              if (restored?.exceptionDetails || restored?.result?.value !== true)
                throw new Error('Could not restore the screenshot scroll position');
            })
            .catch((error) => {
              throw new Error(
                `Screenshot scroll restoration failed: ${String(error)}${captureError ? `; capture failed: ${String(captureError)}` : ''}`,
              );
            });
        }
      }
      if (cropViewport && clip) {
        const dpr = geometry.devicePixelRatio;
        const cropCanvas = await cropAndResizeImage(dataUrl, {
          x: Math.round((clip.x - viewport.x) * dpr),
          y: Math.round((clip.y - viewport.y) * dpr),
          width: Math.max(1, Math.round(clip.width * dpr)),
          height: Math.max(1, Math.round(clip.height * dpr)),
        });
        dataUrl = await canvasToDataURL(cropCanvas);
      }

      return {
        dataUrl,
        widthCss,
        heightCss,
        geometry: {
          measuredAt: geometry.measuredAt,
          captureStartedAt,
          captureFinishedAt,
          document: { url: geometry.url, timeOrigin: geometry.timeOrigin },
          cssViewport: { width: geometry.width, height: geometry.height },
          scroll: { x: geometry.scrollX, y: geometry.scrollY },
          devicePixelRatio: geometry.devicePixelRatio,
          clip: clip ? { x: clip.x, y: clip.y, width: clip.width, height: clip.height } : viewport,
          ...(movedScroll ? { scrollAdjusted: true } : {}),
        },
        pageDetails: {
          totalWidth,
          totalHeight,
          viewportWidth: geometry.width,
          viewportHeight: geometry.height,
          devicePixelRatio: geometry.devicePixelRatio,
          currentScrollX: geometry.scrollX,
          currentScrollY: geometry.scrollY,
        },
        truncated,
      };
    });
  }

  /**
   * Execute screenshot operation
   */
  async execute(
    args: ScreenshotToolParams,
    executionContext?: BrowserToolExecutionContext,
  ): Promise<ToolResult> {
    const { name = 'screenshot', selector, storeBase64 = false, fullPage = false } = args;
    const savePng =
      typeof args.savePng === 'boolean' ? args.savePng : storeBase64 === true ? false : true;

    console.log(`Starting screenshot with options:`, args);

    // Resolve target tab (explicit or active)
    const explicit = await this.tryGetTab(args.tabId);
    const tab = explicit || (await this.getActiveTabOrThrowInWindow(args.windowId));

    // Check URL restrictions
    if (
      tab.url?.startsWith('chrome://') ||
      tab.url?.startsWith('edge://') ||
      tab.url?.startsWith('https://chrome.google.com/webstore') ||
      tab.url?.startsWith('https://microsoftedge.microsoft.com/')
    ) {
      return createErrorResponse(
        'Cannot capture special browser pages or web store pages due to security restrictions.',
      );
    }

    let finalImageDataUrl: string | undefined;
    let finalImageWidthCss: number | undefined;
    let finalImageHeightCss: number | undefined;
    const results: any = { fileSaved: false };
    let originalScroll: { x: number; y: number } | null = null;
    let didPreparePage = false;
    let pageDetails: ScreenshotPageDetails | undefined;

    try {
      const background = args.background === true;
      const canUseCdpCapture =
        (background || Boolean(selector)) && !args.width && !args.height && !args.maxHeight;

      // === Path 1: CDP capture (no content script, works on background tabs) ===
      if (canUseCdpCapture) {
        const cdpCapture = await this.captureWithCdp(tab.id!, args, executionContext?.signal);
        finalImageDataUrl = cdpCapture.dataUrl;
        finalImageWidthCss = cdpCapture.widthCss;
        finalImageHeightCss = cdpCapture.heightCss;
        pageDetails = cdpCapture.pageDetails;
        results.captureEngine = 'cdp';
        results.geometry = cdpCapture.geometry;
        if (cdpCapture.truncated) results.truncated = true;
      }

      // === Path 2: Helper-assisted capture (requires content script) ===
      if (!finalImageDataUrl) {
        results.captureEngine = 'helper';
        // Always inject helper when we need pageDetails
        await this.injectContentScript(tab.id!, ['inject-scripts/screenshot-helper.js']);
        await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_CONSTANTS.SCRIPT_INIT_DELAY));

        // Prepare page (hide scrollbars, handle fixed elements)
        const prepareResp = await this.sendMessageToTab(tab.id!, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE,
          options: { fullPage },
        });
        if (!prepareResp || prepareResp.success !== true) {
          throw new Error(
            'Screenshot helper did not acknowledge page preparation. The content script may not be injected or cannot run on this page.',
          );
        }
        didPreparePage = true;

        // Get page details with validation
        const rawPageDetails = await this.sendMessageToTab(tab.id!, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_PAGE_DETAILS,
        });
        pageDetails = assertValidPageDetails(rawPageDetails);
        originalScroll = { x: pageDetails.currentScrollX, y: pageDetails.currentScrollY };

        if (fullPage) {
          this.logInfo('Capturing full page...');
          finalImageDataUrl = await this._captureFullPage(tab.id!, args, pageDetails);
          // Compute final CSS size
          if (args.width && args.height) {
            finalImageWidthCss = args.width;
            finalImageHeightCss = args.height;
          } else if (args.width && !args.height) {
            finalImageWidthCss = args.width;
            const ratio = pageDetails.totalHeight / pageDetails.totalWidth;
            finalImageHeightCss = Math.round(args.width * ratio);
          } else if (!args.width && args.height) {
            finalImageHeightCss = args.height;
            const ratio = pageDetails.totalWidth / pageDetails.totalHeight;
            finalImageWidthCss = Math.round(args.height * ratio);
          } else {
            finalImageWidthCss = pageDetails.totalWidth;
            finalImageHeightCss = pageDetails.totalHeight;
          }
        } else if (selector) {
          this.logInfo(`Capturing element: ${selector}`);
          finalImageDataUrl = await this._captureElement(
            tab.id!,
            args,
            pageDetails.devicePixelRatio,
          );
          if (args.width && args.height) {
            finalImageWidthCss = args.width;
            finalImageHeightCss = args.height;
          } else {
            finalImageWidthCss = pageDetails.viewportWidth;
            finalImageHeightCss = pageDetails.viewportHeight;
          }
        } else {
          // Visible area only
          this.logInfo('Capturing visible area...');
          finalImageDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
          finalImageWidthCss = pageDetails.viewportWidth;
          finalImageHeightCss = pageDetails.viewportHeight;
        }
      }

      if (!finalImageDataUrl) {
        throw new Error('Failed to capture image data');
      }

      // 2. Process output
      // Retain capture metadata for domain checks; input coordinates remain CSS pixels.
      try {
        if (typeof finalImageWidthCss === 'number' && typeof finalImageHeightCss === 'number') {
          let hostname = '';
          try {
            hostname = tab.url ? new URL(tab.url).hostname : '';
          } catch {
            // ignore
          }
          // Use pageDetails if available, otherwise fall back to final image dimensions
          const viewportWidth = pageDetails?.viewportWidth ?? finalImageWidthCss;
          const viewportHeight = pageDetails?.viewportHeight ?? finalImageHeightCss;
          screenshotContextManager.setContext(tab.id!, {
            screenshotWidth: finalImageWidthCss,
            screenshotHeight: finalImageHeightCss,
            viewportWidth,
            viewportHeight,
            devicePixelRatio: pageDetails?.devicePixelRatio,
            hostname,
          });
        }
      } catch (e) {
        console.warn('Failed to set screenshot context:', e);
      }
      if (storeBase64 === true) {
        const captureKind = this.getCaptureKind({ ...args, fullPage, selector });
        const profile = this.getBase64CompressionProfile(captureKind);
        const imageFormat = args.imageFormat || 'image/jpeg';
        const quality = this.normalizeQuality(args.quality, profile.quality);
        // Compress image for base64 output to reduce size
        const compressed = await compressImage(finalImageDataUrl, {
          scale: 1,
          quality,
          format: imageFormat,
          maxWidth: args.maxOutputWidth ?? profile.maxOutputWidth,
          maxHeight: args.maxOutputHeight ?? profile.maxOutputHeight,
        });

        // Include base64 data in response (without prefix)
        const base64Data = compressed.dataUrl.replace(/^data:image\/[^;]+;base64,/, '');
        results.base64Data = base64Data;
        results.mimeType = compressed.mimeType;
        results.base64Length = base64Data.length;
        results.originalDimensions = {
          width: compressed.originalWidth,
          height: compressed.originalHeight,
        };
        results.outputDimensions = {
          width: compressed.width,
          height: compressed.height,
        };
        results.captureKind = captureKind;
        if (results.geometry) {
          const { clip, scroll } = results.geometry;
          results.geometry.imageToViewport = {
            scaleX: clip.width / compressed.width,
            scaleY: clip.height / compressed.height,
            offsetX: clip.x - scroll.x,
            offsetY: clip.y - scroll.y,
          };
          results.geometry.coordinateSpace = 'top-level-viewport-css';
          results.geometry.guidance =
            'viewportX = imageX * scaleX + offsetX; viewportY = imageY * scaleY + offsetY. This is capture-time geometry, invalid after scrolling, navigation, resize or layout changes. Iframe-local coordinates need live iframe offsets; image coordinates already include them. Offscreen points must be scrolled into view and measured again.';
        }
      }

      if (storeBase64 && results.geometry?.scrollAdjusted)
        results.geometry.guidance +=
          ' Capture temporarily moved the viewport; measure again before clicking.';

      if (savePng === true) {
        // Save PNG file to downloads
        this.logInfo('Saving PNG...');
        try {
          // Generate filename
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const filename = `${name.replace(/[^a-z0-9_-]/gi, '_') || 'screenshot'}_${timestamp}.png`;

          // Use Chrome's download API to save the file
          const downloadId = await chrome.downloads.download({
            url: finalImageDataUrl,
            filename: filename,
            saveAs: false,
          });

          results.downloadId = downloadId;
          results.filename = filename;

          // The download item's filename is empty until Chrome picks the target path,
          // so wait for completion instead of reading it after a fixed delay.
          const download = await waitForDownload({
            id: downloadId,
            waitForComplete: true,
            timeoutMs: SCREENSHOT_CONSTANTS.SAVE_TIMEOUT_MS,
            signal: executionContext?.signal,
          });
          results.fileSaved = true;
          results.fullPath = download.fullPath;
        } catch (error) {
          console.error('Error saving PNG file:', error);
          results.saveError = String(error instanceof Error ? error.message : error);
        }
      }
    } catch (error) {
      console.error('Error during screenshot execution:', error);
      const message = error instanceof Error ? error.message : String(error);
      const captureFailure =
        /^(?:SCREENSHOT_TIMEOUT:|CDP Page\.captureScreenshot\b|Failed to capture\b|captureVisibleTab\b)|image readback failed/i.test(
          message,
        );
      // A bad selector or crop is not evidence that Chrome cannot render the page.
      // Cancellation must also return without starting another browser operation.
      if (!executionContext?.signal?.aborted && captureFailure) {
        const pageVisibility = await readPageVisibility(tab.id!);
        if (pageVisibility.hidden === true) {
          const detail = `PAGE_HIDDEN: Screenshot error: ${message}. ${PAGE_HIDDEN_GUIDANCE}`;
          return {
            ...createErrorResponse(detail),
            structuredContent: {
              success: false,
              code: 'PAGE_HIDDEN',
              error: detail,
              pageVisibility,
              guidance: PAGE_HIDDEN_GUIDANCE,
            },
          };
        }
      }
      return createErrorResponse(`Screenshot error: ${message}`);
    } finally {
      // 3. Reset page only if we prepared it
      if (didPreparePage) {
        try {
          // Only include scroll position if we successfully captured it
          const resetMessage: Record<string, unknown> = {
            action: TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE,
          };
          if (originalScroll) {
            resetMessage.scrollX = originalScroll.x;
            resetMessage.scrollY = originalScroll.y;
          }
          await this.sendMessageToTab(tab.id!, resetMessage);
        } catch (err) {
          console.warn('Failed to reset page, tab might have closed:', err);
        }
      }
    }

    this.logInfo('Screenshot completed!');

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            message: `Screenshot [${name}] captured successfully`,
            tabId: tab.id,
            url: tab.url,
            name: name,
            ...results,
          }),
        },
      ],
      isError: false,
    };
  }

  /**
   * Log information
   */
  private logInfo(message: string) {
    console.log(`[Screenshot Tool] ${message}`);
  }

  /**
   * Capture specific element
   */
  async _captureElement(
    tabId: number,
    options: ScreenshotToolParams,
    pageDpr: number,
  ): Promise<string> {
    const elementDetails = await this.sendMessageToTab(tabId, {
      action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_ELEMENT_DETAILS,
      selector: options.selector,
    });

    const dpr = elementDetails.devicePixelRatio || pageDpr || 1;

    // Element rect is viewport-relative, in CSS pixels
    // captureVisibleTab captures in physical pixels
    const cropRectPx = {
      x: elementDetails.rect.x * dpr,
      y: elementDetails.rect.y * dpr,
      width: elementDetails.rect.width * dpr,
      height: elementDetails.rect.height * dpr,
    };

    // Small delay to ensure element is fully rendered after scrollIntoView
    await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_CONSTANTS.SCRIPT_INIT_DELAY));

    const visibleCaptureDataUrl = await chrome.tabs.captureVisibleTab({ format: 'png' });
    if (!visibleCaptureDataUrl) {
      throw new Error('Failed to capture visible tab for element cropping');
    }

    const croppedCanvas = await cropAndResizeImage(
      visibleCaptureDataUrl,
      cropRectPx,
      dpr,
      options.width, // Target output width in CSS pixels
      options.height, // Target output height in CSS pixels
    );
    return canvasToDataURL(croppedCanvas);
  }

  /**
   * Capture full page
   */
  async _captureFullPage(
    tabId: number,
    options: ScreenshotToolParams,
    initialPageDetails: any,
  ): Promise<string> {
    const dpr = initialPageDetails.devicePixelRatio;
    const totalWidthCss = options.width || initialPageDetails.totalWidth; // Use option width if provided
    const totalHeightCss = initialPageDetails.totalHeight; // Full page always uses actual height

    // Apply maximum height limit for infinite scroll pages
    const maxHeightPx = options.maxHeight || SCREENSHOT_CONSTANTS.MAX_CAPTURE_HEIGHT_PX;
    const limitedHeightCss = Math.min(totalHeightCss, maxHeightPx / dpr);

    const totalWidthPx = totalWidthCss * dpr;
    const totalHeightPx = limitedHeightCss * dpr;

    // Viewport dimensions (CSS pixels) - logged for debugging
    this.logInfo(
      `Viewport size: ${initialPageDetails.viewportWidth}x${initialPageDetails.viewportHeight} CSS pixels`,
    );
    this.logInfo(
      `Page dimensions: ${totalWidthCss}x${totalHeightCss} CSS pixels (limited to ${limitedHeightCss} height)`,
    );

    const viewportHeightCss = initialPageDetails.viewportHeight;

    const capturedParts = [];
    let currentScrollYCss = 0;
    let capturedHeightPx = 0;
    let partIndex = 0;

    while (capturedHeightPx < totalHeightPx && partIndex < SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS) {
      this.logInfo(
        `Capturing part ${partIndex + 1}... (${Math.round((capturedHeightPx / totalHeightPx) * 100)}%)`,
      );

      if (currentScrollYCss > 0) {
        // Don't scroll for the first part if already at top
        const scrollResp = await this.sendMessageToTab(tabId, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE,
          x: 0,
          y: currentScrollYCss,
          scrollDelay: SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS,
        });
        // Update currentScrollYCss based on actual scroll achieved
        currentScrollYCss = scrollResp.newScrollY;
      }

      // Ensure rendering after scroll
      await new Promise((resolve) =>
        setTimeout(resolve, SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS),
      );

      const dataUrl = await chrome.tabs.captureVisibleTab({ format: 'png' });
      if (!dataUrl) throw new Error('captureVisibleTab returned empty during full page capture');

      const yOffsetPx = currentScrollYCss * dpr;
      capturedParts.push({ dataUrl, y: yOffsetPx });

      const imgForHeight = await createImageBitmapFromUrl(dataUrl); // To get actual captured height
      const lastPartEffectiveHeightPx = Math.min(imgForHeight.height, totalHeightPx - yOffsetPx);

      capturedHeightPx = yOffsetPx + lastPartEffectiveHeightPx;

      if (capturedHeightPx >= totalHeightPx - SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE) break;

      currentScrollYCss += viewportHeightCss;
      // Prevent overscrolling past the document height for the next scroll command
      if (
        currentScrollYCss > totalHeightCss - viewportHeightCss &&
        currentScrollYCss < totalHeightCss
      ) {
        currentScrollYCss = totalHeightCss - viewportHeightCss;
      }
      partIndex++;
    }

    // Check if we hit any limits
    if (partIndex >= SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS) {
      this.logInfo(
        `Reached maximum number of capture parts (${SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS}). This may be an infinite scroll page.`,
      );
    }
    if (totalHeightCss > limitedHeightCss) {
      this.logInfo(
        `Page height (${totalHeightCss}px) exceeds maximum capture height (${maxHeightPx / dpr}px). Capturing limited portion.`,
      );
    }

    this.logInfo('Stitching image...');
    const finalCanvas = await stitchImages(capturedParts, totalWidthPx, totalHeightPx);

    // If user specified width but not height (or vice versa for full page), resize maintaining aspect ratio
    let outputCanvas = finalCanvas;
    if (options.width && !options.height) {
      const targetWidthPx = options.width * dpr;
      const aspectRatio = finalCanvas.height / finalCanvas.width;
      const targetHeightPx = targetWidthPx * aspectRatio;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    } else if (options.height && !options.width) {
      const targetHeightPx = options.height * dpr;
      const aspectRatio = finalCanvas.width / finalCanvas.height;
      const targetWidthPx = targetHeightPx * aspectRatio;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    } else if (options.width && options.height) {
      // Both specified, direct resize
      const targetWidthPx = options.width * dpr;
      const targetHeightPx = options.height * dpr;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    }

    return canvasToDataURL(outputCanvas);
  }
}

export const screenshotTool = new ScreenshotTool();
