import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { TOOL_SCHEMAS } from 'aieasybrowser-shared';
import { z } from 'zod';
import { BRIDGE_VERSION, getBridgeAuthHeaders, SCAN_TRUNCATION_REASONS } from '../constant';
import { getActiveLogDir, log } from '../util/diag-log';
import type { BrowserCommandResponse } from './protocol';

export const usageSourceSchema = z.enum(['live', 'test']);
export type UsageSource = z.infer<typeof usageSourceSchema>;
export const uuidSchema = z.string().uuid();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const operations = new Set([
  'health',
  'tabs',
  'use',
  'open',
  'scan',
  'find',
  'table',
  'view',
  'act',
  'click',
  'fill',
  'select',
  'press',
  'wait',
  'eval',
  'tools',
  'describe',
  'session',
  ...TOOL_SCHEMAS.map((tool) => `call:${tool.name}`),
]);

function directoryHash(value: string) {
  const directory = path.resolve(value);
  return digest(process.platform === 'win32' ? directory.toLowerCase() : directory);
}

export function usageLogId() {
  return directoryHash(getActiveLogDir());
}

export function usageScope(session: string, endpoint: string, cwd = process.cwd()) {
  const workspace = directoryHash(cwd);
  return { workspace, session: digest(`${workspace}\0${endpoint}\0${session}`) };
}

export const usageRecordSchema = z.object({
  event: z.literal('usage.command'),
  ts: z.string().datetime(),
  requestId: uuidSchema,
  session: z.string().regex(/^[a-f0-9]{64}$/),
  workspace: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  source: usageSourceSchema,
  tool: z.string().refine((value) => operations.has(value) || value === 'invalid'),
  ok: z.boolean(),
  durationMs: z.number().finite().nonnegative(),
  outputBytes: z.number().int().nonnegative(),
  code: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .optional(),
  phase: z
    .enum([
      'health',
      'tabs',
      'use',
      'open',
      'scan',
      'table',
      'view',
      'act',
      'wait',
      'eval',
      'tools',
      'describe',
      'call',
      'session',
      'action',
      'expect',
    ])
    .optional(),
  actionStatus: z.enum(['not_started', 'completed', 'partial', 'unknown']).optional(),
  completed: z.number().int().nonnegative().optional(),
  truncated: z.boolean(),
  truncationReasons: z
    .array(z.enum(SCAN_TRUNCATION_REASONS))
    .min(1)
    .max(SCAN_TRUNCATION_REASONS.length)
    .optional(),
  outputTruncated: z.literal(true).optional(),
  checkRequested: z.boolean(),
});
export type UsageRecord = z.infer<typeof usageRecordSchema>;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function outputWasTruncated(
  payload: Record<string, unknown>,
  response: BrowserCommandResponse,
  result: Record<string, unknown>,
): boolean {
  // Read tool envelope flags, not flags in evaluated values or paginated results.
  if (payload.command === 'eval') return result.truncated === true;
  if (payload.command === 'table') return result.truncated === true;
  if (payload.command !== 'call') return false;
  const output =
    payload.expect !== undefined || payload.view === true ? object(result.result) : result;
  switch (payload.tool) {
    case 'chrome_read_table':
    case 'chrome_javascript':
    case 'chrome_cdp_command':
      return output.truncated === true;
    case 'chrome_cdp_batch': {
      const entries = response.ok ? output.results : object(response.error?.details).results;
      return Array.isArray(entries) && entries.some((entry) => object(entry).truncated === true);
    }
    default:
      return false;
  }
}

export async function recordUsage(
  payload: Record<string, unknown>,
  response: BrowserCommandResponse,
  context: {
    session: string;
    endpoint: string;
    source: UsageSource;
    durationMs: number;
    outputBytes: number;
    commandName?: string;
  },
): Promise<void> {
  const operation =
    payload.command === 'call'
      ? `call:${payload.tool}`
      : (context.commandName ?? String(payload.command));
  const result = object(response.result);
  const scan =
    payload.command === 'scan'
      ? result
      : payload.command === 'act' || payload.command === 'wait' || payload.command === 'open'
        ? object(result.page ?? result.observation)
        : {};
  const phase = usageRecordSchema.shape.phase.safeParse(response.phase);
  const actionStatus =
    response.actionStatus ??
    (['act', 'open', 'call'].includes(String(payload.command)) ? result.actionStatus : undefined);
  const completed =
    response.completed ??
    (['act', 'call'].includes(String(payload.command)) ? result.completed : undefined);
  const record = usageRecordSchema.parse({
    event: 'usage.command',
    ts: new Date().toISOString(),
    requestId: uuidSchema.safeParse(response.requestId).success ? response.requestId : randomUUID(),
    ...usageScope(context.session, context.endpoint),
    version: BRIDGE_VERSION,
    source: context.source,
    tool: operations.has(operation) ? operation : 'invalid',
    ok: response.ok,
    durationMs: Math.max(0, Math.round(context.durationMs)),
    outputBytes: context.outputBytes,
    code:
      response.error?.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(response.error.code)
        ? response.error.code
        : response.ok
          ? undefined
          : 'BROWSER_ERROR',
    phase: phase.success ? phase.data : undefined,
    actionStatus: usageRecordSchema.shape.actionStatus.safeParse(actionStatus).success
      ? actionStatus
      : undefined,
    completed:
      typeof completed === 'number' && Number.isSafeInteger(completed) && completed >= 0
        ? completed
        : undefined,
    truncated: scan.truncated === true,
    truncationReasons: scan.truncated === true ? scan.truncationReasons : undefined,
    outputTruncated: outputWasTruncated(payload, response, result) ? true : undefined,
    checkRequested: payload.expect !== undefined || payload.command === 'wait',
  });
  const failure = log('info', record, false) as NodeJS.ErrnoException | undefined;
  if (!failure) return;

  // A restricted CLI may read the shared log but cannot create its lock. Only the
  // validated metadata goes to the same loopback bridge, never the original command.
  let reason = failure.message;
  if (
    context.endpoint !== 'invalid' &&
    ['EPERM', 'EACCES', 'EROFS', 'ERR_ACCESS_DENIED'].includes(failure.code ?? '')
  ) {
    try {
      const saved = await fetch(new URL('/usage', context.endpoint), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-aieasybrowser-log-id': usageLogId(),
          ...getBridgeAuthHeaders(),
        },
        body: JSON.stringify(record),
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
      });
      if (saved.status === 204) return;
      reason += `; bridge usage HTTP ${saved.status}`;
    } catch (error) {
      reason += `; bridge usage ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  process.stderr.write(`[aieasybrowser] log write failed: ${reason}; command result unchanged\n`);
}
