import { describe, expect, it } from 'vitest';
import { extractCredentials, redactUrl } from '../../src/auth/plugin.js';

describe('request URL redaction', () => {
  it('redacts the same decoded query keys that authenticate requests', () => {
    const url = '/?to%6ben=private&view=preview&%74oken=second';
    expect(extractCredentials({ url, headers: {} })).toEqual([['query', 'private']]);
    expect(redactUrl(url)).toBe('/?token=REDACTED&view=preview');
  });

  it('removes encoded and repeated signed URL credentials together with tokens', () => {
    expect(redactUrl('/files/a?s%69g=one&%73ig=two&%74%6F%6B%65%6E=three&expires=123'))
      .toBe('/files/a?sig=REDACTED&token=REDACTED&expires=123');
  });

  it('leaves unrelated parameters alone and never logs an unparseable request target', () => {
    expect(redactUrl('/files/a?tokens=1&sort=name%20asc')).toBe('/files/a?tokens=1&sort=name%20asc');
    expect(redactUrl('//[invalid/?s%69g=private')).not.toContain('private');
  });
});
