import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { fillTool } from './interaction';

vi.mock('./cdp-input', () => ({
  dispatchMouseClick: vi.fn(),
  modifierMask: vi.fn(),
  withTrustedInput: vi.fn(),
}));

beforeEach(() => {
  vi.stubGlobal('chrome', {
    tabs: { get: vi.fn(async () => ({ id: 7 })), sendMessage: vi.fn() },
    scripting: { executeScript: vi.fn(async () => []) },
  });
});
afterEach(() => vi.unstubAllGlobals());
test.each([false, true])(
  'forwards hidden dropdown dispatch evidence: %s',
  async (inputDispatched) => {
    const payload = {
      code: 'PAGE_HIDDEN',
      error: 'PAGE_HIDDEN: fixture',
      inputDispatched,
      pageVisibility: { hidden: true, visibilityState: 'hidden', hasFocus: false },
    };
    vi.mocked(chrome.tabs.sendMessage).mockResolvedValue(payload);
    expect(
      await fillTool.execute({
        tabId: 7,
        frameId: 0,
        selector: '#dropdown',
        value: 'Next',
        selectOption: true,
      }),
    ).toMatchObject({
      isError: true,
      structuredContent: { ...payload, success: false },
    });
  },
);
test('ordinary content-script errors retain their existing code', async () => {
  vi.mocked(chrome.tabs.sendMessage).mockResolvedValue({ error: 'NOT_INTERACTABLE: disabled' });
  expect(
    await fillTool.execute({
      tabId: 7,
      frameId: 0,
      selector: '#dropdown',
      value: 'Next',
      selectOption: true,
    }),
  ).toMatchObject({
    isError: true,
    structuredContent: { code: 'NOT_INTERACTABLE' },
  });
});
