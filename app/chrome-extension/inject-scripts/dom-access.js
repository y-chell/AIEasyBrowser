/* eslint-disable */
// Extension isolated-world helpers; never expose closed roots to the page's main world.
if (!window.__aebDom) {
  // Native control internals are browser implementation, not authored shadow content.
  const shadow = (el) =>
    el instanceof HTMLElement &&
    (el.tagName.includes('-') ||
      /^(ARTICLE|ASIDE|BLOCKQUOTE|BODY|DIV|FOOTER|H[1-6]|HEADER|MAIN|NAV|P|SECTION|SPAN)$/.test(
        el.tagName,
      ))
      ? chrome.dom.openOrClosedShadowRoot(el)
      : null;
  const parent = (el) => el.assignedSlot || el.parentElement || el.getRootNode()?.host;
  const hit = (x, y) => {
    let root = document;
    let found = null;
    while (root) {
      const next = root.elementFromPoint(x, y);
      if (!next || next === found) break;
      found = next;
      root = shadow(found);
    }
    return found;
  };
  const contains = (el, child) => {
    if (el.contains(child)) return true;
    for (let node = child; node instanceof Element; node = parent(node))
      if (node === el) return true;
    return false;
  };
  const checkable = (el) =>
    el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(el.type || el.getAttribute('type'));
  const blocked = (el, readonly = false) => {
    for (let node = el; node instanceof Element; node = parent(node)) {
      const style = window.getComputedStyle(node);
      if (
        node.matches(':disabled') ||
        node.closest('[inert], [aria-disabled="true"]') ||
        (readonly && node.closest('[aria-readonly="true"]')) ||
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        (style.opacity === '0' && !(node === el && checkable(el)))
      )
        return true;
    }
    return false;
  };
  // Styled checkboxes/radios can use an invisible native input over the painted control.
  // Only admit the actual hit target; an invisible panel or mirror input stays excluded.
  const transparentControl = (el) => {
    if (!checkable(el) || window.getComputedStyle(el).opacity !== '0' || blocked(el)) return false;
    for (let node = el; node instanceof Element; node = parent(node)) {
      if (node.getAttribute('aria-hidden') === 'true' || node.getAttribute('hidden') !== null)
        return false;
    }
    const style = window.getComputedStyle(el);
    if (style.pointerEvents === 'none') return false;
    const rect = el.getBoundingClientRect();
    const left = Math.max(0, rect.left),
      right = Math.min(window.innerWidth, rect.right);
    const top = Math.max(0, rect.top),
      bottom = Math.min(window.innerHeight, rect.bottom);
    return right > left && bottom > top && hit((left + right) / 2, (top + bottom) / 2) === el;
  };
  const queryAll = (selector) => {
    const matches = [];
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      matches.push(...root.querySelectorAll(selector));
      for (const el of root.querySelectorAll('*')) {
        const sr = shadow(el);
        if (sr) roots.push(sr);
      }
    }
    return matches;
  };
  const active = () => {
    let el = document.activeElement;
    while (el && shadow(el)?.activeElement) el = shadow(el).activeElement;
    return el;
  };
  window.__aebDom = {
    shadow,
    parent,
    hit,
    contains,
    blocked,
    transparentControl,
    queryAll,
    active,
  };
}
