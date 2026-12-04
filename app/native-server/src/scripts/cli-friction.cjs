'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

function checkScreenshot(view, evaluate, expected) {
  const file = fs.realpathSync(view.imagePath);
  const dir = path.dirname(file);
  assert.equal(path.dirname(dir), fs.realpathSync(os.tmpdir()));
  assert.match(path.basename(dir), /^aieasybrowser-view-[A-Za-z0-9]{6}$/);
  assert.equal(path.basename(file), 'page.jpg');
  try {
    const data = fs.readFileSync(file).toString('base64');
    assert(data.length < 24_000, 'fixture screenshot should fit in one CLI argument');
    const colors = evaluate(`const image = new Image();
      image.src = 'data:image/jpeg;base64,${data}';
      await image.decode();
      const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
      ctx.drawImage(image, 0, 0);
      return [0.15,0.9].map(y => [...ctx.getImageData(Math.floor(image.width / 2), Math.floor(y * image.height), 1, 1).data].slice(0,3));`);
    assert(
      colors.every((rgb, row) =>
        rgb.every((channel, i) => Math.abs(channel - expected[row][i]) <= 12),
      ),
      `Unexpected screenshot pixels: ${JSON.stringify(colors)} (expected ${JSON.stringify(expected)})`,
    );
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
}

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

      tabs.push(ok(['open', new URL('/screenshot', url).href, '--background']).result.tabId);
      ok([
        'wait',
        JSON.stringify({
          kind: 'javascript',
          predicate: 'document.querySelector("#figure")?.naturalWidth > 0',
        }),
        '--timeout',
        '5000',
        '--no-scan',
      ]);
      const colors = [
        [184, 40, 32],
        [33, 73, 199],
      ];
      for (const fullyVisible of [true, false]) {
        const start =
          evaluate(`const rect = document.querySelector('#figure').getBoundingClientRect();
          const top = rect.top + scrollY - innerHeight + ${fullyVisible ? 'rect.height + 60' : 'rect.height - 70'};
          scrollTo({top, behavior:'instant'});
          return scrollY;`);
        const view = ok(['view', '--selector', '#figure']).result;
        checkScreenshot(view, evaluate, colors);
        assert.equal(view.geometry.scrollAdjusted, fullyVisible ? undefined : true);
        assert.equal(evaluate('return scrollY'), start, 'view preserves the original scroll');
      }
      const tall = ok(['view', '--selector', '#tall']).result;
      checkScreenshot(tall, evaluate, [
        [140, 35, 87],
        [0, 133, 50],
      ]);
      assert.equal(tall.geometry.scrollAdjusted, undefined);
      return {
        ok: true,
        selectModel: true,
        currentOption: true,
        richTextReplacements: 3,
        redaction: true,
        errorCodes: true,
        navigationWaits: 2,
        screenshotPixelChecks: 3,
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
