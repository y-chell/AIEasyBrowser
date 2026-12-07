import { describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function helper(kind: 'click' | 'fill' | 'keyboard') {
  class Element {
    isConnected = true;
    tagName = 'INPUT';
    type = 'text';
    id = 'fixture';
    className = '';
    textContent = 'Fixture';
    value = 'unchanged';
    readOnly = false;
    disabled = false;
    inert = false;
    attrs: Record<string, string> = {};
    children: Element[] = [];
    parentElement: Element | null = null;
    click = vi.fn();
    isContentEditable = false;
    getRootNode() {
      return document;
    }
    getAttribute(name: string) {
      return this.attrs[name] ?? null;
    }
    setAttribute(name: string, value: string) {
      this.attrs[name] = value;
    }
    querySelectorAll(selector: string) {
      return this.children.filter(
        (child) => selector === '[role="option"]' && child.attrs.role === 'option',
      );
    }
    events: string[] = [];
    getBoundingClientRect() {
      return { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 };
    }
    scrollIntoView(_options?: { behavior?: string }) {}
    matches() {
      return this.disabled;
    }
    closest() {
      return this.inert ? this : null;
    }
    contains(other: unknown) {
      return other === this;
    }
    dispatchEvent(event: { type: string }) {
      this.events.push(event.type);
      return true;
    }
    focus() {}
    blur() {}
  }
  const target = new Element();
  const selection = {
    anchorNode: target,
    focusNode: target,
    isCollapsed: false,
    removeAllRanges: vi.fn(),
    addRange: vi.fn(),
  };
  const document = {
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => true,
    activeElement: target,
    getSelection: () => selection,
    createRange: () => ({ selectNodeContents: vi.fn() }),
    execCommand: vi.fn(() => true),
    querySelectorAll: vi.fn((_selector: string) => [target]),
    getElementById: vi.fn((_id: string): Element | null => null),
    elementFromPoint: vi.fn(() => target),
  };
  const style = { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' };
  const styles = new Map<Element, Partial<typeof style>>();
  let listener: any;
  class Event {
    constructor(public type: string) {}
  }
  const window = {
    __claudeElementMap: { ref_1: { deref: () => target } },
    innerWidth: 800,
    innerHeight: 600,
    getComputedStyle: (element: Element) => ({ ...style, ...styles.get(element) }),
  };
  const file = path.resolve(__dirname, '../../../..', 'inject-scripts', kind + '-helper.js');
  vm.runInNewContext(
    fs.readFileSync(path.join(path.dirname(file), 'dom-access.js'), 'utf8') +
      '\n' +
      fs.readFileSync(file, 'utf8'),
    {
      window,
      document,
      Element,
      HTMLElement: Element,
      MouseEvent: Event,
      KeyboardEvent: Event,
      Event,
      Date,
      CSS: { escape: (value: string) => value },
      setTimeout,
      chrome: {
        dom: { openOrClosedShadowRoot: (el: any) => el.closedRoot || null },
        runtime: {
          onMessage: {
            addListener: (callback: any) => {
              listener = callback;
            },
          },
        },
      },
    },
  );
  const request = (args: Record<string, unknown>) =>
    new Promise<any>((resolve) =>
      listener(
        {
          action:
            kind === 'click'
              ? 'clickElement'
              : kind === 'fill'
                ? 'fillElement'
                : 'simulateKeyboard',
          ...args,
        },
        {},
        resolve,
      ),
    );
  return { target, document, selection, style, styles, Element, request };
}

describe('injected interaction preconditions', () => {
  test.each(['click', 'fill'] as const)(
    'operates a hit-tested transparent checkbox with %s',
    async (kind) => {
      const f = helper(kind);
      f.target.type = 'checkbox';
      f.styles.set(f.target, { opacity: '0' });
      const result = await f.request({ ref: 'ref_1', value: true });
      expect(result.success).toBe(true);
      expect(f.target.events).toContain(kind === 'click' ? 'click' : 'change');
      if (kind === 'fill') expect((f.target as any).checked).toBe(true);
    },
  );
  test.each(['click', 'fill'] as const)(
    'rejects hidden or blocked transparent controls before %s',
    async (kind) => {
      for (const state of [
        'ancestor',
        'covered',
        'text',
        'pointer',
        'disabled',
        'mirror',
        'inert',
      ]) {
        const f = helper(kind);
        f.target.type = state === 'text' ? 'text' : 'checkbox';
        f.styles.set(f.target, {
          opacity: '0',
          ...(state === 'pointer' ? { pointerEvents: 'none' } : {}),
        });
        if (state === 'ancestor') {
          const parent = new f.Element();
          parent.tagName = 'DIV';
          f.target.parentElement = parent;
          f.styles.set(parent, { opacity: '0' });
        }
        if (state === 'covered') f.document.elementFromPoint.mockReturnValue(new f.Element());
        if (state === 'disabled') f.target.disabled = true;
        if (state === 'mirror') f.target.attrs['aria-hidden'] = 'true';
        if (state === 'inert') f.target.inert = true;
        expect((await f.request({ ref: 'ref_1', value: true })).error, state).toContain(
          'NOT_INTERACTABLE',
        );
        expect(f.target.events, state).toEqual([]);
      }
    },
  );
  test('sends synthetic keys to the active control inside a closed root', async () => {
    const f = helper('keyboard');
    const host = new f.Element();
    host.tagName = 'DIV';
    (host as any).closedRoot = { activeElement: f.target };
    f.document.activeElement = host;
    expect((await f.request({ keys: 'Enter' })).success).toBe(true);
    expect(f.target.events).toEqual(['keydown', 'keypress', 'keyup']);
    expect(host.events).toEqual([]);
  });
  test.each(['ambiguous', 'invalid', 'missing'])(
    'answers a %s keyboard selector without dispatch',
    async (kind) => {
      const f = helper('keyboard');
      if (kind === 'ambiguous')
        f.document.querySelectorAll.mockReturnValue([f.target, new f.Element()]);
      if (kind === 'invalid')
        f.document.querySelectorAll.mockImplementation(() => {
          throw new Error('Invalid selector');
        });
      if (kind === 'missing') f.document.querySelectorAll.mockReturnValue([]);
      expect(await f.request({ selector: '#target', keys: 'Enter' })).toMatchObject({
        success: false,
        results: [],
        error: expect.any(String),
      });
      expect(f.target.events).toEqual([]);
    },
  );
  test.each(['click', 'fill'] as const)(
    'reaches closed-root %s and rejects an outside overlay',
    async (kind) => {
      const f = helper(kind);
      const host = new f.Element();
      host.tagName = 'DIV';
      const root = { host, elementFromPoint: () => f.target };
      (host as any).closedRoot = root;
      f.target.getRootNode = () => root as any;
      f.document.elementFromPoint.mockReturnValue(host);
      expect((await f.request({ ref: 'ref_1', value: 'next', resolveOnly: true })).success).toBe(
        true,
      );
      f.target.events.length = 0;
      f.document.elementFromPoint.mockReturnValue(new f.Element());
      expect((await f.request({ ref: 'ref_1', value: 'next' })).error).toContain(
        'NOT_INTERACTABLE',
      );
      expect(f.target.events).toEqual([]);
    },
  );
  test.each(['combobox', 'portal', 'listbox'])(
    'rejects hidden custom %s before opening',
    async (kind) => {
      const f = helper('fill');
      f.document.hidden = true;
      f.document.visibilityState = 'hidden';
      f.target.attrs =
        kind === 'portal' ? { 'aria-haspopup': 'true', 'aria-expanded': 'false' } : { role: kind };
      expect(await f.request({ ref: 'ref_1', value: 'Next', selectOption: true })).toMatchObject({
        code: 'PAGE_HIDDEN',
        inputDispatched: false,
        pageVisibility: { hidden: true },
      });
      expect(f.target.click).not.toHaveBeenCalled();
      expect(f.target.events).toEqual([]);
    },
  );
  test('preserves uncertain input state if the tab hides while the dropdown opens', async () => {
    const f = helper('fill');
    f.target.attrs = { role: 'combobox', 'aria-controls': 'choices' };
    f.target.click.mockImplementation(() => {
      f.document.hidden = true;
    });
    expect(await f.request({ ref: 'ref_1', value: 'Next', selectOption: true })).toMatchObject({
      code: 'PAGE_HIDDEN',
      inputDispatched: true,
    });
    expect(f.target.click).toHaveBeenCalledOnce();
  });
  test('keeps native select usable in a hidden tab without opening a menu', async () => {
    const f = helper('fill');
    f.document.hidden = true;
    Object.assign(f.target, { tagName: 'SELECT', options: [{ value: 'next', label: 'Next' }] });
    expect((await f.request({ ref: 'ref_1', value: 'Next', selectOption: true })).success).toBe(
      true,
    );
    expect(f.target.value).toBe('next');
    expect(f.target.click).not.toHaveBeenCalled();
  });
  test('dispatches one click for a connected visible unique target', async () => {
    const fixture = helper('click');
    expect((await fixture.request({ ref: 'ref_1' })).success).toBe(true);
    expect(fixture.target.events).toEqual(['mousedown', 'mouseup', 'click']);
  });
  test.each(['detached', 'disabled', 'inert', 'covered', 'hidden', 'pointer'] as const)(
    'rejects %s ref before emitting input events',
    async (state) => {
      const fixture = helper('click');
      if (state === 'detached') fixture.target.isConnected = false;
      if (state === 'disabled') fixture.target.disabled = true;
      if (state === 'inert') fixture.target.inert = true;
      if (state === 'covered') fixture.document.elementFromPoint.mockReturnValue({} as any);
      if (state === 'hidden') fixture.style.visibility = 'hidden';
      if (state === 'pointer') fixture.style.pointerEvents = 'none';
      expect((await fixture.request({ ref: 'ref_1' })).error).toContain(
        state === 'detached' ? 'STALE_REF' : 'NOT_INTERACTABLE',
      );
      expect(fixture.target.events).toEqual([]);
    },
  );
  test('hit-tests a coordinate click at its requested point, not at the element center', async () => {
    const fixture = helper('click');
    fixture.document.elementFromPoint.mockImplementation(((x: number) =>
      x === 5 ? fixture.target : null) as any);
    expect((await fixture.request({ coordinates: { x: 5, y: 5 } })).success).toBe(true);
    expect(fixture.document.elementFromPoint).toHaveBeenLastCalledWith(5, 5);
  });
  test('rejects empty-space coordinates instead of reporting a successful click', async () => {
    const fixture = helper('click');
    fixture.document.elementFromPoint.mockReturnValue(null as any);
    expect((await fixture.request({ coordinates: { x: 5, y: 5 } })).error).toContain(
      'NOT_INTERACTABLE',
    );
  });
  test('reports a hidden selector rejection before dispatch', async () => {
    const fixture = helper('click');
    fixture.style.display = 'none';
    expect((await fixture.request({ selector: '#fixture' })).error).toContain('NOT_INTERACTABLE');
    expect(fixture.target.events).toEqual([]);
  });
  test.each(['click', 'fill'] as const)('rejects ambiguous %s selectors', async (kind) => {
    const fixture = helper(kind);
    fixture.document.querySelectorAll.mockReturnValue([fixture.target, fixture.target]);
    expect((await fixture.request({ selector: '.duplicate', value: 'new' })).error).toContain(
      'matches multiple',
    );
    expect(fixture.target.events).toEqual([]);
    expect(fixture.target.value).toBe('unchanged');
  });
  test('fills a normal unique input', async () => {
    const fixture = helper('fill');
    expect((await fixture.request({ selector: '#fixture', value: 'new' })).success).toBe(true);
    expect(fixture.target.value).toBe('new');
    expect(fixture.target.events).toContain('change');
  });
  test('scrolls an offscreen fill target into view before hit testing', async () => {
    const f = helper('fill');
    const rect = f.target.getBoundingClientRect();
    let offscreen = true;
    f.target.getBoundingClientRect = () =>
      offscreen ? { ...rect, top: 2000, bottom: 2040 } : rect;
    f.target.scrollIntoView = () => {
      offscreen = false;
    };
    expect((await f.request({ ref: 'ref_1', value: 'visible now' })).success).toBe(true);
    expect(f.target.value).toBe('visible now');
  });
  test.each(['click', 'fill'] as const)(
    'uses immediate scrolling for %s on a CSS smooth-scroll page',
    async (kind) => {
      const f = helper(kind);
      const rect = f.target.getBoundingClientRect();
      let offscreen = true;
      f.target.getBoundingClientRect = () =>
        offscreen ? { ...rect, y: 2000, top: 2000, bottom: 2040 } : rect;
      f.target.scrollIntoView = (options) => {
        if (options?.behavior === 'instant') offscreen = false;
      };
      expect(await f.request({ ref: 'ref_1', value: 'visible now' })).toMatchObject({
        success: true,
      });
      expect(f.target.events).toContain(kind === 'click' ? 'click' : 'input');
      const covered = helper(kind);
      covered.document.elementFromPoint.mockReturnValue(null as any);
      expect((await covered.request({ ref: 'ref_1', value: 'blocked' })).error).toContain(
        'NOT_INTERACTABLE',
      );
      expect(covered.target.events).toEqual([]);
    },
  );
  test.each(['next', 'Next version'])(
    'updates an input-bound select model using %s',
    async (value) => {
      const f = helper('fill');
      Object.assign(f.target, {
        tagName: 'SELECT',
        options: [{ value: 'next', text: 'Next version' }],
      });
      let model = 'unchanged';
      let committed: string | undefined;
      const dispatch = f.target.dispatchEvent.bind(f.target);
      f.target.dispatchEvent = (event) => {
        if (event.type === 'input') model = f.target.value;
        if (event.type === 'change') committed = model;
        return dispatch(event);
      };
      expect((await f.request({ ref: 'ref_1', value })).success).toBe(true);
      expect(f.target.value).toBe('next');
      expect(committed).toBe('next');
      expect(f.target.events).toEqual(['input', 'change']);
    },
  );
  test('an unmatched select option does not mutate the value or emit input', async () => {
    const f = helper('fill');
    Object.assign(f.target, {
      tagName: 'SELECT',
      options: [{ value: 'next', text: 'Next version' }],
    });
    expect((await f.request({ ref: 'ref_1', value: 'missing' })).error).toContain('No option');
    expect(f.target.value).toBe('unchanged');
    expect(f.target.events).toEqual([]);
  });
  test('selectOption rejects disabled native choices and preserves the current value', async () => {
    const f = helper('fill');
    Object.assign(f.target, {
      tagName: 'SELECT',
      options: [
        { value: 'enabled', text: 'Enabled', disabled: false },
        { value: 'blocked', text: 'Blocked', disabled: true },
      ],
    });
    const result = await f.request({ ref: 'ref_1', value: 'Blocked', selectOption: true });
    expect(result.error).toContain('enabled');
    expect(f.target.value).toBe('unchanged');
    expect(f.target.events).toEqual([]);
  });
  test('selectOption chooses a native option by label with one input/change pair', async () => {
    const f = helper('fill');
    Object.assign(f.target, {
      tagName: 'SELECT',
      options: [{ value: 'next', text: 'Next version', disabled: false }],
    });
    expect(
      (await f.request({ ref: 'ref_1', value: 'Next version', selectOption: true })).success,
    ).toBe(true);
    expect(f.target.value).toBe('next');
    expect(f.target.events).toEqual(['input', 'change']);
  });
  test.each(['duplicate', 'disabled group', 'multiple', 'case mismatch'])(
    'rejects native select %s without changing selection',
    async (state) => {
      const f = helper('fill');
      const option = {
        value: 'next',
        text: 'Next',
        parentElement: { disabled: state === 'disabled group' },
      };
      Object.assign(f.target, {
        tagName: 'SELECT',
        multiple: state === 'multiple',
        options: state === 'duplicate' ? [option, { value: 'other', text: 'Next' }] : [option],
      });
      expect(
        (
          await f.request({
            ref: 'ref_1',
            selectOption: true,
            value: state === 'case mismatch' ? 'next version' : 'Next',
          })
        ).error,
      ).toBeTruthy();
      expect(f.target.value).toBe('unchanged');
      expect(f.target.events).toEqual([]);
    },
  );
  test('select rejects a text input and an unlinked combobox before clicking', async () => {
    const f = helper('fill');
    expect((await f.request({ ref: 'ref_1', selectOption: true, value: 'Next' })).error).toContain(
      'NOT_INTERACTABLE',
    );
    f.target.attrs.role = 'combobox';
    expect((await f.request({ ref: 'ref_1', selectOption: true, value: 'Next' })).error).toContain(
      'aria-controls',
    );
    expect(f.target.click).not.toHaveBeenCalled();
  });
  test.each([
    'already open',
    'hidden popup',
    'async options',
    'readonly',
    'self listbox',
    'aria owns',
  ])('selects an exact linked ARIA option: %s', async (state) => {
    const f = helper('fill');
    const popup = state === 'self listbox' ? f.target : new f.Element();
    popup.attrs.role = 'listbox';
    const option = new f.Element();
    option.attrs.role = 'option';
    option.textContent = 'Next version';
    option.attrs['data-value'] = 'next';
    if (state !== 'self listbox') {
      f.target.attrs.role = 'combobox';
      f.target.attrs[state === 'aria owns' ? 'aria-owns' : 'aria-controls'] = 'choices';
    }
    f.target.readOnly = state === 'readonly';
    f.document.getElementById.mockImplementation((id: string) =>
      id === 'choices' ? popup : (null as any),
    );
    f.document.elementFromPoint.mockReturnValue(option);
    popup.contains = (other) => other === popup || other === option;
    f.target.contains = (other) => other === f.target || other === option;
    if (state === 'hidden popup') {
      f.styles.set(popup, { display: 'none' });
      f.target.click.mockImplementation(() => {
        f.styles.delete(popup);
      });
    }
    popup.children = state === 'async options' ? [] : [option];
    if (state === 'async options')
      setTimeout(() => {
        popup.children = [option];
      }, 5);
    const result = await f.request({ ref: 'ref_1', value: 'Next version', selectOption: true });
    expect(result).toMatchObject({ success: true });
    expect(option.click).toHaveBeenCalledOnce();
    expect(f.target.click).toHaveBeenCalledTimes(state === 'hidden popup' ? 1 : 0);
    expect(f.target.value).toBe('unchanged');
  });
  test.each(['duplicate', 'disabled', 'covered', 'unlinked option'])(
    'does not click an ARIA option that is %s',
    async (state) => {
      const f = helper('fill');
      f.target.attrs.role = 'combobox';
      f.target.attrs['aria-controls'] = 'choices';
      const popup = new f.Element();
      popup.attrs.role = 'listbox';
      const option = new f.Element();
      option.attrs.role = 'option';
      option.textContent = 'Next';
      option.inert = state === 'disabled';
      popup.children =
        state === 'unlinked option' ? [] : state === 'duplicate' ? [option, option] : [option];
      f.document.getElementById.mockImplementation((id: string) =>
        id === 'choices' ? popup : (null as any),
      );
      f.document.elementFromPoint.mockReturnValue(popup);
      f.target.contains = () => true;
      // Covering the option leaves the popup visible.
      popup.contains = () => true;
      const result = await f.request({ ref: 'ref_1', value: 'Next', selectOption: true });
      expect(result.error).toBeTruthy();
      expect(result.error).not.toContain('NOT_INTERACTABLE:');
      expect(option.click).not.toHaveBeenCalled();
    },
  );
  test.each(['mounted portal', 'hidden portal', 'existing unrelated listbox'])(
    'selects only the listbox opened by an unlinked trigger: %s',
    async (state) => {
      const f = helper('fill');
      f.target.attrs = { 'aria-haspopup': 'true', 'aria-expanded': 'false' };
      const existing = new f.Element();
      existing.attrs.role = 'listbox';
      existing.contains = () => true;
      const popup = new f.Element();
      popup.attrs.role = 'listbox';
      popup.contains = () => true;
      const option = new f.Element();
      option.attrs.role = 'option';
      option.textContent = 'By day';
      option.contains = () => true;
      popup.children = [option];
      const unrelated = new f.Element();
      unrelated.attrs.role = 'option';
      unrelated.textContent = 'By day';
      existing.children = [unrelated];
      let mounted = state === 'hidden portal';
      if (mounted) f.styles.set(popup, { opacity: '0' });
      f.document.querySelectorAll.mockImplementation((selector: string) =>
        selector === '[role="listbox"]'
          ? [
              ...(state === 'existing unrelated listbox' ? [existing] : []),
              ...(mounted ? [popup] : []),
            ]
          : [f.target],
      );
      f.target.click.mockImplementation(() => {
        f.target.attrs['aria-expanded'] = 'true';
        mounted = true;
        f.styles.delete(popup);
      });
      expect(await f.request({ ref: 'ref_1', value: 'By day', selectOption: true })).toMatchObject({
        success: true,
      });
      expect(f.target.click).toHaveBeenCalledOnce();
      expect(option.click).toHaveBeenCalledOnce();
      expect(unrelated.click).not.toHaveBeenCalled();
    },
  );
  test('rejects an already open unlinked dropdown without toggling or choosing page text', async () => {
    const f = helper('fill');
    f.target.attrs = { 'aria-haspopup': 'true', 'aria-expanded': 'true' };
    expect((await f.request({ ref: 'ref_1', value: 'Next', selectOption: true })).error).toContain(
      'NOT_INTERACTABLE',
    );
    expect(f.target.click).not.toHaveBeenCalled();
  });
  test.each(['two new listboxes', 'only existing listbox', 'trigger did not expand'])(
    'does not guess an unlinked popup: %s',
    async (state) => {
      vi.useFakeTimers();
      try {
        const f = helper('fill');
        f.target.attrs = { 'aria-haspopup': 'true', 'aria-expanded': 'false' };
        const popups = [new f.Element(), new f.Element()];
        const option = new f.Element();
        option.attrs.role = 'option';
        option.textContent = 'Next';
        option.contains = () => true;
        for (const popup of popups) {
          popup.attrs.role = 'listbox';
          popup.contains = () => true;
          popup.children = [option];
        }
        let opened = false;
        f.document.querySelectorAll.mockImplementation(() =>
          state === 'only existing listbox'
            ? [popups[0]]
            : opened
              ? state === 'two new listboxes'
                ? popups
                : [popups[0]]
              : [],
        );
        f.target.click.mockImplementation(() => {
          opened = true;
          if (state !== 'trigger did not expand') f.target.attrs['aria-expanded'] = 'true';
        });
        const pending = f.request({ ref: 'ref_1', value: 'Next', selectOption: true });
        await vi.advanceTimersByTimeAsync(2100);
        const result = await pending;
        expect(result.error).toBeTruthy();
        expect(result.error).not.toContain('NOT_INTERACTABLE:');
        expect(option.click).not.toHaveBeenCalled();
        expect(f.target.click).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );
  test('hit-tests the visible part of a tall editable host', async () => {
    const f = helper('fill');
    Object.assign(f.target, { tagName: 'DIV', isContentEditable: true });
    const rect = f.target.getBoundingClientRect();
    f.target.getBoundingClientRect = () => ({ ...rect, top: 100, bottom: 2100, height: 2000 });
    f.document.elementFromPoint.mockImplementation(((_x: number, y: number) =>
      y < 600 ? f.target : null) as any);
    expect((await f.request({ ref: 'ref_1', value: 'test' })).success).toBe(true);
  });
  test.each([
    ['one\n\ntwo', 'insertText'],
    ['', 'delete'],
  ])('replaces the selected editor content with %j', async (value, expected) => {
    const f = helper('fill');
    Object.assign(f.target, { tagName: 'DIV', isContentEditable: true });
    expect((await f.request({ ref: 'ref_1', value })).success).toBe(true);
    expect(f.selection.addRange).toHaveBeenCalledOnce();
    expect(f.document.execCommand).toHaveBeenCalledExactlyOnceWith(expected, false, value);
  });
  test.each(['readonly', 'focus redirect', 'outside selection', 'plain div', 'nested editable'])(
    'does not type into %s',
    async (state) => {
      const f = helper('fill');
      Object.assign(f.target, {
        tagName: 'DIV',
        isContentEditable: state !== 'plain div',
        readOnly: state === 'readonly',
        parentElement: { isContentEditable: state === 'nested editable' },
      });
      if (state === 'focus redirect') f.document.activeElement = {} as any;
      if (state === 'outside selection') f.selection.focusNode = {} as any;
      const result = await f.request({ ref: 'ref_1', value: 'unsafe' });
      expect(result.error).toContain('NOT_INTERACTABLE');
      expect(result.error).not.toContain('undefined');
      expect(f.document.execCommand).not.toHaveBeenCalled();
    },
  );
  test('does not delete beyond an already empty editor or claim a rejected command succeeded', async () => {
    const f = helper('fill');
    Object.assign(f.target, { tagName: 'DIV', isContentEditable: true });
    f.selection.isCollapsed = true;
    expect((await f.request({ ref: 'ref_1', value: '' })).success).toBe(true);
    expect(f.document.execCommand).not.toHaveBeenCalled();
    f.document.execCommand.mockReturnValue(false);
    expect((await f.request({ ref: 'ref_1', value: 'x' })).error).toContain('rejected');
  });
  test('does not report a native form fill when focus synchronously disables the editor', async () => {
    const f = helper('fill');
    Object.assign(f.target, {
      tagName: 'DIV',
      isContentEditable: true,
      focus: () => {
        f.target.isContentEditable = false;
      },
    });
    expect((await f.request({ ref: 'ref_1', value: 'new' })).error).toContain('NOT_INTERACTABLE');
    expect(f.target.value).toBe('unchanged');
    expect(f.document.execCommand).not.toHaveBeenCalled();
  });
  test.each(['detached', 'disabled', 'readonly', 'inert'] as const)(
    'does not mutate %s input',
    async (state) => {
      const fixture = helper('fill');
      if (state === 'detached') fixture.target.isConnected = false;
      if (state === 'disabled') fixture.target.disabled = true;
      if (state === 'readonly') fixture.target.readOnly = true;
      if (state === 'inert') fixture.target.inert = true;
      expect((await fixture.request({ ref: 'ref_1', value: 'new' })).error).toContain(
        state === 'detached' ? 'STALE_REF' : 'NOT_INTERACTABLE',
      );
      expect(fixture.target.value).toBe('unchanged');
      expect(fixture.target.events).toEqual([]);
    },
  );
});
