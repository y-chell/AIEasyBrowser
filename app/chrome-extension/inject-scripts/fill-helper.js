/* eslint-disable */
// fill-helper.js
// This script is injected into the page to handle form filling operations

if (window.__FILL_HELPER_INITIALIZED__) {
  // Already initialized, skip
} else {
  window.__FILL_HELPER_INITIALIZED__ = true;
  /**
   * Fill an input element with the specified value
   * @param {string} selector - CSS selector for the element to fill
   * @param {string} value - Value to fill into the element
   * @returns {Promise<Object>} - Result of the fill operation
   */
  async function fillElement(selector, value, ref = null, selectOption = false) {
    try {
      // Find the element
      let element = null;
      if (ref && typeof ref === 'string') {
        try {
          const map = window.__claudeElementMap;
          const weak = map && map[ref];
          element = weak && typeof weak.deref === 'function' ? weak.deref() : null;
        } catch (e) {
          // ignore
        }
        if (!element || !(element instanceof Element) || !element.isConnected) {
          return {
            error: `STALE_REF: Element ref "${ref}" is detached or expired; scan again.`,
          };
        }
      } else {
        const matches = document.querySelectorAll(selector);
        if (matches.length > 1)
          return {
            error:
              'NOT_INTERACTABLE: selector matches multiple elements; use a unique selector or ref',
          };
        element = matches[0];
      }
      if (!element) {
        return {
          error: selector
            ? `Element with selector "${selector}" not found`
            : `Element for ref not found`,
        };
      }

      // Override CSS smooth scrolling before measuring or hit testing the target.
      element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      // Get element information
      const rect = element.getBoundingClientRect();
      const elementInfo = {
        tagName: element.tagName,
        id: element.id,
        className: element.className,
        type: element.type || null,
        isVisible: isElementVisible(element),
        rect: {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          left: rect.left,
        },
      };

      // Check if element is visible
      if (!elementInfo.isVisible) {
        return {
          error: 'NOT_INTERACTABLE: fill target is not visible or is covered',
          elementInfo,
        };
      }

      const validTags = ['INPUT', 'TEXTAREA', 'SELECT'];
      const isEditor = (el) =>
        el.isContentEditable === true && !el.parentElement?.isContentEditable;
      const isCustomSelect = (el) => {
        if (!el || el.tagName === 'SELECT') return false;
        const role = String(el.getAttribute?.('role') || '').toLowerCase();
        const popup = String(el.getAttribute?.('aria-haspopup') || '').toLowerCase();
        return role === 'listbox' || role === 'combobox' || popup === 'listbox' || popup === 'true';
      };
      const isFillable = (el) =>
        validTags.includes(el.tagName) || isEditor(el) || (selectOption && isCustomSelect(el));
      const notFillable = () => ({
        error: `NOT_INTERACTABLE: ${element.tagName} (${ref || selector}) is not a form control or editable host`,
        elementInfo,
      });
      // Keep a permissive list to allow type-specific branches below to handle behavior
      const validInputTypes = [
        'text',
        'email',
        'password',
        'number',
        'search',
        'tel',
        'url',
        'date',
        'datetime-local',
        'month',
        'time',
        'week',
        'color',
        'checkbox',
        'radio',
        'range',
      ];

      if (!isFillable(element)) {
        // If the element is a custom element with open shadow root, try to find a fillable inner control
        try {
          const anyEl = /** @type {any} */ (element);
          const sr = anyEl && anyEl.shadowRoot ? anyEl.shadowRoot : null;
          if (sr) {
            // Search common fillable targets inside shadow root (breadth-first)
            const queue = Array.from(sr.children || []);
            while (queue.length) {
              const cur = queue.shift();
              if (!cur) continue;
              if (isFillable(cur)) {
                element = cur;
                break;
              }
              try {
                const children = cur.children || [];
                for (let i = 0; i < children.length; i++) queue.push(children[i]);
                const innerSr = /** @type {any} */ (cur).shadowRoot;
                if (innerSr && innerSr.children) {
                  for (let i = 0; i < innerSr.children.length; i++) queue.push(innerSr.children[i]);
                }
              } catch (_) {}
            }
            if (!isFillable(element)) return notFillable();
          } else {
            return notFillable();
          }
        } catch (_) {
          return notFillable();
        }
      }

      // For input elements, check if the type is valid (allow type-specific branches below)
      if (
        element.tagName === 'INPUT' &&
        !validInputTypes.includes(element.type) &&
        element.type !== null
      ) {
        return {
          error: `Input element with selector "${selector}" has type "${element.type}" which is not fillable`,
          elementInfo,
        };
      }

      if (
        element.matches(':disabled') ||
        element.closest('[aria-disabled="true"], [aria-readonly="true"], [inert]')
      ) {
        return {
          error: 'NOT_INTERACTABLE: form control is disabled, readonly, or inert',
          elementInfo,
        };
      }

      if (selectOption || element.tagName === 'SELECT') {
        const normalized = (input) =>
          String(input ?? '')
            .trim()
            .replace(/\s+/g, ' ');
        const requested = normalized(value);

        if (element.tagName === 'SELECT') {
          if (element.multiple)
            return {
              error: 'NOT_INTERACTABLE: select requires a single-choice dropdown',
              elementInfo,
            };
          const options = Array.from(element.options || []);
          const matches = options.filter(
            (option) =>
              !option.disabled &&
              !option.parentElement?.disabled &&
              (String(option.value) === String(value) ||
                normalized(option.label || option.text) === requested),
          );
          if (matches.length !== 1) {
            return {
              error:
                matches.length === 0
                  ? `NOT_INTERACTABLE: No option with value or text "${value}" is enabled in select element`
                  : `NOT_INTERACTABLE: Multiple enabled options match "${value}" in select element`,
              elementInfo,
            };
          }
          element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          element.focus();
          element.value = matches[0].value;
          element.selectedIndex = options.indexOf(matches[0]);
          element.dispatchEvent(new Event('input', { bubbles: true }));
          element.dispatchEvent(new Event('change', { bubbles: true }));
          element.blur();
          return {
            success: true,
            message: 'Dropdown option selected',
            elementInfo: { ...elementInfo, value: element.value },
          };
        }

        if (!isCustomSelect(element))
          return { error: 'NOT_INTERACTABLE: select target is not a dropdown', elementInfo };
        const hiddenDropdownFailure = (inputDispatched) => {
          if (!document.hidden) return null;
          const guidance = inputDispatched
            ? 'The dropdown was opened before the page became hidden. Show the actual tab and inspect its state before another action.'
            : 'Show the actual tab with use --focus, verify page visibility, and scan again before selecting. Hidden pages can pause dropdown animations.';
          return {
            error: `PAGE_HIDDEN: ${guidance}`,
            code: 'PAGE_HIDDEN',
            inputDispatched,
            pageVisibility: {
              hidden: document.hidden,
              visibilityState: document.visibilityState,
              hasFocus: document.hasFocus(),
            },
            guidance,
          };
        };
        const hidden = hiddenDropdownFailure(false);
        if (hidden) return hidden;
        const root = element.getRootNode();
        const ids = [element.getAttribute?.('aria-controls'), element.getAttribute?.('aria-owns')]
          .filter(Boolean)
          .flatMap((raw) => String(raw).split(/\s+/));
        const selfListbox = element.getAttribute('role') === 'listbox';
        const opensPortal = !selfListbox && ids.length === 0;
        if (opensPortal && element.getAttribute('aria-expanded') !== 'false')
          return {
            error:
              'NOT_INTERACTABLE: unlinked dropdown must be closed (aria-expanded="false"); close it and scan again, or provide aria-controls/aria-owns',
            elementInfo,
          };
        // An unlinked portal belongs to this operation only if it becomes visible
        // after opening this trigger. Never pick a pre-existing page listbox.
        const visibleListboxes = () =>
          Array.from(root.querySelectorAll('[role="listbox"]')).filter(isElementVisible);
        const existingListboxes = opensPortal ? new Set(visibleListboxes()) : null;
        const findListboxes = () =>
          selfListbox
            ? [element]
            : opensPortal
              ? visibleListboxes().filter((popup) => !existingListboxes.has(popup))
              : [
                  ...new Set(
                    ids
                      .map((id) => root.getElementById(id))
                      .filter((target) => target?.getAttribute('role') === 'listbox'),
                  ),
                ];
        let listboxes = findListboxes();
        if (listboxes.length > 1)
          return { error: 'NOT_INTERACTABLE: dropdown links multiple listboxes', elementInfo };
        let inputDispatched = false;
        if (!selfListbox && (!listboxes[0] || !isElementVisible(listboxes[0]))) {
          element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          inputDispatched = true;
          element.click();
        }
        // After opening, errors are deliberately not precondition errors: the page
        // has already changed and the caller must observe before another mutation.
        const deadline = Date.now() + 2000;
        while (true) {
          const hidden = hiddenDropdownFailure(inputDispatched);
          if (hidden) return hidden;
          listboxes = findListboxes();
          if (listboxes.length > 1)
            return { error: 'Dropdown links multiple listboxes; inspect the opened dropdown' };
          const listbox = listboxes[0];
          if (
            listbox &&
            isElementVisible(listbox) &&
            (!opensPortal || element.getAttribute('aria-expanded') === 'true')
          ) {
            const matches = Array.from(listbox.querySelectorAll('[role="option"]')).filter(
              (option) => {
                const labelIds = (option.getAttribute('aria-labelledby') || '')
                  .split(/\s+/)
                  .filter(Boolean);
                const labelled = labelIds
                  .map((id) => root.getElementById(id)?.textContent || '')
                  .join(' ')
                  .trim();
                const label = normalized(
                  labelled || option.getAttribute('aria-label') || option.textContent,
                );
                const optionValue =
                  option.getAttribute('data-value') ?? option.getAttribute('value');
                return (
                  (label === requested ||
                    (optionValue !== null && optionValue === String(value))) &&
                  !option.matches(':disabled') &&
                  !option.closest('[aria-disabled="true"], [inert]')
                );
              },
            );
            if (matches.length > 1)
              return {
                error: `Multiple enabled options match "${value}"; inspect the opened dropdown`,
              };
            if (matches.length === 1) {
              const option = matches[0];
              option.scrollIntoView({ behavior: 'instant', block: 'nearest' });
              if (!option.isConnected || !isElementVisible(option))
                return {
                  error:
                    'Dropdown option is detached, hidden, or covered; inspect the opened dropdown',
                };
              option.click();
              return {
                success: true,
                message: 'Dropdown option clicked; verify the page result',
                elementInfo,
              };
            }
          }
          if (Date.now() >= deadline)
            return {
              error: `No enabled option "${value}" appeared in the dropdown listbox; inspect the dropdown before retrying`,
            };
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }

      if (element.readOnly) {
        return {
          error: 'NOT_INTERACTABLE: form control is disabled, readonly, or inert',
          elementInfo,
        };
      }

      // Scroll element into view
      element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });

      const editingHost = isEditor(element);
      element.focus();

      if (editingHost) {
        const root = element.getRootNode();
        if (
          root.activeElement !== element ||
          !element.isConnected ||
          !isEditor(element) ||
          element.closest('[aria-readonly="true"], [aria-disabled="true"], [inert]')
        ) {
          return { error: 'NOT_INTERACTABLE: target lost focus or editability before input' };
        }
        const selection = root.getSelection?.() || window.getSelection();
        if (!selection) return { error: 'NOT_INTERACTABLE: no editable selection available' };
        const range = document.createRange();
        range.selectNodeContents(element);
        selection.removeAllRanges();
        selection.addRange(range);
        if (!element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) {
          return { error: 'NOT_INTERACTABLE: selection is outside the editable host' };
        }
        // Native editing keeps undo, paragraph handling and editor input listeners intact.
        // Assigning textContent/innerHTML only updates the DOM, not the editor model.
        const text = String(value);
        const ok =
          (text === '' && selection.isCollapsed) ||
          document.execCommand(text === '' ? 'delete' : 'insertText', false, text);
        element.blur();
        return ok
          ? { success: true, message: 'Editable content replaced', elementInfo }
          : { error: 'Browser rejected editing command; inspect the editor before retrying' };
      }

      // Type-specific handling for tricky inputs first
      if (element.tagName === 'INPUT' && element.type === 'checkbox') {
        // Accept boolean or string-like boolean
        let checkedVal;
        if (typeof value === 'boolean') {
          checkedVal = value;
        } else if (typeof value === 'string') {
          const v = value.trim().toLowerCase();
          if (['true', '1', 'yes', 'on'].includes(v)) checkedVal = true;
          else if (['false', '0', 'no', 'off'].includes(v)) checkedVal = false;
        }
        if (typeof checkedVal !== 'boolean') {
          return {
            error:
              'Checkbox requires a boolean (true/false) or a boolean-like string ("true"/"false"/"on"/"off").',
            elementInfo,
          };
        }
        const previous = element.checked;
        element.checked = checkedVal;
        element.focus();
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        element.blur();
        return {
          success: true,
          message: `Checkbox set to ${element.checked}`,
          elementInfo: { ...elementInfo, checked: element.checked, previousChecked: previous },
        };
      }

      if (element.tagName === 'INPUT' && element.type === 'radio') {
        // For radios, the selector/ref should target the specific input to select
        const previous = element.checked;
        element.checked = true;
        element.focus();
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        element.blur();
        return {
          success: true,
          message: 'Radio selected',
          elementInfo: {
            ...elementInfo,
            checked: element.checked,
            previousChecked: previous,
            name: element.name || null,
          },
        };
      }

      if (element.tagName === 'INPUT' && element.type === 'range') {
        const numericValue = typeof value === 'number' ? value : Number(value);
        if (Number.isNaN(numericValue)) {
          return { error: 'Range input requires a numeric value', elementInfo };
        }
        const previous = element.value;
        element.value = String(numericValue);
        element.focus();
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        element.blur();
        return {
          success: true,
          message: `Set range to ${element.value} (min: ${element.min}, max: ${element.max})`,
          elementInfo: { ...elementInfo, value: element.value },
        };
      }

      if (element.tagName === 'INPUT' && element.type === 'number') {
        if (value !== '' && value !== null && value !== undefined && Number.isNaN(Number(value))) {
          return { error: 'Number input requires a numeric value', elementInfo };
        }
        const previous = element.value;
        element.value = String(value ?? '');
        element.focus();
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        element.blur();
        return {
          success: true,
          message: `Set number input to ${element.value} (previous: ${previous})`,
          elementInfo: { ...elementInfo, value: element.value },
        };
      }

      element.value = '';
      element.dispatchEvent(new Event('input', { bubbles: true }));

      element.value = String(value);

      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));

      // Blur the element
      element.blur();

      return {
        success: true,
        message: 'Element filled successfully',
        elementInfo: {
          ...elementInfo,
          value: element.value, // Include the final value in the response
        },
      };
    } catch (error) {
      return {
        error: `Error filling element: ${error.message}`,
      };
    }
  }

  /**
   * Check if an element is visible
   * @param {Element} element - The element to check
   * @returns {boolean} - Whether the element is visible
   */
  function isElementVisible(element) {
    if (!element) return false;

    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }

    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return false;
    }

    // Check if element is within viewport
    if (
      rect.bottom < 0 ||
      rect.top > window.innerHeight ||
      rect.right < 0 ||
      rect.left > window.innerWidth
    ) {
      return false;
    }

    // Check if element is actually visible at its center point
    const centerX = (Math.max(0, rect.left) + Math.min(window.innerWidth, rect.right)) / 2;
    const centerY = (Math.max(0, rect.top) + Math.min(window.innerHeight, rect.bottom)) / 2;

    const elementAtPoint = element.getRootNode().elementFromPoint(centerX, centerY);
    if (!elementAtPoint) return false;

    return element === elementAtPoint || element.contains(elementAtPoint);
  }

  // Listen for messages from the extension
  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (request.action === 'fillElement') {
      fillElement(request.selector, request.value, request.ref, request.selectOption === true)
        .then(sendResponse)
        .catch((error) => {
          sendResponse({
            error: `Unexpected error: ${error.message}`,
          });
        });
      return true; // Indicates async response
    } else if (request.action === 'chrome_fill_or_select_ping') {
      sendResponse({ status: 'pong' });
      return false;
    }
  });
}
