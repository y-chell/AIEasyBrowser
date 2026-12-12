import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// Run the actual message handler with deterministic layout. No browser, scrolling,
// or DOM library is needed; these fixtures control both screen and scrollport bounds.
function fixture() {
  type Rect = { left: number; top: number; width: number; height: number };
  class Element {
    children: Element[] = [];
    childNodes: unknown[] = [];
    parentNode: Element | ShadowRoot | Document | null = null;
    shadowRoot: ShadowRoot | null = null;
    closedRoot: ShadowRoot | null = null;
    assignedSlot: Element | null = null;
    nodeType = 1;
    style = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      clipPath: 'none',
      overflowX: 'visible',
      overflowY: 'visible',
      position: 'static',
      zIndex: 'auto',
      cursor: 'auto',
    };
    attrs: Record<string, string>;
    rect: Rect;
    textContent: string;
    innerText?: string;
    value = '';
    labels?: Element[];
    tagName: string;
    constructor(tag: string, id: string, rect: Partial<Rect> = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = { id };
      this.textContent = id;
      this.rect = { left: 300, top: 100, width: 100, height: 30, ...rect };
    }
    get id() {
      return this.attrs.id;
    }
    get parentElement(): Element | null {
      return this.parentNode instanceof Element ? this.parentNode : null;
    }
    contains(other: Element | null): boolean {
      return other === this || (!!other?.parentElement && this.contains(other.parentElement));
    }
    get attributes() {
      return Object.entries(this.attrs).map(([name, value]) => ({ name, value }));
    }
    get offsetWidth() {
      return this.style.display === 'none' ? 0 : this.rect.width;
    }
    get offsetHeight() {
      return this.style.display === 'none' ? 0 : this.rect.height;
    }
    getAttribute(name: string) {
      return this.attrs[name] ?? null;
    }
    hasAttribute(name: string) {
      return name in this.attrs;
    }
    append(...children: Element[]) {
      for (const child of children) {
        child.parentNode = this;
        this.children.push(child);
      }
      return this;
    }
    getRootNode(): Element | ShadowRoot | Document {
      return this.parentNode instanceof Element
        ? this.parentNode.getRootNode()
        : this.parentNode || this;
    }
    getBoundingClientRect() {
      const { left, top, width, height } = this.rect;
      return {
        x: left,
        y: top,
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
      };
    }
    matches(selector: string): boolean {
      return selector.split(',').some((part) => {
        part = part.trim();
        if (part === ':disabled') return this.hasAttribute('disabled');
        if (part === ':popover-open') return this.hasAttribute('data-popover-open');
        if (part.startsWith('#')) return this.id === part.slice(1);
        const not = part.match(/:not\((.*)\)$/);
        if (not) {
          if (this.matches(not[1])) return false;
          part = part.slice(0, not.index);
        }
        const descendant = part.match(/^(\w+) (\w+)$/);
        if (descendant)
          return this.matches(descendant[2]) && Boolean(this.parentElement?.closest(descendant[1]));
        const tag = part.match(/^([\w-]+)/)?.[1];
        if (tag && tag.toLowerCase() !== this.tagName.toLowerCase()) return false;
        const attribute = part.match(/\[([\w-]+)(?:([*]?=)"([^"]*)"(?: i)?)?\]/);
        if (attribute) {
          const value = this.getAttribute(attribute[1]);
          if (value === null) return false;
          if (attribute[2] === '=') return value === attribute[3];
          if (attribute[2] === '*=')
            return value.toLowerCase().includes(attribute[3].toLowerCase());
        }
        return Boolean(tag || attribute);
      });
    }
    closest(selector: string): Element | null {
      return this.matches(selector) ? this : this.parentElement?.closest(selector) || null;
    }
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector: string) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }
  class ShadowRoot {
    children: Element[] = [];
    constructor(public host: Element) {}
    append(...children: Element[]) {
      for (const child of children) {
        child.parentNode = this;
        this.children.push(child);
      }
    }
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector: string) {
      return this.querySelectorAll(selector)[0] || null;
    }
    getElementById(id: string) {
      return this.querySelector(`#${id}`);
    }
  }
  class Document {
    elementFromPoint = (_x: number, _y: number): Element | null => null;
    title = 'Compact fixture';
    readyState = 'complete';
    documentElement = new Element('html', 'html');
    body = new Element('body', 'body');
    constructor() {
      this.documentElement.parentNode = this;
      this.documentElement.append(this.body);
    }
    querySelectorAll(selector: string) {
      return this.documentElement.querySelectorAll(selector);
    }
    querySelector(selector: string) {
      return this.querySelectorAll(selector)[0] || null;
    }
    getElementById(id: string) {
      return this.querySelector(`#${id}`);
    }
  }
  const document = new Document();
  const window = {
    innerWidth: 1536,
    innerHeight: 695,
    devicePixelRatio: 1,
    getComputedStyle: (element: Element) => element.style,
    addEventListener() {},
    __claudeElementMap: {} as Record<string, WeakRef<Element>>,
  };
  let listener: (request: unknown, sender: unknown, reply: (value: any) => void) => void;
  const file = path.resolve(
    __dirname,
    '../../../..',
    'inject-scripts/accessibility-tree-helper.js',
  );
  vm.runInNewContext(
    fs.readFileSync(path.join(path.dirname(file), 'dom-access.js'), 'utf8') +
      '\n' +
      fs.readFileSync(file, 'utf8'),
    {
      window,
      document,
      location: { href: 'https://fixture.test/' },
      Element,
      HTMLElement: Element,
      ShadowRoot,
      Document,
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      WeakRef,
      CSS: { escape: (value: string) => value },
      performance,
      chrome: {
        dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot || el.closedRoot },
        runtime: {
          onMessage: { addListener: (callback: typeof listener) => (listener = callback) },
        },
      },
    },
  );
  const request = (payload: Record<string, unknown>, success = true) => {
    let response: any;
    listener(payload, {}, (value) => (response = value));
    expect(response?.success).toBe(success);
    return response;
  };
  const scan = (limit = 40) =>
    request({
      action: 'scanCompact',
      maxElements: limit,
      includeTextBlocks: false,
      includeIframes: false,
    });
  const element = (tag: string, id: string, rect?: Partial<Rect>) => new Element(tag, id, rect);
  const shadow = (host: Element, ...children: Element[]) => {
    host.shadowRoot = new ShadowRoot(host);
    host.shadowRoot.append(...children);
  };
  return { document, window, element, shadow, scan, request };
}

