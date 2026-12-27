import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { COOKIE_NAMES, extractCredentials, redactUrl, registerAuth } from '../../src/auth/plugin.js';

describe('browser cookie origin checks', () => {
  const app = Fastify({ trustProxy: true });
  const url = '/api/v1/windows/1/close';
  const cookie = 'ozwell_neb_token=owner';
  const host = 'localhost:2069';
  registerAuth(app, { token: 'owner', cookieName: COOKIE_NAMES.neb });
  app.all(url, async req => ({ source: req.authSource }));
  afterAll(() => app.close());

  it.each([
    { origin: 'http://localhost:2070' }, { origin: 'https://localhost:2069' },
    { host: 'neb.example.org', origin: 'http://sibling.example.org' },
    { origin: 'http://other.example.org', 'x-forwarded-host': 'other.example.org' },
    { origin: 'http://localhost:2069/extra' }, { origin: 'null' }, {},
    { authorization: 'Bearer invalid', origin: 'http://localhost:2070' },
  ])('refuses untrusted cookie POSTs before dispatch with %j', async extra => {
    const result = await app.inject({ method: 'POST', url, headers: { host, cookie, ...extra } });
    expect(result.statusCode).toBe(403);
    expect(result.json().error.reason).toBe('permission_denied');
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)('accepts same-origin %s only', async method => {
    const send = (origin: string) => app.inject({ method, url, headers: { host, cookie, origin } });
    expect((await send('http://localhost:2070')).statusCode).toBe(403);
    expect((await send('http://localhost:2069')).json()).toEqual({ source: 'cookie' });
  });

  it('accepts the public HTTPS origin at a TLS terminator preserving Host', async () => {
    const headers = { cookie, host: 'Neb.example.org:443', 'x-forwarded-proto': 'https', origin: 'https://neb.example.org' };
    expect((await app.inject({ method: 'POST', url, headers })).json()).toEqual({ source: 'cookie' });
  });

  it('keeps ordinary GETs working and checks cookie WebSocket upgrades', async () => {
    const get = (extra: Record<string, string>) => app.inject({ url, headers: { host, cookie, ...extra } });
    expect((await get({})).statusCode).toBe(200);
    expect((await get({ upgrade: 'websocket', origin: 'http://localhost:2070' })).statusCode).toBe(403);
    expect((await get({ upgrade: 'websocket', origin: 'http://localhost:2069' })).statusCode).toBe(200);
  });

  it('accepts explicit credentials even when an unrelated Origin and a cookie are present', async () => {
    const headers = { host, cookie, origin: 'https://client.example.org' };
    const post = (extra: Record<string, string>) => app.inject({ method: 'POST', url, headers: { ...headers, ...extra } });
    expect((await post({ authorization: 'Bearer owner' })).json()).toEqual({ source: 'bearer' });
    expect((await post({ 'x-auth-token': 'owner' })).json()).toEqual({ source: 'x-auth-token' });
  });
});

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
