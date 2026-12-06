'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  runCli,
  assertOk,
  assertFailure,
  jsValue,
  createFixtureServer,
  cleanupTargets,
  runWithCleanup,
} = require('./cli-regression.cjs');

async function runTable() {
  const session = 'table_' + randomUUID().slice(0, 8);
  const tabs = [];
  let fixture;
  const ok = (args) => assertOk(runCli(session, args), args[0]);
  const table = (selector, ...args) => ok(['table', selector, ...args]).result;
  return runWithCleanup(
    async () => {
      fixture = await createFixtureServer(session);
      tabs.push(ok(['open', fixture.origin + '/tables', '--background']).result.tabId);
      ok([
        'wait',
        '{"kind":"javascript","predicate":"window.tableReady===true"}',
        '--timeout',
        '10000',
        '--no-scan',
      ]);
      const startScroll = jsValue(ok(['eval', 'return {x:scrollX,y:scrollY}']));
      const merged = table('#merged');
      assert.deepEqual(
        merged.columns.map((c) => c.label),
        ['Region / Code', 'Region / Name', 'Amount'],
      );
      assert.deepEqual(merged.rows, [
        { c1: '001', c2: 'North', c3: '1,234.50' },
        { c1: null, c2: 'South', c3: '' },
        { c1: '002', c2: 'West', c3: '0' },
        { c1: 'Total', c2: null, c3: '1,234.50' },
      ]);
      assert.deepEqual(merged.spans, [
        { row: 0, column: 'c1', rowSpan: 2, colSpan: 1 },
        { row: 3, column: 'c1', rowSpan: 1, colSpan: 2 },
      ]);
      assert.deepEqual(
        merged.rowSources.map((r) => [r.domRow, r.section]),
        [
          [3, 'body'],
          [4, 'body'],
          [5, 'body'],
          [6, 'footer'],
        ],
      );
      assert.equal(merged.source.tabId, tabs[0]);
      assert.equal(merged.source.frameId, 0);
      assert(merged.source.documentId);
      assert.equal(merged.source.url, fixture.origin + '/tables');
      assert.equal(merged.coverage.datasetComplete, 'unknown');
      assert.equal(merged.truncated, false);
      const limited = table('#merged', '--rows', '2');
      assert.equal(limited.rows.length, 2);
      assert.equal(limited.coverage.loadedRows, 4);
      assert.equal(limited.coverage.stopReason, 'max_rows');
      assert.equal(limited.coverage.datasetComplete, 'incomplete');
      const privateTable = table('#private');
      assert.deepEqual(
        privateTable.columns.map((c) => c.label),
        ['Name', 'Name', 'Column 3'],
      );
      assert.deepEqual(privateTable.rows, [
        { c1: 'Outer', c2: '', c3: '2026-12-06' },
        { c1: null, c2: '', c3: 'Visible line restored' },
      ]);
      assert.equal(privateTable.coverage.hiddenRows, 2);
      assert(!JSON.stringify(privateTable).includes('SECRET'));
      for (const warning of ['nested_tables_omitted', 'form_fields_omitted', 'hidden_rows_omitted'])
        assert(privateTable.warnings.includes(warning));
      assert.deepEqual(table('#headerless').rows, [
        { c1: '001', c2: 'first row' },
        { c1: '002', c2: 'second row' },
      ]);
      assert.deepEqual(table('#inferred').rows, [{ c1: 'A', c2: '2' }]);
      assert.deepEqual(table('#rowheaders').rows, [{ c1: 'North', c2: '2' }]);
      assert.equal(table('#empty').rows.length, 0);
      assert.equal(table('#declared').coverage.datasetComplete, 'incomplete');
      assert(table('#invalid-declared').warnings.includes('invalid_declared_row_count'));
      const editor = table('#editor');
      assert.deepEqual(editor.rows, [{ c1: '' }]);
      assert(editor.warnings.includes('form_fields_omitted'));
      assert.deepEqual(table('#not-editor').rows, [{ c1: 'Read only' }]);
      assert.deepEqual(table('#visibility').rows, [{ c1: 'Restored descendant' }]);
      assert.deepEqual(table('#details').rows, [{ c1: 'Open label Visible body', c2: '' }]);
      const omitted = table('#omitted');
      assert.deepEqual(omitted.rows, [
        { c1: 'BeforeAfter', c2: 'Label' },
        { c1: 'Restored', c2: null },
        { c1: 'Anchor', c2: 'Start' },
        { c1: null, c2: 'End' },
      ]);
      assert.deepEqual(omitted.spans, [{ row: 2, column: 'c1', rowSpan: 3, colSpan: 1 }]);
      assert.deepEqual(
        omitted.rowSources.map((r) => r.domRow),
        [1, 2, 3, 5],
      );
      for (const warning of ['shadow_content_omitted', 'explicit_header_associations_not_applied'])
        assert(omitted.warnings.includes(warning));
      assert(!JSON.stringify(omitted).includes('SECRET'));
      const bytes = table('#bytes', '--bytes', '1800');
      assert(bytes.rows.length > 0 && bytes.rows.length < 8);
      assert.equal(bytes.coverage.stopReason, 'max_bytes');
      assert(Buffer.byteLength(JSON.stringify(bytes)) <= 1800);
      assert.equal(bytes.rows[0].c1, '000');
      assert.equal(bytes.rows[0].c2.length, 120);
      const longCell = table('#long-cell', '--bytes', '1024');
      assert.deepEqual(longCell.rows, [{ c1: 'safe first' }]);
      assert.equal(longCell.coverage.stopReason, 'max_bytes');
      for (const [selector, code] of [
        ['[', 'TABLE_SELECTOR_INVALID'],
        ['table', 'TABLE_AMBIGUOUS'],
        ['#absent', 'TABLE_NOT_FOUND'],
        ['#grid', 'TABLE_UNSUPPORTED'],
        ['#native-grid', 'TABLE_UNSUPPORTED'],
        ['#layout', 'TABLE_UNSUPPORTED'],
        ['#hidden', 'TABLE_HIDDEN'],
        ['#visibility-hidden', 'TABLE_HIDDEN'],
        ['#opacity', 'TABLE_HIDDEN'],
        ['#closed', 'TABLE_HIDDEN'],
        ['#indexed', 'TABLE_UNSUPPORTED'],
        ['#indexed-cell', 'TABLE_UNSUPPORTED'],
        ['#overlap', 'TABLE_LAYOUT_INVALID'],
        ['#wide', 'TABLE_TOO_WIDE'],
        ['#too-many', 'TABLE_TOO_LARGE'],
        ['#slots', 'TABLE_TOO_LARGE'],
      ])
        assert.equal(
          assertFailure(runCli(session, ['table', selector]), selector).error.code,
          code,
        );
      for (const selector of ['#huge-first', '#huge-header', '#row-budget'])
        assert.equal(
          assertFailure(
            runCli(session, ['table', selector, '--bytes', '1024']),
            'first row byte limit',
          ).error.code,
          'TABLE_OUTPUT_TOO_LARGE',
        );
      assert.deepEqual(jsValue(ok(['eval', 'return {x:scrollX,y:scrollY}'])), startScroll);
      // The same selector exists in both documents; --frame must read only the selected child.
      ok([
        'eval',
        'const frame=document.createElement("iframe");frame.id="child";frame.src="/tables";document.body.append(frame);return true',
      ]);
      ok([
        'wait',
        JSON.stringify({
          kind: 'javascript',
          predicate: 'document.querySelector("#child").contentWindow.tableReady===true',
        }),
        '--timeout',
        '10000',
        '--no-scan',
      ]);
      const frames = ok(['call', 'chrome_list_frames', '{}']).result;
      const child = frames.frames.find((f) => f.frameId !== 0);
      assert(child);
      const childTable = table('#headerless', '--frame', String(child.frameId));
      assert.equal(childTable.source.frameId, child.frameId);
      assert.notEqual(childTable.source.documentId, merged.source.documentId);
      assert.equal(childTable.rows.length, 2);
      return {
        ok: true,
        nativeTables: true,
        mergedCells: true,
        privacy: true,
        byteBudget: true,
        scopeErrors: 16,
        childFrame: true,
        readOnly: true,
      };
    },
    async () => {
      const errors = cleanupTargets(runCli, [session], [], tabs);
      if (fixture) await fixture.close();
      if (errors.length) throw Error(errors.join('\n'));
    },
  );
}
if (require.main === module)
  runTable().then(
    (result) => console.log(JSON.stringify(result)),
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
module.exports = { runTable };
