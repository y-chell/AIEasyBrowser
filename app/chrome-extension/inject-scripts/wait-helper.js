/* eslint-disable */
// wait-helper.js
// Listen for text appearance/disappearance in the current document using MutationObserver.
// Returns a stable ref (compatible with accessibility-tree-helper) for the first matching element.

(function () {
  if (window.__WAIT_HELPER_INITIALIZED__) return;
  window.__WAIT_HELPER_INITIALIZED__ = true;

  // Ensure ref mapping infra exists (compatible with accessibility-tree-helper.js)
  if (!window.__claudeElementMap) window.__claudeElementMap = {};
  if (!window.__claudeRefCounter) window.__claudeRefCounter = 0;

  function composedParent(el) {
    return el.assignedSlot || el.parentElement || el.getRootNode?.()?.host || null;
  }

  function elementState(el) {
    if (!(el instanceof Element) || !el.isConnected) return { exists: false, visible: false };
    try {
      // Opacity and aria-hidden on a parent do not appear in a child's computed style.
      // Follow slots/shadow hosts as well as light-DOM parents.
      for (let node = el; node instanceof Element; node = composedParent(node)) {
        const style = getComputedStyle(node);
        let hiddenReason;
        if (node.hidden) hiddenReason = 'hidden';
        else if (node.getAttribute('aria-hidden') === 'true') hiddenReason = 'aria-hidden';
        else if (node.inert) hiddenReason = 'inert';
        else if (style.display === 'none') hiddenReason = 'display:none';
        else if (style.visibility === 'hidden' || style.visibility === 'collapse')
          hiddenReason = `visibility:${style.visibility}`;
        else if (Number.parseFloat(style.opacity) <= 0) hiddenReason = 'opacity:0';
        else if (style.contentVisibility === 'hidden') hiddenReason = 'content-visibility:hidden';
        if (hiddenReason) {
          return {
            exists: true,
            visible: false,
            hiddenReason: `${node === el ? 'self' : 'ancestor'}:${hiddenReason}`,
          };
        }
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0)
        return { exists: true, visible: false, hiddenReason: 'empty-bounds' };
      return { exists: true, visible: true };
    } catch {
      return { exists: true, visible: false, hiddenReason: 'unavailable' };
    }
  }

  function isVisible(el) {
    return elementState(el).visible;
  }

  function pageVisibility() {
    return {
      visibilityState: document.visibilityState,
      hidden: document.hidden,
      hasFocus: document.hasFocus(),
    };
  }

  function withDiagnostics(result, el) {
    const diagnostics = { pageVisibility: pageVisibility() };
    if (el !== undefined) diagnostics.elementState = elementState(el);
    return { ...result, ...diagnostics };
  }

  let textCache = new WeakMap();
  let textNodesRemaining = 12000;
  function visibleText(node) {
    // innerText/textContent on a visible container can include opacity:0 / aria-hidden children.
    // Cache per check so scanning parents and children does not repeatedly traverse each subtree.
    if (textCache.has(node)) return textCache.get(node);
    if (textNodesRemaining-- <= 0) return '';
    let text = '';
    if (node.nodeType === 3) text = node.textContent || '';
    else if (node instanceof Element && isVisible(node)) {
      for (const child of node.childNodes || []) {
        if (textNodesRemaining <= 0) break;
        text += visibleText(child);
      }
      text += ' ';
    }
    textCache.set(node, text);
    return text;
  }

  function normalize(str) {
    return String(str || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function* walkAllElementsDeep(root) {
    const start = root || document.documentElement || document.body;
    if (!start) return;

    const stack = [start];
    const seen = new Set();
    const MAX = 12000;
    let count = 0;

    while (stack.length) {
      const node = stack.pop();
      if (!node || seen.has(node)) continue;
      seen.add(node);
      if (++count > MAX) break;

      if (node instanceof Element) {
        yield node;
      }

      try {
        const children = node.children ? Array.from(node.children) : [];
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      } catch {}

      try {
        const sr = window.__aebDom.shadow(node);
        if (sr && sr.children) {
          const srChildren = Array.from(sr.children);
          for (let i = srChildren.length - 1; i >= 0; i--) stack.push(srChildren[i]);
        }
      } catch {}
    }
  }

  function collectObserverRoots() {
    const roots = [];
    const rootEl = document.documentElement || document.body;
    if (rootEl) roots.push(rootEl);

    for (const node of walkAllElementsDeep(rootEl)) {
      try {
        const sr = window.__aebDom.shadow(node);
        if (sr) roots.push(sr);
      } catch {}
    }

    return roots;
  }

  function querySelectorDeepFirst(selector) {
    try {
      const direct = document.querySelector(selector);
      if (direct) return direct;
    } catch {}

    for (const node of walkAllElementsDeep(document.documentElement || document.body)) {
      try {
        if (node.matches && node.matches(selector)) return node;
      } catch {}
    }

    return null;
  }

  function querySelectorAllDeep(selector) {
    const out = [];
    const seen = new Set();

    try {
      const direct = document.querySelectorAll(selector);
      for (const node of Array.from(direct)) {
        if (node instanceof Element && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
    } catch {}

    for (const node of walkAllElementsDeep(document.documentElement || document.body)) {
      try {
        if (node.matches && node.matches(selector) && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      } catch {}
    }

    return out;
  }

  function matchesText(el, needle) {
    const t = normalize(needle);
    if (!t) return false;
    try {
      if (!isVisible(el)) return false;
      const aria = el.getAttribute('aria-label');
      if (aria && normalize(aria).includes(t)) return true;
      const title = el.getAttribute('title');
      if (title && normalize(title).includes(t)) return true;
      const alt = el.getAttribute('alt');
      if (alt && normalize(alt).includes(t)) return true;
      const placeholder = el.getAttribute('placeholder');
      if (placeholder && normalize(placeholder).includes(t)) return true;
      // input/textarea value
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        const value = el.value || el.getAttribute('value');
        if (value && normalize(value).includes(t)) return true;
      }
      const text = visibleText(el);
      if (normalize(text).includes(t)) return true;
    } catch {}
    return false;
  }

  function findElementByText(text) {
    textCache = new WeakMap();
    textNodesRemaining = 12000;
    // Fast path: query common interactive elements first
    const prioritized = querySelectorAllDeep('a,button,input,textarea,select,label,summary,[role]');
    for (const el of prioritized) if (matchesText(el, text)) return el;

    // Fallback: broader scan with cap to avoid blocking on huge pages
    let count = 0;
    for (const el of walkAllElementsDeep(document.body || document.documentElement)) {
      if (matchesText(el, text)) return el;
      if (++count > 5000) break; // Hard cap to avoid long scans
    }
    return null;
  }

  function ensureRefForElement(el) {
    // Try to reuse an existing ref
    for (const k in window.__claudeElementMap) {
      const weak = window.__claudeElementMap[k];
      if (weak && typeof weak.deref === 'function' && weak.deref() === el) return k;
    }
    const refId = `ref_${++window.__claudeRefCounter}`;
    window.__claudeElementMap[refId] = new WeakRef(el);
    return refId;
  }

  function centerOf(el) {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }

  function queryElement(selector, isXPath) {
    try {
      if (!selector) return null;
      if (isXPath) {
        const result = document.evaluate(
          selector,
          document,
          null,
          XPathResult.FIRST_ORDERED_NODE_TYPE,
          null,
        );
        return result.singleNodeValue instanceof Element ? result.singleNodeValue : null;
      }
      return querySelectorDeepFirst(selector);
    } catch {
      return null;
    }
  }

  function queryVisibleElement(selector, isXPath) {
    if (isXPath) {
      const match = queryElement(selector, true);
      return match && isVisible(match) ? match : null;
    }

    const matches = querySelectorAllDeep(selector);
    for (const match of matches) {
      if (isVisible(match)) return match;
    }
    return null;
  }

  function queryClickableElement(selector, isXPath) {
    if (isXPath) {
      const match = queryElement(selector, true);
      return match && isClickable(match) ? match : null;
    }

    const matches = querySelectorAllDeep(selector);
    for (const match of matches) {
      if (isClickable(match)) return match;
    }
    return null;
  }

  function resolveRef(ref) {
    if (!ref) return null;
    const map = window.__claudeElementMap || {};
    const weak = map[ref];
    const el = weak && typeof weak.deref === 'function' ? weak.deref() : null;
    return el instanceof Element ? el : null;
  }

  function isClickable(el) {
    try {
      if (!isVisible(el)) return false;
      const style = getComputedStyle(el);
      if (style.pointerEvents === 'none') return false;
      if (el.matches('[disabled],[aria-disabled="true"]')) return false;
      if (el.closest('[disabled],[aria-disabled="true"]')) return false;
      return true;
    } catch {
      return false;
    }
  }

  function watchForChanges(check) {
    const observer = new MutationObserver(() => {
      refresh();
      check();
    });
    const observedRoots = new Set();
    const interval = setInterval(check, 100);

    const refresh = () => {
      for (const root of collectObserverRoots()) {
        if (!root || observedRoots.has(root)) continue;
        observedRoots.add(root);
        try {
          observer.observe(root, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
          });
        } catch {}
      }
    };

    refresh();

    return () => {
      clearInterval(interval);
      observer.disconnect();
    };
  }

  // A background document's timers can be throttled past the command deadline.
  // The extension worker can finish just the pending observation with this id.
  const pendingWaits = new Map();

  function waitForMatch({ timeout, waitId }, findMatch, diagnosticTarget) {
    return new Promise((resolve) => {
      const start = Date.now();
      let resolved = false;
      let stopWatching;
      let timer;

      const done = (result, el) => {
        if (resolved) return;
        resolved = true;
        if (waitId) pendingWaits.delete(waitId);
        stopWatching?.();
        clearTimeout(timer);
        resolve(
          withDiagnostics({ ...result, tookMs: Date.now() - start }, el ?? diagnosticTarget?.()),
        );
      };
      const expire = () => done({ success: false, reason: 'timeout', code: 'TIMEOUT' });
      const check = () => {
        // undefined means still waiting; null is a successful absence check.
        const el = findMatch();
        if (el === undefined) return;
        const matched = el ? { ref: ensureRefForElement(el), center: centerOf(el) } : null;
        done({ success: true, matched }, el ?? undefined);
      };

      check();
      if (resolved) return;
      if (Date.now() - start >= timeout) return expire();
      if (waitId) pendingWaits.set(waitId, expire);
      stopWatching = watchForChanges(() => (Date.now() - start >= timeout ? expire() : check()));
      timer = setTimeout(expire, Math.max(0, timeout - (Date.now() - start)));
    });
  }

  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    try {
      if (request && request.action === 'wait_helper_ping') {
        sendResponse({ status: 'pong' });
        return false;
      }
      if (request && request.action === 'expireWait') {
        pendingWaits.get(request.waitId)?.();
        sendResponse({ success: true });
        return false;
      }
      if (request && request.action === 'waitForText') {
        const text = String(request.text || '').trim();
        const appear = request.appear !== false; // default true
        const timeout = Number(request.timeout ?? 5000);
        if (!text) {
          sendResponse({ success: false, error: 'text is required' });
          return true;
        }
        waitForMatch({ timeout, waitId: request.waitId }, () => {
          const match = findElementByText(text);
          return Boolean(match) === appear ? match : undefined;
        }).then(sendResponse);
        return true; // async
      }
      if (
        request &&
        (request.action === 'waitForSelector' || request.action === 'waitForClickable')
      ) {
        const selector = String(request.selector || '').trim();
        const ref = String(request.ref || '').trim();
        const visible = request.visible !== false; // default true
        const timeout = Number(request.timeout ?? 5000);
        const isXPath = request.isXPath === true;
        if (!selector && !ref) {
          sendResponse({ success: false, error: 'selector or ref is required' });
          return true;
        }
        const target = () => (ref ? resolveRef(ref) : queryElement(selector, isXPath));
        waitForMatch(
          { timeout, waitId: request.waitId },
          () => {
            if (request.action === 'waitForClickable') {
              if (!ref) return queryClickableElement(selector, isXPath) ?? undefined;
              const el = resolveRef(ref);
              return isClickable(el) ? el : undefined;
            }
            const el = ref ? resolveRef(ref) : queryVisibleElement(selector, isXPath);
            const match = ref && !isVisible(el) ? null : el;
            return Boolean(match) === visible ? match : undefined;
          },
          target,
        ).then(sendResponse);
        return true; // async
      }
    } catch (e) {
      sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
      return true;
    }
    return false;
  });
})();
