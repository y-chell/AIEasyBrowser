import { describe, expect, test } from 'vitest';
import { redactInlineSecrets, sanitizeAndLimitOutput } from './utils/output-sanitizer';

const hash = '0123456789abcdef0123456789abcdef01234567';

describe('semantic output redaction', () => {
  test.each([true, false])('preserves boolean authentication state %s', (auth) => {
    const result = sanitizeAndLimitOutput({ auth, nested: { tokenPresent: auth } });
    expect(JSON.parse(result.text)).toEqual({ auth, nested: { tokenPresent: auth } });
    expect(result.redacted).toBe(false);
  });
  test.each([hash, `Build commit: ${hash}`, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN'])(
    'preserves public identifiers and ordinary long text: %s',
    (value) => {
      expect(sanitizeAndLimitOutput({ value }).redacted).toBe(false);
      expect(redactInlineSecrets(value)).toEqual({ text: value, redacted: false });
    },
  );
  test.each(['auth', 'token', 'password', 'apiKey'])(
    'still redacts credentials under %s',
    (key) => {
      const result = sanitizeAndLimitOutput({ [key]: hash, nested: [{ [key]: 'short-secret' }] });
      expect(JSON.parse(result.text)).toEqual({
        [key]: '<redacted>',
        nested: [{ [key]: '<redacted>' }],
      });
      expect(result.redacted).toBe(true);
    },
  );
  test.each([
    'Bearer abcdefghijklmnop',
    'https://fixture.test/?token=fixture-secret',
    ['password', '=', 'fixture'].join(''),
    ['a'.repeat(12), 'b'.repeat(12), 'c'.repeat(12)].join('.'),
  ])('redacts recognizable credentials in text: %s', (value) => {
    expect(sanitizeAndLimitOutput(value).redacted).toBe(true);
    expect(redactInlineSecrets(value).redacted).toBe(true);
  });
});
