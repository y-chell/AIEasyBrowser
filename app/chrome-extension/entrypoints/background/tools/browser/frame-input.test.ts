import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { prepareFrameInput, verifyFrameFocus } from '@/utils/frame-input';
import { locateFrameOwner } from '@/utils/frame-owner';
vi.mock('@/utils/frame-owner', () => ({ locateFrameOwner: vi.fn(async () => [0]) }));

class Matrix {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  is2D = true;
  constructor(value?: string) {
    if (value === 'rotate') {
      this.a = 0;
      this.b = 1;
      this.c = -1;
      this.d = 0;
    }
    if (value === '3d') this.is2D = false;
  }
  multiply(other: Matrix) {
    const result = new Matrix();
    result.a = this.a * other.a + this.c * other.b;
    result.b = this.b * other.a + this.d * other.b;
    result.c = this.a * other.c + this.c * other.d;
    result.d = this.b * other.c + this.d * other.d;
    return result;
  }
}
let frames: any[], owners: Record<string, any>, focus: boolean, changed: boolean, covered: boolean;
beforeEach(() => {
  vi.clearAllMocks();
  frames = [
    { frameId: 0, parentFrameId: -1, documentId: 'top' },
    { frameId: 5, parentFrameId: 0, documentId: 'child' },
  ];
  focus = true;
  changed = false;
  covered = false;
  const owner = {
    isConnected: true,
    offsetWidth: 220,
    offsetHeight: 120,
    clientWidth: 200,
    clientHeight: 100,
    clientLeft: 10,
    clientTop: 10,
    scrollIntoView: vi.fn(),
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 440, height: 240 }),
    style: {
      transform: 'none',
      perspective: 'none',
      rotate: 'none',
      scale: 'none',
      paddingLeft: '0',
      paddingRight: '0',
      paddingTop: '0',
      paddingBottom: '0',
    },
  };
  owners = { top: owner };
  vi.stubGlobal('DOMMatrix', Matrix);
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((callback: () => void) => {
      queueMicrotask(callback);
      return 1;
    }),
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('chrome', {
    dom: { openOrClosedShadowRoot: () => null },
    webNavigation: {
      getAllFrames: vi.fn(async () => frames),
      getFrame: vi.fn(async ({ frameId }: any) => ({
        ...frames.find((f) => f.frameId === frameId),
        ...(changed ? { documentId: 'new' } : {}),
      })),
    },
    scripting: {
      executeScript: vi.fn(async (details: any) => {
        if (details.files) return [];
        const id = details.target.documentIds[0],
          owner = owners[id];
        vi.stubGlobal('document', {
          children: owner ? [owner] : [],
          activeElement: { tagName: 'INPUT' },
          hasFocus: () => focus,
        });
        vi.stubGlobal('window', {
          __aebFrameOwner: { deref: () => owner },
          __aebDom: {
            parent: () => undefined,
            blocked: () => false,
            hit: () => (covered ? {} : owner),
          },
        });
        vi.stubGlobal('innerWidth', id === 'child' ? 200 : 1000);
        vi.stubGlobal('innerHeight', id === 'child' ? 100 : 800);
        vi.stubGlobal('getComputedStyle', (el: any) => el.style);
        return [{ result: await details.func(...(details.args || [])) }];
      }),
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('maps border, CSS scaling and viewport pixels after scrolling the ancestor', async () => {
  const map = await prepareFrameInput(7, 5, 'child');
  expect(await map({ x: 40, y: 20 })).toEqual({ x: 200, y: 110 });
  expect(owners.top.scrollIntoView).toHaveBeenCalledOnce();
  expect(locateFrameOwner).toHaveBeenCalledWith(7, 'child', 'top');
  expect(requestAnimationFrame).toHaveBeenCalledTimes(2);
});
test('rejects a frame that stops rendering without leaving a pending animation callback', async () => {
  vi.useFakeTimers();
  vi.mocked(requestAnimationFrame).mockReturnValue(42);
  const map = await prepareFrameInput(7, 5, 'child');
  const pending = expect(map({ x: 40, y: 20 })).rejects.toThrow('NOT_INTERACTABLE');
  await vi.advanceTimersByTimeAsync(2001);
  await pending;
  expect(cancelAnimationFrame).toHaveBeenCalledWith(42);
  expect(vi.getTimerCount()).toBe(0);
});
test('maps a rotated iframe using its oriented content box', async () => {
  owners.top.style.transform = 'rotate';
  owners.top.getBoundingClientRect = () => ({ left: 100, top: 50, width: 120, height: 220 });
  const map = await prepareFrameInput(7, 5, 'child');
  expect(await map({ x: 40, y: 20 })).toEqual({ x: 190, y: 100 });
});
test('composes two nested frame viewports', async () => {
  frames.push({ frameId: 8, parentFrameId: 5, documentId: 'leaf' });
  owners.child = {
    ...owners.top,
    offsetWidth: 200,
    offsetHeight: 100,
    clientLeft: 0,
    clientTop: 0,
    getBoundingClientRect: () => ({ left: 20, top: 10, width: 100, height: 50 }),
  };
  const map = await prepareFrameInput(7, 8, 'leaf');
  // leaf viewport is 1000x800 in this fixture; the child content viewport is 200x100.
  expect(await map({ x: 400, y: 160 })).toEqual({ x: 240, y: 110 });
});
test.each(['covered', 'navigated', '3d', 'perspective', 'rotate', 'scale', 'moved'])(
  'rejects %s before dispatch instead of guessing a point',
  async (kind) => {
    const map = await prepareFrameInput(7, 5, 'child');
    if (kind === 'covered') covered = true;
    if (kind === 'navigated') changed = true;
    if (kind === '3d') owners.top.style.transform = '3d';
    if (kind === 'perspective') owners.top.style.perspective = '500px';
    if (kind === 'rotate') owners.top.style.rotate = '30deg';
    if (kind === 'scale') owners.top.style.scale = '2';
    if (kind === 'moved') owners.top.isConnected = false;
    await expect(map({ x: 40, y: 20 })).rejects.toThrow(
      /NOT_INTERACTABLE|STALE_DOCUMENT|FRAME_TRANSFORM_UNSUPPORTED|FRAME_CHANGED/,
    );
  },
);
test('rejects a document that returns no geometry', async () => {
  const map = await prepareFrameInput(7, 5, 'child');
  vi.mocked(chrome.scripting.executeScript).mockResolvedValueOnce([{ result: null }] as any);
  await expect(map({ x: 40, y: 20 })).rejects.toThrow('FRAME_CHANGED');
});
test('rejects missing ancestry and an old scanned document', async () => {
  await expect(prepareFrameInput(7, 5, 'old')).rejects.toThrow('STALE_DOCUMENT');
  frames = frames.slice(1);
  await expect(prepareFrameInput(7, 5, 'child')).rejects.toThrow('FRAME_CHANGED');
});
test('trusted keys require focus in the exact unchanged frame', async () => {
  await expect(verifyFrameFocus(7, 5, 'child')).resolves.toBeUndefined();
  focus = false;
  await expect(verifyFrameFocus(7, 5, 'child')).rejects.toThrow('NOT_INTERACTABLE');
  changed = true;
  await expect(verifyFrameFocus(7, 5, 'child')).rejects.toThrow('STALE_DOCUMENT');
});
