import { z } from 'zod';

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

const common = {
  session: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
    .default('default'),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
};
const frameId = z.number().int().nonnegative();
const find = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    role: z.string().trim().min(1).max(64).optional(),
    context: z.string().trim().min(1).max(80).optional(),
    exact: z.boolean().optional(),
  })
  .strict()
  .refine(
    (filter) => Boolean(filter.name || filter.role || filter.context),
    'Provide a name, --role or --context',
  )
  .refine((filter) => !filter.exact || Boolean(filter.name), '--exact requires a name')
  .optional();
export const DEFAULT_SCAN_BUDGET = { limit: 40, text: 10 };
export const FIND_BUDGET = { limit: 8, text: 3 };
export const SCAN_LIMITS = {
  limit: {
    min: 1,
    max: 200,
    unit: 'controls',
    hint: 'Use --limit 40 to return up to 40 controls.',
  },
  text: {
    min: 0,
    max: 80,
    unit: 'text blocks',
    hint: 'Use --text 10 for up to 10 text blocks or --text 0 to omit them. Character counts are unsupported.',
  },
};
const limit = z.number().int().min(SCAN_LIMITS.limit.min).max(SCAN_LIMITS.limit.max);
const text = z.number().int().min(SCAN_LIMITS.text.min).max(SCAN_LIMITS.text.max);
const scanBudget = {
  limit: limit.default(DEFAULT_SCAN_BUDGET.limit),
  text: text.default(DEFAULT_SCAN_BUDGET.text),
};
const rescan = {
  scan: z.boolean().default(true),
  limit: limit.optional(),
  text: text.optional(),
};
const scanOptions = {
  find,
  ...scanBudget,
  frameId: frameId.optional(),
  selector: z.string().trim().min(1).max(2048).optional(),
};
const stringCondition = {
  value: z.string().min(1),
  match: z.enum(['contains', 'equals', 'regex']).default('contains'),
};

export const browserConditionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('element'),
      selector: z.string().min(1),
      selectorType: z.enum(['css', 'xpath']).default('css'),
      state: z.enum(['exists', 'visible', 'hidden', 'clickable']).default('visible'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('text'),
      text: z.string().min(1),
      present: z.boolean().default(true),
    })
    .strict(),
  z.object({ kind: z.literal('url'), ...stringCondition }).strict(),
  z
    .object({
      kind: z.literal('page'),
      url: z.string().trim().min(1),
      selector: z.string().trim().min(1),
    })
    .strict(),
  z.object({ kind: z.literal('title'), ...stringCondition }).strict(),
  z.object({ kind: z.literal('javascript'), predicate: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('networkIdle'),
      idleMs: z.number().int().min(1).max(120_000).optional(),
    })
    .strict(),
]);

export const browserActionSchema = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('click'),
      ref: z.string().min(1),
      double: z.boolean().optional(),
      trusted: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('fill'),
      ref: z.string().min(1),
      value: z.union([z.string(), z.number().finite(), z.boolean()]),
    })
    .strict(),
  z
    .object({
      op: z.literal('select'),
      ref: z.string().min(1),
      value: z.string(),
    })
    .strict(),
  z
    .object({
      op: z.literal('press'),
      keys: z.string().min(1),
      frameId: frameId.optional(),
      trusted: z.boolean().optional(),
    })
    .strict(),
]);

export const browserCommandSchema = z.discriminatedUnion('command', [
  z.object({ command: z.literal('health'), ...common }).strict(),
  z.object({ command: z.literal('tabs'), ...common, match: z.string().optional() }).strict(),
  z
    .object({
      command: z.literal('use'),
      ...common,
      tabId: z.number().int().positive(),
      focus: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      command: z.literal('open'),
      ...common,
      url: z.string().url(),
      current: z.boolean().default(false),
      background: z.boolean().default(false),
      find,
      expect: browserConditionSchema.optional(),
      scan: z.boolean().default(true),
      selector: z.string().trim().min(1).max(2048).optional(),
      ...scanBudget,
    })
    .strict(),
  z.object({ command: z.literal('scan'), ...common, ...scanOptions }).strict(),
  z
    .object({
      command: z.literal('table'),
      ...common,
      selector: z.string().trim().min(1).max(2048),
      frameId: frameId.default(0),
      maxRows: z.number().int().min(1).max(1000).default(100),
      maxBytes: z.number().int().min(1024).max(262144).default(65536),
    })
    .strict(),
  z
    .object({
      command: z.literal('view'),
      ...common,
      selector: z.string().min(1).optional(),
      fullPage: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      command: z.literal('act'),
      ...common,
      actions: z.array(browserActionSchema).min(1).max(100),
      changesOnly: z.boolean().optional(),
      expect: browserConditionSchema.optional(),
      ...rescan,
      view: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      command: z.literal('wait'),
      ...common,
      condition: browserConditionSchema,
      frameId: frameId.optional(),
      ...rescan,
    })
    .strict(),
  z
    .object({
      command: z.literal('eval'),
      ...common,
      code: z.string().min(1),
      frameId: frameId.optional(),
    })
    .strict(),
  z.object({ command: z.literal('tools'), ...common, query: z.string().optional() }).strict(),
  z.object({ command: z.literal('describe'), ...common, tool: z.string().min(1) }).strict(),
  z
    .object({
      command: z.literal('call'),
      ...common,
      tool: z.string().min(1),
      args: z.record(z.string(), z.unknown()).default({}),
      expect: browserConditionSchema.optional(),
      view: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      command: z.literal('session'),
      ...common,
      mode: z.enum(['show', 'list', 'forget']).default('show'),
    })
    .strict(),
]);

export type BrowserCommand = z.infer<typeof browserCommandSchema>;
export type BrowserAction = z.infer<typeof browserActionSchema>;
export type ScanOptions = Pick<
  Extract<BrowserCommand, { command: 'scan' }>,
  'limit' | 'text' | 'frameId' | 'selector' | 'find'
>;
export type ActionStatus = 'not_started' | 'completed' | 'partial' | 'unknown';

export interface BrowserCommandResponse {
  ok: boolean;
  requestId?: string;
  session?: string;
  result?: unknown;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  phase?: string;
  actionStatus?: ActionStatus;
  completed?: number;
  failedAction?: number;
  expectation?: unknown;
}

export class BrowserCommandError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function scanBudgetError(key: keyof typeof SCAN_LIMITS, value: unknown) {
  const { min, max, unit, hint } = SCAN_LIMITS[key];
  const parameter = `--${key}`;
  const received =
    typeof value === 'string' ? value.slice(0, 80) : typeof value === 'number' ? value : null;
  return new BrowserCommandError(
    'INVALID_ARGUMENT',
    `${parameter} requires an integer in ${min}..${max} (${unit}). ${hint}`,
    { parameter, received, unit, range: [min, max], hint },
  );
}

export function browserFailure(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): BrowserCommandResponse {
  return {
    ok: false,
    error: { code, message, ...(details ? { details } : {}) },
    actionStatus: 'not_started',
  };
}
