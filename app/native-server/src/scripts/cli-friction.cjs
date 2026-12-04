'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  runCli,
  assertOk,
  assertFailure,
  findRef,
  jsValue,
  createFixtureServer,
  cleanupTargets,
  runWithCleanup,
} = require('./cli-regression.cjs');

async function runFriction() {
  const name = 'friction_' + randomUUID().slice(0, 8);
  const tabs = [];
  let fixture;
  const ok = (args) => assertOk(runCli(name, args), args[0]);
  const evaluate = (code) => jsValue(ok(['eval', code]));
  return runWithCleanup(
    async () => {
      fixture = await createFixtureServer(name);
      const url = fixture.origin + '/input';
      tabs.push(ok(['open', url, '--background']).result.tabId);
      ok([
        'wait',
        JSON.stringify({ kind: 'page', url: '/input', selector: '#version' }),
        '--timeout',
        '5000',
        '--no-scan',
      ]);
      const scan = ok(['scan', '--frame', '0']).result;
      const selected = ok([
        'fill',
        findRef(scan.elements, 'version'),
        'next',
        '--expect',
        JSON.stringify({
          kind: 'javascript',
          predicate:
            'window.versionModel === "next" && !document.querySelector("#build").disabled && document.querySelector("#selection-status").textContent === "next"',
        }),
        '--timeout',
        '5000',
      ]);
      assert.equal(selected.result.completed, 1);
      const read = ok(['call', 'chrome_read_page', JSON.stringify({ filter: 'interactive' })]);
      const tree = JSON.stringify(read.result);
      assert(tree.includes('Next version'), 'read-page includes the current select option');
      const before = evaluate('return window.versionModel');
      const fresh = ok(['scan', '--frame', '0']).result;
      assertFailure(
        runCli(name, ['fill', findRef(fresh.elements, 'version'), 'missing']),
        'unknown option',
      );
      assert.equal(evaluate('return window.versionModel'), before);
      const paragraphs = [
        'First paragraph',
        'Second paragraph',
        'Third paragraph',
        'Fourth paragraph',
      ];
      const withBlanks = paragraphs.flatMap((text, index) => (index === 0 ? [text] : ['', text]));
      for (const lines of [paragraphs, withBlanks, paragraphs]) {
        const editorScan = ok(['scan', '--frame', '0']).result;
        ok(['fill', findRef(editorScan.elements, 'draft-body'), lines.join('\n'), '--no-scan']);
        assert.deepEqual(evaluate('return window.savedLines'), lines, 'editor input model');
        assert.deepEqual(
          evaluate(
            'return Array.from(document.querySelector("#draft-body").childNodes, node => node.textContent)',
          ),
          lines,
          'editor DOM paragraph boundaries after replacement',
        );
      }
      const hash = '0123456789abcdef0123456789abcdef01234567';
      const redacted = evaluate(
        'return {auth:true,commitHash:' + JSON.stringify(hash) + ',token:"fixture-secret"}',
      );
      assert.deepEqual(redacted, { auth: true, commitHash: hash, token: '<redacted>' });
      const runtime = assertFailure(
        runCli(name, ['eval', 'throw new Error("TARGET_CLOSED: page exception")']),
        'runtime exception',
      );
      assert.equal(runtime.error.code, 'JAVASCRIPT_RUNTIME_ERROR');
      assert.equal(runtime.actionStatus, 'unknown');
      const noSession = assertFailure(
        runCli(name, ['call', 'chrome_cdp_scripts', '{"action":"list"}']),
        'missing CDP session',
      );
      assert.equal(noSession.error.code, 'CDP_SESSION_NOT_STARTED');
      ok(['use', String(tabs[0]), '--focus']);
      const hidden = evaluate('return document.hidden');
      const timeout = assertFailure(
        runCli(name, [
          'wait',
          '{"kind":"javascript","predicate":"false"}',
          '--timeout',
          '1200',
          '--no-scan',
        ]),
        'unmet condition',
      );
      assert.equal(timeout.error.code, hidden ? 'PAGE_HIDDEN' : 'TIMEOUT');
      // Start the observation in the old document, then replace it while its listener is pending.
      evaluate('setTimeout(() => { location.href = "/input?arrived=1"; }, 500); return true');
      ok([
        'wait',
        JSON.stringify({
          kind: 'javascript',
          predicate: 'location.search === "?arrived=1" && !!window.inputEvents',
        }),
        '--timeout',
        '5000',
        '--no-scan',
      ]);
      evaluate(
        'document.querySelector("#selection-status").textContent = "departing"; setTimeout(() => { location.href = "/input?arrived=2"; }, 500); return true',
      );
      ok(['wait', '{"kind":"text","text":"Not selected"}', '--timeout', '5000', '--no-scan']);
      assert.equal(evaluate('return location.search'), '?arrived=2');
      return {
        ok: true,
        selectModel: true,
        currentOption: true,
        richTextReplacements: 3,
        redaction: true,
        errorCodes: true,
        navigationWaits: 2,
      };
    },
    async () => {
      const errors = cleanupTargets(runCli, [name], [], tabs);
      if (fixture) await fixture.close();
      if (errors.length) throw new Error(errors.join('\n'));
    },
  );
}

if (require.main === module) {
  runFriction().then(
    (result) => console.log(JSON.stringify(result)),
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
module.exports = { runFriction };
