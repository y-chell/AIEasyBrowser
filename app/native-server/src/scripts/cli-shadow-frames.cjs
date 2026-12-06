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

async function runShadowFrames() {
  const name = 'shadow_' + randomUUID().slice(0, 8);
  const tabs = [];
  let fixture;
  let held = false;
  const ok = (args) => assertOk(runCli(name, args), args[0]);
  const call = (tool, args) => ok(['call', tool, JSON.stringify(args)]).result;
  const js = (code, frameId = 0) => jsValue(ok(['eval', '--frame', String(frameId), code]));
  const scan = (frameId = 0) => ok(['scan', '--frame', String(frameId), '--limit', '80']).result;
  const ref = (frameId, label) => {
    const page = scan(frameId);
    const matches = page.elements.filter((el) => el.label === label || el.text === label);
    assert.equal(matches.length, 1, JSON.stringify(page));
    return matches[0].ref;
  };
  const trustedClick = (frameId, label) => {
    ok(['use', String(tabs[0]), '--focus']);
    return ok(['click', ref(frameId, label), '--trusted', '--no-scan']);
  };
  return runWithCleanup(
    async () => {
      fixture = await createFixtureServer(name);
      const opened = ok([
        'open',
        fixture.origin + '/shadow-frames',
        '--expect',
        JSON.stringify({ kind: 'element', selector: '#action' }),
      ]).result;
      tabs.push(opened.tabId);
      assert.equal(js('return document.querySelector("#host").shadowRoot'), null);
      ok(['fill', ref(0, 'Closed editor 0'), 'filled closed', '--no-scan']);
      ok(['select', ref(0, 'Closed choice'), 'Second', '--no-scan']);
      assert(
        js(
          'return events.some(e=>e.type==="input" && e.id==="editor" && e.value==="filled closed")',
        ),
      );
      assert(
        js('return events.some(e=>e.type==="change" && e.id==="choice" && e.value==="Second")'),
      );
      trustedClick(0, 'Closed action 0');
      assert(js('return events.some(e=>e.type==="click" && e.id==="action" && e.trusted)'));
      const frames = call('chrome_list_frames', { includeDetails: false }).frames;
      const deep = frames.find((f) => f.url.endsWith('?depth=3'));
      assert(deep, JSON.stringify(frames));
      ok(['fill', ref(deep.frameId, 'Closed editor 3'), 'deep fill', '--no-scan']);
      trustedClick(deep.frameId, 'Closed action 3');
      trustedClick(deep.frameId, 'Closed editor 3');
      scan(deep.frameId);
      ok(['press', 'X', '--frame', String(deep.frameId), '--trusted', '--no-scan']);
      call('chrome_cdp_session', { action: 'start' });
      held = true;
      const status = call('chrome_cdp_session', { action: 'status' });
      assert.equal(status.targets.filter((target) => target.type === 'iframe').length, 3);
      assert.equal(status.childStartErrors, undefined);
      assert.equal(
        js('return Number(new URLSearchParams(location.search).get("depth"))', deep.frameId),
        3,
      );
      assert.equal(
        js(
          'return events.filter(e=>e.type==="click" && e.id==="action" && e.trusted).length',
          deep.frameId,
        ),
        1,
      );
      assert(
        js(
          'return events.some(e=>e.type==="keydown" && e.id==="editor" && e.trusted)',
          deep.frameId,
        ),
      );
      trustedClick(deep.frameId, 'Closed action 3');
      trustedClick(deep.frameId, 'Closed editor 3');
      scan(deep.frameId);
      ok(['press', 'Z', '--frame', String(deep.frameId), '--trusted', '--no-scan']);
      assert(
        js(
          'return events.some(e=>e.type==="keydown" && e.id==="editor" && e.trusted)',
          deep.frameId,
        ),
      );
      js('setCover(true); return true');
      const blocked = assertFailure(
        runCli(name, ['click', ref(deep.frameId, 'Closed action 3'), '--trusted', '--no-scan']),
        'covered ancestor',
      );
      assert.equal(blocked.error.code, 'NOT_INTERACTABLE');
      assert.equal(blocked.actionStatus, 'not_started');
      assert.equal(
        js(
          'return events.filter(e=>e.type==="click" && e.id==="action" && e.trusted).length',
          deep.frameId,
        ),
        2,
      );
      js('setCover(false); return true');
      return {
        ok: true,
        closedShadow: true,
        closedFill: true,
        closedSelect: true,
        nestedCrossSiteDepth: 3,
        shadowFrameMapping: true,
        trustedClick: true,
        trustedKeys: true,
        trustedWithoutHeldSession: true,
        ancestorOverlayRejected: true,
      };
    },
    async () => {
      if (held) call('chrome_cdp_session', { action: 'stop' });
      const errors = cleanupTargets(runCli, [name], [], tabs);
      if (fixture) await fixture.close();
      if (errors.length) throw Error(errors.join('\n'));
    },
  );
}
if (require.main === module)
  runShadowFrames().then(
    (result) => console.log(JSON.stringify(result)),
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
module.exports = { runShadowFrames };
