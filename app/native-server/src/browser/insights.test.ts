import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger, getLogFilePath, setLogDirForTests } from '../util/diag-log';
import { recordUsage, usageScope, type UsageRecord } from './usage';
import type { BrowserCommandResponse } from './protocol';
import {
  collectInsights,
  readFeedback,
  readUsage,
  readUsageEvidence,
  renderInsights,
  saveFeedback,
  summarizeUsage,
} from './insights';

let directory: string;
const scope = usageScope('fixture', 'http://127.0.0.1:12307/browser');
const now = new Date('2026-11-29T08:00:00Z');
const feedback = {
  goal: 'Submit a fixture form',
  problem: 'Needed another scan',
  outcome: 'completed' as const,
};
function row(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    event: 'usage.command',
    ts: '2026-11-29T07:00:00.000Z',
    requestId: randomUUID(),
    ...scope,
    version: '0.3.1',
    source: 'live',
    tool: 'scan',
    ok: true,
    durationMs: 10,
    outputBytes: 50,
    truncated: false,
    checkRequested: false,
    ...overrides,
  };
}
function append(...rows: UsageRecord[]) {
  fs.appendFileSync(getLogFilePath(), rows.map((value) => JSON.stringify(value) + '\n').join(''));
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aieasybrowser-insights-'));
  setLogDirForTests(directory);
});
afterEach(() => {
  jest.restoreAllMocks();
  setLogDirForTests(undefined);
  expect(path.dirname(directory)).toBe(path.resolve(os.tmpdir()));
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('automatic CLI usage metadata', () => {
  test('records output size, truncation and action result without task content or paths', async () => {
    const requestId = randomUUID();
    await recordUsage(
      { command: 'act', actions: [{ value: 'FORM_SECRET' }], expect: { text: 'PAGE_SECRET' } },
      {
        ok: true,
        requestId,
        result: {
          actionStatus: 'completed',
          completed: 1,
          page: { truncated: true, truncationReasons: ['tables'], text: 'PAGE_SECRET' },
          view: { imagePath: 'PRIVATE_PATH' },
        },
      },
      {
        session: 'SESSION_SECRET',
        endpoint: 'http://localhost/browser',
        source: 'live',
        durationMs: 12.6,
        outputBytes: 91,
      },
    );
    const content = fs.readFileSync(getLogFilePath(), 'utf8');
    for (const value of [
      'FORM_SECRET',
      'PAGE_SECRET',
      'PRIVATE_PATH',
      'SESSION_SECRET',
      process.cwd(),
    ])
      expect(content).not.toContain(value);
    expect(readUsage().records).toEqual([
      expect.objectContaining({
        requestId,
        tool: 'act',
        ok: true,
        durationMs: 13,
        outputBytes: 91,
        truncated: true,
        truncationReasons: ['tables'],
        checkRequested: true,
        actionStatus: 'completed',
        completed: 1,
      }),
    ]);
  });
  test('does not interpret arbitrary page data as usage fields or log unknown tool names', async () => {
    await recordUsage(
      { command: 'call', tool: 'PRIVATE_TOOL' },
      {
        ok: true,
        result: { truncated: true, page: { truncated: true, truncationReasons: ['controls'] } },
      },
      {
        session: 'fixture',
        endpoint: 'http://localhost/browser',
        source: 'test',
        durationMs: 1,
        outputBytes: 2,
      },
    );
    expect(readUsage().records[0]).toMatchObject({
      tool: 'invalid',
      truncated: false,
      source: 'test',
    });
    expect(readUsage().records[0]).not.toHaveProperty('outputTruncated');
    expect(readUsage().records[0]).not.toHaveProperty('truncationReasons');
    expect(fs.readFileSync(getLogFilePath(), 'utf8')).not.toContain('PRIVATE_TOOL');
    expect(
      usageScope('task', 'http://localhost/browser', path.join(directory, 'a')).session,
    ).not.toBe(usageScope('task', 'http://localhost/browser', path.join(directory, 'b')).session);
  });
  test.each<[string, Record<string, unknown>, BrowserCommandResponse, boolean]>([
    ['eval cap', { command: 'eval' }, { ok: true, result: { truncated: true } }, true],
    [
      'flag in a page value',
      { command: 'eval' },
      { ok: true, result: { result: '{"truncated":true}' } },
      false,
    ],
    [
      'CDP cap',
      { command: 'call', tool: 'chrome_cdp_command' },
      { ok: true, result: { truncated: true, resultText: 'PRIVATE_OUTPUT' } },
      true,
    ],
    [
      'JavaScript cap with postcondition',
      { command: 'call', tool: 'chrome_javascript', expect: { kind: 'text', text: 'Ready' } },
      { ok: true, result: { result: { truncated: true }, expectation: {} } },
      true,
    ],
    [
      'CDP batch cap with view',
      { command: 'call', tool: 'chrome_cdp_batch', view: true },
      { ok: true, result: { result: { results: [{}, { truncated: true }] }, view: {} } },
      true,
    ],
    [
      'CDP cap retained in a failed batch',
      { command: 'call', tool: 'chrome_cdp_batch' },
      {
        ok: false,
        error: {
          code: 'BROWSER_ERROR',
          message: 'Second command failed',
          details: { results: [{ truncated: true }, { success: false }] },
        },
      },
      true,
    ],
    [
      'CDP pagination flag',
      { command: 'call', tool: 'chrome_cdp_scripts' },
      { ok: true, result: { truncated: true, nextAfter: 1 } },
      false,
    ],
  ])('records only a tool output byte cap: %s', async (_name, payload, response, capped) => {
    await recordUsage(payload, response, {
      session: 'fixture',
      endpoint: 'endpoint',
      source: 'test',
      durationMs: 1,
      outputBytes: 100,
    });
    const [record] = readUsage().records;
    expect(record.truncated).toBe(false);
    expect(record.outputTruncated).toBe(capped ? true : undefined);
    expect(fs.readFileSync(getLogFilePath(), 'utf8')).not.toContain('PRIVATE_OUTPUT');
    const findings = summarizeUsage([record]).findings;
    expect(findings.some((item) => item.kind === 'scan_truncated')).toBe(false);
    expect(findings.some((item) => item.kind === 'output_truncated')).toBe(capped);
  });
  test('distinguishes a high-level click from an act batch without storing its ref', async () => {
    await recordUsage(
      { command: 'act', actions: [{ op: 'click', ref: 'PRIVATE_REF' }] },
      { ok: true, result: {} },
      {
        session: 'fixture',
        endpoint: 'endpoint',
        source: 'live',
        durationMs: 1,
        outputBytes: 2,
        commandName: 'click',
      },
    );
    expect(readUsage().records[0].tool).toBe('click');
    expect(fs.readFileSync(getLogFilePath(), 'utf8')).not.toContain('PRIVATE_REF');
  });
  test('reads archives once per request, skips unrelated diagnostics, reports corrupt lines', () => {
    const saved = row();
    append(saved);
    fs.writeFileSync(
      getLogFilePath() + '.1',
      JSON.stringify(saved) + '\n{"event":"tool.ok"}\nBROKEN\n',
    );
    logger.info({ event: 'command.failed', requestId: saved.requestId });
    expect(readUsage().records).toEqual([saved]);
    expect(readUsage().warnings).toEqual(['1 malformed or incomplete log records skipped']);
  });
  test('reports unreadable or oversized records without claiming complete coverage', () => {
    fs.mkdirSync(getLogFilePath());
    expect(readUsage().warnings).toHaveLength(1);
    expect(collectInsights({ days: 7, source: 'live' }, now).coverage.note).toContain(
      'not a complete',
    );
  });
  test('request inspection gives bounded nearby evidence from the same session and source', () => {
    const records = Array.from({ length: 15 }, () => row());
    append(...records, row({ source: 'test' }), row({ ...usageScope('other', 'endpoint') }));
    expect(readUsageEvidence(records[7].requestId).nearby).toHaveLength(11);
    expect(() => readUsageEvidence(randomUUID())).toThrow('not in retained logs');
    expect(() => readUsageEvidence('invalid')).toThrow('Expected a request UUID');
  });
});

describe('usage investigation candidates', () => {
  test('separates action failures from completed actions with failed checks and scan failures', () => {
    const records = [
      row({
        tool: 'act',
        ok: false,
        code: 'TIMEOUT',
        phase: 'action',
        actionStatus: 'unknown',
        durationMs: 6000,
      }),
      row({
        tool: 'act',
        ok: false,
        code: 'TIMEOUT',
        phase: 'expect',
        actionStatus: 'completed',
        durationMs: 59000,
      }),
      row({
        tool: 'act',
        ok: false,
        code: 'TIMEOUT',
        phase: 'scan',
        actionStatus: 'completed',
        durationMs: 20,
      }),
    ];
    const report = summarizeUsage(records);
    expect(report.findings.filter((item) => item.kind === 'command_failed')).toHaveLength(3);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        kind: 'slow_check',
        operation: 'act',
        phase: 'expect',
        calls: 1,
        durationMs: 59000,
      }),
    );
    expect(report.findings.filter((item) => item.kind === 'slow_command')).toEqual([
      expect.objectContaining({ phase: 'action', calls: 1, durationMs: 6000 }),
    ]);
    append(...records);
    const rendered = renderInsights(collectInsights({ days: 7, source: 'live' }, now));
    expect(rendered).toContain('phase=expect / actionStatus=completed');
    expect(rendered).toContain('act: 3/3 failed (100.0%)');
  });
  test('separates scan cuts by reason in findings and feedback without guessing old records', () => {
    const lookup = { tool: 'find', truncated: true };
    const text = row({ ...lookup, truncationReasons: ['text'] });
    const mixed = row({ ...lookup, truncationReasons: ['controls', 'text'] });
    const legacy = row(lookup);
    const complete = row({ tool: 'find' });
    append(text, mixed, legacy, complete);
    for (const { requestId } of [text, mixed, legacy])
      saveFeedback({ ...feedback, requestId }, scope, 'live', now);
    const report = collectInsights({ days: 7, source: 'live' }, now);
    expect(report.calls).toBe(4);
    expect(report.findings).toHaveLength(3);
    expect(report.feedbackGroups).toHaveLength(3);
    for (const sample of [text, mixed, legacy]) {
      const finding = report.findings.find((item) => item.evidence.includes(sample.requestId));
      expect(finding).toMatchObject({ kind: 'scan_truncated', operation: 'find', calls: 1 });
      expect(finding?.truncationReasons).toEqual(sample.truncationReasons);
      expect(report.feedbackGroups.map((group) => group.signal?.truncationReasons)).toContainEqual(
        sample.truncationReasons,
      );
    }
    expect(renderInsights(report)).toContain('scan_truncated: find / reasons=controls,text');
    expect(renderInsights(report)).toContain('scan_truncated find / reasons=text');
    expect(report.warnings).toEqual([]);
  });
  test('counts each completion once, groups failures, flags successful repetition and skips ordinary wait latency', () => {
    const failed = row({ ok: false, code: 'STALE_REF', tool: 'act', durationMs: 6000 });
    const records = [
      failed,
      failed,
      row({ tool: 'act', ts: '2026-11-29T07:00:01.000Z' }),
      ...[2, 3, 4, 5].map((second) =>
        row({ ts: `2026-11-29T07:00:0${second}.000Z`, truncated: second === 3 }),
      ),
      row({
        tool: 'wait',
        durationMs: 10000,
        checkRequested: true,
        ts: '2026-11-29T07:00:06.000Z',
      }),
    ];
    const report = summarizeUsage(records);
    expect(report).toMatchObject({
      calls: 7,
      successfulCalls: 6,
      failedCalls: 1,
      outputBytes: 350,
      checkedCalls: 1,
    });
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        kind: 'command_failed',
        code: 'STALE_REF',
        calls: 1,
        laterSuccessfulCalls: 1,
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({ kind: 'repeated_observation', calls: 4 }),
    );
    expect(report.findings.filter((item) => item.kind === 'slow_command')).toHaveLength(1);
  });
  test('does not combine different sessions or an idle interval into a scan loop/recovery', () => {
    const report = summarizeUsage([
      row({ ok: false, code: 'TIMEOUT' }),
      row({ ...usageScope('other', 'endpoint') }),
      row({ ts: '2026-11-29T07:40:00.000Z' }),
      row({ tool: 'eval', ts: '2026-11-29T07:40:01.000Z' }),
      row({ ts: '2026-11-29T07:40:02.000Z' }),
    ]);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].laterSuccessfulCalls).toBe(0);
  });
  test('reports overall and per-operation failure rates by version', () => {
    const records = [
      row({ tool: 'scan', version: '0.5.9' }),
      row({ tool: 'scan', version: '0.5.10', ok: false, code: 'TIMEOUT' }),
      row({ tool: 'eval', version: '0.5.10', ok: false, code: 'BROWSER_ERROR' }),
    ];
    const report = summarizeUsage(records);
    expect(report.versionMetrics).toEqual([
      { version: '0.5.10', calls: 2, failedCalls: 2, failureRate: 1 },
      { version: '0.5.9', calls: 1, failedCalls: 0, failureRate: 0 },
    ]);
    expect(report.operationMetrics).toContainEqual({
      operation: 'scan',
      calls: 2,
      failedCalls: 1,
      failureRate: 0.5,
      versions: [
        { version: '0.5.10', calls: 1, failedCalls: 1, failureRate: 1 },
        { version: '0.5.9', calls: 1, failedCalls: 0, failureRate: 0 },
      ],
    });
  });
});