function ids(result: any): string[] {
  return result.elements.map((item: any) => item.attrs?.id || item.attributes?.id);
}

describe('compact scan discovery before truncation', () => {
  test('find filters before the budget, including labels in closed roots, without matching values', () => {
    const p = fixture();
    for (let i = 0; i < 220; i++) p.document.body.append(p.element('button', `noise-${i}`));
    const host = p.element('div', 'host');
    const target = p.element('button', 'visible');
    target.attrs['aria-label'] = 'Edit   Order';
    const other = p.element('button', 'Edit order history');
    const hidden = p.element('button', 'Edit order');
    hidden.style.display = 'none';
    const field = p.element('input', 'private');
    field.value = 'Edit order';
    p.shadow(host, target, other, hidden, field);
    host.closedRoot = host.shadowRoot;
    host.shadowRoot = null;
    p.document.body.append(host);
    const search = (find: object) => p.request({ action: 'scanCompact', find, maxElements: 1 });
    const filter = { name: 'edit ORDER', role: 'BUTTON', exact: true };
    const found = search(filter);
    expect(found.find).toEqual(filter);
    expect(ids(found)).toEqual(['visible']);
    expect(found.truncated.elements).toBe(false);
    expect(found.elements[0]).toMatchObject({ text: 'visible', label: 'Edit Order' });
    expect(search({ name: 'Edit order' })).toMatchObject({
      counts: { elements: 2 },
      truncated: { elements: true },
    });
    expect(ids(search({ role: 'textbox', name: 'edit order' }))).toEqual([]);
    expect(ids(search({ role: 'textbox' }))).toEqual(['private']);
    expect(ids(search({ name: 'visible' }))).toEqual(['visible']);
    expect(p.request({ action: 'scanCompact', find: { exact: true } }, false).error).toContain(
      'INVALID_ARGUMENT',
    );
  });
  test('context disambiguates repeated row actions without reading editable cells', () => {
    const p = fixture();
    for (const person of ['Alex', 'Sam', 'Private']) {
      const heading = p.element('th', person);
      if (person === 'Private') heading.attrs.contenteditable = 'true';
      const button = p.element('button', `edit-${person}`);
      button.textContent = 'Edit';
      p.document.body.append(
        p.element('tr', `row-${person}`).append(heading, p.element('td', 'cell').append(button)),
      );
    }
    const search = (context: string) =>
      p.request({ action: 'scanCompact', find: { name: 'Edit', context } });
    expect(ids(search('ale'))).toEqual(['edit-Alex']);
    expect(ids(search('PRIVATE'))).toEqual([]);
  });
  test('discovers bounded data table selectors, not layout, nested, hidden or shadow tables', () => {
    const p = fixture();
    const data = p.element('table', 'orders');
    const header = p.element('th', 'Amount');
    const hidden = p.element('th', 'Hidden');
    hidden.attrs['aria-hidden'] = 'true';
    data.append(
      header,
      hidden,
      p.element('th', 'Form').append(p.element('input', 'field')),
      p.element('table', 'nested'),
    );
    data.attrs['aria-label'] = 'Orders';
    const layout = p.element('table', 'layout');
    layout.attrs.role = 'presentation';
    const mirror = p.element('table', 'mirror');
    mirror.style.display = 'none';
    const host = p.element('div', 'host');
    p.shadow(host, p.element('table', 'shadow'));
    p.document.body.append(data, layout, mirror, host);
    expect(p.scan()).toMatchObject({
      tables: [{ selector: '#orders', label: 'Orders', headers: ['Amount'] }],
      tablesTruncated: false,
    });
    for (let i = 0; i < 5; i++) p.document.body.append(p.element('table', `extra-${i}`));
    const many = p.scan();
    expect(many.tables).toHaveLength(5);
    expect(many.tablesTruncated).toBe(true);
    expect(p.request({ action: 'scanCompact', find: { role: 'button' } })).not.toHaveProperty(
      'tables',
    );
  });
  test('keeps short visible feedback as ordinary text, not an inferred status or field value', () => {
    const p = fixture();
    const main = p.element('main', 'main');
    main.append(
      p.element('p', 'Saved'),
      p.element('p', 'Added: ABCDEF12345678901 Form'),
      p.element('p', 'Added: ABCDEF123456789012 Form'),
      p.element('p', 'Offscreen', { top: 5000 }),
      p.element('p', 'Secret').append(p.element('textarea', 'editor')),
    );
    p.document.body.append(main);
    const result = p.request({ action: 'scanCompact' });
    expect(result.textBlocks.map((b: any) => b.text)).toEqual([
      'Saved',
      'Added: ABCDEF12345678901 Form',
      'Added: ABCDEF123456789012 Form',
    ]);
    expect(result.textBlocks[0]).not.toHaveProperty('kind');
    expect(p.request({ action: 'scanCompact', maxTextBlocks: 2 }).truncated.textBlocks).toBe(true);
  });
  test('does not traverse browser-native input internals as page content', () => {
    const p = fixture();
    const input = p.element('input', 'password');
    input.attrs.type = 'password';
    const internal = p.element('button', 'private-native-control');
    p.shadow(input, internal);
    input.closedRoot = input.shadowRoot;
    input.shadowRoot = null;
    p.document.body.append(input);
    expect(ids(p.scan())).toContain('password');
    expect(ids(p.scan())).not.toContain('private-native-control');
  });
  test('discovers nested closed roots without exposing them as open roots', () => {
    const p = fixture();
    const host = p.element('div', 'closed-host');
    const inner = p.element('div', 'inner-host');
    p.shadow(inner, p.element('button', 'closed-button'));
    inner.closedRoot = inner.shadowRoot;
    inner.shadowRoot = null;
    p.shadow(host, inner);
    host.closedRoot = host.shadowRoot;
    host.shadowRoot = null;
    p.document.body.append(host);
    expect(ids(p.scan())).toContain('closed-button');
    host.style.display = 'none';
    expect(ids(p.scan())).not.toContain('closed-button');
  });
  test('scopes controls, text, forms, overlays and iframe summaries to one subtree', () => {
    const p = fixture();
    const inside = p.element('section', 'inside');
    const outside = p.element('section', 'outside');
    for (const root of [inside, outside]) {
      const dialog = p.element('dialog', root.id + '-dialog');
      dialog.attrs.open = '';
      root.append(
        p.element('button', root.id + '-button'),
        p.element('h2', root.id + '-heading'),
        p.element('form', root.id + '-form'),
        p.element('iframe', root.id + '-frame'),
        dialog,
      );
    }
    const host = p.element('div', 'host');
    p.shadow(host, p.element('button', 'shadow-button'));
    inside.append(host);
    p.document.body.append(outside, inside);
    const result = p.request({ action: 'scanCompact', selector: '#inside' });
    expect(ids(result)).toContain('inside-button');
    expect(ids(result)).toContain('shadow-button');
    expect(JSON.stringify(result)).not.toContain('outside');
    expect(result.textBlocks.map((block: any) => block.text)).toEqual(['inside-heading']);
    expect(result.forms).toHaveLength(1);
    expect(result.overlays).toHaveLength(1);
    expect(result.iframes).toHaveLength(1);
    const single = p.request({ action: 'scanCompact', selector: '#inside-button' });
    expect(ids(single)).toEqual(['inside-button']);
  });
  test('does not widen missing, ambiguous or invalid scopes to the document', () => {
    const p = fixture();
    p.document.body.append(p.element('section', 'one'), p.element('section', 'two'));
    for (const [selector, code] of [
      ['#missing', 'SCAN_SCOPE_NOT_FOUND'],
      ['section', 'SCAN_SCOPE_AMBIGUOUS'],
    ]) {
      const result = p.request({ action: 'scanCompact', selector }, false);
      expect(result.error).toContain(code);
      expect(result.elements).toBeUndefined();
    }
    p.document.querySelectorAll = () => {
      throw new SyntaxError('invalid selector');
    };
    expect(p.request({ action: 'scanCompact', selector: '[' }, false).error).toContain(
      'SCAN_SCOPE_INVALID',
    );
  });
  test('an empty or hidden subtree is a successful empty scan, not a whole-page scan', () => {
    const p = fixture();
    const root = p.element('section', 'empty');
    p.document.body.append(p.element('button', 'outside'), root);
    expect(ids(p.request({ action: 'scanCompact', selector: '#empty' }))).toEqual([]);
    root.append(p.element('button', 'hidden-button'));
    root.style.display = 'none';
    expect(ids(p.request({ action: 'scanCompact', selector: '#empty' }))).toEqual([]);
  });
  test.each([0, 1, -1])(
    'reads the live select option at index %s instead of the default attribute',
    (selectedIndex) => {
      const p = fixture();
      const select = p.element('select', 'version');
      const placeholder = p.element('option', 'placeholder');
      placeholder.textContent = 'Choose version';
      placeholder.attrs.selected = '';
      const next = p.element('option', 'next');
      next.textContent = 'Next version';
      select.append(placeholder, next);
      Object.assign(select, { options: [placeholder, next], selectedIndex });
      p.document.body.append(select);
      const tree = (p.window as any).__generateAccessibilityTree('interactive');
      const line = tree.pageContent
        .split('\n')
        .find((line: string) => line.includes('id="version"'));
      expect(line).toBeDefined();
      if (selectedIndex >= 0) {
        expect(line).toContain(`"${[placeholder, next][selectedIndex].textContent}"`);
      } else {
        expect(line).not.toContain(placeholder.textContent);
      }
      expect(p.scan().elements.find((item: any) => item.attrs.id === 'version').text).toBe('');
    },
  );
  test('keeps short personal and ARIA statuses ahead of headings, with distinct sources', () => {
    const p = fixture();
    for (let i = 0; i < 14; i++) p.document.body.append(p.element('h2', `heading-${i}`));
    const own = p.element('p', 'account-status-text');
    own.innerText = 'Not checked in';
    const other = p.element('div', 'other-notice');
    other.attrs.role = 'status';
    other.innerText = 'Not checked in';
    const legend = p.element('p', 'legend');
    legend.innerText = 'Checked in';
    p.document.body.append(legend, own, other);
    const result = p.request({ action: 'scanCompact', maxTextBlocks: 2 });
    expect(result.textBlocks).toMatchObject([
      { kind: 'status', text: 'Not checked in', selector: '#account-status-text' },
      { kind: 'status', text: 'Not checked in', selector: '#other-notice' },
    ]);
  });
  test('includes bounded native select choices without leaking field text', () => {
    const p = fixture();
    const select = p.element('select', 'version');
    const first = p.element('option', 'first');
    first.textContent = 'First version';
    (first as any).label = 'First version';
    (first as any).value = 'first';
    const second = p.element('option', 'second');
    second.textContent = 'Second version';
    (second as any).label = 'Second version';
    (second as any).value = 'second';
    (second as any).disabled = true;
    select.append(first, second);
    Object.assign(select, { options: [first, second], selectedIndex: 0, value: 'first' });
    p.document.body.append(select);
    const result = p.scan();
    const found = result.elements.find((item: any) => item.attrs.id === 'version');
    expect(found.text).toBe('');
    expect(found.attrs).toMatchObject({
      optionCount: 2,
      options: [
        { label: 'First version', value: 'first' },
        { label: 'Second version', value: 'second', disabled: true },
      ],
      optionsTruncated: false,
    });
  });
  test.each([0, 20, 21])('bounds a native select with %s options', (count) => {
    const p = fixture();
    const select = p.element('select', 'version');
    const options = Array.from({ length: count }, (_, index) => {
      const option = p.element('option', 'option-' + index);
      Object.assign(option, { label: 'Choice ' + index, value: String(index) });
      return option;
    });
    Object.assign(select, { options });
    p.document.body.append(select);
    const attrs = p.scan().elements[0].attrs;
    expect(attrs.options).toHaveLength(Math.min(count, 20));
    expect(attrs.optionCount).toBe(count);
    expect(attrs.optionsTruncated).toBe(count > 20);
  });
  test('omits option labels and values for protected selects', () => {
    const p = fixture();
    const select = p.element('select', 'protected');
    select.attrs.autocomplete = 'cc-number';
    Object.assign(select, { options: [{ label: 'Private choice', value: 'private' }] });
    p.document.body.append(select);
    const attrs = p.scan().elements[0].attrs;
    expect(attrs.autofill.protected).toBe(true);
    expect(attrs).not.toHaveProperty('options');
    expect(attrs).not.toHaveProperty('selectedIndex');
    expect(attrs).not.toHaveProperty('selectedOption');
  });
  test.each([0, 1, 20, -1])(
    'exposes live selection %s beyond the option budget or with no selection',
    (selectedIndex) => {
      const p = fixture();
      const select = p.element('select', 'choices');
      const options = Array.from({ length: 21 }, (_, index) => {
        const option = p.element('option', 'choice-' + index);
        Object.assign(option, {
          label: 'Choice ' + index,
          value: String(index),
          selected: index === selectedIndex,
        });
        if (index === 0) option.attrs.selected = '';
        return option;
      });
      Object.assign(select, { options, selectedIndex });
      p.document.body.append(select);
      const attrs = p.scan().elements[0].attrs;
      expect(attrs.selectedIndex).toBe(selectedIndex);
      expect(attrs.selectedOption).toEqual(
        selectedIndex === -1
          ? null
          : { label: 'Choice ' + selectedIndex, value: String(selectedIndex) },
      );
      expect(attrs.options).toHaveLength(20);
      expect(attrs.optionsTruncated).toBe(true);
      for (let i = 0; i < 20; i++) expect(attrs.options[i].selected).toBe(i === selectedIndex);
    },
  );
  test.each(['checkbox', 'radio'])('discovers a transparent hit-tested native %s', (type) => {
    const p = fixture();
    const input = p.element('input', 'styled');
    input.attrs.type = type;
    input.style.opacity = '0';
    p.document.body.append(input);
    p.document.elementFromPoint = () => input;
    expect(ids(p.scan())).toEqual(['styled']);
    expect(p.scan().elements[0]).toMatchObject({ visible: true, attrs: { checked: false } });
  });
  test.each([
    'ancestor',
    'covered',
    'mirror',
    'offscreen',
    'empty',
    'text',
    'pointer',
    'disabled',
    'inert',
    'hidden',
  ])('does not revive a transparent %s control', (state) => {
    const p = fixture();
    const parent = p.element('div', 'parent');
    const input = p.element('input', 'styled');
    input.attrs.type = state === 'text' ? 'text' : 'checkbox';
    input.style.opacity = '0';
    parent.append(input);
    p.document.body.append(parent);
    p.document.elementFromPoint = () => (state === 'covered' ? parent : input);
    if (state === 'ancestor') parent.style.opacity = '0';
    if (state === 'mirror') input.attrs['aria-hidden'] = 'true';
    if (state === 'offscreen') input.rect.top = 1000;
    if (state === 'empty') input.rect.width = 0;
    if (state === 'pointer') Object.assign(input.style, { pointerEvents: 'none' });
    if (state === 'disabled') input.attrs.disabled = '';
    if (state === 'inert') parent.attrs.inert = '';
    if (state === 'hidden') input.attrs.hidden = '';
    expect(ids(p.scan())).not.toContain('styled');
  });
  test.each([
    [0, 0, false],
    [0, 1, true],
    [10, 9, false],
    [10, 10, false],
    [10, 11, true],
  ])('reports text overflow for budget %s and %s blocks', (limit, count, truncated) => {
    const p = fixture();
    for (let i = 0; i < count; i++) p.document.body.append(p.element('h2', `heading-${i}`));
    const result = p.request({ action: 'scanCompact', maxTextBlocks: limit });
    expect(result.textBlocks).toHaveLength(Math.min(limit, count));
    expect(result.truncated.textBlocks).toBe(truncated);
  });
  test('does not count duplicate or filtered text after a full text budget as overflow', () => {
    const p = fixture();
    const main = p.element('main', 'main');
    for (let i = 0; i < 2; i++) main.append(p.element('h2', `heading-${i}`));
    const duplicate = p.element('h2', 'duplicate');
    duplicate.textContent = 'heading-1';
    main.append(duplicate, p.element('p', 'short', { top: 5000 }));
    p.document.body.append(main);
    const result = p.request({ action: 'scanCompact', maxTextBlocks: 2 });
    expect(result.textBlocks.map((block: any) => block.text)).toEqual(['heading-0', 'heading-1']);
    expect(result.truncated.textBlocks).toBe(false);
  });
  test('does not promote hidden, offscreen, form-containing or unrelated short text as status', () => {
    const p = fixture();
    const hidden = p.element('div', 'hidden');
    hidden.attrs['aria-hidden'] = 'true';
    hidden.append(p.element('p', 'hidden-status'));
    const field = p.element('div', 'field');
    field.attrs['aria-live'] = 'polite';
    field.append(p.element('textarea', 'secret'));
    const editor = p.element('div', 'private');
    editor.attrs.contenteditable = 'true';
    editor.append(p.element('p', 'draft-status'));
    const off = p.element('p', 'off-status', { top: 2000 });
    p.document.body.append(
      hidden,
      field,
      editor,
      off,
      p.element('span', 'statusboard'),
      p.element('p', 'legend'),
      p.element('h2', 'Heading'),
    );
    const result = p.request({ action: 'scanCompact', maxTextBlocks: 6 });
    expect(result.textBlocks.map((b: any) => b.text)).toEqual(['Heading']);
  });
  test('returns the hit-testable pointer action and its item before background controls', () => {
    const p = fixture();
    const panel = p.element('div', 'panel', { left: 0, top: 0, width: 600, height: 640 });
    panel.attrs.class = 'sheet-drawer';
    Object.assign(panel.style, { position: 'fixed', zIndex: '1000' });
    const row = p.element('div', 'row');
    row.attrs.class = 'file-item';
    const title = p.element('h3', 'Our draft');
    const edit = p.element('div', 'Edit');
    const label = p.element('span', 'inherited');
    const covered = p.element('div', 'covered');
    const mirror = p.element('div', 'mirror');
    mirror.attrs['aria-hidden'] = 'true';
    const offscreen = p.element('div', 'offscreen', { left: -9000 });
    for (const el of [edit, label, covered, mirror, offscreen]) el.style.cursor = 'pointer';
    edit.append(label);
    row.append(title, edit, covered, mirror, offscreen);
    panel.append(row);
    p.document.body.append(p.element('button', 'background'), panel);
    p.document.elementFromPoint = () => label;
    const result = p.scan();
    expect(ids(result)).toEqual(['Edit', 'background']);
    expect(result.elements[0]).toMatchObject({ kind: 'clickable', context: 'Our draft' });
    expect(p.window.__claudeElementMap[result.elements[0].ref].deref()).toBe(edit);
  });
  test.each(['', 'true', 'plaintext-only'])(
    'does not echo editable host contents in scan elements or text: %j',
    (mode) => {
      const p = fixture();
      const host = p.element('div', 'editor');
      host.attrs.contenteditable = mode;
      host.attrs.role = 'textbox';
      host.textContent = 'private draft';
      const paragraph = p.element('p', 'paragraph');
      paragraph.textContent = 'private draft paragraph with several more characters';
      host.append(paragraph);
      p.document.body.append(p.element('main', 'main').append(host));
      const result = p.request({ action: 'scanCompact' });
      expect(result.elements[0]).toMatchObject({
        kind: 'contenteditable',
        text: '',
        attrs: { hasValue: true },
      });
      expect(JSON.stringify(result)).not.toContain('private draft');
    },
  );
  test('does not echo an editor through a containing form, card text block or referenced label', () => {
    const p = fixture();
    const editor = p.element('div', 'editor');
    editor.attrs.contenteditable = 'true';
    const row = p.element('li', 'row').append(editor);
    const form = p.element('form', 'form').append(row);
    const button = p.element('button', 'show');
    button.attrs['aria-labelledby'] = 'row';
    for (const el of [editor, row, form])
      el.textContent = 'private draft text that must not be included in this scan';
    p.document.body.append(p.element('main', 'main').append(form, button));
    expect(JSON.stringify(p.request({ action: 'scanCompact' }))).not.toContain('private draft');
  });

  test.each([true, false])(
    'reports document visibility without hiding the scan: hidden=%s',
    (hidden) => {
      const page = fixture();
      Object.assign(page.document, {
        hidden,
        visibilityState: hidden ? 'hidden' : 'visible',
        hasFocus: () => true,
      });
      page.document.body.append(page.element('button', 'control'));
      const result = page.scan();
      expect(result.pageVisibility).toEqual({
        hidden,
        visibilityState: hidden ? 'hidden' : 'visible',
        hasFocus: true,
      });
      expect(ids(result)).toEqual(['control']);
    },
  );
  test.each([40, 160])(
    'finds screen content after 180 off-canvas menu links at limit %s',
    (limit) => {
      const page = fixture();
      const sidebar = page.element('aside', 'sidebar');
      for (let i = 0; i < 180; i++) {
        const link = page.element('a', `menu-${i}`, {
          left: -217,
          top: 1027,
          width: 203,
          height: 34,
        });
        link.attrs.href = `#menu-${i}`;
        sidebar.append(link);
      }
      const add = page.element('button', 'add-record', {
        left: 1185,
        top: 450,
        width: 100,
        height: 36,
      });
      // Deliberately no main/role=main landmark, as in many application shells.
      page.document.body.append(sidebar, add);
      const result = page.scan(limit);
      expect(ids(result)[0]).toBe('add-record');
      expect(result.elements).toHaveLength(limit);
      expect(result.counts.elements).toBe(181);
      expect(result.truncated.elements).toBe(true);
      expect(page.window.__claudeElementMap[result.elements[0].ref].deref()).toBe(add);
    },
  );

  test('prioritizes main content over preceding visible navigation without removing navigation', () => {
    const page = fixture();
    const nav = page.element('nav', 'nav');
    nav.append(...Array.from({ length: 60 }, (_, i) => page.element('button', `nav-${i}`)));
    const main = page.element('main', 'main').append(page.element('button', 'topic'));
    page.document.body.append(nav, main);
    expect(ids(page.scan())).toEqual([
      'topic',
      ...Array.from({ length: 39 }, (_, i) => `nav-${i}`),
    ]);
  });

  test.each(['overflowX', 'overflowY'] as const)(
    'honors ancestor %s clipping inside the viewport',
    (axis) => {
      const page = fixture();
      const clip = page.element('div', 'scrollport', { left: 0, top: 0, width: 80, height: 80 });
      clip.style[axis] = 'auto';
      const outside = axis === 'overflowX' ? { left: 100, top: 20 } : { left: 20, top: 100 };
      const clipped = page.element('button', 'clipped', { ...outside, width: 20, height: 20 });
      clip.append(clipped);
      page.document.body.append(clip, page.element('button', 'visible'));
      expect(ids(page.scan(1))).toEqual(['visible']);
      expect(ids(page.scan(2))).toEqual(['visible', 'clipped']);
    },
  );

  test('retains below-fold controls after visible ones and preserves DOM order in ordinary queries', () => {
    const page = fixture();
    page.document.body.append(
      page.element('button', 'below', { top: 1500 }),
      page.element('button', 'first-visible'),
      page.element('button', 'second-visible'),
    );
    const result = page.scan(3);
    expect(ids(result)).toEqual(['first-visible', 'second-visible', 'below']);
    expect(result.truncated.elements).toBe(false);
    expect(ids(page.request({ action: 'queryElements', selector: 'button', limit: 2 }))).toEqual([
      'below',
      'first-visible',
    ]);
  });

  test('keeps a partially clipped control eligible for the visible budget', () => {
    const page = fixture();
    const clip = page.element('div', 'clip', { left: 0, top: 0, width: 150, height: 150 });
    clip.style.overflowY = 'hidden';
    clip.append(page.element('button', 'partial', { left: 10, top: 140, height: 30 }));
    page.document.body.append(page.element('button', 'below', { top: 1000 }), clip);
    expect(ids(page.scan(1))).toEqual(['partial']);
  });

  test('prioritizes open dialogs/popovers and never revives hidden or closed controls', () => {
    const page = fixture();
    const closed = page.element('dialog', 'closed').append(page.element('button', 'closed-action'));
    const open = page.element('dialog', 'open').append(page.element('button', 'dialog-action'));
    open.attrs.open = '';
    const popover = page.element('div', 'popover').append(page.element('button', 'popover-action'));
    popover.attrs.popover = '';
    popover.attrs['data-popover-open'] = '';
    const hidden = page.element('button', 'hidden');
    hidden.style.display = 'none';
    const transparent = page
      .element('div', 'transparent')
      .append(page.element('button', 'transparent-action'));
    transparent.style.opacity = '0';
    page.document.body.append(
      page.element('button', 'background'),
      closed,
      hidden,
      transparent,
      open,
      popover,
    );
    expect(ids(page.scan())).toEqual(['dialog-action', 'popover-action', 'background']);
  });
  test.each(['listbox', 'menu'])(
    'prioritizes small %s popups ahead of main-page buttons',
    (role) => {
      const p = fixture();
      const popup = p.element('div', 'popup', { width: 160, height: 90 });
      popup.attrs.role = role;
      const option = p.element('div', 'option');
      option.attrs.role = role === 'listbox' ? 'option' : 'menuitem';
      popup.append(option);
      p.document.body.append(p.element('button', 'background'), popup);
      expect(ids(p.scan(1))).toEqual(['option']);
      popup.style.opacity = '0';
      expect(ids(p.scan(1))).toEqual(['background']);
    },
  );
  test.each([
    'single field',
    'two controls',
    'two labels',
    'hidden label',
    'different for',
    'private label',
  ])('uses a nearby field label only with unambiguous ownership: %s', (state) => {
    const p = fixture();
    const field = p.element('div', 'field');
    const label = p.element('label', 'label');
    label.textContent = 'Model';
    const wrapper = p.element('div', 'wrapper');
    const trigger = p.element('button', 'trigger');
    trigger.attrs['aria-haspopup'] = 'true';
    trigger.attrs['aria-label'] = 'Select option';
    trigger.textContent = 'Choose';
    wrapper.append(trigger);
    field.append(label, wrapper);
    p.document.body.append(field);
    if (state === 'two controls') wrapper.append(p.element('button', 'another'));
    if (state === 'two labels') field.append(p.element('label', 'other'));
    if (state === 'hidden label') label.style.display = 'none';
    if (state === 'different for') label.attrs.for = 'other';
    if (state === 'private label') label.append(p.element('input', 'secret'));
    const found = p.scan().elements.find((element: any) => element.attrs.id === 'trigger');
    expect(found.text).toBe('Choose');
    expect(found.label).toBe('Select option');
    if (state === 'single field') expect(found.context).toBe('Model');
    else expect(found).not.toHaveProperty('context');
  });

  test('crosses shadow hosts for dialog priority and overflow clipping', () => {
    const page = fixture();
    const dialog = page.element('div', 'dialog');
    dialog.attrs.role = 'dialog';
    const host = page.element('custom-panel', 'host');
    page.shadow(host, page.element('button', 'shadow-dialog'));
    dialog.append(host);
    const clippedHost = page.element('custom-scroll', 'clipped-host', {
      left: 0,
      top: 0,
      width: 50,
      height: 50,
    });
    clippedHost.style.overflowY = 'scroll';
    page.shadow(clippedHost, page.element('button', 'shadow-clipped', { left: 0, top: 200 }));
    page.document.body.append(clippedHost, page.element('button', 'background'), dialog);
    expect(ids(page.scan())).toEqual(['shadow-dialog', 'background', 'shadow-clipped']);
  });

  test.each(['self', 'ancestor', 'shadow'] as const)(
    'excludes aria-hidden mirror inputs through %s without changing ordinary queries',
    (kind) => {
      const page = fixture();
      const mirror = page.element('input', 'mirror', { width: 1, height: 1 });
      mirror.style.clipPath = 'inset(50%)';
      if (kind === 'self') {
        mirror.attrs['aria-hidden'] = 'true';
        page.document.body.append(mirror);
      } else {
        const wrapper = page.element('div', 'hidden-wrapper');
        wrapper.attrs['aria-hidden'] = 'true';
        // A descendant cannot opt back into the accessibility tree on its own.
        mirror.attrs['aria-hidden'] = 'false';
        if (kind === 'shadow') page.shadow(wrapper, mirror);
        else wrapper.append(mirror);
        page.document.body.append(wrapper);
      }
      page.document.body.append(page.element('input', 'visible-field'));
      expect(ids(page.scan(1))).toEqual(['visible-field']);
      expect(ids(page.scan())).toEqual(['visible-field']);
      expect(ids(page.request({ action: 'queryElements', selector: 'input', limit: 3 }))).toEqual([
        'mirror',
        'visible-field',
      ]);
    },
  );

  test.each(['input', 'textarea', 'select'])(
    'resolves multiple aria-labelledby IDs before fallback labels for %s without exposing values',
    (tag) => {
      const page = fixture();
      const name = page.element('span', 'name');
      name.textContent = '  Content\n  ';
      const qualifier = page.element('span', 'qualifier');
      qualifier.textContent = '\t required  ';
      const label = page.element('label', 'label');
      label.attrs.for = 'field';
      label.textContent = 'Associated label';
      const field = page.element(tag, 'field');
      field.attrs['aria-labelledby'] = ' name\tmissing\nqualifier ';
      field.attrs['aria-label'] = 'Aria fallback';
      field.attrs.placeholder = 'Placeholder fallback';
      field.value = 'secret-field-value';
      field.textContent = 'secret-default-value';
      page.document.body.append(name, qualifier, label, field);
      const result = page.scan();
      expect(result.elements[0].text).toBe('Content required');
      expect(result.elements[0].attrs.hasValue).toBe(true);
      expect(JSON.stringify(result)).not.toContain('secret-');
    },
  );

  test.each([
    ['aria', 'Aria label'],
    ['associated', 'Associated label'],
    ['placeholder', 'Placeholder text'],
    ['unlabelled', ''],
  ])('uses %s fallback without reading a form value', (kind, expected) => {
    const page = fixture();
    const field = page.element('textarea', 'field');
    field.attrs['aria-labelledby'] = 'missing';
    field.value = 'private-value';
    field.textContent = 'private-default-value';
    if (kind === 'aria') field.attrs['aria-label'] = '  Aria\n label  ';
    if (kind !== 'unlabelled') field.attrs.placeholder = '  Placeholder\ttext ';
    if (kind === 'aria' || kind === 'associated') {
      const label = page.element('label', 'label');
      label.attrs.for = 'field';
      label.textContent = ' Associated\n label ';
      page.document.body.append(label);
    }
    page.document.body.append(field);
    const result = page.scan();
    expect(result.elements[0].text).toBe(expected);
    expect(JSON.stringify(result)).not.toContain('private-');
  });

  test('resolves label IDs inside the same shadow root instead of another document label', () => {
    const page = fixture();
    const wrong = page.element('span', 'field-label');
    wrong.textContent = 'Wrong document label';
    const label = page.element('span', 'field-label');
    label.textContent = 'Shadow label';
    const field = page.element('input', 'field');
    field.attrs['aria-labelledby'] = 'field-label';
    const host = page.element('custom-field', 'host');
    page.shadow(host, label, field);
    page.document.body.append(wrong, host);
    expect(page.scan().elements[0].text).toBe('Shadow label');
  });

  test('keeps visible combobox text separate from its resolved field label', () => {
    const page = fixture();
    const label = page.element('span', 'type-label');
    label.textContent = '类型';
    const button = page.element('button', 'record-type');
    button.attrs.role = 'combobox';
    button.attrs['aria-labelledby'] = 'type-label';
    button.attrs['aria-label'] = 'Fallback';
    button.innerText = ' TXT ';
    button.textContent = 'Hidden text TXT';
    page.document.body.append(label, button);
    expect(page.scan().elements[0]).toMatchObject({ text: 'TXT', label: '类型' });
  });

  test('does not use a referenced textarea as a source of label text', () => {
    const page = fixture();
    const secret = page.element('textarea', 'secret');
    secret.textContent = 'private-default-value';
    const field = page.element('input', 'field');
    field.attrs['aria-labelledby'] = 'secret';
    field.attrs.placeholder = 'Safe fallback';
    page.document.body.append(secret, field);
    const result = page.scan();
    expect(result.elements[1].text).toBe('Safe fallback');
    expect(JSON.stringify(result)).not.toContain('private-default-value');
  });

  test('returns disabled controls with their state instead of hiding them', () => {
    const page = fixture();
    const disabled = page.element('button', 'disabled');
    disabled.attrs.disabled = '';
    page.document.body.append(disabled);
    const result = page.scan();
    expect(ids(result)).toEqual(['disabled']);
    expect(result.elements[0].enabled).toBe(false);
  });
});
