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

async function runScanFeedback() {
  const name = 'feedback_' + randomUUID().slice(0, 8);
  const tabs = [];
  let fixture;
  const ok = (args) => assertOk(runCli(name, args), args[0]);
  const js = (code) => jsValue(ok(['eval', code]));
  const call = (args) => ok(['call', 'chrome_cdp_batch', JSON.stringify(args)]).result;
  const scan = (args = []) => ok(['scan', ...args]).result;
  return runWithCleanup(
    async () => {
      fixture = await createFixtureServer(name);
      const opened = ok([
        'open',
        fixture.origin + '/controls',
        '--expect',
        JSON.stringify({ kind: 'element', selector: '#button-0' }),
      ]).result;
      tabs.push(opened.tabId);
      const small = scan(['--limit', '2']);
      assert.equal(small.truncated, true);
      const hint = small.scanHints.find((entry) => entry.frameId === 0);
      assert(hint.elements.matchedAtLeast > hint.elements.returned);
      const larger = scan([
        '--frame',
        String(hint.nextScan.frameId),
        '--limit',
        String(hint.nextScan.limit),
      ]);
      assert(larger.elements.length > small.elements.length);

      js(
        'document.querySelector("#button-0").onclick = () => { counts[0]++; document.querySelector("#button-0").textContent = "Saved"; document.querySelector("#selected").textContent = "Saved successfully"; }; return true',
      );
      const before = scan(['--limit', '100']);
      const ref = before.elements.find((entry) => entry.id === 'button-0').ref;
      const acted = ok([
        'click',
        ref,
        '--expect',
        JSON.stringify({ kind: 'text', text: 'Saved successfully' }),
      ]).result;
      assert.equal(acted.changes.fromSnapshot, before.snapshot);
      assert.equal(acted.changes.toSnapshot, acted.page.snapshot);
      const updated = acted.changes.elements.updated.samples.find(
        (entry) => entry.fields.text?.after === 'Saved',
      );
      assert(updated, JSON.stringify(acted.changes));
      assert(acted.page.elements.some((entry) => entry.ref === updated.ref));
      assert(
        acted.changes.text.appeared.samples.some((entry) => entry.text === 'Saved successfully'),
      );
      assert.equal(js('return counts[0]'), 1);

      const unchanged = scan(['--selector', '#buttons', '--limit', '100']);
      const quiet = ok([
        'click',
        unchanged.elements.find((entry) => entry.id === 'button-1').ref,
      ]).result;
      assert.equal(quiet.changes.elements.updated.count, 0);
      assert.equal(quiet.changes.elements.appeared.count, 0);
      assert.equal(quiet.changes.elements.disappeared.count, 0);
      assert.equal(quiet.changes.text.appeared.count, 0);

      let selection = scan(['--selector', '#native-choice']);
      for (const [value, index] of [
        ['next', 1],
        ['old', 0],
      ]) {
        const selected = ok([
          'select',
          selection.elements[0].ref,
          value,
          '--expect',
          JSON.stringify({
            kind: 'javascript',
            predicate: `document.querySelector('#native-choice').value === '${value}'`,
          }),
        ]).result;
        assert.equal(selected.page.elements[0].selectedIndex, index);
        assert.equal(selected.page.elements[0].selectedOption.value, value);
        assert.equal(selected.page.elements[0].options[index].selected, true);
        assert.equal(
          selected.changes.elements.updated.samples[0].fields.selectedIndex.after,
          index,
        );
        selection = selected.page;
      }

      let controls = scan(['--selector', '#transparent-controls']);
      assert(
        !controls.elements.some((el) =>
          ['transparent-ancestor', 'transparent-mirror'].includes(el.id),
        ),
      );
      for (const id of ['transparent-checkbox', 'transparent-radio']) {
        const control = controls.elements.find((el) => el.id === id);
        assert(control, id + ' was omitted');
        assert.equal(control.checked, false);
        const clicked = ok([
          'click',
          control.ref,
          '--trusted',
          '--expect',
          JSON.stringify({
            kind: 'javascript',
            predicate: `document.getElementById('${id}').checked`,
          }),
        ]).result;
        assert.equal(clicked.page.elements.find((el) => el.id === id).checked, true);
        assert(
          clicked.changes.elements.updated.samples.some((el) => el.fields.checked?.after === true),
        );
        controls = clicked.page;
      }
      const checkbox = controls.elements.find((el) => el.id === 'transparent-checkbox');
      const filled = ok([
        'fill',
        checkbox.ref,
        'false',
        '--json-value',
        '--expect',
        JSON.stringify({
          kind: 'javascript',
          predicate: "!document.getElementById('transparent-checkbox').checked",
        }),
      ]).result;
      assert.equal(
        filled.page.elements.find((el) => el.id === 'transparent-checkbox').checked,
        false,
      );

      const removable = scan(['--selector', '#removable-control']);
      const removed = assertFailure(
        runCli(name, [
          'click',
          removable.elements[0].ref,
          '--trusted',
          '--expect',
          JSON.stringify({ kind: 'element', selector: '#removable-control', state: 'hidden' }),
        ]),
        'removed scan scope',
      );
      assert.equal(removed.phase, 'scan');
      assert.equal(removed.error.code, 'SCAN_SCOPE_NOT_FOUND');
      assert.equal(removed.actionStatus, 'completed');
      assert.equal(removed.completed, 1);
      assert.equal(removed.expectation.passed, true);
      assert.equal(js("return document.querySelector('#removable-control') === null"), true);

      const batch = call({
        maxOutputBytes: 100,
        commands: [
          { method: 'DOM.getDocument', params: { depth: -1 } },
          {
            method: 'DOM.querySelector',
            params: { selector: '#button-0' },
            paramRefs: { nodeId: { command: 0, path: ['root', 'nodeId'] } },
          },
          { method: 'DOM.getBoxModel', paramRefs: { nodeId: { command: 1, path: ['nodeId'] } } },
        ],
      });
      assert.equal(batch.executedCount, 3);
      assert.equal(batch.results[0].truncated, true);
      assert(batch.results.every((entry) => entry.success));
      const failed = assertFailure(
        runCli(name, [
          'call',
          'chrome_cdp_batch',
          JSON.stringify({
            commands: [
              { method: 'DOM.getDocument' },
              {
                method: 'DOM.querySelector',
                paramRefs: { nodeId: { command: 0, path: ['missing'] } },
              },
              { method: 'Runtime.evaluate', params: { expression: 'counts[0]++' } },
            ],
          }),
        ]),
        'missing result path',
      );
      assert.equal(failed.error.details.executedCount, 1);
      assert.equal(failed.error.details.results[1].inputDispatched, false);
      assert.equal(failed.error.details.results[1].code, 'CDP_RESULT_REF_ERROR');
      const rejected = assertFailure(
        runCli(name, [
          'call',
          'chrome_cdp_batch',
          JSON.stringify({
            commands: [
              { method: 'Runtime.evaluate', params: { expression: 'counts[0]++' } },
              { method: 'DOM.querySelector', paramRefs: { nodeId: { command: 1, path: [] } } },
            ],
          }),
        ]),
        'forward reference',
      );
      assert.equal(rejected.actionStatus, 'not_started');
      assert.equal(js('return counts[0]'), 1);
      return {
        ok: true,
        changes: true,
        freshRefs: true,
        scopedNoChange: true,
        scanHints: true,
        rawResultChain: true,
        missingReferenceStops: true,
        invalidReferencePreflight: true,
        liveSelection: true,
        transparentControls: true,
        passedExpectationRetained: true,
      };
    },
    async () => {
      const errors = cleanupTargets(runCli, [name], [], tabs);
      if (fixture) await fixture.close();
      if (errors.length) throw Error(errors.join('\n'));
    },
  );
}

if (require.main === module)
  runScanFeedback().then(
    (result) => console.log(JSON.stringify(result)),
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
module.exports = { runScanFeedback };
