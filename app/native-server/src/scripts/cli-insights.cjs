'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const {
  runCli,
  assertOk,
  assertFailure,
  createFixtureServer,
  cleanupTargets,
  runWithCleanup,
} = require('./cli-regression.cjs');

async function runInsights() {
  const name = 'insights_' + randomUUID().slice(0, 8);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aieasybrowser-insights-acceptance-'));
  const previous = process.env.AIEASYBROWSER_LOG_DIR;
  process.env.AIEASYBROWSER_LOG_DIR = directory;
  const urls = [];
  const tabs = [];
  let fixture;
  const ok = (args) => assertOk(runCli(name, args), args[0]);
  return runWithCleanup(
    async () => {
      fixture = await createFixtureServer(name);
      const url = fixture.origin + '/?tag=' + name;
      urls.push(url);
      const opened = ok(['open', url, '--background']);
      tabs.push(opened.result.tabId);
      assert.match(opened.requestId, /^[a-f0-9-]{36}$/, 'updated bridge correlation ID');
      ok([
        'wait',
        JSON.stringify({
          kind: 'javascript',
          predicate: 'document.querySelector("#add") !== null',
        }),
        '--no-scan',
      ]);
      for (let count = 0; count < 3; count++) ok(['scan', '--limit', '1', '--text', '0']);
      const failed = assertFailure(runCli(name, ['click', 'expired-fixture-ref']), 'expired ref');
      assert.equal(failed.error.code, 'STALE_REF');
      assert.equal(failed.actionStatus, 'not_started');
      const before = ok(['insights', '--source', 'test', '--this-session', '--json']).result;
      assert.equal(before.calls, 6, 'one completion per browser CLI invocation');
      assert(before.findings.some((item) => item.kind === 'repeated_observation'));
      assert(before.findings.some((item) => item.kind === 'scan_truncated'));
      assert(before.findings.some((item) => item.code === 'STALE_REF'));
      const saved = ok([
        'feedback',
        JSON.stringify({
          goal: 'Exercise usage evidence in a real browser',
          problem: 'Intentional repeated scans followed by an expired reference',
          workaround: 'Acceptance fixture; no browser mutation was retried',
          outcome: 'completed',
          category: 'discovery',
          requestId: failed.requestId,
        }),
      ]).result;
      assert.equal(saved.evidenceCount, 6);
      const evidence = ok(['insights', '--request', failed.requestId]).result;
      assert.equal(evidence.command.code, 'STALE_REF');
      assert.equal(
        ok(['insights', '--this-session', '--json']).result.calls,
        0,
        'test excluded by default',
      );
      const snapshot = ok(['insights', '--feedback', saved.id]).result;
      assert.equal(snapshot.evidence.length, 6);
      assert(snapshot.evidence.every((record) => record.source === 'test'));
      fs.renameSync(
        path.join(directory, 'native-server.log'),
        path.join(directory, 'retired-evidence'),
      );
      assert.equal(
        ok(['insights', '--source', 'test', '--this-session', '--json']).result.calls,
        0,
      );
      assert.equal(
        ok(['insights', '--feedback', saved.id]).result.evidence.length,
        6,
        'feedback survives rotation',
      );
      const invalid = assertFailure(
        runCli(name, ['scan', '--limit', 'invalid']),
        'invalid argument',
      );
      assert.equal(invalid.error.code, 'INVALID_ARGUMENT');
      assert.equal(
        ok(['insights', '--source', 'test', '--this-session', '--json']).result.failedCalls,
        1,
      );
      const oversized = ok([
        'call',
        'chrome_cdp_command',
        JSON.stringify({
          method: 'Runtime.evaluate',
          params: { expression: '"fixture output ".repeat(100)', returnByValue: true },
          maxOutputBytes: 256,
        }),
      ]);
      assert.equal(oversized.result.truncated, true);
      const reported = ok(['insights', '--request', oversized.requestId]).result.command;
      assert.equal(reported.outputTruncated, true);
      assert.equal(reported.truncated, false);
      const pageValue = ok(['eval', 'return {truncated:true}']);
      assert.equal(
        ok(['insights', '--request', pageValue.requestId]).result.command.outputTruncated,
        undefined,
      );
      const findings = ok(['insights', '--source', 'test', '--this-session', '--json']).result
        .findings;
      assert.deepEqual(
        findings.filter((item) => item.kind === 'output_truncated').map((item) => item.evidence),
        [[oversized.requestId]],
      );

      const setPage = (html) =>
        ok(['eval', 'document.body.innerHTML = ' + JSON.stringify(html) + '; return true']);
      const button = '<button>Save</button>';
      const headings = Array.from({ length: 13 }, (_, i) => '<h2>Section ' + i + '</h2>').join('');
      setPage(button + headings);
      const lookup = ok(['find', 'Save', '--exact']);
      const page = lookup.result;
      assert.equal(page.match.status, 'unique');
      assert.equal(page.truncated, true);
      assert.deepEqual(page.truncationReasons, ['text'], JSON.stringify(page.scanHints));
      const hint = page.scanHints[0];
      assert.equal(hint.nextScan.limit, 8);
      assert.equal(hint.nextScan.text, 13);
      assert.match(hint.guidance, /--text/);
      assert.doesNotMatch(hint.guidance, /limit/i);
      const complete = ok(['find', 'Save', '--exact', '--text', '13']).result;
      assert.equal(complete.truncated, false);
      assert.equal(complete.scanHints, undefined);

      setPage(button.repeat(2));
      const controls = ok(['find', 'Save', '--limit', '1']);
      assert.equal(controls.result.match.status, 'multiple');
      assert.deepEqual(controls.result.truncationReasons, ['controls']);
      assert.equal(controls.result.scanHints[0].nextScan.limit, 2);
      // Traversal can stop before a second match even when the control budget is not full.
      ok([
        'eval',
        'document.body.innerHTML = "<main><button>Save</button></main>" + "<i></i>".repeat(12000) + "<button>Save</button>"; return true',
      ]);
      const incomplete = ok(['find', 'Save']);
      assert.equal(incomplete.result.match.status, 'incomplete');
      assert.deepEqual(incomplete.result.truncationReasons, ['controls', 'text']);
      assert.equal(incomplete.result.scanHints[0].nextScan.limit, 8);
      assert.doesNotMatch(incomplete.result.scanHints[0].guidance, /--limit/);
      assert.equal(ok(['find', 'Save', '--selector', 'main']).result.match.status, 'unique');

      setPage('<table><tr><td>1</td></tr></table>'.repeat(6));
      const tables = ok(['scan']);
      assert.equal(tables.result.tablesTruncated, true);
      assert.deepEqual(tables.result.truncationReasons, ['tables']);
      const report = ok(['insights', '--source', 'test', '--this-session', '--json']).result;
      const cuts = report.findings.filter((item) => item.kind === 'scan_truncated');
      assert.equal(cuts.length, 4);
      for (const sample of [lookup, controls, incomplete, tables]) {
        const cut = cuts.find((item) => item.evidence.includes(sample.requestId));
        assert.equal(cut.calls, 1);
        assert.deepEqual(cut.truncationReasons, sample.result.truncationReasons);
      }
      return {
        ok: true,
        browserCalls: 6,
        savedEvidence: 6,
        testIsolation: true,
        survivesRotation: true,
        rejectedArgumentsRecorded: true,
        outputTruncationTracked: true,
        scanTruncationReasons: true,
      };
    },
    async () => {
      const errors = cleanupTargets(runCli, [name], urls, tabs);
      if (fixture) {
        try {
          await fixture.close();
        } catch (error) {
          errors.push(String(error));
        }
      }
      if (previous === undefined) delete process.env.AIEASYBROWSER_LOG_DIR;
      else process.env.AIEASYBROWSER_LOG_DIR = previous;
      assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(os.tmpdir()));
      assert(path.basename(directory).startsWith('aieasybrowser-insights-acceptance-'));
      fs.rmSync(directory, { recursive: true });
      if (errors.length) throw new Error(errors.join('\n'));
    },
  );
}

if (require.main === module) {
  runInsights().then(
    (result) => process.stdout.write(JSON.stringify({ ...result, cleaned: true }) + '\n'),
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
module.exports = { runInsights };
