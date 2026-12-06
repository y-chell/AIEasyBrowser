import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readTableTool } from './read-table';
import { extractTable } from './table-extractor';

beforeEach(() => {
  vi.stubGlobal('chrome', {
    webNavigation: { getFrame: vi.fn(async () => ({ documentId: 'doc-5' })) },
    scripting: {
      executeScript: vi.fn(async () => [
        { frameId: 5, documentId: 'doc-5', result: { success: true, rows: [{ c1: '001' }] } },
      ]),
    },
  });
});
afterEach(() => vi.unstubAllGlobals());
const args = { tabId: 7, frameId: 5, selector: '#orders' };
describe('document-bound table extraction', () => {
  test('uses an isolated native injection and forwards bounded extraction options', async () => {
    const result = await readTableTool.execute(args);
    expect(result).toMatchObject({ isError: false, structuredContent: { rows: [{ c1: '001' }] } });
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 7, documentIds: ['doc-5'] },
      world: 'ISOLATED',
      func: extractTable,
      args: [
        { selector: '#orders', maxRows: 100, maxBytes: 65536 },
        { tabId: 7, frameId: 5, documentId: 'doc-5' },
      ],
    });
    expect(chrome.webNavigation.getFrame).toHaveBeenCalledTimes(2);
  });
  test('rejects a missing frame before injection', async () => {
    vi.mocked(chrome.webNavigation.getFrame).mockResolvedValue(null);
    expect(await readTableTool.execute(args)).toMatchObject({
      isError: true,
      structuredContent: { code: 'FRAME_NOT_FOUND' },
    });
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });
  test('rejects navigation at the same URL after capture', async () => {
    vi.mocked(chrome.webNavigation.getFrame)
      .mockResolvedValueOnce({ documentId: 'doc-5' } as any)
      .mockResolvedValueOnce({ documentId: 'new-doc' } as any);
    expect(await readTableTool.execute(args)).toMatchObject({
      isError: true,
      structuredContent: { code: 'FRAME_CHANGED' },
    });
  });
  test.each(
    [
      [],
      [{ frameId: 0, documentId: 'doc-5', result: { success: true } }],
      [{ frameId: 5, documentId: 'old', result: { success: true } }],
      [{ frameId: 5, documentId: 'doc-5', result: null }],
    ].map((replies) => ({ replies })),
  )('does not accept a missing or mismatched result: %j', async ({ replies }) => {
    vi.mocked(chrome.scripting.executeScript).mockResolvedValue(replies as any);
    expect(await readTableTool.execute(args)).toMatchObject({
      isError: true,
      structuredContent: { code: 'TABLE_READ_FAILED' },
    });
  });
  test('preserves parser failure codes', async () => {
    vi.mocked(chrome.scripting.executeScript).mockResolvedValue([
      {
        frameId: 5,
        documentId: 'doc-5',
        result: { success: false, code: 'TABLE_AMBIGUOUS', error: 'Select exactly one table' },
      },
    ] as any);
    expect(await readTableTool.execute(args)).toMatchObject({
      isError: true,
      structuredContent: { code: 'TABLE_AMBIGUOUS' },
    });
  });
  test('reports injection errors with a stable code and the underlying cause', async () => {
    vi.mocked(chrome.scripting.executeScript).mockRejectedValue(new Error('Cannot access page'));
    expect(await readTableTool.execute(args)).toMatchObject({
      isError: true,
      structuredContent: { code: 'TABLE_READ_FAILED', error: 'Cannot access page' },
    });
  });
  test('cancellation during document lookup prevents injection', async () => {
    const controller = new AbortController();
    vi.mocked(chrome.webNavigation.getFrame).mockImplementation(async () => {
      controller.abort();
      return { documentId: 'doc-5' } as any;
    });
    expect(await readTableTool.execute(args, { signal: controller.signal })).toMatchObject({
      isError: true,
      structuredContent: { code: 'CANCELLED' },
    });
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });
  test('cancellation during capture prevents publishing the late table', async () => {
    const controller = new AbortController();
    vi.mocked(chrome.scripting.executeScript).mockImplementation(async () => {
      controller.abort();
      return [{ frameId: 5, documentId: 'doc-5', result: { success: true } }];
    });
    expect(await readTableTool.execute(args, { signal: controller.signal })).toMatchObject({
      isError: true,
      structuredContent: { code: 'CANCELLED' },
    });
    expect(chrome.webNavigation.getFrame).toHaveBeenCalledTimes(1);
  });
});
