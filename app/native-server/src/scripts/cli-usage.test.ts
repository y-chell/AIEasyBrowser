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
