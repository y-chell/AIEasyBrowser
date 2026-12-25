import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NativeMessagingHost } from '../native-messaging-host';
import { BrowserCommandService } from './command-service';
import { BrowserCommandError } from './protocol';
import { TOOL_SCHEMAS } from 'aieasybrowser-shared';
import { setLogDirForTests } from '../util/diag-log';
import { DisplayWakeError, withDisplayAwake } from './display-awake';

jest.mock('./display-awake', () => ({
  ...jest.requireActual<typeof import('./display-awake')>('./display-awake'),
  withDisplayAwake: jest.fn(async (run: () => Promise<unknown>, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return run();
  }),
}));

// ts-jest has no compiled worker.js; run analysis jobs in the test thread.
jest.mock('../analysis/runner', () => ({
  runInWorker: async (job: any) => jest.requireActual<any>('../analysis/compute').computeJob(job),
}));

let logDir: string;

beforeEach(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aieasybrowser-command-log-'));
  setLogDirForTests(logDir);
});

afterEach(() => {
  setLogDirForTests(undefined);
  expect(path.dirname(path.resolve(logDir))).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(logDir)).toMatch(/^aieasybrowser-command-log-/);
  fs.rmSync(logDir, { recursive: true, force: true });
});

function readLogRecords(): Array<Record<string, any>> {
  const target = path.join(logDir, 'native-server.log');
  if (!fs.existsSync(target)) return [];
  return fs
    .readFileSync(target, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const success = (payload: unknown) => ({
  status: 'success',
  data: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
});
const failure = (message: string) => ({
  status: 'success',
  data: { isError: true, content: [{ type: 'text', text: message }] },
});
function scanFixture(tabId = 7, documentId = `doc-${tabId}`, frameId = 0) {
  return {
    success: true,
    tabId,
    title: 'Fixture',
    url: `https://fixture.test/${tabId}`,
    frames: [
      {
        frameId,
        documentId,
        url: `https://fixture.test/${tabId}`,
        readyState: 'complete',
        elements: [
          {
            ref: 'ref_1',
            kind: 'input:text',
            role: 'textbox',
            text: 'Search',
            attrs: { id: 'search', placeholder: 'Find', hasValue: false },
            enabled: true,
            selector: '#search',
            rect: { x: 10, y: 10, width: 100, height: 20 },
          },
        ],
        textBlocks: [{ tag: 'h1', text: 'Page fixture' }],
        truncated: {},
      },
    ],
    errors: [],
  };
}

let service: BrowserCommandService;
let send: jest.Mock<NativeMessagingHost['sendRequestToExtensionAndWait']>;
let defaultReply: (payload: any) => Promise<any>;
const run = (command: Record<string, unknown>, signal = new AbortController().signal) =>
  service.execute({ session: 'task', ...command }, signal);

beforeEach(() => {
  jest
    .mocked(withDisplayAwake)
    .mockReset()
    .mockImplementation(async (run, signal) => {
      signal?.throwIfAborted();
      return run();
    });
  defaultReply = async ({ name, args }) => {
    if (name === 'get_windows_and_tabs')
      return success({
        windows: [
          {
            id: 1,
            tabs: [7, 8].map((id) => ({
              id,
              url: `https://fixture.test/${id}`,
              title: `Tab ${id}`,
              active: id === 7,
            })),
          },
        ],
      });
    if (name === 'chrome_scan_compact') return success(scanFixture(args.tabId));
    if (name === 'chrome_health') return success({ schema: { toolCount: 39 } });
    if (name === 'chrome_navigate')
      return success({
        success: true,
        tabId: args.tabId ?? 20,
        url: args.url,
        ...(args.waitForCommit ? { navigationStatus: 'committed' } : {}),
      });
    if (name === 'chrome_javascript') return success({ ok: true, output: 'evaluated' });
    return success({ success: true, passed: true });
  };
  send = jest.fn(defaultReply);
  service = new BrowserCommandService(
    () => ({ sendRequestToExtensionAndWait: send }) as unknown as NativeMessagingHost,
  );
});

async function selectedScan(session = 'task') {
  expect((await run({ command: 'use', tabId: 7, session })).ok).toBe(true);
  const scanned = await run({ command: 'scan', session });
  expect(scanned.ok).toBe(true);
  return (scanned.result as any).elements[0].ref as string;
}

describe('agent discovery and result projections', () => {
  const find = { name: 'Search', role: 'textbox', exact: true };
  test.each([
    {},
    { name: '  ' },
    { role: 'button', exact: true },
    { context: 'x'.repeat(81) },
    { name: 'x', unknown: true },
  ])('rejects malformed find %j before dispatch', async (filter) => {
    expect(await run({ command: 'scan', find: filter })).toMatchObject({
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
    expect(send).not.toHaveBeenCalled();
  });
  test('open needs explicit readiness for find, then checks and filters in one scan', async () => {
    const open = { command: 'open', url: 'https://fixture.test/', find };
    expect(await run(open)).toMatchObject({
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
    expect(send).not.toHaveBeenCalled();
    send.mockImplementation(async (p) =>
      p.name === 'chrome_scan_compact'
        ? success({ ...scanFixture(20), find: p.args.find })
        : defaultReply(p),
    );
    expect(await run({ ...open, expect: { kind: 'text', text: 'Ready' } })).toMatchObject({
      ok: true,
      result: { page: { match: { status: 'unique', matchedAtLeast: 1, filter: find } } },
    });
    expect(send.mock.calls.map(([p]) => p.name)).toEqual([
      'chrome_navigate',
      'chrome_wait_for',
      'chrome_scan_compact',
    ]);
    const wait = { command: 'wait', condition: { kind: 'text', text: 'Ready' } };
    expect(await run({ ...wait, text: 0 })).toMatchObject({
      ok: true,
      result: { page: { text: [] } },
    });
    expect(send.mock.calls.at(-1)?.[0].args).toMatchObject({ maxElements: 40, maxTextBlocks: 0 });
    expect(send.mock.calls.at(-1)?.[0].args).not.toHaveProperty('find');
    await run(wait);
    expect(send.mock.calls.at(-1)?.[0].args).toMatchObject({ maxElements: 40, maxTextBlocks: 10 });
  });
  test.each([
    [
      { command: 'open', url: 'https://fixture.test', text: 2400 },
      '--text',
      2400,
      'text blocks',
      [0, 80],
    ],
    [
      { command: 'act', actions: [{ op: 'click', ref: 'ref' }], limit: 0 },
      '--limit',
      0,
      'controls',
      [1, 200],
    ],
    [{ command: 'scan', text: { private: 'discard' } }, '--text', null, 'text blocks', [0, 80]],
  ] as const)(
    'rejects invalid budgets before any browser interaction: %j',
    async (command, parameter, received, unit, range) => {
      const response = await run(command);
      expect(response).toMatchObject({
        actionStatus: 'not_started',
        error: {
          code: 'INVALID_ARGUMENT',
          details: { parameter, received, unit, range, hint: expect.stringContaining(parameter) },
        },
      });
      expect(JSON.stringify(response)).not.toContain('discard');
      expect(send).not.toHaveBeenCalled();
    },
  );
  test('a scoped find does not constrain navigation feedback or later waits', async () => {
    await run({ command: 'use', tabId: 7 });
    const selector = '#old-list';
    const condition = { kind: 'text', text: 'Ready' };
    send.mockImplementation(async (p) => {
      if (p.name !== 'chrome_scan_compact') return defaultReply(p);
      if (p.args.find)
        return success({ ...scanFixture(7, 'old'), find, scope: { selector, frameId: 0 } });
      const fixture = scanFixture(7, 'new');
      fixture.frames[0].elements[0].text = 'Subject';
      return success(fixture);
    });
    const lookup = { command: 'scan', find, selector, limit: 1, text: 0 };
    const ref = ((await run(lookup)).result as any).elements[0].ref;
    const action = await run({
      command: 'act',
      actions: [{ op: 'click', ref }],
      expect: condition,
      limit: 45,
      text: 40,
    });
    expect(action).toMatchObject({
      ok: true,
      result: {
        completed: 1,
        page: { elements: [{ text: 'Subject' }] },
        changes: { scopeChanged: true, partial: true, documentsChanged: [0] },
      },
    });
    const scan = send.mock.calls.at(-1)?.[0].args;
    expect(scan).toMatchObject({ maxElements: 45, maxTextBlocks: 40 });
    expect(scan).not.toHaveProperty('find');
    expect(scan).not.toHaveProperty('selector');
    await run(lookup);
    await run({ command: 'wait', condition });
    const waited = send.mock.calls.at(-1)?.[0].args;
    expect(waited).toMatchObject({ maxElements: 40, maxTextBlocks: 10 });
    expect(waited).not.toHaveProperty('find');
    expect(waited).not.toHaveProperty('selector');
  });
  test('does not mint refs if the extension ignored a find filter', async () => {
    const ref = await selectedScan();
    expect(await run({ command: 'scan', find })).toMatchObject({ error: { code: 'INVALID_SCAN' } });
    expect(await run({ command: 'act', actions: [{ op: 'click', ref }] })).toMatchObject({
      actionStatus: 'not_started',
      error: { code: 'STALE_REF', details: { recovery: { tabId: 7, next: { command: 'scan' } } } },
    });
  });
  test('text-only truncation does not weaken a unique find or suggest more controls', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    const frame = fixture.frames[0];
    Object.assign(frame, { counts: { elements: 1, textBlocks: 13 } });
    frame.truncated = { textBlocks: true };
    send.mockImplementation(async () => success({ ...fixture, find }));
    const lookup = (text: number) => run({ command: 'scan', find, limit: 8, text });
    const page = (await lookup(3)).result as any;
    expect(page).toMatchObject({
      match: { status: 'unique', matchedAtLeast: 1 },
      truncated: true,
      truncationReasons: ['text'],
      scanHints: [
        {
          elements: { truncated: false },
          text: { truncated: true },
          nextScan: { find, limit: 8, text: 13 },
          guidance: expect.stringContaining('--text'),
        },
      ],
    });
    expect(page.scanHints[0].guidance).not.toMatch(/limit|narrow the name/i);
    frame.textBlocks = [];
    const omitted = (await lookup(0)).result as any;
    expect(omitted.scanHints[0]).toMatchObject({
      nextScan: { limit: 8, text: 0 },
      guidance: expect.stringContaining('--text 0'),
    });
    // Text counts include filtered and duplicate candidates, not just displayable blocks.
    frame.truncated = {};
    const complete = (await lookup(3)).result as any;
    expect(complete).toMatchObject({ truncated: false, match: { status: 'unique' } });
    expect(complete).not.toHaveProperty('truncationReasons');
    expect(complete).not.toHaveProperty('scanHints');
  });
  test('one displayed match is not unique across frames or incomplete searches', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    fixture.frames.push(scanFixture(7, 'child', 5).frames[0]);
    send.mockImplementation(async () => success({ ...fixture, find }));
    const lookup = () => run({ command: 'scan', find, limit: 1 });
    expect(await lookup()).toMatchObject({
      result: {
        truncated: true,
        truncationReasons: ['controls'],
        match: { status: 'multiple', matchedAtLeast: 2 },
        scanHints: [{ nextScan: { find, frameId: 5 } }],
      },
    });
    fixture.frames.pop();
    Object.assign(fixture.frames[0], { counts: { elements: 1, textBlocks: 20 } });
    fixture.frames[0].truncated = { elements: true };
    expect(await lookup()).toMatchObject({
      result: {
        match: { status: 'incomplete' },
        truncationReasons: ['controls'],
        scanHints: [
          {
            elements: { truncated: true },
            text: { truncated: false },
            nextScan: { limit: 1, text: 10 },
            guidance: expect.stringContaining('--selector'),
          },
        ],
      },
    });
    fixture.frames[0].truncated = {};
    fixture.errors.push('frame 5 unavailable');
    expect(await lookup()).toMatchObject({
      result: { truncated: false, match: { status: 'incomplete' } },
    });
    Object.assign(fixture.frames[0], { elements: [], counts: {} });
    fixture.errors = [];
    expect(await lookup()).toMatchObject({
      result: { match: { status: 'none', matchedAtLeast: 0 }, elements: [] },
    });
  });
  test('changes retain fresh, actionable refs, no page echo, and scoped postconditions', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture(7, 'child', 5);
    send.mockImplementation(async (p) =>
      p.name === 'chrome_scan_compact'
        ? success({ ...fixture, find: p.args.find })
        : defaultReply(p),
    );
    const before = (await run({ command: 'scan', find, frameId: 5 })).result as any;
    fixture.frames[0].elements[0].attrs.hasValue = true;
    fixture.frames[0].elements.push({
      ...fixture.frames[0].elements[0],
      ref: 'ref_2',
      text: 'Unfiltered',
    });
    fixture.frames.push(scanFixture(7).frames[0]);
    fixture.frames[0].textBlocks = [{ tag: 'p', text: 'Saved' }];
    send.mockClear();
    const actions = [{ op: 'fill', ref: before.elements[0].ref, value: 'private' }];
    expect(await run({ command: 'act', changesOnly: true, scan: false, actions })).toMatchObject({
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
    expect(send).not.toHaveBeenCalled();
    const r = await run({
      command: 'act',
      changesOnly: true,
      actions,
      expect: { kind: 'text', text: 'Saved' },
    });
    expect(r).toMatchObject({
      ok: true,
      result: {
        completed: 1,
        expectation: { passed: true },
        observation: { truncated: false },
        changes: {
          partial: true,
          scopeChanged: true,
          documentsChanged: [],
          elements: { appeared: { count: 0 }, disappeared: { count: 0 } },
          text: { appeared: { samples: [{ text: 'Saved' }] } },
        },
      },
    });
    expect(r.result).not.toHaveProperty('page');
    expect(JSON.stringify(r)).not.toContain('private');
    expect(send.mock.calls.map(([p]) => p.name)).toEqual([
      'chrome_fill_or_select',
      'chrome_assert',
      'chrome_scan_compact',
    ]);
    expect(send.mock.calls[0][0]).toMatchObject({
      context: { documentId: 'child' },
      args: { frameId: 5, ref: 'ref_1' },
    });
    expect(send.mock.calls.at(-1)?.[0].args?.frameId).toBeUndefined();
    expect(send.mock.calls.at(-1)?.[0].args).not.toHaveProperty('find');
    expect(r.result).not.toHaveProperty('observation.match');
    const sample = (r.result as any).changes.elements.updated.samples[0];
    expect(sample).toMatchObject({ text: 'Search', fields: { hasValue: { after: true } } });
    expect((await run({ command: 'act', actions })).error?.code).toBe('STALE_REF');
    expect((await run({ command: 'act', actions: [{ op: 'click', ref: sample.ref }] })).ok).toBe(
      true,
    );
    await run({ command: 'use', tabId: 8 });
    await run({ command: 'wait', condition: { kind: 'text', text: 'Ready' } });
    expect(send.mock.calls.at(-1)?.[0].args).not.toHaveProperty('find');
  });
  test('compact select removes choice arrays but preserves actual selection and incomplete evidence', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    const choice = (value: string) => ({ label: value, value });
    const attrs = fixture.frames[0].elements[0].attrs;
    Object.assign(attrs, {
      options: [choice('Old'), choice('New')],
      selectedOption: choice('Old'),
    });
    send.mockImplementation(async (p) =>
      p.name === 'chrome_scan_compact' ? success(fixture) : defaultReply(p),
    );
    const ref = ((await run({ command: 'scan' })).result as any).elements[0].ref;
    Object.assign(attrs, {
      options: [choice('OtherChoice'), choice('New')],
      selectedOption: choice('New'),
    });
    fixture.frames[0].elements.push({ ...fixture.frames[0].elements[0], ref: 'ref_2' });
    fixture.frames[0].truncated = { elements: true };
    const result = (
      await run({
        command: 'act',
        changesOnly: true,
        actions: [{ op: 'select', ref, value: 'New' }],
      })
    ).result;
    expect(result).toMatchObject({
      observation: { truncated: true, truncationReasons: ['controls'] },
      changes: {
        partial: true,
        elements: {
          appeared: { samples: [{ optionsOmitted: true }] },
          updated: {
            samples: [
              {
                fields: {
                  options: { valuesOmitted: true },
                  selectedOption: { after: choice('New') },
                },
              },
            ],
          },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('OtherChoice');
  });
  test('bounded table previews preserve frame IDs and cannot introduce actionable refs', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    const frame = scanFixture(7, 'child', 5).frames[0];
    const tables = Array.from({ length: 3 }, (_, i) => ({
      selector: `#orders-${i}`,
      label: 'Orders',
      headers: ['Amount'],
      ref: 'unsafe',
    }));
    Object.assign(fixture.frames[0], { tables });
    fixture.frames.push(Object.assign(frame, { tables }));
    send.mockResolvedValueOnce(success(fixture));
    const page = (await run({ command: 'scan' })).result as any;
    expect(page.tables).toHaveLength(5);
    expect(page.tables[3]).toEqual({
      frameId: 5,
      selector: '#orders-0',
      label: 'Orders',
      headers: ['Amount'],
    });
    expect(page.tablesTruncated).toBe(true);
    expect(page.truncated).toBe(true);
    expect(page.truncationReasons).toEqual(['tables']);
    expect(page).not.toHaveProperty('scanHints');
  });
  test('summarizes all frames even beyond the hint cap without inflating unrelated budgets', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    for (let i = 1; i <= 6; i++) fixture.frames.push(scanFixture(7, 'child-' + i, i).frames[0]);
    Object.assign(fixture.frames[6], { tablesTruncated: true, truncated: { elements: true } });
    send.mockResolvedValueOnce(success(fixture));
    const page = (await run({ command: 'scan', text: 1 })).result as any;
    expect(page.truncationReasons).toEqual(['controls', 'text', 'tables']);
    expect(page.scanHints).toHaveLength(5);
    expect(page.scanHints[0].guidance).not.toMatch(/limit/i);
    expect(page.scanHints[0].text.truncated).toBe(true);
    expect(page.scanHints[0].elements.truncated).toBe(false);
  });
  test('auxiliary scan caps are not control or text omissions', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    fixture.frames[0].truncated = { forms: true };
    send.mockResolvedValueOnce(success(fixture));
    const page = (await run({ command: 'scan' })).result;
    expect(page).toMatchObject({ truncated: true, truncationReasons: ['other'] });
    expect(page).not.toHaveProperty('scanHints');
  });
  test('invalid action suggests op; failed verification suggests observation, not a replay', async () => {
    const ref = await selectedScan();
    expect(await run({ command: 'act', actions: [{ type: 'click', ref }] })).toMatchObject({
      error: { message: expect.stringContaining('"op":"click"') },
      actionStatus: 'not_started',
    });
    send.mockImplementation(async (p) =>
      p.name === 'chrome_assert'
        ? success({ success: false, code: 'TIMEOUT', error: 'not observed' })
        : defaultReply(p),
    );
    expect(
      await run({
        command: 'act',
        changesOnly: true,
        actions: [{ op: 'click', ref }],
        expect: { kind: 'text', text: 'Done' },
      }),
    ).toMatchObject({
      phase: 'expect',
      completed: 1,
      actionStatus: 'completed',
      error: { details: { recovery: { doNotReplay: true, next: { command: 'scan' } } } },
    });
    expect(send.mock.calls.filter(([p]) => p.name === 'chrome_click_element')).toHaveLength(1);
    expect(
      await run({
        command: 'call',
        tool: 'chrome_get_web_content',
        args: { tabId: 8 },
        expect: { kind: 'text', text: 'Done' },
      }),
    ).toMatchObject({ error: { details: { recovery: { next: { command: 'use', tabId: 8 } } } } });
  });
});

describe('bounded scan feedback', () => {
  test.each([1, -1])(
    'reports a changed selected index %s even when hasValue is unchanged',
    async (selectedIndex) => {
      await run({ command: 'use', tabId: 7 });
      const fixture = scanFixture();
      const element = fixture.frames[0].elements[0];
      element.kind = 'select';
      element.attrs.hasValue = true;
      Object.assign(element.attrs, {
        selectedIndex: 0,
        selectedOption: { label: 'First', value: 'first' },
        options: [
          { label: 'First', value: 'first', selected: true },
          { label: 'Second', value: 'second', selected: false },
        ],
      });
      send.mockResolvedValueOnce(success(fixture));
      const before = (await run({ command: 'scan' })).result as any;
      Object.assign(element.attrs, {
        selectedIndex,
        selectedOption: selectedIndex === -1 ? null : { label: 'Second', value: 'second' },
        options: [
          { label: 'First', value: 'first', selected: false },
          { label: 'Second', value: 'second', selected: selectedIndex === 1 },
        ],
      });
      send.mockImplementation(async (p) =>
        p.name === 'chrome_scan_compact' ? success(fixture) : defaultReply(p),
      );
      const response = await run({
        command: 'act',
        actions: [{ op: 'select', ref: before.elements[0].ref, value: 'second' }],
      });
      expect(response.ok).toBe(true);
      const result = response.result as any;
      expect(result.changes.elements.updated.count).toBe(1);
      expect(result.changes.elements.updated.samples[0].fields.selectedIndex).toEqual({
        before: 0,
        after: selectedIndex,
      });
      expect(result.changes.elements.updated.samples[0].fields).not.toHaveProperty('hasValue');
      expect(result.page.elements[0].options[1].selected).toBe(selectedIndex === 1);
      if (selectedIndex === -1) expect(result.page.elements[0].selectedOption).toBeNull();
    },
  );
  test('compares stable raw refs, reports state and text changes without another browser call', async () => {
    const ref = await selectedScan();
    const fixture = scanFixture();
    fixture.frames[0].elements[0].attrs.hasValue = true;
    fixture.frames[0].textBlocks = [{ tag: 'p', text: 'Saved successfully' }];
    send.mockClear();
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact' ? success(fixture) : defaultReply(payload),
    );
    const response = await run({
      command: 'act',
      actions: [{ op: 'fill', ref, value: 'secret input' }],
    });
    const result = response.result as any;
    expect(response.ok).toBe(true);
    expect(result.changes).toMatchObject({
      basis: 'last_scan',
      observedOnly: true,
      partial: false,
      documentsChanged: [],
      elements: {
        appeared: { count: 0 },
        disappeared: { count: 0 },
        updated: {
          count: 1,
          samples: [
            {
              ref: result.page.elements[0].ref,
              fields: { hasValue: { before: false, after: true } },
            },
          ],
        },
      },
      text: {
        appeared: { count: 1, samples: [{ text: 'Saved successfully' }] },
        disappeared: { count: 1 },
      },
    });
    expect(result.changes.fromSnapshot).not.toBe(result.changes.toSnapshot);
    expect(JSON.stringify(result.changes)).not.toContain('secret input');
    expect(send.mock.calls.map(([payload]) => payload.name)).toEqual([
      'chrome_fill_or_select',
      'chrome_scan_compact',
    ]);
  });

  test('a scan revision alone is not a page change and no-scan omits changes', async () => {
    const ref = await selectedScan();
    const result = (await run({ command: 'act', actions: [{ op: 'click', ref }] })).result as any;
    expect(result.changes.elements).toMatchObject({
      appeared: { count: 0 },
      disappeared: { count: 0 },
      updated: { count: 0 },
    });
    const noScan = await run({
      command: 'act',
      scan: false,
      actions: [{ op: 'click', ref: result.page.elements[0].ref }],
    });
    expect(noScan.result).not.toHaveProperty('changes');
  });

  test('navigation reports changed documents instead of matching reused raw refs', async () => {
    const ref = await selectedScan();
    const fixture = scanFixture(7, 'new-document');
    fixture.title = 'Destination';
    fixture.url = 'https://fixture.test/destination';
    fixture.frames[0].elements[0].text = 'Different element';
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact' ? success(fixture) : defaultReply(payload),
    );
    const result = (await run({ command: 'act', actions: [{ op: 'click', ref }] })).result as any;
    expect(result.changes).toMatchObject({
      documentsChanged: [0],
      title: { before: 'Fixture', after: 'Destination' },
      url: { after: fixture.url },
      elements: { appeared: { count: 0 }, disappeared: { count: 0 }, updated: { count: 0 } },
    });
  });

  test('bounds samples, marks incomplete scans and never returns expired refs as actionable', async () => {
    const ref = await selectedScan();
    const fixture = scanFixture();
    fixture.frames[0].elements = Array.from({ length: 9 }, (_, index) => ({
      ...fixture.frames[0].elements[0],
      ref: `ref_new_${index}`,
    }));
    fixture.frames[0].truncated = { elements: true };
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact' ? success(fixture) : defaultReply(payload),
    );
    const result = (await run({ command: 'act', actions: [{ op: 'click', ref }] })).result as any;
    expect(result.changes.partial).toBe(true);
    expect(result.changes.elements.appeared.count).toBe(9);
    expect(result.changes.elements.appeared.samples).toHaveLength(5);
    expect(result.changes.elements.disappeared.samples[0]).not.toHaveProperty('ref');
  });

  test('keeps identical raw refs in different frame documents separate', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    fixture.frames.push(scanFixture(7, 'child-document', 3).frames[0]);
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact' ? success(fixture) : defaultReply(payload),
    );
    const scanned = (await run({ command: 'scan' })).result as any;
    fixture.frames[1].elements[0].attrs.hasValue = true;
    const result = (
      await run({ command: 'act', actions: [{ op: 'click', ref: scanned.elements[1].ref }] })
    ).result as any;
    expect(result.changes.elements.updated).toMatchObject({ count: 1, samples: [{ frameId: 3 }] });
  });

  test('counts duplicate text blocks and flags frame errors', async () => {
    const ref = await selectedScan();
    const fixture = scanFixture();
    fixture.frames[0].textBlocks.push({ ...fixture.frames[0].textBlocks[0] });
    fixture.errors.push('frame 3: inaccessible');
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact' ? success(fixture) : defaultReply(payload),
    );
    const result = (await run({ command: 'act', actions: [{ op: 'click', ref }] })).result as any;
    expect(result.changes).toMatchObject({
      partial: true,
      text: { appeared: { count: 1 }, disappeared: { count: 0 } },
    });
  });

  test('gives frame-specific counts and valid scan budgets when the global budget cuts a frame', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    fixture.frames.push(scanFixture(7, 'child-document', 3).frames[0]);
    send.mockResolvedValueOnce(success(fixture));
    const result = (await run({ command: 'scan', limit: 1, text: 1 })).result as any;
    expect(result).toMatchObject({
      truncated: true,
      truncationReasons: ['controls', 'text'],
      scanHints: [
        {
          frameId: 3,
          elements: { returned: 0, matchedAtLeast: 1 },
          text: { returned: 0, matchedAtLeast: 1 },
          nextScan: { command: 'scan', frameId: 3, limit: 1, text: 1 },
        },
      ],
    });
  });

  test('hints preserve the scope, cap budgets and are absent on a complete scan', async () => {
    await selectedScan();
    expect((await run({ command: 'scan' })).result).not.toHaveProperty('scanHints');
    const filtered: any = scanFixture();
    filtered.frames[0].counts = { elements: 1, textBlocks: 12 };
    send.mockResolvedValueOnce(success(filtered));
    expect((await run({ command: 'scan' })).result).not.toHaveProperty('scanHints');
    const fixture: any = scanFixture();
    fixture.scope = { selector: '#main', frameId: 0 };
    fixture.frames[0].counts = { elements: 250, textBlocks: 90 };
    fixture.frames[0].truncated = { elements: true, textBlocks: true };
    send.mockResolvedValueOnce(success(fixture));
    const result = (await run({ command: 'scan', selector: '#main', text: 0 })).result as any;
    expect(result.scanHints[0]).toMatchObject({
      elements: { returned: 1, matchedAtLeast: 250 },
      nextScan: { command: 'scan', frameId: 0, selector: '#main', limit: 200, text: 0 },
    });
  });
});

