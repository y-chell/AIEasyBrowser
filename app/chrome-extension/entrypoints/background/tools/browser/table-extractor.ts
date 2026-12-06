export interface TableReadOptions {
  selector: string;
  maxRows: number;
  maxBytes: number;
}

export interface TableSourceTarget {
  tabId: number;
  frameId: number;
  documentId: string;
}

// Serialized by chrome.scripting: keep every runtime dependency inside this function.
export function extractTable(options: TableReadOptions, target: TableSourceTarget) {
  try {
    const started = performance.now();
    let work = 0;
    const fail = (code: string, message: string): never => {
      throw Object.assign(new Error(message), { code });
    };
    const tick = () => {
      if (++work > 100_000 || performance.now() - started > 1500)
        fail('TABLE_TOO_LARGE', 'Table traversal exceeded its work or time budget');
    };
    const warnings = new Set<string>();
    const styles = new WeakMap<Element, CSSStyleDeclaration>();
    const styleOf = (el: Element) => {
      if (!styles.has(el)) styles.set(el, getComputedStyle(el));
      return styles.get(el)!;
    };
    const suppressed = (el: Element): boolean => {
      for (let current: Element | null = el; current; current = current.parentElement) {
        tick();
        const style = styleOf(current);
        if (
          style.display === 'none' ||
          style.opacity === '0' ||
          style.visibility === 'collapse' ||
          current.getAttribute('aria-hidden') === 'true'
        )
          return true;
        if (
          current instanceof HTMLDetailsElement &&
          !current.open &&
          current !== el &&
          !current.querySelector(':scope > summary')?.contains(el)
        )
          return true;
      }
      return false;
    };
    const hasVisibleContent = (el: Element): boolean => {
      if (suppressed(el)) return false;
      if (styleOf(el).visibility === 'visible') return true;
      // Unlike display:none, visibility:hidden can be overridden by a descendant.
      return Array.from(el.children).some(
        (child) => !(child instanceof HTMLTableElement) && hasVisibleContent(child),
      );
    };
    let matches: NodeListOf<Element>;
    try {
      matches = document.querySelectorAll(options.selector);
    } catch {
      return {
        success: false as const,
        code: 'TABLE_SELECTOR_INVALID',
        error: 'Invalid CSS table selector',
      };
    }
    if (matches.length === 0) fail('TABLE_NOT_FOUND', 'The selected table does not exist');
    if (matches.length !== 1) fail('TABLE_AMBIGUOUS', 'Select exactly one table');
    const table = matches[0];
    if (
      !(table instanceof HTMLTableElement) ||
      ['presentation', 'none', 'grid', 'treegrid'].includes(
        (table.getAttribute('role') || '').trim().toLowerCase(),
      )
    )
      fail(
        'TABLE_UNSUPPORTED',
        'Select a native HTML data table; ARIA grids and layout tables are not supported',
      );
    const nativeTable = table as HTMLTableElement;
    if (!hasVisibleContent(table)) fail('TABLE_HIDDEN', 'The selected table is hidden');
    if (nativeTable.rows.length > 5000)
      fail('TABLE_TOO_LARGE', 'Table has more than 5000 loaded rows');

    const textOf = (root: Element): string | null => {
      if (suppressed(root)) return null;
      const parts: string[] = [];
      let chars = 0;
      const add = (value: string) => {
        chars += value.length;
        if (chars > options.maxBytes)
          fail('TABLE_OUTPUT_TOO_LARGE', 'A cell exceeds the output budget');
        parts.push(value);
      };
      const visit = (node: Node) => {
        tick();
        if (node.nodeType === Node.TEXT_NODE) {
          if (node.parentElement && styleOf(node.parentElement).visibility === 'visible')
            add(node.nodeValue || '');
          return;
        }
        if (!(node instanceof Element)) return;
        if (node !== root && node instanceof HTMLTableElement) {
          warnings.add('nested_tables_omitted');
          return;
        }
        if (
          node.matches('input,textarea,select') ||
          (node instanceof HTMLElement && node.isContentEditable)
        ) {
          warnings.add('form_fields_omitted');
          return;
        }
        if (node.matches('script,style,template,noscript,svg title,svg desc') || suppressed(node))
          return;
        if (node instanceof HTMLDetailsElement && !node.open) {
          const summary = node.querySelector(':scope > summary');
          if (summary) visit(summary);
          return;
        }
        if (node.shadowRoot) warnings.add('shadow_content_omitted');
        const block =
          node.tagName === 'BR' ||
          /^(block|flex|grid|list-item|table-row)$/.test(styleOf(node).display);
        if (block) add(' ');
        for (const child of node.childNodes) visit(child);
        if (block) add(' ');
      };
      visit(root);
      if (styleOf(root).visibility !== 'visible' && !parts.length) return null;
      return parts.join('').replace(/\s+/g, ' ').trim();
    };

    type Cell = {
      element: HTMLTableCellElement;
      row: number;
      column: number;
      rowSpan: number;
      colSpan: number;
    };
    const domRows = Array.from(nativeTable.rows);
    const grids: Array<Array<Cell | undefined>> = domRows.map(() => []);
    const headers = new Set<number>();
    const visible = domRows.map(hasVisibleContent);
    let leadingHeaders = !nativeTable.tHead;
    let width = 0;
    let slots = 0;
    let groupEnd = 0;
    for (const [rowIndex, row] of domRows.entries()) {
      tick();
      if (row.hasAttribute('aria-rowindex') || row.hasAttribute('aria-colindex'))
        fail(
          'TABLE_UNSUPPORTED',
          'ARIA-indexed or virtualized layouts require explicit grid extraction',
        );
      const cells = Array.from(row.cells);
      const inHead = row.parentElement?.tagName === 'THEAD';
      const inferredHead =
        leadingHeaders &&
        cells.length > 0 &&
        cells.every(
          (cell) => cell.tagName === 'TH' && cell.scope !== 'row' && cell.scope !== 'rowgroup',
        );
      if (inHead || inferredHead) headers.add(rowIndex);
      else leadingHeaders = false;
      if (rowIndex >= groupEnd) {
        groupEnd = rowIndex + 1;
        while (groupEnd < domRows.length && domRows[groupEnd].parentElement === row.parentElement) {
          tick();
          groupEnd++;
        }
      }
      let column = 0;
      for (const element of cells) {
        tick();
        if (element.hasAttribute('aria-colindex') || element.hasAttribute('aria-rowindex'))
          fail(
            'TABLE_UNSUPPORTED',
            'ARIA-indexed cells are not supported by native table extraction',
          );
        if (element.hasAttribute('headers'))
          warnings.add('explicit_header_associations_not_applied');
        while (grids[rowIndex][column]) column++;
        const colSpan = element.colSpan;
        const rowSpan =
          element.rowSpan === 0
            ? groupEnd - rowIndex
            : Math.min(element.rowSpan, groupEnd - rowIndex);
        if (column + colSpan > 100) fail('TABLE_TOO_WIDE', 'Table exceeds 100 logical columns');
        const cell: Cell = { element, row: rowIndex, column, rowSpan, colSpan };
        for (let r = rowIndex; r < rowIndex + rowSpan; r++) {
          for (let c = column; c < column + colSpan; c++) {
            if (++slots > 50_000) fail('TABLE_TOO_LARGE', 'Table exceeds 50000 logical cells');
            if (grids[r][c])
              fail(
                'TABLE_LAYOUT_INVALID',
                'Overlapping merged cells cannot be assigned unambiguously',
              );
            grids[r][c] = cell;
          }
        }
        column += colSpan;
        width = Math.max(width, column);
      }
    }
    const textCache = new Map<Cell, string | null>();
    const cellText = (cell: Cell) => {
      if (!textCache.has(cell)) textCache.set(cell, textOf(cell.element));
      return textCache.get(cell)!;
    };
    const columns = Array.from({ length: width }, (_, column) => {
      const seen = new Set<Cell>();
      const headerPath: string[] = [];
      for (const row of headers) {
        const cell = grids[row][column];
        if (!visible[row] || !cell || seen.has(cell)) continue;
        seen.add(cell);
        const text = cellText(cell);
        if (text) headerPath.push(text);
      }
      if (!headerPath.length) warnings.add('generated_column_names');
      return {
        key: `c${column + 1}`,
        label: headerPath.join(' / ') || `Column ${column + 1}`,
        headerPath,
      };
    });
    const dataIndexes = domRows
      .map((_, index) => index)
      .filter((index) => !headers.has(index) && visible[index]);
    const hiddenRows = visible.filter((value) => !value).length;
    if (hiddenRows) warnings.add('hidden_rows_omitted');
    const declared = nativeTable.getAttribute('aria-rowcount');
    if (declared !== null) warnings.add('declared_row_count_does_not_prove_completeness');
    const declaredNumber = Number(declared);
    const declaredValid =
      declared !== null &&
      String(declaredNumber) === declared &&
      Number.isSafeInteger(declaredNumber) &&
      (declaredNumber === -1 || declaredNumber > 0);
    if (declared !== null && !declaredValid) warnings.add('invalid_declared_row_count');
    const datasetComplete =
      declaredValid && declaredNumber > domRows.length ? 'incomplete' : 'unknown';
    const result = {
      success: true as const,
      kind: 'table',
      source: {
        ...target,
        selector: options.selector,
        url: location.href,
        title: document.title,
        capturedAt: new Date().toISOString(),
      },
      columns,
      rows: [] as Array<Record<string, string | null>>,
      rowSources: [] as Array<{ row: number; domRow: number; section: string }>,
      spans: [] as Array<{ row: number; column: string; rowSpan: number; colSpan: number }>,
      coverage: {
        scope: 'loaded_dom',
        loadedRows: dataIndexes.length,
        returnedRows: 0,
        hiddenRows,
        datasetComplete,
        declaredRowCount: declared,
        stopReason: null as string | null,
      },
      truncated: false,
      warnings: [] as string[],
    };
    const encoder = new TextEncoder();
    const fits = () => {
      result.warnings = [...warnings];
      return encoder.encode(JSON.stringify(result)).length <= options.maxBytes;
    };
    const stop = (reason: string) => {
      result.truncated = true;
      result.coverage.datasetComplete = 'incomplete';
      result.coverage.stopReason = reason;
    };
    // Reserve truncation metadata before accepting rows, so the limit also bounds the final reply.
    if (dataIndexes.length > options.maxRows) stop('max_rows');
    for (const index of dataIndexes.slice(0, options.maxRows)) {
      tick();
      const outputRow = result.rows.length;
      const row: Record<string, string | null> = {};
      const spans: typeof result.spans = [];
      try {
        for (const [column, spec] of columns.entries()) {
          const cell = grids[index][column];
          const anchor = cell && cell.row === index && cell.column === column;
          row[spec.key] = anchor ? cellText(cell) : null;
          if (anchor && (cell.rowSpan > 1 || cell.colSpan > 1))
            spans.push({
              row: outputRow,
              column: spec.key,
              rowSpan: cell.rowSpan,
              colSpan: cell.colSpan,
            });
        }
      } catch (error) {
        if ((error as { code?: string }).code !== 'TABLE_OUTPUT_TOO_LARGE' || !result.rows.length)
          throw error;
        stop('max_bytes');
        break;
      }
      const spanCount = result.spans.length;
      result.rows.push(row);
      result.rowSources.push({
        row: outputRow,
        domRow: index + 1,
        section: domRows[index].parentElement?.tagName === 'TFOOT' ? 'footer' : 'body',
      });
      result.spans.push(...spans);
      result.coverage.returnedRows = result.rows.length;
      const pendingRows = result.rows.length < dataIndexes.length;
      if (pendingRows) stop(result.rows.length < options.maxRows ? 'max_bytes' : 'max_rows');
      else {
        result.truncated = false;
        result.coverage.datasetComplete = datasetComplete;
        result.coverage.stopReason = null;
      }
      if (!fits()) {
        result.rows.pop();
        result.rowSources.pop();
        result.spans.length = spanCount;
        result.coverage.returnedRows = result.rows.length;
        stop('max_bytes');
        if (!result.rows.length)
          fail('TABLE_OUTPUT_TOO_LARGE', 'The first complete row does not fit; increase maxBytes');
        break;
      }
    }
    if (!fits()) fail('TABLE_OUTPUT_TOO_LARGE', 'Table metadata exceeds maxBytes');
    return result;
  } catch (error) {
    const cause = error as Error & { code?: string };
    return {
      success: false as const,
      code: cause.code || 'TABLE_READ_FAILED',
      error: cause.message || String(error),
    };
  }
}
