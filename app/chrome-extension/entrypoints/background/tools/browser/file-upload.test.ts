import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fileUploadTool, uploadSessionStore } from './file-upload';

const mocks = vi.hoisted(() => ({ send: vi.fn(), execute: vi.fn() }));
vi.mock('@/utils/cdp-session-manager', () => ({
  cdpSessionManager: {
    withSession: async (_tab: number, _owner: string, run: () => Promise<unknown>) => run(),
    sendCommand: mocks.send,
  },
}));

const inspection = (inputState = 'selected') => ({
  found: inputState !== 'detached',
  isFileInput: true,
  inputState,
  fileCount: inputState === 'selected' ? 1 : 0,
  files: [],
  disabled: false,
});
const textOf = (result: Awaited<ReturnType<typeof fileUploadTool.execute>>) => {
  const content = result.content[0];
  if (content.type !== 'text') throw new Error('expected text result');
  return content.text;
};
const resultOf = (result: Awaited<ReturnType<typeof fileUploadTool.execute>>) =>
  JSON.parse(textOf(result));

beforeEach(() => {
  vi.clearAllMocks();
  uploadSessionStore.clear();
  vi.stubGlobal('chrome', {
    tabs: { get: vi.fn(async () => ({ id: 7 })) },
    scripting: { executeScript: mocks.execute },
  });
  mocks.execute.mockResolvedValue([{ result: inspection() }]);
  mocks.send.mockImplementation(async (_tab, method) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 2 };
    if (method === 'DOM.describeNode')
      return { node: { nodeName: 'INPUT', attributes: ['type', 'file'] } };
    return {};
  });
});

describe('file input upload dispatch', () => {
  test.each(['selected', 'empty', 'detached'])(
    'does not replay browser events when the current input is %s',
    async (state) => {
      mocks.execute
        .mockResolvedValueOnce([{ result: inspection() }])
        .mockResolvedValueOnce([{ result: inspection(state) }]);
      const result = resultOf(
        await fileUploadTool.execute({
          tabId: 7,
          selector: '#upload',
          filePath: 'C:\\fixture.txt',
        }),
      );
      expect(result).toMatchObject({ success: true, inputState: state, warnings: [] });
      expect(result.message).toContain('verify');
      expect(mocks.execute).toHaveBeenCalledTimes(2);
      expect(
        mocks.execute.mock.calls.every(([args]) => !String(args.func).includes('dispatchEvent')),
      ).toBe(true);
      expect(
        mocks.send.mock.calls.filter(([, method]) => method === 'DOM.setFileInputFiles'),
      ).toHaveLength(1);
      expect(uploadSessionStore.get(result.uploadId)?.status).toBe('completed');
    },
  );
  test('rejects a disabled input before file selection', async () => {
    mocks.execute.mockResolvedValue([{ result: { ...inspection(), disabled: true } }]);
    const result = await fileUploadTool.execute({
      tabId: 7,
      selector: '#upload',
      filePath: 'C:\\fixture.txt',
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disabled');
    expect(mocks.send).not.toHaveBeenCalled();
  });
  test('surfaces a file selection failure and never dispatches events afterward', async () => {
    mocks.send.mockRejectedValue(new Error('file selection rejected'));
    const result = await fileUploadTool.execute({
      tabId: 7,
      selector: '#upload',
      filePath: 'C:\\fixture.txt',
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('file selection rejected');
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });
});
