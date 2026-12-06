import { afterEach, expect, test, vi } from 'vitest';
import vm from 'node:vm';
import { locateFrameOwner, verifyFrameOwner } from '@/utils/frame-owner';

function fixture() {
  class Element {
    children: Element[] = [];
    parentNode: any;
    isConnected = true;
    contentWindow: any;
    root: ShadowRoot | null = null;
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap((el) => [
        ...(selector === '*' || el.contentWindow ? [el] : []),
        ...el.querySelectorAll(selector),
      ]);
    }
    append(el: Element) {
      this.children.push(el);
      el.parentNode = this;
    }
  }
  class HTMLElement extends Element {}
  class ShadowRoot extends Element {
    constructor(public host: HTMLElement) {
      super();
    }
  }
  const document = {
    children: [] as Element[],
    append: Element.prototype.append,
    querySelectorAll: Element.prototype.querySelectorAll,
  };
  const host = new HTMLElement();
  document.append(host);
  const root = new ShadowRoot(host);
  host.root = root;
  const owner = new HTMLElement();
  root.append(owner);
  const sibling = new HTMLElement();
  root.append(sibling);
  document.append(new Element()); // SVG must not be passed to the HTMLElement-only API.
  const listeners = { parent: new Set<any>(), child: new Set<any>() };
  let reply = true;
  const childWindow = {
    postMessage: (data: any) =>
      queueMicrotask(() => {
        if (reply)
          for (const fn of listeners.child) fn({ data, source: parentWindow, isTrusted: true });
      }),
  };
  const parentWindow = {
    postMessage: (data: any) =>
      queueMicrotask(() => {
        for (const fn of listeners.parent) fn({ data, source: childWindow, isTrusted: true });
      }),
  };
  owner.contentWindow = childWindow;
  sibling.contentWindow = { postMessage() {} };
  const contexts: Record<string, any> = {};
  for (const name of ['parent', 'child'] as const) {
    const context: any = {
      Element,
      HTMLElement,
      ShadowRoot,
      document,
      WeakRef,
      parent: parentWindow,
      setTimeout,
      clearTimeout,
      addEventListener: (_type: string, fn: any) => listeners[name].add(fn),
      removeEventListener: (_type: string, fn: any) => listeners[name].delete(fn),
      chrome: {
        dom: {
          openOrClosedShadowRoot: (el: Element) => {
            if (!(el instanceof HTMLElement)) throw Error('HTMLElement required');
            return el.root;
          },
        },
      },
    };
    context.window = context;
    contexts[name] = vm.createContext(context);
  }
  vi.stubGlobal('chrome', {
    scripting: {
      executeScript: vi.fn(async (details: any) => {
        const context = contexts[details.target.documentIds[0]];
        context.__args = details.args;
        return [
          { result: await vm.runInContext(`(${details.func.toString()})(...__args)`, context) },
        ];
      }),
    },
  });
  return {
    owner,
    root,
    HTMLElement,
    listeners,
    setReply: (value: boolean) => {
      reply = value;
    },
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('identifies one duplicate-URL owner through a closed root and releases listeners', async () => {
  const f = fixture();
  const path = await locateFrameOwner(7, 'child', 'parent');
  expect(path).toEqual([0, 'shadow', 0]);
  await expect(verifyFrameOwner(7, 'parent', path)).resolves.toBeUndefined();
  expect(f.listeners.parent.size + f.listeners.child.size).toBe(0);
  f.root.children[0] = new f.HTMLElement();
  await expect(verifyFrameOwner(7, 'parent', path)).rejects.toThrow('FRAME_CHANGED');
});

test('missing child reply fails explicitly and both listeners expire', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.setReply(false);
  const pending = expect(locateFrameOwner(7, 'child', 'parent')).rejects.toThrow(
    'FRAME_MAPPING_FAILED',
  );
  await vi.advanceTimersByTimeAsync(2100);
  await pending;
  expect(f.listeners.parent.size + f.listeners.child.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

test('does not accept synthetic page message events as an owner reply', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.setReply(false);
  const pending = expect(locateFrameOwner(7, 'child', 'parent')).rejects.toThrow(
    'FRAME_MAPPING_FAILED',
  );
  await vi.advanceTimersByTimeAsync(1);
  const token = (vi.mocked(chrome.scripting.executeScript).mock.calls[0][0] as any).args[0];
  for (const fn of f.listeners.parent)
    fn({ data: { aebFrameReply: token }, source: f.owner.contentWindow, isTrusted: false });
  await vi.advanceTimersByTimeAsync(2100);
  await pending;
});
