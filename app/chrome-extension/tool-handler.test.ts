import { describe, expect, test } from 'vitest';
import { createErrorResponse } from './common/tool-handler';

describe('structured tool failure codes', () => {
  test.each([
    ['CDP_SESSION_NOT_STARTED: start a session', 'CDP_SESSION_NOT_STARTED'],
    ['Error in CDP scripts: SCRIPT_GONE: collected', 'SCRIPT_GONE'],
  ])('preserves a diagnostic code from %s', (message, code) => {
    expect(createErrorResponse(message)).toMatchObject({
      isError: true,
      content: [{ text: message }],
      structuredContent: { success: false, code, error: message },
    });
  });
  test.each(['ordinary failure', 'bad-code: invalid', 'code-with-private-data'])(
    'does not invent a code for %s',
    (message) => {
      expect(createErrorResponse(message)).not.toHaveProperty('structuredContent');
    },
  );
  test('accepts an explicit timeout code without parsing user-facing prose', () => {
    expect(
      createErrorResponse('condition did not match', 'TIMEOUT').structuredContent,
    ).toMatchObject({
      code: 'TIMEOUT',
    });
  });
});