describe('durable local agent feedback', () => {
  test('saves scoped evidence around a requested call and preserves it after rotation', () => {
    const first = row({ ok: false, code: 'PAGE_HIDDEN' });
    const later = row({ ts: '2026-11-29T07:01:00.000Z' });
    append(first, later, row({ source: 'test' }), row({ ...usageScope('other', 'endpoint') }));
    const saved = saveFeedback({ ...feedback, requestId: first.requestId }, scope, 'live', now);
    expect(saved.evidenceCount).toBe(2);
    fs.unlinkSync(getLogFilePath());
    const persisted = readFeedback(saved.id).records[0];
    expect(persisted.evidence).toEqual([first, later]);
    const report = collectInsights({ days: 7, source: 'live' }, now);
    expect(report.calls).toBe(0);
    expect(report.feedback[0].evidenceCount).toBe(2);
    expect(report.feedback[0]).not.toHaveProperty('evidence');
    expect(renderInsights(report)).toContain(saved.id);
  });
  test('saves feedback when disconnected or no usage exists and explains missing evidence', () => {
    const saved = saveFeedback(feedback, scope, 'live', now);
    expect(saved.evidenceCount).toBe(0);
    expect(saved.warnings[0]).toContain('No recent CLI evidence');
    expect(readFeedback(saved.id).records[0].feedback.outcome).toBe('completed');
  });
  test('bounds evidence, filters test use and time windows, groups equivalent feedback', () => {
    append(
      ...Array.from({ length: 55 }, () => row()),
      row({ source: 'test' }),
      row({ ts: '2026-11-10T07:00:00.000Z' }),
    );
    const saved = saveFeedback(feedback, scope, 'live', now);
    expect(saved.evidenceCount).toBe(50);
    expect(saved.warnings).toContain(
      'Evidence limited to 50 calls, prioritizing the requested call, failures and nearby context',
    );
    saveFeedback({ ...feedback, problem: 'needed   another scan' }, scope, 'live', now);
    saveFeedback(feedback, scope, 'test', now);
    const report = collectInsights({ days: 7, source: 'live' }, now);
    expect(report.calls).toBe(55);
    expect(report.feedbackGroups).toHaveLength(1);
    expect(report.feedbackGroups[0].occurrences).toBe(2);
    expect(report.feedbackCategories).toContainEqual(
      expect.objectContaining({ category: 'other', reports: 2, sessions: 1 }),
    );
    expect(collectInsights({ days: 7, source: 'all' }, now).calls).toBe(56);
    expect(collectInsights({ days: 7, source: 'live', session: 'unmatched' }, now).calls).toBe(0);
  });
  test('clusters feedback linked to the same failure signature without merging different failures', () => {
    const otherScope = usageScope('other', 'http://127.0.0.1:12307/browser');
    const thirdScope = usageScope('third', 'http://127.0.0.1:12307/browser');
    const first = row({ tool: 'eval', ok: false, code: 'TIMEOUT', phase: 'eval' });
    const second = row({
      ...otherScope,
      tool: 'eval',
      ok: false,
      code: 'TIMEOUT',
      phase: 'eval',
    });
    const third = row({
      ...thirdScope,
      tool: 'scan',
      ok: false,
      code: 'TIMEOUT',
      phase: 'scan',
    });
    append(first, second, third);
    saveFeedback(
      { ...feedback, problem: 'First timeout description', requestId: first.requestId },
      scope,
      'live',
      now,
    );
    saveFeedback(
      { ...feedback, problem: 'Different words for the same timeout', requestId: second.requestId },
      otherScope,
      'live',
      now,
    );
    saveFeedback(
      { ...feedback, problem: 'A scan timeout', requestId: third.requestId },
      thirdScope,
      'live',
      now,
    );

    const report = collectInsights({ days: 7, source: 'live' }, now);
    expect(report.feedbackGroups).toHaveLength(2);
    expect(report.feedbackGroups).toContainEqual(
      expect.objectContaining({
        signal: expect.objectContaining({
          kind: 'command_failed',
          operation: 'eval',
          code: 'TIMEOUT',
        }),
        occurrences: 2,
        sessions: 2,
      }),
    );
    expect(report.feedbackCategories).toContainEqual(
      expect.objectContaining({ category: 'other', reports: 3, sessions: 3 }),
    );
    expect(renderInsights(report)).toContain('other: 3 reports, 3 session keys');
  });
  test('keeps early failures and their surrounding calls when a long task ends successfully', () => {
    const records = Array.from({ length: 153 }, (_, i) =>
      row({
        ts: new Date(Date.parse('2026-11-29T07:00:00Z') + i * 1000).toISOString(),
        ok: i !== 4 && i !== 60,
      }),
    );
    append(...records);
    const saved = readFeedback(saveFeedback(feedback, scope, 'live', now).id).records[0];
    expect(saved.evidence).toHaveLength(50);
    expect(saved.evidenceMatched).toBe(153);
    for (const index of [2, 3, 4, 5, 6, 58, 59, 60, 61, 62, 152])
      expect(saved.evidence).toContainEqual(records[index]);
    expect(saved.evidence.map((r) => r.ts)).toEqual(saved.evidence.map((r) => r.ts).sort());
  });
  test('pins a requested successful call even when more than 50 failures compete for space', () => {
    const records = Array.from({ length: 70 }, (_, i) => row({ ok: i === 0 }));
    append(...records);
    const saved = readFeedback(
      saveFeedback(
        {
          ...feedback,
          requestId: records[0].requestId,
        },
        scope,
        'live',
        now,
      ).id,
    ).records[0];
    expect(saved.evidence).toEqual([records[0], ...records.slice(-49)]);
  });
  test('keeps the most recent calls when there is no failure or requested call', () => {
    const records = Array.from({ length: 70 }, () => row());
    append(...records);
    expect(readFeedback(saveFeedback(feedback, scope, 'live', now).id).records[0].evidence).toEqual(
      records.slice(-50),
    );
  });
  test('bounds summary groups and exposes total counts instead of embedding full traces', () => {
    append(row({ ok: false, code: 'TIMEOUT', durationMs: 6000 }));
    saveFeedback(feedback, scope, 'live', now);
    saveFeedback({ ...feedback, problem: 'different problem' }, scope, 'live', now);
    const report = collectInsights({ days: 7, source: 'live', limit: 1 }, now);
    expect(report.truncated).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.feedbackGroups).toHaveLength(1);
    expect(report.totals).toEqual({ findings: 2, feedbackGroups: 2, feedback: 2 });
    expect(report.feedback).toHaveLength(1);
  });
  test('limits summary prose while preserving complete original feedback', () => {
    const problem = 'a'.repeat(1000);
    const saved = saveFeedback({ ...feedback, problem }, scope, 'live', now);
    const report = collectInsights({ days: 7, source: 'live' }, now);
    expect(report.feedback[0].textTruncated).toBe(true);
    expect(report.feedback[0].feedback.problem.length).toBe(243);
    expect(readFeedback(saved.id).records[0].feedback.problem).toBe(problem);
  });
  test.each([
    { ...feedback, outcome: 'success' },
    { ...feedback, goal: '' },
    { ...feedback, secret: 'do not persist' },
    { ...feedback, problem: 'x'.repeat(2001) },
    { ...feedback, requestId: randomUUID() },
  ])('rejects invalid feedback before persisting %j', (input) => {
    expect(() => saveFeedback(input, scope, 'live', now)).toThrow();
    expect(readFeedback().records).toEqual([]);
  });
  test('reports failed IO and corrupt feedback explicitly, rejects traversal', () => {
    fs.writeFileSync(path.join(directory, 'feedback'), 'blocked');
    expect(() => saveFeedback(feedback, scope, 'live', now)).toThrow('Cannot save feedback');
    expect(() => readFeedback()).toThrow('Cannot read feedback directory');
    fs.unlinkSync(path.join(directory, 'feedback'));
    fs.mkdirSync(path.join(directory, 'feedback'));
    const id = randomUUID();
    fs.writeFileSync(path.join(directory, 'feedback', `${id}.json`), '{}');
    expect(readFeedback().warnings).toHaveLength(1);
    expect(() => readFeedback(id)).toThrow('Cannot read');
    expect(() => readFeedback('../outside')).toThrow('Expected a feedback UUID');
    expect(() => readFeedback(randomUUID())).toThrow('Cannot read');
  });
  test('refuses partial rankings above the file limit and reports oversized feedback', () => {
    const reader = jest
      .spyOn(fs, 'readdirSync')
      .mockReturnValue(Array.from({ length: 2001 }, () => `${randomUUID()}.json`) as never);
    expect(() => readFeedback()).toThrow('More than 2000 feedback files');
    reader.mockRestore();
    fs.mkdirSync(path.join(directory, 'feedback'));
    const id = randomUUID();
    fs.writeFileSync(path.join(directory, 'feedback', `${id}.json`), 'x'.repeat(128 * 1024 + 1));
    expect(() => readFeedback(id)).toThrow('size limit exceeded');
    expect(readFeedback().warnings).toHaveLength(1);
  });
  test('a failed publication leaves no readable success record', () => {
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('rename denied');
    });
    expect(() => saveFeedback(feedback, scope, 'live', now)).toThrow('rename denied');
    rename.mockRestore();
    expect(readFeedback().records).toEqual([]);
    expect(
      fs.readdirSync(path.join(directory, 'feedback')).every((file) => file.endsWith('.tmp')),
    ).toBe(true);
  });
  test('concurrent writers use independent files and readers ignore unfinished writes', async () => {
    const { fork } = await import('node:child_process');
    const fixture = path.join(__dirname, '__fixtures__', 'feedback-writer.cjs');
    const results = await Promise.all(
      [1, 2, 3].map(
        () =>
          new Promise<string>((resolve, reject) => {
            const child = fork(fixture, [], {
              execArgv: ['-r', 'ts-node/register/transpile-only'],
              env: { ...process.env, AIEASYBROWSER_LOG_DIR: directory },
              windowsHide: true,
              stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
            });
            let id = '';
            let stderr = '';
            child.on('message', (value) => {
              id = String(value);
            });
            child.stderr!.on('data', (chunk) => {
              stderr += chunk;
            });
            child.on('error', reject);
            child.on('exit', (code) =>
              code === 0 && id ? resolve(id) : reject(new Error(stderr)),
            );
          }),
      ),
    );
    expect(new Set(results).size).toBe(3);
    fs.writeFileSync(path.join(directory, 'feedback', 'pending.tmp'), 'incomplete');
    expect(readFeedback().records).toHaveLength(3);
  }, 20000);
});