describe('combined input, expectation and optional view', () => {
  test.each(['CDP_SESSION_NOT_STARTED', 'SCRIPT_GONE', 'INVALID_ARGUMENT'])(
    'preserves structured tool diagnostic %s through the CLI and log',
    async (code) => {
      await run({ command: 'use', tabId: 7 });
      send.mockResolvedValueOnce(success({ success: false, code, error: `${code}: fixture` }));
      const result = await run({
        command: 'call',
        tool: 'chrome_cdp_scripts',
        args: { action: 'list' },
      });
      expect(result).toMatchObject({ ok: false, error: { code }, phase: 'call' });
      expect(readLogRecords()).toContainEqual(
        expect.objectContaining({ event: 'command.failed', code }),
      );
    },
  );
  test.each(['bad code', '', 'x'.repeat(65)])(
    'rejects malformed structured error code %j',
    async (code) => {
      await run({ command: 'use', tabId: 7 });
      send.mockResolvedValueOnce(success({ success: false, code, error: 'fixture failure' }));
      expect(
        await run({ command: 'call', tool: 'chrome_cdp_scripts', args: { action: 'list' } }),
      ).toMatchObject({ error: { code: 'BROWSER_ERROR' } });
    },
  );
  test('retains completed actions when their assertion times out', async () => {
    const ref = await selectedScan();
    send
      .mockResolvedValueOnce(success({ success: true }))
      .mockResolvedValueOnce(
        success({ success: false, code: 'TIMEOUT', error: 'condition did not match' }),
      );
    expect(
      await run({
        command: 'act',
        actions: [{ op: 'click', ref }],
        scan: false,
        expect: { kind: 'text', text: 'Ready' },
      }),
    ).toMatchObject({
      ok: false,
      phase: 'expect',
      actionStatus: 'completed',
      completed: 1,
      error: { code: 'TIMEOUT' },
    });
  });
  test('a page exception cannot claim an input precondition failure via its text', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockResolvedValueOnce(
      success({
        success: false,
        code: 'JAVASCRIPT_RUNTIME_ERROR',
        error: { kind: 'runtime_error', message: 'TARGET_CLOSED: page-generated exception' },
      }),
    );
    expect(await run({ command: 'eval', code: 'sideEffect(); throw new Error()' })).toMatchObject({
      error: { code: 'JAVASCRIPT_RUNTIME_ERROR' },
      actionStatus: 'unknown',
    });
  });
  test('preserves a failed single CDP command timestamp without claiming it was not sent', async () => {
    await selectedScan();
    const timing = {
      method: 'Input.dispatchMouseEvent',
      sentAt: 100,
      receivedAt: 5100,
      elapsedMs: 5000,
    };
    send.mockImplementation(async () =>
      success({ success: false, ...timing, error: { message: 'timeout' } }),
    );
    expect(
      await run({
        command: 'call',
        tool: 'chrome_cdp_command',
        args: { method: timing.method },
      }),
    ).toMatchObject({ ok: false, actionStatus: 'unknown', error: { details: timing } });
  });
  test('preserves per-command timing and failure evidence for a failed raw CDP batch', async () => {
    await selectedScan();
    const results = [
      {
        success: true,
        method: 'Input.dispatchMouseEvent',
        sentAt: 100,
        receivedAt: 5100,
        elapsedMs: 5000,
      },
      {
        success: false,
        method: 'Input.dispatchMouseEvent',
        error: { message: 'timeout' },
        sentAt: 5100,
        receivedAt: 6100,
        elapsedMs: 1000,
      },
    ];
    send.mockImplementation(async () =>
      success({ success: false, results, executedCount: 2, stoppedAt: 1 }),
    );
    expect(
      await run({
        command: 'call',
        tool: 'chrome_cdp_batch',
        args: { commands: [{ method: 'Input.dispatchMouseEvent' }] },
      }),
    ).toMatchObject({
      ok: false,
      actionStatus: 'unknown',
      error: { details: { results, executedCount: 2, stoppedAt: 1 } },
    });
  });
  test('uses the explicit tool target for all steps in one workflow', async () => {
    await selectedScan();
    send.mockClear();
    const result = await run({
      command: 'call',
      tool: 'chrome_computer',
      args: { action: 'left_click', tabId: 8, coordinates: { x: 12, y: 14 } },
      expect: { kind: 'title', value: 'ready' },
      view: true,
    });
    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({
      completed: 1,
      actionStatus: 'completed',
      expectation: { passed: true },
      view: { success: true },
    });
    expect(send.mock.calls.map(([p]) => p.name)).toEqual([
      'chrome_computer',
      'chrome_assert',
      'chrome_screenshot',
    ]);
    for (const [p] of send.mock.calls) expect(p.args.tabId).toBe(8);
  });
  test.each(['chrome_assert', 'chrome_screenshot'])(
    'keeps completed status when %s fails without replaying input',
    async (failedTool) => {
      await selectedScan();
      send.mockClear();
      send.mockImplementation(async (p) =>
        p.name === failedTool ? failure('fixture failure') : defaultReply(p),
      );
      const result = await run({
        command: 'call',
        tool: 'chrome_computer',
        args: { action: 'left_click', coordinates: { x: 12, y: 14 } },
        expect: { kind: 'title', value: 'ready' },
        view: true,
      });
      expect(result).toMatchObject({
        ok: false,
        completed: 1,
        actionStatus: 'completed',
        phase: failedTool === 'chrome_assert' ? 'expect' : 'view',
      });
      expect(send.mock.calls.filter(([p]) => p.name === 'chrome_computer')).toHaveLength(1);
    },
  );
  test('act can omit rescan and return a view after its postcondition', async () => {
    const ref = await selectedScan();
    send.mockClear();
    expect(
      (
        await run({
          command: 'act',
          actions: [{ op: 'click', ref }],
          scan: false,
          view: true,
          expect: { kind: 'title', value: 'ready' },
        })
      ).result,
    ).toMatchObject({ completed: 1, view: { success: true } });
    expect(send.mock.calls.map(([p]) => p.name)).toEqual([
      'chrome_click_element',
      'chrome_assert',
      'chrome_screenshot',
    ]);
  });
  test.each([
    { tool: 'analysis_decode', args: { action: 'base64', text: 'YQ==' } },
    { tool: 'chrome_close_tabs', args: { tabIds: [7] } },
  ])('rejects unsupported combined tool $tool before browser IO', async ({ tool, args }) => {
    await selectedScan();
    send.mockClear();
    expect(await run({ command: 'call', tool, args, view: true })).toMatchObject({
      ok: false,
      actionStatus: 'not_started',
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(send).not.toHaveBeenCalled();
  });
  test.each([false, undefined])(
    'only marks hidden input not_started with explicit proof: %j',
    async (inputDispatched) => {
      await selectedScan();
      send.mockImplementation(async () =>
        success({
          success: false,
          code: 'PAGE_HIDDEN',
          error: 'PAGE_HIDDEN: fixture',
          pageVisibility: { hidden: true },
          inputDispatched,
        }),
      );
      expect(
        await run({
          command: 'call',
          tool: 'chrome_computer',
          args: { action: 'scroll', coordinates: { x: 1, y: 2 } },
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'PAGE_HIDDEN' },
        actionStatus: inputDispatched === false ? 'not_started' : 'unknown',
      });
    },
  );
});

describe('named CLI browser workflows', () => {
  test.each([true, false])(
    'open discards pre-navigation metadata after readiness (scan=%s)',
    async (scan) => {
      send.mockImplementation(async (payload) =>
        payload.name === 'chrome_navigate'
          ? success({
              success: true,
              tabId: 20,
              navigationStatus: 'committed',
              url: 'https://fixture.test/old',
              title: 'Old',
              pendingUrl: 'https://fixture.test/new',
              tabStatus: 'loading',
              message: 'Navigation committed; site readiness has not been verified',
              commit: { url: 'https://fixture.test/new', documentId: 'new' },
            })
          : defaultReply(payload),
      );
      const response = await run({
        command: 'open',
        url: 'https://fixture.test/new',
        expect: { kind: 'element', selector: '#ready' },
        scan,
      });
      expect(response.ok).toBe(true);
      const result = response.result as any;
      expect(result.message).toBe('Expected page condition satisfied');
      expect(result.commit.url).toBe('https://fixture.test/new');
      expect(result).not.toHaveProperty('pendingUrl');
      expect(result).not.toHaveProperty('tabStatus');
      if (scan) {
        expect(result.url).toBe(result.page.url);
        expect(result.title).toBe(result.page.title);
      } else {
        expect(result).not.toHaveProperty('url');
        expect(result).not.toHaveProperty('title');
      }
    },
  );
  test('plain open preserves request-only metadata without claiming readiness', async () => {
    const navigation = {
      success: true,
      tabId: 20,
      navigationStatus: 'requested',
      url: 'https://fixture.test/old',
      pendingUrl: 'https://fixture.test/new',
      tabStatus: 'loading',
    };
    send.mockResolvedValueOnce(success(navigation));
    expect(await run({ command: 'open', url: 'https://fixture.test/new' })).toMatchObject({
      ok: true,
      result: navigation,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  test.each(['act-scan', 'act-view', 'call-view', 'open-scan'])(
    'retains a passed expectation after a later failure: %s',
    async (workflow) => {
      const ref = await selectedScan();
      const failedTool = workflow.endsWith('view') ? 'chrome_screenshot' : 'chrome_scan_compact';
      send.mockClear();
      send.mockImplementation(async (payload) =>
        payload.name === failedTool ? failure('fixture downstream failure') : defaultReply(payload),
      );
      const expectCondition = { kind: 'text', text: 'Ready' };
      const command = workflow.startsWith('act')
        ? {
            command: 'act',
            actions: [{ op: 'click', ref }],
            scan: workflow.endsWith('scan'),
            view: workflow.endsWith('view'),
          }
        : workflow.startsWith('call')
          ? {
              command: 'call',
              tool: 'chrome_computer',
              args: { action: 'left_click', coordinates: { x: 10, y: 10 } },
              view: true,
            }
          : { command: 'open', url: 'https://fixture.test/new' };
      expect(await run({ ...command, expect: expectCondition })).toMatchObject({
        ok: false,
        actionStatus: 'completed',
        completed: 1,
        phase: workflow.endsWith('view') ? 'view' : 'scan',
        expectation: { success: true, passed: true },
      });
      expect(
        send.mock.calls.filter(([p]) => ['chrome_assert', 'chrome_wait_for'].includes(p.name)),
      ).toHaveLength(1);
    },
  );
  test('does not attach a passed expectation when verification itself fails', async () => {
    const ref = await selectedScan();
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_assert'
        ? failure('fixture assertion failed')
        : defaultReply(payload),
    );
    const response = await run({
      command: 'act',
      actions: [{ op: 'click', ref }],
      expect: { kind: 'text', text: 'Missing' },
    });
    expect(response).toMatchObject({ ok: false, phase: 'expect', actionStatus: 'completed' });
    expect(response).not.toHaveProperty('expectation');
  });
  test.each([false, true])(
    'preserves frame input dispatch evidence without visibility data: %s',
    async (inputDispatched) => {
      const ref = await selectedScan();
      send.mockResolvedValueOnce(
        success({
          success: false,
          code: 'FRAME_CHANGED',
          error: 'FRAME_CHANGED: fixture',
          inputDispatched,
        }),
      );
      expect(
        await run({ command: 'act', actions: [{ op: 'click', ref, trusted: true }] }),
      ).toMatchObject({
        ok: false,
        actionStatus: inputDispatched ? 'unknown' : 'not_started',
        completed: 0,
        error: { code: 'FRAME_CHANGED', details: { inputDispatched } },
      });
    },
  );
  test.each([
    { background: true, timeoutMs: undefined, budget: 30_000 },
    { background: false, timeoutMs: undefined, budget: 59_000 },
    { background: true, timeoutMs: 60_000, budget: 59_000 },
    { background: true, timeoutMs: 1800, budget: 1440 },
  ])(
    'bounds background readiness only without an explicit timeout: %j',
    async ({ background, timeoutMs, budget }) => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        const result = await run({
          command: 'open',
          url: 'https://fixture.test/',
          background,
          timeoutMs,
          expect: { kind: 'text', text: 'Ready' },
        });
        expect(result.ok).toBe(true);
        expect(send.mock.calls[0][0].args.timeoutMs).toBe(timeoutMs === 1800 ? 1440 : 59_000);
        expect(send.mock.calls[1][0].args.timeoutMs).toBe(budget);
      } finally {
        clock.mockRestore();
      }
    },
  );
  test('open waits after commit and scans the returned tab in one workflow', async () => {
    const oldRef = await selectedScan();
    send.mockClear();
    const result = await run({
      command: 'open',
      url: 'https://fixture.test/new',
      background: true,
      expect: { kind: 'element', selector: '#ready' },
    });
    expect(result).toMatchObject({
      ok: true,
      result: {
        tabId: 20,
        actionStatus: 'completed',
        expectation: { passed: true },
        page: { tabId: 20 },
      },
    });
    expect(send.mock.calls.map(([payload]) => payload.name)).toEqual([
      'chrome_navigate',
      'chrome_wait_for',
      'chrome_scan_compact',
    ]);
    expect(send.mock.calls[0][0].args).toMatchObject({
      waitForCommit: true,
      timeoutMs: expect.any(Number),
    });
    expect(send.mock.calls[1][0].args).toMatchObject({ tabId: 20, frameId: 0 });
    expect(send.mock.calls[2][0].args).toMatchObject({ tabId: 20, frameId: 0 });
    expect(await run({ command: 'act', actions: [{ op: 'click', ref: oldRef }] })).toMatchObject({
      error: { code: 'STALE_REF' },
    });
  });
  test('open applies the requested element and text budgets to its postcondition scan', async () => {
    await run({
      command: 'open',
      url: 'https://fixture.test/new',
      expect: { kind: 'text', text: 'Ready' },
      limit: 120,
      text: 30,
    });
    expect(
      send.mock.calls.find(([payload]) => payload.name === 'chrome_scan_compact')?.[0],
    ).toMatchObject({
      args: { maxElements: 120, maxTextBlocks: 30, frameId: 0 },
    });
  });
  test('open supports a scoped scan and --no-scan does not scan', async () => {
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact'
        ? success({ ...scanFixture(20), scope: { selector: 'main', frameId: 0 } })
        : defaultReply(payload),
    );
    const result = await run({
      command: 'open',
      url: 'https://fixture.test/new',
      expect: { kind: 'text', text: 'Ready' },
      selector: 'main',
    });
    expect(result).toMatchObject({
      ok: true,
      result: { page: { scope: { selector: 'main', frameId: 0 } } },
    });
    send.mockClear();
    expect(
      await run({
        command: 'open',
        url: 'https://fixture.test/new',
        expect: { kind: 'text', text: 'Ready' },
        scan: false,
      }),
    ).toMatchObject({ ok: true });
    expect(send.mock.calls.map(([payload]) => payload.name)).toEqual([
      'chrome_navigate',
      'chrome_wait_for',
    ]);
  });
  test.each(['expect', 'scan'])(
    'a failed open %s keeps the target and completed navigation',
    async (phase) => {
      send.mockImplementation(async (payload) =>
        payload.name === (phase === 'expect' ? 'chrome_wait_for' : 'chrome_scan_compact')
          ? success({ success: false, code: 'TIMEOUT', error: 'TIMEOUT: fixture' })
          : defaultReply(payload),
      );
      expect(
        await run({
          command: 'open',
          url: 'https://fixture.test/new',
          expect: { kind: 'text', text: 'Ready' },
        }),
      ).toMatchObject({
        ok: false,
        phase,
        actionStatus: 'completed',
        completed: 1,
        error: { code: 'TIMEOUT', details: { navigation: { tabId: 20 } } },
      });
      expect((await run({ command: 'session' })).result).toMatchObject({ tabId: 20 });
      expect(
        send.mock.calls.filter(([payload]) => payload.name === 'chrome_navigate'),
      ).toHaveLength(1);
    },
  );
  test.each([
    ['expect', 'chrome_wait_for'],
    ['scan', 'chrome_scan_compact'],
  ])('a command deadline during open %s retains the confirmed navigation', async (phase, tool) => {
    const controller = new AbortController();
    send.mockImplementation(async (payload) => {
      if (payload.name === tool)
        controller.abort(new BrowserCommandError('TIMEOUT', 'deadline fixture'));
      return defaultReply(payload);
    });
    const response = await run(
      { command: 'open', url: 'https://fixture.test/new', expect: { kind: 'text', text: 'Ready' } },
      controller.signal,
    );
    expect(response).toMatchObject({
      ok: false,
      phase,
      actionStatus: 'completed',
      completed: 1,
      error: {
        code: 'TIMEOUT',
        message: 'deadline fixture',
        details: {
          navigation: { tabId: 20, navigationStatus: 'committed' },
          recovery: { tabId: 20, doNotReplay: true, next: { command: 'scan' } },
        },
      },
    });
    expect(response).not.toHaveProperty('navigation');
    expect(send.mock.calls.filter(([payload]) => payload.name === 'chrome_navigate')).toHaveLength(
      1,
    );
  });
  test('a deadline before the navigation result does not claim a confirmed target', async () => {
    const controller = new AbortController();
    send.mockImplementationOnce(async (payload) => {
      controller.abort(new BrowserCommandError('TIMEOUT', 'deadline fixture'));
      return defaultReply(payload);
    });
    const response = await run(
      { command: 'open', url: 'https://fixture.test/new', expect: { kind: 'text', text: 'Ready' } },
      controller.signal,
    );
    expect(response).toMatchObject({
      ok: false,
      phase: 'open',
      actionStatus: 'unknown',
      completed: 0,
      error: { code: 'TIMEOUT' },
    });
    expect(response).not.toHaveProperty('error.details.navigation');
    expect(send).toHaveBeenCalledTimes(1);
  });
  test('a commit timeout retains a newly created tab without retrying navigation', async () => {
    send.mockResolvedValueOnce(
      success({
        success: false,
        code: 'TIMEOUT',
        error: 'TIMEOUT: commit not observed',
        navigation: { tabId: 21, navigationStatus: 'requested' },
      }),
    );
    expect(
      await run({
        command: 'open',
        url: 'https://fixture.test/new',
        expect: { kind: 'text', text: 'Ready' },
      }),
    ).toMatchObject({
      ok: false,
      phase: 'open',
      actionStatus: 'completed',
      completed: 1,
      error: { details: { navigation: { tabId: 21 } } },
    });
    expect((await run({ command: 'session' })).result).toMatchObject({ tabId: 21 });
    expect(send).toHaveBeenCalledTimes(1);
  });
  test('does not check or scan an unconfirmed navigation from a stale extension', async () => {
    send.mockResolvedValueOnce(
      success({ success: true, tabId: 20, navigationStatus: 'requested' }),
    );
    expect(
      await run({
        command: 'open',
        url: 'https://fixture.test/new',
        expect: { kind: 'text', text: 'Ready' },
      }),
    ).toMatchObject({
      ok: false,
      actionStatus: 'completed',
      error: { code: 'INVALID_RESULT', details: { navigation: { tabId: 20 } } },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  test.each([
    { selector: 'main' },
    { selector: 'main', expect: { kind: 'text', text: 'Ready' }, scan: false },
  ])('rejects unusable open scan options before navigation: %j', async (options) => {
    expect(
      await run({ command: 'open', url: 'https://fixture.test/new', ...options }),
    ).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
    expect(send).not.toHaveBeenCalled();
  });
  test.each([false, true])(
    'hidden dropdown input state reaches act unchanged: %s',
    async (inputDispatched) => {
      const ref = await selectedScan();
      send.mockResolvedValueOnce(
        success({
          success: false,
          code: 'PAGE_HIDDEN',
          error: 'PAGE_HIDDEN: fixture',
          inputDispatched,
          pageVisibility: { hidden: true },
        }),
      );
      expect(
        await run({ command: 'act', actions: [{ op: 'select', ref, value: 'Next' }] }),
      ).toMatchObject({
        ok: false,
        actionStatus: inputDispatched ? 'unknown' : 'not_started',
        completed: 0,
        error: {
          code: 'PAGE_HIDDEN',
          details: { inputDispatched, pageVisibility: { hidden: true } },
        },
      });
    },
  );
  test('acquires display activity before dispatch and leaves metadata commands local', async () => {
    await run({ command: 'describe', tool: 'chrome_screenshot' });
    await run({ command: 'tools', query: 'screenshot' });
    expect(withDisplayAwake).not.toHaveBeenCalled();
    const ordering: string[] = [];
    jest.mocked(withDisplayAwake).mockImplementation(async (task) => {
      ordering.push('awake');
      const result = await task();
      ordering.push('release');
      return result;
    });
    send.mockImplementation(async (payload) => {
      ordering.push('browser');
      return defaultReply(payload);
    });
    expect((await run({ command: 'health' })).ok).toBe(true);
    expect(ordering).toEqual(['awake', 'browser', 'release']);
  });

  test('a failed display wake prevents browser IO and reports not_started', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockClear();
    jest
      .mocked(withDisplayAwake)
      .mockRejectedValueOnce(new DisplayWakeError('display helper failed'));
    expect(await run({ command: 'eval', code: 'sideEffect()' })).toMatchObject({
      ok: false,
      error: { code: 'DISPLAY_WAKE_FAILED' },
      actionStatus: 'not_started',
      completed: 0,
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('preserves partial action counts if display wake fails before a later action', async () => {
    const ref = await selectedScan();
    send.mockClear();
    jest
      .mocked(withDisplayAwake)
      .mockImplementationOnce(async (task) => task())
      .mockRejectedValueOnce(new DisplayWakeError('worker exited'));
    expect(
      await run({
        command: 'act',
        actions: [
          { op: 'click', ref },
          { op: 'click', ref },
        ],
        scan: false,
      }),
    ).toMatchObject({
      error: { code: 'DISPLAY_WAKE_FAILED' },
      completed: 1,
      actionStatus: 'partial',
      failedAction: 1,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  test('keeps actionStatus unknown if the display helper is lost after dispatch', async () => {
    const ref = await selectedScan();
    send.mockClear();
    jest.mocked(withDisplayAwake).mockImplementationOnce(async (task) => {
      await task();
      throw Object.assign(new DisplayWakeError('worker lost during browser IO'), {
        code: 'DISPLAY_WAKE_LOST',
      });
    });
    expect(
      await run({ command: 'act', actions: [{ op: 'click', ref }], scan: false }),
    ).toMatchObject({
      error: { code: 'DISPLAY_WAKE_LOST' },
      actionStatus: 'unknown',
      completed: 0,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test.each(['STALE_REF', 'NOT_INTERACTABLE'])(
    'reports helper rejection %s before action as not_started',
    async (code) => {
      const ref = await selectedScan();
      send.mockResolvedValueOnce(failure(code + ': rejected fixture'));
      expect(
        await run({ command: 'act', actions: [{ op: 'click', ref }], scan: false }),
      ).toMatchObject({ ok: false, error: { code }, completed: 0, actionStatus: 'not_started' });
    },
  );
  test('does not infer that arbitrary page JavaScript errors imply no action occurred', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockResolvedValueOnce(failure('NOT_INTERACTABLE: external JavaScript error'));
    expect(await run({ command: 'eval', code: 'sideEffect(); throw new Error()' })).toMatchObject({
      ok: false,
      error: { code: 'BROWSER_ERROR' },
      actionStatus: 'unknown',
    });
  });
  test('keeps already completed actions when a later helper rejects its target', async () => {
    const ref = await selectedScan();
    send
      .mockResolvedValueOnce(success({ success: true }))
      .mockResolvedValueOnce(failure('NOT_INTERACTABLE: fixture'));
    expect(
      await run({
        command: 'act',
        actions: [
          { op: 'click', ref },
          { op: 'click', ref },
        ],
        scan: false,
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'NOT_INTERACTABLE' },
      actionStatus: 'partial',
      completed: 1,
      failedAction: 1,
    });
  });
  test.each(TOOL_SCHEMAS)('describes $name independently of required call input', async (tool) => {
    expect(await run({ command: 'describe', tool: tool.name })).toMatchObject({
      ok: true,
      result: tool,
    });
    expect(send).not.toHaveBeenCalled();
  });

  test.each([
    ['chrome_javascript', {}, 'args/code'],
    ['chrome_switch_tab', { tabId: '7' }, 'args/tabId'],
    ['chrome_screenshot', { savePng: 'false' }, 'args/savePng'],
    ['chrome_clipboard', { action: 'delete' }, 'args/action'],
    ['chrome_wait_for', { condition: { kind: 'text', extra: true } }, 'args/condition/extra'],
    ['chrome_cdp_batch', { commands: [{}] }, 'args/commands/0/method'],
    ['chrome_fill_or_select', { value: {} }, 'args/value'],
    ['chrome_close_tabs', { extra: true }, 'args/extra'],
  ])(
    'rejects invalid call %s before target IO or ref invalidation',
    async (tool, args, pointer) => {
      expect(await run({ command: 'call', tool, args })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining(pointer as string) },
        actionStatus: 'not_started',
        completed: 0,
      });
      expect(send).not.toHaveBeenCalled();
      const ref = await selectedScan();
      send.mockClear();
      expect(await run({ command: 'call', tool, args })).toMatchObject({
        error: { code: 'INVALID_ARGUMENT' },
      });
      expect(send).not.toHaveBeenCalled();
      expect((await run({ command: 'act', actions: [{ op: 'click', ref }], scan: false })).ok).toBe(
        true,
      );
      expect(send.mock.calls[0][0].name).toBe('chrome_click_element');
    },
  );

  test('validates after selected-tab binding while preserving explicit targets and open params', async () => {
    expect(await run({ command: 'call', tool: 'chrome_switch_tab' })).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining('args/tabId') },
    });
    expect(send).not.toHaveBeenCalled();
    await run({ command: 'use', tabId: 7 });
    send.mockClear();
    expect((await run({ command: 'call', tool: 'chrome_switch_tab' })).ok).toBe(true);
    expect(send.mock.calls[0][0].args).toEqual({ tabId: 7 });
    const args = {
      method: 'Runtime.evaluate',
      tabId: 8,
      params: { expression: '1', returnByValue: true, custom: { nested: [false, null] } },
    };
    expect((await run({ command: 'call', tool: 'chrome_cdp_command', args })).ok).toBe(true);
    expect(send.mock.calls.at(-1)?.[0].args).toEqual(args);
  });

  test('keeps the selected tab across commands without switching browser focus', async () => {
    await run({ command: 'use', tabId: 8 });
    const page = await run({ command: 'scan' });
    expect((page.result as any).tabId).toBe(8);
    expect(send.mock.calls.map(([payload]) => payload.name)).toEqual([
      'get_windows_and_tabs',
      'chrome_scan_compact',
    ]);
    expect(send.mock.calls[1][0]).toMatchObject({
      args: { tabId: 8 },
      context: { transport: 'cli', sessionId: expect.stringMatching(/^cli:/) },
    });
  });
  test('reads one table from the selected tab and invalidates previous action refs', async () => {
    const ref = await selectedScan();
    expect(
      (
        await run({
          command: 'table',
          selector: ' #orders ',
          frameId: 5,
          maxRows: 12,
          maxBytes: 4096,
        })
      ).ok,
    ).toBe(true);
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      name: 'chrome_read_table',
      args: { tabId: 7, frameId: 5, selector: '#orders', maxRows: 12, maxBytes: 4096 },
    });
    expect(await run({ command: 'act', actions: [{ op: 'click', ref }] })).toMatchObject({
      error: { code: 'STALE_REF' },
      actionStatus: 'not_started',
    });
  });
  test('reports table extraction failures without implying browser input ran', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockResolvedValueOnce(
      success({ success: false, code: 'TABLE_AMBIGUOUS', error: 'Select one table' }),
    );
    expect(await run({ command: 'table', selector: 'table' })).toMatchObject({
      ok: false,
      phase: 'table',
      actionStatus: 'not_started',
      error: { code: 'TABLE_AMBIGUOUS' },
    });
  });

  test('preserves a verified scan scope through action rescans and clears it on explicit scans', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockImplementation(async (payload) => {
      if (payload.name !== 'chrome_scan_compact') return defaultReply(payload);
      return success({
        ...scanFixture(),
        ...(payload.args.selector
          ? { scope: { selector: payload.args.selector, frameId: 0 } }
          : {}),
      });
    });
    const scan = await run({ command: 'scan', selector: ' main ', limit: 3 });
    expect(scan).toMatchObject({ ok: true, result: { scope: { selector: 'main', frameId: 0 } } });
    const ref = (scan.result as any).elements[0].ref;
    expect(await run({ command: 'act', actions: [{ op: 'click', ref }] })).toMatchObject({
      ok: true,
      result: { page: { scope: { selector: 'main', frameId: 0 } } },
    });
    expect(send.mock.calls.at(-1)?.[0].args).toMatchObject({ selector: 'main', maxElements: 3 });
    const nextRef = (
      await run({ command: 'wait', condition: { kind: 'text', text: 'ready' }, text: 0 })
    ).result as any;
    expect(send.mock.calls.at(-1)?.[0].args).toMatchObject({
      selector: 'main',
      maxElements: 3,
      maxTextBlocks: 0,
    });
    const action = await run({
      command: 'act',
      actions: [{ op: 'click', ref: nextRef.page.elements[0].ref }],
      limit: 200,
      changesOnly: true,
    });
    expect(send.mock.calls.at(-1)?.[0].args).toMatchObject({
      selector: 'main',
      maxElements: 200,
      maxTextBlocks: 10,
    });
    expect(action.result).toMatchObject({
      changes: { scopeChanged: true, partial: true, text: { appeared: { count: 0 } } },
    });
    await run({ command: 'wait', condition: { kind: 'text', text: 'ready' } });
    expect(send.mock.calls.at(-1)?.[0].args).toMatchObject({
      selector: 'main',
      maxElements: 3,
      maxTextBlocks: 10,
    });
    expect((await run({ command: 'scan' })).result).not.toHaveProperty('scope');
    expect(send.mock.calls.at(-1)?.[0].args).not.toHaveProperty('selector');
  });

  test.each([
    { command: 'use', tabId: 8 },
    { command: 'open', url: 'https://fixture.test/new' },
  ])('does not carry a container selector across target selection: %j', async (command) => {
    await run({ command: 'use', tabId: 7 });
    send.mockImplementation(async (payload) => {
      if (payload.name !== 'chrome_scan_compact') return defaultReply(payload);
      return success({
        ...scanFixture(payload.args.tabId),
        ...(payload.args.selector
          ? { scope: { selector: payload.args.selector, frameId: 0 } }
          : {}),
      });
    });
    expect((await run({ command: 'scan', selector: 'main' })).ok).toBe(true);
    expect((await run(command)).ok).toBe(true);
    expect((await run({ command: 'wait', condition: { kind: 'text', text: 'ready' } })).ok).toBe(
      true,
    );
    expect(send.mock.calls.at(-1)?.[0].args).not.toHaveProperty('selector');
  });

  test.each([undefined, { selector: 'other', frameId: 0 }, { selector: 'main', frameId: 5 }])(
    'rejects an unconfirmed scope %j without retaining old refs',
    async (scope) => {
      const ref = await selectedScan();
      send.mockResolvedValue(success({ ...scanFixture(), scope }));
      expect(await run({ command: 'scan', selector: 'main' })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_SCAN' },
      });
      expect(await run({ command: 'act', actions: [{ op: 'click', ref }] })).toMatchObject({
        error: { code: 'STALE_REF' },
        actionStatus: 'not_started',
      });
    },
  );

  test('preserves completed input when its scoped container disappears before the rescan', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockResolvedValueOnce(
      success({ ...scanFixture(), scope: { selector: 'main', frameId: 0 } }),
    );
    const scan = await run({ command: 'scan', selector: 'main' });
    const ref = (scan.result as any).elements[0].ref;
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact'
        ? success({
            success: false,
            code: 'SCAN_SCOPE_NOT_FOUND',
            error: 'container does not exist',
          })
        : defaultReply(payload),
    );
    expect(await run({ command: 'act', actions: [{ op: 'click', ref }] })).toMatchObject({
      ok: false,
      phase: 'scan',
      actionStatus: 'completed',
      completed: 1,
      error: { code: 'SCAN_SCOPE_NOT_FOUND' },
    });
  });

  test.each([
    {
      attrs: {
        'aria-expanded': 'true',
        'aria-selected': 'false',
        'aria-checked': 'mixed',
        required: true,
        readOnly: true,
      },
      states: { expanded: true, selected: false, checked: 'mixed', required: true, readOnly: true },
    },
    {
      attrs: {
        'aria-expanded': 'false',
        'aria-selected': 'true',
        'aria-checked': 'false',
        required: false,
        readOnly: false,
      },
      states: { expanded: false, selected: true, checked: false, required: false, readOnly: false },
    },
    { attrs: { 'aria-checked': 'true' }, states: { checked: true } },
    { attrs: { checked: false, 'aria-checked': 'true' }, states: { checked: false } },
    {
      attrs: {
        'aria-expanded': 'invalid',
        'aria-selected': 'mixed',
        'aria-checked': 'invalid',
        required: 'false',
        readOnly: 'true',
      },
      states: {},
    },
  ])(
    'retains observable form states without echoing field values: $attrs',
    async ({ attrs, states }) => {
      await run({ command: 'use', tabId: 7 });
      const fixture = scanFixture();
      fixture.frames[0].elements[0].attrs = {
        ...attrs,
        id: 'search',
        placeholder: 'Find',
        hasValue: true,
        value: 'private-field-content',
      } as any;
      send.mockResolvedValueOnce(success(fixture));
      const scanned = await run({ command: 'scan' });
      expect(scanned.ok).toBe(true);
      expect((scanned.result as any).elements[0]).toEqual({
        ref: expect.any(String),
        frameId: 0,
        kind: 'input:text',
        role: 'textbox',
        text: 'Search',
        id: 'search',
        placeholder: 'Find',
        hasValue: true,
        ...states,
      });
      expect(JSON.stringify(scanned)).not.toContain('private-field-content');
    },
  );

  test('only exposes bounded source selectors for identified status messages', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    Object.assign(fixture.frames[0], {
      textBlocks: [
        { tag: 'p', kind: 'status', text: 'Unsigned', selector: '#account-status' },
        { tag: 'p', kind: 'status', text: 'Pending', selector: 'x'.repeat(301) },
        { tag: 'h2', text: 'Other', selector: '#heading' },
      ],
    });
    send.mockResolvedValueOnce(success(fixture));
    expect(((await run({ command: 'scan' })).result as any).text).toEqual([
      { frameId: 0, tag: 'p', kind: 'status', text: 'Unsigned', selector: '#account-status' },
      { frameId: 0, tag: 'p', kind: 'status', text: 'Pending' },
      { frameId: 0, tag: 'h2', text: 'Other' },
    ]);
  });

  test('forwards the item context of a repeated scan action', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    Object.assign(fixture.frames[0].elements[0], {
      kind: 'clickable',
      text: 'Edit',
      context: 'Draft B',
    });
    send.mockResolvedValueOnce(success(fixture));
    const scanned = await run({ command: 'scan' });
    expect((scanned.result as any).elements[0]).toMatchObject({
      text: 'Edit',
      context: 'Draft B',
      ref: expect.any(String),
    });
  });

  test('requires both destination markers before dispatching a page wait', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockClear();
    for (const condition of [
      { kind: 'page', url: '/file' },
      { kind: 'page', url: ' ', selector: 'article' },
    ]) {
      expect(await run({ command: 'wait', condition })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT' },
      });
    }
    expect(send).not.toHaveBeenCalled();
    const condition = { kind: 'page', url: '/file', selector: 'article' };
    send.mockResolvedValueOnce(
      success({ kind: 'page', observed: { urlMatched: true, elementVisible: true } }),
    );
    expect(await run({ command: 'wait', condition, scan: false })).toMatchObject({ ok: true });
    expect(send.mock.calls[0][0]).toMatchObject({
      name: 'chrome_wait_for',
      args: expect.objectContaining({ condition }),
    });
  });

  test('keeps a combobox display text separate from its accessible label', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    Object.assign(fixture.frames[0].elements[0], {
      kind: 'button',
      role: 'combobox',
      text: 'TXT',
      label: 'Record type',
      attrs: { 'aria-label': 'Fallback label', 'aria-expanded': 'false' },
    });
    send.mockResolvedValueOnce(success(fixture));
    const scanned = await run({ command: 'scan' });
    expect((scanned.result as any).elements[0]).toMatchObject({
      text: 'TXT',
      label: 'Record type',
      expanded: false,
    });
  });

  test('view uses the selected tab and avoids downloads, focus changes, and stale refs', async () => {
    const ref = await selectedScan();
    send.mockClear();
    const result = await run({ command: 'view', selector: '#post-image' });
    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      name: 'chrome_screenshot',
      args: {
        tabId: 7,
        selector: '#post-image',
        background: true,
        storeBase64: true,
        savePng: false,
        fullPage: false,
      },
    });
    expect(await run({ command: 'act', actions: [{ op: 'click', ref }] })).toMatchObject({
      error: { code: 'STALE_REF' },
      actionStatus: 'not_started',
    });
  });

  test('view rejects ambiguous capture modes before browser IO', async () => {
    expect(await run({ command: 'view', selector: 'img', fullPage: true })).toMatchObject({
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('retains hidden-page diagnostics after completed actions without replaying', async () => {
    const ref = await selectedScan();
    send.mockClear();
    send.mockResolvedValueOnce(success({ success: true })).mockResolvedValueOnce(
      success({
        success: false,
        error: 'TIMEOUT: condition timed out',
        code: 'TIMEOUT',
        reason: 'timeout',
        tookMs: 4000,
        pageVisibility: { visibilityState: 'hidden', hidden: true, hasFocus: true },
        elementState: { exists: true, visible: false },
        guidance: 'Check the target and condition first.',
      }),
    );
    const failed = await run({
      command: 'act',
      actions: [{ op: 'click', ref }],
      expect: { kind: 'element', selector: '#dialog' },
      timeoutMs: 5000,
    });
    expect(failed).toMatchObject({
      ok: false,
      phase: 'expect',
      completed: 1,
      actionStatus: 'completed',
      error: {
        code: 'TIMEOUT',
        details: {
          reason: 'timeout',
          tookMs: 4000,
          guidance: 'Check the target and condition first.',
          recovery: { doNotReplay: true },
          pageVisibility: { hidden: true },
          elementState: { exists: true, visible: false },
        },
      },
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].args.timeoutMs).toBeLessThanOrEqual(4750);
  });

  test('exposes scan visibility and verified focus instead of stale active state', async () => {
    await run({ command: 'use', tabId: 7 });
    const fixture = scanFixture();
    Object.assign(fixture.frames[0], {
      pageVisibility: { visibilityState: 'hidden', hidden: true, hasFocus: false },
    });
    send.mockResolvedValueOnce(success(fixture));
    expect((await run({ command: 'scan' })).result).toMatchObject({
      frames: [{ pageVisibility: { hidden: true } }],
    });
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_switch_tab'
        ? success({
            success: true,
            active: true,
            focusVerification: {
              renderingReady: false,
              code: 'PAGE_HIDDEN',
              pageVisibility: { hidden: true },
            },
          })
        : defaultReply(payload),
    );
    expect((await run({ command: 'use', tabId: 8, focus: true })).result).toMatchObject({
      active: true,
      focusVerification: { renderingReady: false, code: 'PAGE_HIDDEN' },
    });
  });

  test('runs fill, explicit assertion and new scan in order, with a fresh handle', async () => {
    const ref = await selectedScan();
    send.mockClear();
    const acted = await run({
      command: 'act',
      actions: [{ op: 'fill', ref, value: 'hello' }],
      expect: { kind: 'element', selector: '#search', state: 'visible' },
    });
    expect(acted.ok).toBe(true);
    expect(send.mock.calls.map(([payload]) => payload.name)).toEqual([
      'chrome_fill_or_select',
      'chrome_assert',
      'chrome_scan_compact',
    ]);
    expect(send.mock.calls[0][0]).toMatchObject({
      args: { tabId: 7, frameId: 0, ref: 'ref_1', value: 'hello' },
      context: { documentId: 'doc-7' },
    });
    expect((acted.result as any).page.elements[0].ref).not.toBe(ref);
    const expired = await run({ command: 'act', actions: [{ op: 'click', ref }] });
    expect(expired).toMatchObject({
      ok: false,
      error: { code: 'STALE_REF' },
      actionStatus: 'not_started',
      completed: 0,
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  test('preserves boolean false and resolves duplicate raw refs to their own frames', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact'
        ? success({
            ...scanFixture(),
            frames: [...scanFixture().frames, ...scanFixture(7, 'iframe-doc', 5).frames],
          })
        : defaultReply(payload),
    );
    const scanned = await run({ command: 'scan' });
    const ref = (scanned.result as any).elements[1].ref;
    const acted = await run({
      command: 'act',
      actions: [
        { op: 'fill', ref, value: false },
        { op: 'press', keys: 'Enter', frameId: 5 },
      ],
      scan: false,
    });
    expect(acted).toMatchObject({ ok: true, result: { completed: 2 } });
    expect(
      send.mock.calls.find(([payload]) => payload.name === 'chrome_fill_or_select')?.[0],
    ).toMatchObject({
      args: { frameId: 5, value: false },
      context: { documentId: 'iframe-doc' },
    });
    expect(
      send.mock.calls.find(([payload]) => payload.name === 'chrome_keyboard')?.[0],
    ).toMatchObject({ args: { frameId: 5, keys: 'Enter' }, context: { documentId: 'iframe-doc' } });
    expect((await run({ command: 'session' })).result).toMatchObject({ refs: 0 });
  });

  test('passes trusted only when requested for click and press', async () => {
    const ref = await selectedScan();
    send.mockClear();
    await run({
      command: 'act',
      actions: [
        { op: 'click', ref, trusted: true },
        { op: 'press', keys: 'Enter', trusted: true },
      ],
      scan: false,
    });
    const [click, press] = send.mock.calls.map(([payload]) => payload);
    expect(click).toMatchObject({ name: 'chrome_click_element', args: { trusted: true } });
    expect(press).toMatchObject({
      name: 'chrome_keyboard',
      args: { keys: 'Enter', trusted: true },
    });

    const plain = await selectedScan();
    send.mockClear();
    await run({ command: 'act', actions: [{ op: 'click', ref: plain }], scan: false });
    expect(send.mock.calls[0][0].args).not.toHaveProperty('trusted');
  });
  test('routes explicit select through the existing fill tool with document identity', async () => {
    const ref = await selectedScan();
    send.mockClear();
    expect(
      await run({
        command: 'act',
        actions: [{ op: 'select', ref, value: 'Next version' }],
        scan: false,
      }),
    ).toMatchObject({ ok: true, result: { completed: 1 } });
    expect(send.mock.calls[0][0]).toMatchObject({
      name: 'chrome_fill_or_select',
      args: { ref: 'ref_1', value: 'Next version', selectOption: true },
      context: { documentId: 'doc-7' },
    });
  });
  test('keeps a failed opened dropdown uncertain and never replays it', async () => {
    const ref = await selectedScan();
    send.mockClear();
    send.mockResolvedValueOnce(
      failure('No enabled option appeared; inspect the dropdown before retrying'),
    );
    const result = await run({
      command: 'act',
      actions: [{ op: 'select', ref, value: 'Missing' }],
      scan: false,
    });
    expect(result).toMatchObject({
      ok: false,
      phase: 'action',
      actionStatus: 'unknown',
      completed: 0,
      failedAction: 0,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  test('runs 100 stable actions and rejects 101 before dispatch', async () => {
    const ref = await selectedScan();
    send.mockClear();
    const actions = Array.from({ length: 100 }, () => ({ op: 'click', ref }));
    expect(await run({ command: 'act', actions, scan: false })).toMatchObject({
      ok: true,
      result: { completed: 100 },
    });
    expect(send).toHaveBeenCalledTimes(100);
    send.mockClear();
    expect(await run({ command: 'act', actions: [...actions, actions[0]] })).toMatchObject({
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
    expect(send).not.toHaveBeenCalled();
  });
  test.each([false, true])(
    'bounds select choice metadata and protects sensitive fields: %s',
    async (protectedField) => {
      await run({ command: 'use', tabId: 7 });
      const fixture = scanFixture();
      Object.assign(fixture.frames[0].elements[0].attrs, {
        optionCount: 21,
        options: Array.from({ length: 21 }, (_, index) => ({
          label: 'Choice ' + index,
          value: String(index),
          disabled: index === 1,
        })),
        autofill: { protected: protectedField },
        selectedIndex: 20,
        selectedOption: { label: 'Choice 20', value: '20' },
      });
      send.mockResolvedValueOnce(success(fixture));
      const result = await run({ command: 'scan' });
      const element = (result.result as any).elements[0];
      expect(element.optionCount).toBe(21);
      if (protectedField) {
        expect(element).not.toHaveProperty('options');
        expect(element).not.toHaveProperty('selectedIndex');
        expect(element).not.toHaveProperty('selectedOption');
      } else {
        expect(element.options).toHaveLength(20);
        expect(element.options[1]).toEqual({ label: 'Choice 1', value: '1', disabled: true });
        expect(element.optionsTruncated).toBe(true);
        expect(element.selectedIndex).toBe(20);
        expect(element.selectedOption).toEqual({ label: 'Choice 20', value: '20' });
      }
    },
  );

  test('rejects foreign-session handles and validates the entire batch before dispatch', async () => {
    const ref = await selectedScan('A');
    await selectedScan('B');
    send.mockClear();
    expect(
      await run({ command: 'act', session: 'B', actions: [{ op: 'click', ref }] }),
    ).toMatchObject({ error: { code: 'STALE_REF' } });
    expect(
      await run({
        command: 'act',
        session: 'A',
        actions: [
          { op: 'fill', ref, value: 'first' },
          { op: 'click', ref: 'unknown' },
        ],
      }),
    ).toMatchObject({ actionStatus: 'not_started', completed: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  test.each([
    { command: 'scan', limit: 0 },
    { command: 'scan', frameId: -1 },
    { command: 'scan', selector: ' ' },
    { command: 'scan', selector: 'x'.repeat(2049) },
    { command: 'table', selector: ' ' },
    { command: 'table', selector: 'table', maxRows: 0 },
    { command: 'table', selector: 'table', maxRows: 1001 },
    { command: 'table', selector: 'table', maxBytes: 1023 },
    { command: 'table', selector: 'table', frameId: -1 },
    { command: 'act', actions: [{ op: 'fill', ref: 'r', value: null }] },
    { command: 'act', actions: [{ op: 'click', ref: 'r', selector: '#bad' }] },
    { command: 'act', actions: [] },
    {
      command: 'act',
      actions: [{ op: 'click', ref: 'r' }],
      expect: { kind: 'url', match: 'changed' },
    },
    { command: 'wait', condition: { kind: 'text', text: 'x', unknown: true } },
    { command: 'call', tool: 'chrome_health', args: [] },
    { command: 'health', session: '../bad' },
    { command: 'health', unexpected: 1 },
    { command: 'unknown' },
  ])('rejects invalid command input before browser IO: %j', async (command) => {
    expect(await run(command)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('requires explicit targets and does not select an active tab after a closed-target failure', async () => {
    expect(await run({ command: 'scan' })).toMatchObject({ error: { code: 'NO_TARGET' } });
    expect(await run({ command: 'eval', code: 'return 1' })).toMatchObject({
      error: { code: 'NO_TARGET' },
      actionStatus: 'not_started',
    });
    expect(await run({ command: 'use', tabId: 999 })).toMatchObject({
      error: { code: 'TARGET_CLOSED' },
    });
    expect((await run({ command: 'session' })).result).not.toHaveProperty('tabId', 999);
  });

  test('recognizes document preflight rejection as not started, even at the same URL', async () => {
    const ref = await selectedScan();
    send.mockResolvedValueOnce({ status: 'error', error: 'STALE_DOCUMENT: the page refreshed' });
    const failed = await run({ command: 'act', actions: [{ op: 'click', ref }] });
    expect(failed).toMatchObject({
      error: { code: 'STALE_DOCUMENT' },
      phase: 'action',
      actionStatus: 'not_started',
      completed: 0,
    });
  });

  test('reports completed actions when a later assertion fails, without retrying', async () => {
    const ref = await selectedScan();
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_assert'
        ? failure('assert failed: missing text')
        : defaultReply(payload),
    );
    const failed = await run({
      command: 'act',
      actions: [{ op: 'fill', ref, value: 'changed' }],
      expect: { kind: 'text', text: 'missing' },
    });
    expect(failed).toMatchObject({
      ok: false,
      phase: 'expect',
      actionStatus: 'completed',
      completed: 1,
    });
    expect(
      send.mock.calls.filter(([payload]) => payload.name === 'chrome_fill_or_select'),
    ).toHaveLength(1);
  });

  test('reports an unknown second action and a completed first action', async () => {
    const ref = await selectedScan();
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_click_element'
        ? failure('Page connection lost')
        : defaultReply(payload),
    );
    const failed = await run({
      command: 'act',
      actions: [
        { op: 'fill', ref, value: 'first' },
        { op: 'click', ref },
      ],
    });
    expect(failed).toMatchObject({
      phase: 'action',
      actionStatus: 'unknown',
      completed: 1,
      failedAction: 1,
    });
  });

  test('reports completed actions when the final scan fails and leaves no usable partial scan', async () => {
    const ref = await selectedScan();
    send.mockImplementation(async (payload) =>
      payload.name === 'chrome_scan_compact'
        ? success({
            ...scanFixture(),
            frames: [...scanFixture().frames, { frameId: 9, elements: [] }],
          })
        : defaultReply(payload),
    );
    expect(
      await run({ command: 'act', actions: [{ op: 'fill', ref, value: 'done' }] }),
    ).toMatchObject({
      phase: 'scan',
      actionStatus: 'completed',
      completed: 1,
      error: { code: 'INVALID_SCAN' },
    });
    expect(await run({ command: 'act', actions: [{ op: 'press', keys: 'Enter' }] })).toMatchObject({
      error: { code: 'STALE_REF' },
    });
    expect((await run({ command: 'session' })).result).toMatchObject({ refs: 0 });
  });

  test('enforces global element/text/frame/error budgets across many frames', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockResolvedValueOnce(
      success({
        ...scanFixture(),
        frames: Array.from({ length: 30 }, (_, id) => scanFixture(7, `doc-${id}`, id).frames[0]),
        errors: Array(20).fill('frame error'),
      }),
    );
    const result = (await run({ command: 'scan', limit: 2, text: 1 })).result as any;
    expect(result.elements).toHaveLength(2);
    expect(result.text).toHaveLength(1);
    expect(result.frames).toHaveLength(20);
    expect(result.errors).toHaveLength(10);
    expect(result.truncated).toBe(true);
    expect(result.elements[0]).not.toHaveProperty('selector');
    expect(result.elements[0]).not.toHaveProperty('rect');
  });

  test('releases busy sessions on cancellation and ignores a late scan reply', async () => {
    await run({ command: 'use', tabId: 7 });
    const slow = deferred<any>();
    send.mockReturnValueOnce(slow.promise);
    const controller = new AbortController();
    const pending = run({ command: 'scan' }, controller.signal);
    expect(await run({ command: 'health' })).toMatchObject({ error: { code: 'SESSION_BUSY' } });
    expect((await run({ command: 'session', mode: 'list' })).result).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'task', busy: true })]),
    );
    expect((await run({ command: 'health', session: 'other' })).ok).toBe(true);
    controller.abort(new BrowserCommandError('CANCELLED', 'cancelled fixture'));
    expect(await pending).toMatchObject({ error: { code: 'CANCELLED' } });
    await run({ command: 'use', tabId: 8 });
    const latest = await run({ command: 'scan' });
    slow.resolve(success(scanFixture(7)));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const state = (await run({ command: 'session' })).result as any;
    expect(state.tabId).toBe(8);
    expect(state.snapshot).toBe((latest.result as any).snapshot);
    expect(state.refs).toBe(1);
  });

  test('rejects old handles after forgetting a session or restarting the bridge', async () => {
    const ref = await selectedScan();
    await run({ command: 'session', mode: 'forget' });
    const next = await selectedScan();
    expect(next).not.toBe(ref);
    expect(await run({ command: 'act', actions: [{ op: 'click', ref }] })).toMatchObject({
      error: { code: 'STALE_REF' },
    });
    service = new BrowserCommandService(
      () => ({ sendRequestToExtensionAndWait: send }) as unknown as NativeMessagingHost,
    );
    await selectedScan();
    expect(await run({ command: 'act', actions: [{ op: 'click', ref: next }] })).toMatchObject({
      error: { code: 'STALE_REF' },
    });
  });

  test('supports open/current, wait, eval and explicit focus without MCP handshakes', async () => {
    expect(
      (await run({ command: 'open', url: 'https://fixture.test/new', background: true })).result,
    ).toMatchObject({ tabId: 20 });
    expect(send.mock.calls[0][0].args.tabId).toBeUndefined();
    await run({ command: 'open', url: 'https://fixture.test/current', current: true });
    expect(send.mock.calls[1][0].args.tabId).toBe(20);
    await run({ command: 'wait', condition: { kind: 'javascript', predicate: 'true' } });
    expect((await run({ command: 'eval', code: 'return 1' })).result).toMatchObject({
      output: 'evaluated',
    });
    await run({ command: 'use', tabId: 8, focus: true });
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      name: 'chrome_switch_tab',
      args: { tabId: 8 },
    });
  });

  test('discovers one schema on demand and rejects undeclared advanced arguments', async () => {
    expect((await run({ command: 'tools', query: 'clipboard' })).result).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'chrome_clipboard' })]),
    );
    expect((await run({ command: 'describe', tool: 'chrome_clipboard' })).result).toHaveProperty(
      'inputSchema',
    );
    expect(send).not.toHaveBeenCalled();
    expect(
      await run({
        command: 'call',
        tool: 'chrome_network_capture',
        args: { action: 'start', tabId: 7 },
      }),
    ).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(await run({ command: 'describe', tool: 'unknown' })).toMatchObject({
      error: { code: 'INVALID_ARGUMENT' },
    });
    await run({ command: 'use', tabId: 7 });
    await run({ command: 'call', tool: 'chrome_get_element_html', args: { selector: '#search' } });
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ args: { tabId: 7, selector: '#search' } });
    await run({ command: 'call', tool: 'chrome_close_tabs' });
    expect(send.mock.calls.at(-1)?.[0].args).toEqual({ tabIds: [7] });
  });

  test('bounds session state, lists targets, and frees capacity explicitly', async () => {
    for (let index = 0; index < 64; index++)
      await run({ command: 'session', session: `s${index}` });
    expect(await run({ command: 'session', session: 'overflow' })).toMatchObject({
      error: { code: 'SESSION_LIMIT' },
    });
    expect((await run({ command: 'session', session: 's0', mode: 'list' })).result).toHaveProperty(
      'length',
      64,
    );
    expect((await run({ command: 'session', mode: 'list' })).result).toHaveProperty('length', 64);
    expect((await run({ command: 'session', session: 'unknown', mode: 'forget' })).ok).toBe(true);
    await run({ command: 'session', session: 's0', mode: 'forget' });
    expect((await run({ command: 'session', session: 'overflow' })).ok).toBe(true);
  });

  test('preserves image attachments from explicitly requested advanced tools', async () => {
    await run({ command: 'use', tabId: 7 });
    send.mockResolvedValueOnce({
      status: 'success',
      data: {
        structuredContent: { success: true, width: 2, height: 2 },
        content: [{ type: 'image', mimeType: 'image/png', data: 'fixture-base64' }],
      },
    });
    expect(
      (await run({ command: 'call', tool: 'chrome_computer', args: { action: 'screenshot' } }))
        .result,
    ).toEqual({
      data: { success: true, width: 2, height: 2 },
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'fixture-base64' }],
    });
  });

  test('does not invent a required tab for target-independent advanced operations', async () => {
    expect(
      (
        await run({
          command: 'call',
          tool: 'chrome_clipboard',
          args: { action: 'read_text' },
        })
      ).ok,
    ).toBe(true);
    expect(send.mock.calls[0][0].args).toEqual({ action: 'read_text' });
    expect(await run({ command: 'call', tool: 'chrome_close_tabs' })).toMatchObject({
      error: { code: 'NO_TARGET' },
      actionStatus: 'not_started',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('runs analysis tools in Native without the extension or a bridge', async () => {
    service = new BrowserCommandService(() => null);
    expect(
      await run({
        command: 'call',
        tool: 'analysis_decode',
        args: { action: 'hex', text: '6869' },
      }),
    ).toEqual({
      ok: true,
      session: 'task',
      result: { action: 'hex', encoding: 'utf8', byteLength: 2, text: 'hi' },
    });
    expect(
      await run({
        command: 'call',
        tool: 'analysis_code',
        args: { action: 'search', kind: 'call', text: 'a(' },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'PARSE_FAILED', message: expect.stringMatching(/^PARSE_FAILED: /) },
      actionStatus: 'not_started',
    });
    expect(
      await run({ command: 'call', tool: 'analysis_decode', args: { action: 'hex', text: 1 } }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(send).not.toHaveBeenCalled();
  });

  test('reads analysis scripts from the session tab and keeps element refs', async () => {
    const ref = await selectedScan();
    send.mockImplementation(async (payload: any) =>
      payload.name === 'chrome_cdp_scripts'
        ? success({
            script: {
              scriptId: '9',
              url: 'https://fixture.test/a.js',
              startLine: 0,
              startColumn: 0,
            },
            totalLength: 8,
            offset: 0,
            endOffset: 8,
            text: 'go(1);go',
            hasMore: false,
          })
        : defaultReply(payload),
    );
    const searched = await run({
      command: 'call',
      tool: 'analysis_code',
      args: { action: 'search', scriptId: '9', kind: 'call', query: 'go' },
    });
    expect(searched).toMatchObject({
      ok: true,
      result: { source: { type: 'script', scriptId: '9' }, matches: [{ line: 0, column: 0 }] },
    });
    const scriptCall = send.mock.calls.find(
      ([payload]: any) => payload.name === 'chrome_cdp_scripts',
    );
    expect((scriptCall![0] as any).args).toMatchObject({
      scriptId: '9',
      tabId: 7,
      sanitizeOutput: false,
    });
    // Analysis does not touch the page, so refs from the last scan stay valid.
    send.mockImplementation(defaultReply);
    expect(
      await run({ command: 'act', actions: [{ op: 'click', ref }], scan: false }),
    ).toMatchObject({ ok: true });
  });

  test('reports bridge unavailability and already-cancelled commands before dispatch', async () => {
    service = new BrowserCommandService(() => null);
    expect(await run({ command: 'health' })).toMatchObject({
      error: { code: 'BRIDGE_UNAVAILABLE' },
    });
    const controller = new AbortController();
    controller.abort(new BrowserCommandError('CANCELLED', 'already cancelled'));
    expect(await run({ command: 'health' }, controller.signal)).toMatchObject({
      error: { code: 'CANCELLED' },
      actionStatus: 'not_started',
    });
    expect(await run({ command: 'session', mode: 'list' }, controller.signal)).toMatchObject({
      error: { code: 'CANCELLED' },
      actionStatus: 'not_started',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('records command and tool lifecycle with matching correlation ids', async () => {
    await selectedScan();
    const records = readLogRecords();
    const events = records.map((record) => record.event);

    expect(events).toContain('command.done');
    expect(events).toContain('tool.start');
    expect(events).toContain('tool.ok');

    // One CLI command fans out to several tool calls; all of them must name the tool
    // that actually ran so a failure can be tied to a phase.
    const scans = records.filter(
      (record) => record.event === 'command.done' && record.tool === 'scan',
    );
    expect(scans.length).toBeGreaterThan(0);
    for (const done of scans) {
      expect(typeof done.session).toBe('string');
      expect(typeof done.durationMs).toBe('number');
    }

    const toolStarts = records.filter((record) => record.event === 'tool.start');
    expect(toolStarts.length).toBeGreaterThan(0);
    for (const start of toolStarts) {
      expect(typeof start.tool).toBe('string');
      expect(typeof start.nativeRequestId).toBe('string');
    }
  });

  test('records an argument rejection without dispatching to the extension', async () => {
    const response = await run({ command: 'scan', limit: 999 });
    expect(response).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(send).not.toHaveBeenCalled();

    const rejected = readLogRecords().find((record) => record.event === 'command.rejected');
    expect(rejected).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(rejected).not.toHaveProperty('error');
    expect(rejected).not.toHaveProperty('session');
    expect(rejected).not.toHaveProperty('tool');
  });

  test('records a failing phase without logging page content', async () => {
    const ref = await selectedScan();
    send.mockImplementationOnce(async () => failure('TARGET_CLOSED: tab went away'));
    const response = await run({ command: 'act', actions: [{ op: 'click', ref }], scan: false });
    expect(response).toMatchObject({ ok: false, phase: 'action', actionStatus: 'not_started' });

    const records = readLogRecords();
    const failed = records.find(
      (record) => record.event === 'tool.failed' && record.code === 'TARGET_CLOSED',
    );
    expect(failed).toBeDefined();
    expect(failed?.tool).toBe('chrome_click_element');
    expect(failed).not.toHaveProperty('error');
    const commandFailed = records.filter((record) => record.event === 'command.failed').at(-1);
    expect(commandFailed).toMatchObject({ phase: 'action', actionStatus: 'not_started' });
    expect(commandFailed).not.toHaveProperty('error');
    // Records carry identifiers and outcome only; the page text never enters the log.
    expect(JSON.stringify(records)).not.toContain('Fixture');
  });

  test('keeps correlation ids separate when two sessions run concurrently', async () => {
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    send.mockImplementationOnce(async () => {
      markStarted();
      await firstGate;
      return success({
        windows: [
          {
            windowId: 1,
            tabs: [{ tabId: 7, title: 'A', url: 'https://a.test/', active: true }],
          },
        ],
      });
    });

    const first = service.execute(
      { session: 'A', command: 'tabs' },
      new AbortController().signal,
      'review-A',
    );
    await started;
    const second = await service.execute(
      { session: 'B', command: 'tools' },
      new AbortController().signal,
      'review-B',
    );
    expect(second.ok).toBe(true);
    releaseFirst();
    await first;

    const records = readLogRecords();
    const startsForA = records.filter(
      (record) => record.event === 'tool.start' && record.requestId === 'review-A',
    );
    const donesForA = records.filter(
      (record) => record.event === 'command.done' && record.requestId === 'review-A',
    );
    expect(startsForA.length).toBeGreaterThan(0);
    expect(donesForA).toHaveLength(1);
    expect(records.some((record) => record.requestId === 'review-B')).toBe(true);
    const aToolIds = new Set(startsForA.map((record) => record.nativeRequestId));
    for (const record of records) {
      if (record.requestId === 'review-B' && aToolIds.has(record.nativeRequestId)) {
        throw new Error(`correlation leak: ${JSON.stringify(record)}`);
      }
    }
  });

  test('does not log tool.ok when a successful transport result fails to decode', async () => {
    const ref = await selectedScan();
    send.mockImplementationOnce(async () => ({
      status: 'success',
      data: {
        success: false,
        engine: 'cdp',
        error: { kind: 'runtime_error', message: 'FORM_VALUE_FIXTURE' },
      },
    }));
    await run({ command: 'act', actions: [{ op: 'click', ref }], scan: false });

    const records = readLogRecords();
    const lastStart = records.filter((record) => record.event === 'tool.start').at(-1);
    const nativeId = lastStart?.nativeRequestId;
    expect(nativeId).toBeDefined();

    const okForCall = records.some(
      (record) => record.event === 'tool.ok' && record.nativeRequestId === nativeId,
    );
    const failedForCall = records.some(
      (record) => record.event === 'tool.failed' && record.nativeRequestId === nativeId,
    );
    expect(okForCall).toBe(false);
    expect(failedForCall).toBe(true);
    expect(JSON.stringify(records)).not.toContain('FORM_VALUE_FIXTURE');
  });
});
