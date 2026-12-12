// @vitest-environment node
//
// C-2 (tec-core-backend REFRESH_ROTATION_DESIGN.md §5.3): the auth diagnostic never spends
// a refresh token. It used to POST the caller's refresh token to the gateway's refresh — on
// a GET, which the CSRF middleware does not check — so any page could spend a signed-in
// person's single-use token by loading the URL, and their next refresh signed them out.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SignJWT } from 'jose';

const SECRET = 'test-jwt-secret-32-chars-long-xx';
const sign = (claims: Record<string, unknown>, exp: string | number, secret = SECRET) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setSubject('u-1').setIssuedAt().setExpirationTime(exp)
    .sign(new TextEncoder().encode(secret));

const get = (cookies: Record<string, string>) => new NextRequest('http://localhost/api/admin/auth-debug', {
  headers: { cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') },
});

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  delete process.env.JWT_REFRESH_SECRET;
  process.env.API_GATEWAY_URL = 'http://gateway.test';
  fetchSpy = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('admin/auth-debug never spends the refresh token (C-2)', () => {
  it('makes no network call at all, and sets no cookie', async () => {
    const refresh = await sign({ type: 'refresh' }, '7d');
    const res = await (await import('@/app/api/admin/auth-debug/route')).GET(get({ tec_access_token: await sign({}, '1h'), tec_refresh_token: refresh }));
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('reports a local verify of each token, never their values', async () => {
    const access  = await sign({}, '1h');
    const refresh = await sign({ type: 'refresh' }, '7d');
    const res  = await (await import('@/app/api/admin/auth-debug/route')).GET(get({ tec_access_token: access, tec_refresh_token: refresh }));
    const body = await res.json();
    expect(body.access).toMatchObject({ verify: 'OK', expired: false });
    expect(body.refresh).toMatchObject({ verify: 'OK', type: 'refresh', expired: false });
    expect(body.refresh.spent).toMatch(/^unknown/);
    const text = JSON.stringify(body);
    expect(text).not.toContain(access);
    expect(text).not.toContain(refresh);
    expect(text).not.toContain(SECRET);
  });

  it('an expired or foreign-signed token reads FAIL with its reason', async () => {
    const expired = await sign({}, Math.floor(Date.now() / 1000) - 60);
    const foreign = await sign({ type: 'refresh' }, '7d', 'another-secret-32-chars-long-xxxx');
    const body = await (await (await import('@/app/api/admin/auth-debug/route')).GET(get({ tec_access_token: expired, tec_refresh_token: foreign }))).json();
    expect(body.access).toEqual({ verify: 'FAIL', error: 'ERR_JWT_EXPIRED' });
    expect(body.refresh).toMatchObject({ verify: 'FAIL', error: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' });
  });

  it('verifies the refresh token with JWT_REFRESH_SECRET when it is set, and says which secret it used', async () => {
    process.env.JWT_REFRESH_SECRET = 'refresh-secret-32-chars-long-xxxx';
    const refresh = await sign({ type: 'refresh' }, '7d', process.env.JWT_REFRESH_SECRET);
    const body = await (await (await import('@/app/api/admin/auth-debug/route')).GET(get({ tec_refresh_token: refresh }))).json();
    expect(body.refreshVerifiedWith).toBe('JWT_REFRESH_SECRET');
    expect(body.refresh.verify).toBe('OK');
  });

  it('no cookies → presence only, nothing verified, nothing sent', async () => {
    const body = await (await (await import('@/app/api/admin/auth-debug/route')).GET(get({}))).json();
    expect(body).toMatchObject({ accessPresent: false, refreshPresent: false });
    expect(body.access).toBeUndefined();
    expect(body.refresh).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
