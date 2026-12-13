import { describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { readUsage } from '../browser/insights';

function cli(args: string[]) {
  const nativeRoot = path.resolve(__dirname, '..', '..');
  const result = spawnSync(
    process.execPath,
    [
      '-r',
      'ts-node/register/transpile-only',
      path.join(nativeRoot, 'src', 'cli.ts'),
      '--session',
      'rejected-usage',
      ...args,
    ],
    { cwd: nativeRoot, encoding: 'utf8', timeout: 10000, windowsHide: true, env: process.env },
  );
  if (result.error) throw result.error;
  return result;
}

describe('actual CLI entrypoint usage capture', () => {
  test.each([
    [
      [
        'open',
        'https://fixture.test/',
        '--expect-text',
        'Ready',
        '--limit',
        '45',
        '--text',
        '2400',
      ],
      '--text',
      2400,
      'text blocks',
      [0, 80],
    ],
    [['act', '[{"op":"click","ref":"r"}]', '--limit', '0'], '--limit', 0, 'controls', [1, 200]],
    [
      ['find', 'Private', '--text', 'x'.repeat(100)],
      '--text',
      'x'.repeat(80),
      'text blocks',
      [0, 80],
    ],
  ] as const)(
    'reports the unit, bounds and a repair hint for %j',
    (args, parameter, received, unit, range) => {
      const result = cli([...args]);
      expect(result.status).toBe(2);
      const response = JSON.parse(result.stdout);
      expect(response).toMatchObject({
        requestId: expect.any(String),
        actionStatus: 'not_started',
        error: {
          code: 'INVALID_ARGUMENT',
          details: { parameter, received, unit, range, hint: expect.stringContaining(parameter) },
        },
      });
      const rows = readUsage().records.filter((row) => row.requestId === response.requestId);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toMatch(/fixture\.test|Private|xxxxxxxx|received|hint/);
    },
  );
  test.each([
    ['scan', '--limit', 'invalid'],
    ['call', 'chrome_health', '{invalid}'],
  ])('returns one JSON rejection and records %j before connecting', (...args) => {
    const before = new Set(readUsage().records.map((row) => row.requestId));
    const result = cli(args);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
      actionStatus: 'not_started',
    });
    expect(readUsage().records.filter((row) => !before.has(row.requestId))).toEqual([
      expect.objectContaining({
        source: 'test',
        code: 'INVALID_ARGUMENT',
        actionStatus: 'not_started',
      }),
    ]);
  });
  test('subcommand help exits successfully without creating a usage record', () => {
    const before = readUsage().records.length;
    const result = cli(['insights', '--help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--request');
    expect(readUsage().records).toHaveLength(before);
  });
  test('invalid feedback returns JSON without adding a browser failure', () => {
    const before = readUsage().records.length;
    const result = cli(['feedback', '{"goal":"fixture"}']);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).error.code).toBe('INVALID_ARGUMENT');
    expect(readUsage().records).toHaveLength(before);
  });
});
