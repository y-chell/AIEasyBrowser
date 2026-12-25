import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function fixture() {
  class Element {
    tagName = 'DIV';
    nodeType = 1;
    isConnected = true;
    hidden = false;
    inert = false;
    parentElement: Element | null = null;
    assignedSlot: Element | null = null;
    host: Element | null = null;
    closedRoot: { children: Element[] } | null = null;
    children: Element[] = [];
    childNodes: any[] = [];
    attrs: Record<string, string> = {};
    style = { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' };
    constructor(public id: string) {}
    getAttribute(name: string) {
      return this.attrs[name] ?? null;
    }
    getRootNode() {
      return { host: this.host };
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 100, height: 30 };
    }
    matches(selector: string) {
      return selector === '#' + this.id;
    }
    closest() {
      return null;
    }
    append(child: Element) {
      child.parentElement = this;
      this.children.push(child);
      this.childNodes.push(child);
    }
  }
  const body = new Element('body');
  const dialog = new Element('dialog');
  const target = new Element('target');
  body.append(dialog);
  dialog.append(target);
  target.childNodes.push({ nodeType: 3, textContent: 'Delete complete' });
  const elements = [body, dialog, target];
  const document = {
    body,
    documentElement: body,
    visibilityState: 'visible',
    hidden: false,
    hasFocus: () => true,
    querySelector: (selector: string) => elements.find((el) => el.matches(selector)) || null,
    querySelectorAll: (selector: string) => elements.filter((el) => el.matches(selector)),
  };
  let listener: any;
  const file = path.resolve(__dirname, '../../../..', 'inject-scripts/wait-helper.js');
  vm.runInNewContext(
    fs.readFileSync(path.join(path.dirname(file), 'dom-access.js'), 'utf8') +
      '\n' +
      fs.readFileSync(file, 'utf8'),
    {
      window: { __claudeElementMap: { ref_1: new WeakRef(target) } },
      document,
      Element,
      HTMLElement: Element,
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      WeakRef,
      getComputedStyle: (el: Element) => el.style,
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Date,
      chrome: {
        dom: { openOrClosedShadowRoot: (el: Element) => el.closedRoot },
        runtime: {
          onMessage: {
            addListener: (fn: any) => {
              listener = fn;
            },
          },
        },
      },
    },
  );
  const request = (args: Record<string, unknown>) =>
    new Promise<any>((resolve) => listener({ timeout: 20, ...args }, {}, resolve));
  return { body, dialog, target, document, request };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('wait helper visibility', () => {
  test('waits for a selector inside a closed root and rejects hidden host content', async () => {
    const f = fixture();
    f.dialog.children = [];
    f.dialog.closedRoot = { children: [f.target] };
    f.document.querySelector = () => null;
    f.document.querySelectorAll = () => [];
    expect(await f.request({ action: 'waitForSelector', selector: '#target' })).toMatchObject({
      success: true,
    });
    f.dialog.style.display = 'none';
    const pending = f.request({ action: 'waitForSelector', selector: '#target' });
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({ success: false });
  });
  test.each(['opacity', 'visibility', 'display', 'aria-hidden', 'hidden'])(
    'a remaining dialog subtree is hidden by ancestor %s',
    async (kind) => {
      const f = fixture();
      if (kind === 'opacity') f.dialog.style.opacity = '0.0';
      if (kind === 'visibility') f.dialog.style.visibility = 'hidden';
      if (kind === 'display') f.dialog.style.display = 'none';
      if (kind === 'aria-hidden') f.dialog.attrs['aria-hidden'] = 'true';
      if (kind === 'hidden') f.dialog.hidden = true;
      const passed = await f.request({
        action: 'waitForSelector',
        selector: '#target',
        visible: false,
      });
      expect(passed).toMatchObject({
        success: true,
        elementState: {
          exists: true,
          visible: false,
          hiddenReason: expect.stringContaining('ancestor:'),
        },
      });
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  test('a hidden-page disappearance succeeds without converting completed work into PAGE_HIDDEN', async () => {
    const f = fixture();
    f.document.hidden = true;
    f.document.visibilityState = 'hidden';
    f.dialog.style.opacity = '0';
    const result = await f.request({ action: 'waitForSelector', ref: 'ref_1', visible: false });
    expect(result).toMatchObject({
      success: true,
      pageVisibility: { hidden: true, hasFocus: true },
    });
    expect(result.code).toBeUndefined();
  });
  test('a visible condition can already be satisfied on a hidden page', async () => {
    const f = fixture();
    f.document.hidden = true;
    f.document.visibilityState = 'hidden';
    expect(await f.request({ action: 'waitForSelector', selector: '#target' })).toMatchObject({
      success: true,
      pageVisibility: { hidden: true },
    });
  });
  test.each([true, false])(
    'text presence and timeout are independent of hidden=%s',
    async (hidden) => {
      const f = fixture();
      f.document.hidden = hidden;
      f.document.visibilityState = hidden ? 'hidden' : 'visible';
      const found = await f.request({ action: 'waitForText', text: 'Delete complete' });
      expect(found).toMatchObject({ success: true, tookMs: 0, pageVisibility: { hidden } });
      expect(found.code).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      const missing = f.request({ action: 'waitForText', text: 'Not here' });
      const remains = f.request({ action: 'waitForText', text: 'Delete complete', appear: false });
      await vi.advanceTimersByTimeAsync(20);
      for (const result of await Promise.all([missing, remains])) {
        expect(result).toMatchObject({
          success: false,
          reason: 'timeout',
          code: 'TIMEOUT',
          tookMs: 20,
          pageVisibility: { hidden },
        });
        expect(result.guidance).toBeUndefined();
      }
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  test('the worker expires only its own wait when page timers are throttled', async () => {
    const f = fixture();
    f.document.hidden = true;
    f.document.visibilityState = 'hidden';
    const missing = f.request({
      action: 'waitForSelector',
      selector: '#absent',
      waitId: 'a',
      timeout: 200,
    });
    f.dialog.style.opacity = '0';
    const later = f.request({
      action: 'waitForClickable',
      selector: '#target',
      waitId: 'b',
      timeout: 400,
    });
    await f.request({ action: 'expireWait', waitId: 'a' });
    expect(await missing).toMatchObject({
      code: 'TIMEOUT',
      elementState: { exists: false },
      pageVisibility: { hidden: true },
    });
    await f.request({ action: 'expireWait', waitId: 'a' });
    f.dialog.style.opacity = '1';
    await vi.advanceTimersByTimeAsync(100);
    expect(await later).toMatchObject({
      success: true,
      tookMs: 100,
      elementState: { visible: true },
    });
    expect(vi.getTimerCount()).toBe(0);
  });
  test('an element becoming visible after the deadline cannot satisfy a throttled wait', async () => {
    const f = fixture();
    f.dialog.style.opacity = '0';
    const pending = f.request({ action: 'waitForSelector', selector: '#target', timeout: 200 });
    vi.setSystemTime(Date.now() + 300);
    f.dialog.style.opacity = '1';
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ success: false, code: 'TIMEOUT' });
    expect(vi.getTimerCount()).toBe(0);
  });
  test('unmet visible wait keeps hidden-page evidence separate from the element state', async () => {
    const f = fixture();
    f.document.hidden = true;
    f.document.visibilityState = 'hidden';
    f.dialog.style.opacity = '0';
    const pending = f.request({ action: 'waitForSelector', selector: '#target' });
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toMatchObject({
      success: false,
      reason: 'timeout',
      code: 'TIMEOUT',
      pageVisibility: { hidden: true, hasFocus: true },
      elementState: { exists: true, visible: false, hiddenReason: 'ancestor:opacity:0' },
    });
  });
  test('visible parent text does not resurrect an invisible exiting dialog', async () => {
    const f = fixture();
    f.dialog.style.opacity = '0';
    expect(
      await f.request({ action: 'waitForText', text: 'Delete complete', appear: false }),
    ).toMatchObject({ success: true });
    f.dialog.style.opacity = '1';
    expect(await f.request({ action: 'waitForText', text: 'Delete complete' })).toMatchObject({
      success: true,
    });
  });
  test('follows a shadow host when the parentElement chain ends', async () => {
    const f = fixture();
    f.target.parentElement = null;
    f.target.host = f.dialog;
    f.dialog.style.opacity = '0';
    expect(
      await f.request({ action: 'waitForSelector', ref: 'ref_1', visible: false }),
    ).toMatchObject({ success: true, elementState: { hiddenReason: 'ancestor:opacity:0' } });
  });
  test('a detached ref is hidden instead of clickable', async () => {
    const f = fixture();
    f.target.isConnected = false;
    expect(
      await f.request({ action: 'waitForSelector', ref: 'ref_1', visible: false }),
    ).toMatchObject({ success: true, elementState: { exists: false, visible: false } });
  });
  test('honors timeout=0 and includes an invisible-target diagnosis on a visible page', async () => {
    const f = fixture();
    f.dialog.style.opacity = '0';
    const pending = f.request({ action: 'waitForClickable', ref: 'ref_1', timeout: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toMatchObject({
      success: false,
      reason: 'timeout',
      elementState: { hiddenReason: 'ancestor:opacity:0' },
    });
  });
});
