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
      assert.equal(failure.error.code, 'TIMEOUT');
      assert.equal(failure.error.details.reason, 'timeout');
      assert.equal(failure.error.details.pageVisibility.hidden, true);
      assert.equal(failure.error.details.elementState.exists, false);
      assert(failure.error.details.tookMs > 0 && failure.error.details.tookMs < 1800);
      assert.equal(failure.actionStatus, 'completed');
      assert.equal(failure.completed, 1);
      assert.equal(failure.error.details?.navigation?.tabId, first.tabId, JSON.stringify(failure));
      assert.equal(failure.error.details.recovery.doNotReplay, true);
      assert.equal(ok(['session']).result.tabId, first.tabId);
      assert.equal(evaluate('return navigationGeneration'), generation + 3);
      const lookup = ok([
        'find',
        'New form',
        '--role',
        'link',
        '--exact',
        '--selector',
        'nav',
        '--limit',
        '1',
        '--text',
        '0',
      ]).result;
      assert.equal(lookup.match.status, 'unique');
      assert.deepEqual(lookup.text, []);
      const openedForm = ok([
        'act',
        JSON.stringify([{ op: 'click', ref: findRef(lookup.elements, 'new-form') }]),
        '--expect-text',
        'Waiting',
        '--limit',
        '45',
        '--text',
        '40',
      ]).result;
      assert.equal(openedForm.actionStatus, 'completed');
      assert.equal(openedForm.completed, 1);
      assert.equal(openedForm.page.match, undefined);
      assert.equal(openedForm.page.scope, undefined);
      assert.equal(openedForm.changes.scopeChanged, true);
      assert(findRef(openedForm.page.elements, 'entry'));
      assert(findRef(openedForm.page.elements, 'add'));
      const waited = ok([
        'wait',
        JSON.stringify({ kind: 'text', text: 'Waiting' }),
        '--limit',
        '1',
        '--text',
        '0',
      ]).result;
      assert.equal(waited.page.elements.length, 1);
      assert.deepEqual(waited.page.text, []);

      const route = fixture.origin + '/?tag=Destination';
      const check = [
        '--background',
        '--expect-text',
        'Regression Destination',
        '--timeout',
        '5000',
      ];
      const arrived = ok(['open', url + '?clientRedirect=1', '--current', ...check]).result;
      assert.equal(arrived.tabId, first.tabId);
      assert.equal(arrived.page.url, route + '#/alpha');
      // Both routes have identical text. The check alone cannot prove which one was opened.
      const beta = ok(['open', route + '#/beta', ...check]).result;
      tabs.push(beta.tabId);
      assert.notEqual(beta.tabId, first.tabId);
      assert.equal(beta.page.url, route + '#/beta');
      const same = ok(['open', route + '#/beta', ...check]).result;
      assert.equal(same.navigationAction, 'reuse');
      assert.equal(same.tabId, beta.tabId);
      return {
        ok: true,
        commitBeforeReadiness: true,
        newTab: true,
        reuse: true,
        sameUrlReload: true,
        fragment: true,
        redirect: true,
        clientRedirect: true,
        hashRouteReuse: true,
        scopedRefs: true,
        failedCheckNotReplayed: true,
        findToForm: true,
        waitBudget: true,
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
