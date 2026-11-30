'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  runCli,
  assertOk,
  findRef,
  jsValue,
  createFixtureServer,
  cleanupTargets,
  runWithCleanup,
} = require('./cli-regression.cjs');

async function runInput() {
  const name = 'input_' + randomUUID().slice(0, 8);
  const probe = name + '_probe';
  const tabs = [];
  const rows = [];
  let fixture;
  let held = false;
  let emulated = false;
  const images = [];
  let combined;
  const ok = (session, args) => assertOk(runCli(session, args), args[0]).result;
  const call = (tool, args) => ok(name, ['call', tool, JSON.stringify(args)]);
  const evaluate = (code) => jsValue({ result: ok(name, ['eval', code]) });
  const control = (code) => jsValue({ result: ok(probe, ['eval', code]) });
  return runWithCleanup(
    async () => {
      fixture = await createFixtureServer(name);
      const extension = ok(name, ['health']).extension.id;
      const probeTab = ok(probe, [
        'open',
        'chrome-extension://' + extension + '/offscreen.html',
        '--background',
      ]).tabId;
      tabs.push(probeTab);
      // A separate fixture window can be minimized without disturbing user tabs.
      const created = control(
        'return await chrome.windows.create({url:' +
          JSON.stringify(fixture.origin + '/input') +
          ',focused:true,width:1000,height:800})',
      );
      const tabId = created.tabs[0].id;
      tabs.push(tabId);
      ok(name, ['use', String(tabId), '--focus']);
      ok(name, [
        'wait',
        JSON.stringify({
          kind: 'javascript',
          predicate: 'document.readyState === "complete" && !!window.inputEvents',
        }),
        '--no-scan',
      ]);
      const fields = ok(name, ['scan', '--frame', '0']).elements;
      const body = 'First line\n\n<em>Second line</em>';
      const edited = ok(name, [
        'act',
        JSON.stringify([
          { op: 'fill', ref: findRef(fields, 'draft-title'), value: 'Sample' },
          { op: 'fill', ref: findRef(fields, 'draft-body'), value: body },
        ]),
        '--expect',
        JSON.stringify({
          kind: 'javascript',
          predicate: `window.savedLines?.join('\\n') === ${JSON.stringify(body)} && !document.querySelector('#draft-body em') && document.querySelector('#draft-title').value === 'Sample'`,
        }),
        '--timeout',
        '5000',
      ]);
      assert.equal(edited.completed, 2);
      const locked = runCli(name, [
        'fill',
        findRef(edited.page.elements, 'locked-body'),
        'replace',
      ]).response;
      assert.equal(locked.error?.code, 'NOT_INTERACTABLE');
      assert.equal(
        evaluate('return document.querySelector("#locked-body").textContent'),
        'Read only',
      );
      const states = process.argv.includes('--verify-only')
        ? ['minimized', 'focus-emulated-diagnostic']
        : ['foreground', 'minimized', 'focus-emulated-diagnostic'];
      for (const visibility of states) {
        if (visibility === 'minimized')
          control('return await chrome.windows.update(' + created.id + ',{state:"minimized"})');
        if (visibility === 'minimized') {
          const before = evaluate('return inputEvents.length');
          const rejected = runCli(name, [
            'call',
            'chrome_computer',
            JSON.stringify({
              action: 'left_click',
              coordinates: { x: 60, y: 40 },
            }),
          ]).response;
          assert.equal(rejected.ok, false);
          assert.equal(rejected.error.code, 'PAGE_HIDDEN');
          assert.equal(rejected.actionStatus, 'not_started');
          assert.equal(evaluate('return inputEvents.length'), before);
          if (process.argv.includes('--verify-only')) continue;
        }
        if (visibility === 'focus-emulated-diagnostic') {
          ok(name, ['use', String(tabId), '--focus']);
        }
        for (const mode of ['temporary', 'held']) {
          if (visibility === 'focus-emulated-diagnostic' && mode === 'temporary') continue;
          if (mode === 'held') {
            call('chrome_cdp_session', { action: 'start' });
            held = true;
          }
          if (visibility === 'focus-emulated-diagnostic') {
            call('chrome_cdp_command', {
              method: 'Emulation.setFocusEmulationEnabled',
              params: { enabled: true },
            });
            emulated = true;
          }
          for (const [target, x, y] of [
            ['button', 60, 40],
            ['canvas', 60, 140],
            ['nested-canvas', 480, 340],
          ]) {
            const before = Date.now();
            const result = call('chrome_cdp_batch', {
              commands: [
                {
                  method: 'Input.dispatchMouseEvent',
                  params: { type: 'mouseMoved', x, y, button: 'none', buttons: 0 },
                },
                {
                  method: 'Input.dispatchMouseEvent',
                  params: { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 },
                },
                {
                  method: 'Input.dispatchMouseEvent',
                  params: {
                    type: 'mouseReleased',
                    x,
                    y,
                    button: 'left',
                    buttons: 0,
                    clickCount: 1,
                  },
                },
              ],
            });
            assert.equal(result.success, true);
            for (const command of result.results) {
              assert(Number.isFinite(command.sentAt));
              assert(command.receivedAt >= command.sentAt);
            }
            const row = {
              visibility,
              mode,
              target,
              elapsedMs: Date.now() - before,
              commands: result.results.map((r) => ({
                elapsedMs: r.elapsedMs,
                sentAt: r.sentAt,
                receivedAt: r.receivedAt,
              })),
              page: evaluate(
                // Later mouse moves (including iframe messages) must not evict this batch's click.
                `return {hidden:document.hidden,hasFocus:document.hasFocus(),events:inputEvents.filter(e=>e.at>=${before} && e.type!=="mousemove").slice(-12)}`,
              ),
            };
            rows.push(row);
            if (visibility === 'focus-emulated-diagnostic') {
              assert.equal(row.page.hidden, false);
              assert(
                row.page.events.some(
                  (event) =>
                    event.type === 'click' &&
                    event.trusted &&
                    event.depth === (target === 'nested-canvas' ? 2 : 0) &&
                    event.target === (target === 'button' ? 'button' : 'canvas'),
                ),
                JSON.stringify(row),
              );
            }
            process.stderr.write(JSON.stringify(row) + '\n');
          }
          if (held) {
            if (visibility === 'focus-emulated-diagnostic') {
              evaluate('inputEvents.length = 0; return true');
              combined = ok(name, [
                'call',
                'chrome_computer',
                JSON.stringify({
                  action: 'left_click',
                  coordinates: { x: 60, y: 140 },
                }),
                '--expect',
                JSON.stringify({
                  kind: 'javascript',
                  predicate:
                    'inputEvents.filter(e => e.type === "click" && e.target === "canvas").length === 1',
                }),
                '--view',
              ]);
              images.push(combined.view.imagePath);
              assert.equal(combined.completed, 1);
              assert.equal(combined.actionStatus, 'completed');
              const actual = evaluate(
                'return {dpr:devicePixelRatio,width:innerWidth,height:innerHeight}',
              );
              assert.equal(combined.view.geometry.devicePixelRatio, actual.dpr);
              assert.deepEqual(combined.view.geometry.cssViewport, {
                width: actual.width,
                height: actual.height,
              });
              const mapping = combined.view.geometry.imageToViewport;
              assert(
                Math.abs(mapping.scaleX * combined.view.outputDimensions.width - actual.width) < 1,
                JSON.stringify({ actual, view: combined.view }),
              );
              // Inspect both a crop after scroll and the full document's negative viewport origin.
              evaluate('scrollTo(0, 50); return scrollY');
              const scrolledY = evaluate('return scrollY');
              const crop = ok(name, ['view', '--selector', '#canvas']);
              images.push(crop.imagePath);
              assert.equal(crop.geometry.imageToViewport.offsetX, 20);
              assert(Math.abs(crop.geometry.imageToViewport.offsetY - (100 - scrolledY)) < 0.01);
              const full = ok(name, ['view', '--full']);
              images.push(full.imagePath);
              assert.equal(full.geometry.imageToViewport.offsetY, -scrolledY);
              evaluate('scrollTo(0, 0); inputEvents.length = 0; return true');
              ok(name, [
                'call',
                'chrome_computer',
                JSON.stringify({
                  action: 'scroll',
                  coordinates: { x: 60, y: 140 },
                  scrollAmount: 2,
                }),
                '--expect',
                JSON.stringify({ kind: 'javascript', predicate: 'scrollY > 0' }),
              ]);
              call('chrome_cdp_command', {
                method: 'Emulation.setFocusEmulationEnabled',
                params: { enabled: false },
              });
              emulated = false;
            }
            call('chrome_cdp_session', { action: 'stop' });
            held = false;
          }
        }
      }
      const restored = ok(name, ['use', String(tabId), '--focus']);
      assert.equal(
        restored.focusVerification.renderingReady,
        restored.focusVerification.pageVisibility.hidden === false &&
          restored.focusVerification.pageVisibility.hasFocus === true,
      );
      if (restored.focusVerification.renderingReady) {
        evaluate('scrollTo(0, 0); inputEvents.length = 0; return true');
        ok(name, [
          'call',
          'chrome_computer',
          JSON.stringify({ action: 'left_click', coordinates: { x: 60, y: 140 } }),
          '--expect',
          JSON.stringify({
            kind: 'javascript',
            predicate:
              'inputEvents.filter(e => e.type === "click" && e.target === "canvas" && e.trusted).length === 1',
          }),
        ]);
      }
      return {
        ok: true,
        actualForegroundClickVerified: restored.focusVerification.renderingReady,
        rows,
        restored: restored.focusVerification,
        ...(process.argv.includes('--keep-images') ? { imagePaths: images } : {}),
        combined: {
          completed: combined.completed,
          geometry: combined.view.geometry,
          screenshots: images.length,
        },
      };
    },
    async () => {
      if (emulated)
        call('chrome_cdp_command', {
          method: 'Emulation.setFocusEmulationEnabled',
          params: { enabled: false },
        });
      if (held) call('chrome_cdp_session', { action: 'stop' });
      const errors = cleanupTargets(runCli, [name, probe], [], tabs);
      for (const image of images) {
        if (process.argv.includes('--keep-images')) {
          process.stderr.write(JSON.stringify({ imagePath: image }) + '\n');
          continue;
        }
        const directory = path.dirname(path.resolve(image));
        assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
        assert(path.basename(directory).startsWith('aieasybrowser-view-'));
        fs.rmSync(directory, { recursive: true, force: true });
      }
      if (fixture) await fixture.close();
      if (errors.length) throw new Error(errors.join('\n'));
    },
  );
}

if (require.main === module) {
  runInput()
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
module.exports = { runInput };
