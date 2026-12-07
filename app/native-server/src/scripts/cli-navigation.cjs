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

async function runNavigation() {
  const session = 'navigation_' + randomUUID().slice(0, 8);
  const tabs = [];
  let fixture;
  const ok = (args) => assertOk(runCli(session, args), args[0]);
  const evaluate = (code) => jsValue(ok(['eval', code]));
  const condition = JSON.stringify({ kind: 'element', selector: '#ready' });
  return runWithCleanup(
    async () => {
      fixture = await createFixtureServer(session);
      const url = fixture.origin + '/navigation';
      const first = ok([
        'open',
        url,
        '--background',
        '--expect',
        condition,
        '--selector',
        'main',
      ]).result;
      tabs.push(first.tabId);
      assert.equal(first.navigationStatus, 'committed');
      assert.equal(first.message, 'Expected page condition satisfied');
      assert.equal(first.url, first.page.url);
      assert.equal(first.title, first.page.title);
      assert.equal(first.pendingUrl, undefined);
      assert.equal(first.tabStatus, undefined);
      assert(first.commit.documentId);
      assert.equal(first.page.scope.selector, 'main');
      ok(['click', findRef(first.page.elements, 'ready'), '--no-scan']);
      assert.equal(evaluate('return clicks'), 1);
      const generation = evaluate('return navigationGeneration');
      const reused = ok(['open', url, '--background', '--expect', condition, '--no-scan']).result;
      assert.equal(reused.tabId, first.tabId);
      assert.equal(reused.navigationStatus, 'not_requested');
      assert.equal(reused.page, undefined);
      assert.equal(reused.url, undefined);
      assert.equal(reused.title, undefined);
      assert.equal(reused.message, 'Expected page condition satisfied');
      assert.equal(evaluate('return navigationGeneration'), generation);
      const reloaded = ok(['open', url, '--current', '--background', '--expect', condition]).result;
      assert.equal(reloaded.navigationStatus, 'committed');
      assert.notEqual(reloaded.commit.documentId, first.commit.documentId);
      assert.equal(reloaded.page.url, url);
      assert.equal(reloaded.url, url);
      assert.equal(evaluate('return navigationGeneration'), generation + 1);
      const hash = ok([
        'open',
        url + '#section',
        '--current',
        '--background',
        '--expect',
        condition,
        '--no-scan',
      ]).result;
      assert.equal(hash.navigationStatus, 'committed');
      assert.equal(evaluate('return location.hash'), '#section');
      const redirect = ok([
        'open',
        url + '?redirect=1',
        '--current',
        '--background',
        '--expect',
        JSON.stringify({ kind: 'page', url: '?destination=1', selector: '#ready' }),
        '--no-scan',
      ]).result;
      assert.equal(redirect.navigationStatus, 'committed');
      assert(redirect.commit.url.endsWith('?destination=1'));
      const failure = assertFailure(
        runCli(session, [
          'open',
          url,
          '--current',
          '--background',
          '--expect',
          JSON.stringify({ kind: 'element', selector: '#missing' }),
          '--timeout',
          '1800',
        ]),
        'missing readiness marker',
      );
      assert.equal(failure.phase, 'expect');
      assert.equal(failure.actionStatus, 'completed');
      assert.equal(failure.completed, 1);
      assert.equal(failure.error.details.navigation.tabId, first.tabId);
      assert.equal(ok(['session']).result.tabId, first.tabId);
      assert.equal(evaluate('return navigationGeneration'), generation + 3);
      return {
        ok: true,
        commitBeforeReadiness: true,
        newTab: true,
        reuse: true,
        sameUrlReload: true,
        fragment: true,
        redirect: true,
        scopedRefs: true,
        failedCheckNotReplayed: true,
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
  runNavigation().then(
    (result) => console.log(JSON.stringify(result)),
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
module.exports = { runNavigation };
