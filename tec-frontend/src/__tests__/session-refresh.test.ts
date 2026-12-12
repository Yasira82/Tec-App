// @vitest-environment node
//
// C-1 + C-6 (tec-core-backend `tec-auth-service/docs/REFRESH_ROTATION_DESIGN.md` §5.3).
//
// C-1: every Hub server path that spends a refresh token hands the rotated pair back to
// the browser — a refresh token is single-use, and a browser left holding the spent one
// is refused at its next refresh.
//
// C-6: every such path keeps the three answers apart. Only a REFUSED refresh may end the
// session (401). A 503, a 500 or a timeout is temporary: the route answers 503 with
// Retry-After, never 401, never SESSION_EXPIRED, and clears no cookie.
//
// One block per path in §5.1, plus createHandler (every BFF route built with it), which
// refreshes too and is not in §5.1's table. Each path is run against a fake gateway whose
// refresh answers 401, 503, 500, or times out — and once with a success.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SignJWT } from 'jose';

const JWT_SECRET = 'test-jwt-secret-32-chars-long-xx';
const USER = encodeURIComponent(JSON.stringify({ id: 'u-1', piUsername: 'pioneer' }));

type RefreshMode = 'ok' | '401' | '503' | '500' | 'timeout';
const FAILURES: Exclude<RefreshMode, 'ok'>[] = ['401', '503', '500', 'timeout'];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The gateway's refresh, as auth-service answers it. */
function refreshAnswer(mode: RefreshMode): Promise<Response> {
  switch (mode) {
    case 'ok':      return Promise.resolve(json({ token: 'new-access', refreshToken: 'new-refresh', user: { id: 'u-1' } }));
    case '401':     return Promise.resolve(json({ message: 'Refresh token already used' }, 401));
    case '503':     return Promise.resolve(json({ error: 'unavailable' }, 503));
    case '500':     return Promise.resolve(json({ error: 'boom' }, 500));
    case 'timeout': return Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
  }
}

let calls: string[] = [];
/**
 * A fake gateway. The refresh answers `mode`; every other call answers `first` the first
 * time (normally 401 — the token expired) and `after` once the token is the new one.
 */
function gateway(mode: RefreshMode, first: () => Response, after: () => Response = () => json({ success: true })) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/api/v1/auth/refresh')) return refreshAnswer(mode);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    return auth === 'Bearer new-access' ? after() : first();
  }));
}

const cookieHeader = (c: Record<string, string>) => Object.entries(c).map(([k, v]) => `${k}=${v}`).join('; ');
function post(path: string, cookies: Record<string, string>, body: unknown = {}) {
  return new NextRequest(`http://localhost${path}`, {
    method:  'POST',
    headers: { cookie: cookieHeader(cookies), 'content-type': 'application/json', 'x-csrf-token': 'csrf' },
    body:    JSON.stringify(body),
  });
}
function get(path: string, cookies: Record<string, string>) {
  return new NextRequest(`http://localhost${path}`, { headers: { cookie: cookieHeader(cookies) } });
}

const setCookies = (res: Response) => res.headers.getSetCookie();
const sessionCookieNames = (res: Response) => setCookies(res).map((c) => c.split('=')[0]).filter((n) => n.startsWith('tec_'));

/** The C-6 contract for one failure mode. */
async function expectC6(res: Response, mode: Exclude<RefreshMode, 'ok'>) {
  if (mode === '401') {
    expect(res.status).toBe(401);
    return;
  }
  expect(res.status, `refresh ${mode} must be temporary`).toBe(503);
  expect(res.headers.get('Retry-After')).toBe('5');
  const body = await res.clone().json().catch(() => ({}));
  expect(JSON.stringify(body)).not.toContain('SESSION_EXPIRED');
  expect(sessionCookieNames(res), 'a temporary failure clears no cookie').toEqual([]);
}

/** The C-1 contract: the whole rotated session is on the response. */
function expectRotated(res: Response) {
  const set = setCookies(res);
  for (const name of ['tec_access_token=new-access', 'tec_refresh_token=new-refresh', 'tec_csrf=', 'tec_user=']) {
    expect(set.some((c) => c.startsWith(name)), `${name} on the response`).toBe(true);
  }
  expect(set.find((c) => c.startsWith('tec_refresh_token='))).toMatch(/HttpOnly/i);
}

beforeEach(() => {
  process.env.API_GATEWAY_URL = 'http://gateway.test';
  process.env.JWT_SECRET      = JWT_SECRET;
  process.env.SSO_SECRET      = 'test-sso-secret-32-chars-long-xxx';
  delete process.env.E2E_MODE;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const expiredJwt = () => new SignJWT({ pi_username: 'pioneer' }).setProtectedHeader({ alg: 'HS256' })
  .setSubject('u-1').setIssuedAt(Math.floor(Date.now() / 1000) - 7200).setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
  .sign(new TextEncoder().encode(JWT_SECRET));
const validJwt = () => new SignJWT({ pi_username: 'pioneer' }).setProtectedHeader({ alg: 'HS256' })
  .setSubject('u-1').setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(JWT_SECRET));

const SESSION = { tec_access_token: 'old-access', tec_refresh_token: 'old-refresh', tec_user: USER, tec_csrf: 'csrf' };
const expired401 = () => json({ error: { code: 'TOKEN_EXPIRED' } }, 401);

describe('api/auth/refresh', () => {
  const run = async () => (await import('@/app/api/auth/refresh/route')).POST(post('/api/auth/refresh', SESSION));
  it('ok → token, accountId and every rotated cookie', async () => {
    gateway('ok', expired401);
    const res = await run();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: 'new-access', accountId: 'u-1' });
    expectRotated(res);
  });
  for (const mode of FAILURES) it(`refresh ${mode}`, async () => { gateway(mode, expired401); await expectC6(await run(), mode); });
});

describe('createHandler (every BFF route built with it) — an access token that expired here', () => {
  // GET /api/bff/wallet/balance is a createHandler route; the local verify finds the token expired.
  const run = async () => (await import('@/app/api/bff/wallet/balance/route')).GET(
    get('/api/bff/wallet/balance', { ...SESSION, tec_access_token: await expiredJwt() }));
  const wallets = () => json({ wallets: [{ id: 'w', balance: 3, currency: 'PI', is_primary: true, wallet_address: null, updated_at: '2026-01-01' }] });
  it('ok → the handler runs with the new token, and the response carries the rotated session', async () => {
    gateway('ok', wallets, wallets);
    // The new access token must verify here: auth-service would sign it with the same secret.
    const fresh = await validJwt();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/api/v1/auth/refresh')
        ? json({ token: fresh, refreshToken: 'new-refresh', user: { id: 'u-1' } })
        : wallets()));
    const res = await run();
    expect(res.status).toBe(200);
    expect((await res.json()).balance).toBe('3');
    const set = setCookies(res);
    expect(set.some((c) => c.startsWith(`tec_access_token=${fresh}`))).toBe(true);
    expect(set.some((c) => c.startsWith('tec_refresh_token=new-refresh'))).toBe(true);
    expect(set.some((c) => c.startsWith('tec_csrf='))).toBe(true);   // C-123 §2: renewed WITH tec_csrf
    expect(set.some((c) => c.startsWith('tec_user='))).toBe(true);   // and tec_user
  });
  for (const mode of FAILURES) it(`refresh ${mode}`, async () => { gateway(mode, wallets); await expectC6(await run(), mode); });
});

describe('api/bff/wallet/balance — the gateway says TOKEN_EXPIRED although the token verified', () => {
  const run = async () => (await import('@/app/api/bff/wallet/balance/route')).GET(
    get('/api/bff/wallet/balance', { ...SESSION, tec_access_token: await validJwt() }));
  const wallets = () => json({ wallets: [{ id: 'w', balance: 7, currency: 'PI', is_primary: true, wallet_address: null, updated_at: '2026-01-01' }] });
  it('ok → asks again with the new token; the rotated session goes back', async () => {
    gateway('ok', expired401, wallets);
    const res = await run();
    expect(res.status).toBe(200);
    expect((await res.json()).balance).toBe('7');
    expectRotated(res);
  });
  for (const mode of FAILURES) {
    it(`refresh ${mode} — never a balance of 0`, async () => {
      gateway(mode, expired401);
      const res = await run();
      await expectC6(res, mode);
      expect((await res.json()).balance).toBeUndefined();
    });
  }
});

/** The gateway: the refresh succeeds; the first call is 401; the retry with the new token THROWS. */
function failAfterRefresh() {
  let n = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/api/v1/auth/refresh')) return refreshAnswer('ok');
    n += 1;
    if (n === 1) return json({}, 401);
    throw new Error('socket hang up');
  }));
}

describe('api/payment/create', () => {
  const body = { amount: 1, currency: 'PI', payment_method: 'pi' };
  const run = async () => (await import('@/app/api/payment/create/route')).POST(post('/api/payment/create', SESSION, body));
  it('ok → retried with the new token; the rotated session goes back', async () => {
    gateway('ok', () => json({}, 401), () => json({ payment_id: 'p' }, 201));
    const res = await run();
    expect(res.status).toBe(201);
    expectRotated(res);
  });
  it('a failure AFTER the refresh still carries the rotated session (the spent token is gone)', async () => {
    failAfterRefresh();
    const res = await run();
    expect(res.status).toBe(503);
    expectRotated(res);
  });
  for (const mode of FAILURES) it(`refresh ${mode}`, async () => { gateway(mode, () => json({}, 401)); await expectC6(await run(), mode); });
});

for (const [name, path, extra] of [
  ['cancel', '/api/payment/cancel', {}],
  ['resolve', '/api/payment/resolve', {}],
  ['resolve-incomplete', '/api/payment/resolve-incomplete', {}],
] as const) {
  describe(`api/payment/${name} (lib/server/payment-gateway.ts)`, () => {
    const run = async () => {
      const mod = await import(`@/app/api/payment/${name}/route`);
      return mod.POST(post(path, SESSION, { pi_payment_id: 'pi-1', ...extra }));
    };
    it('ok → retried with the new token; the rotated session goes back', async () => {
      gateway('ok', () => json({}, 401));
      const res = await run();
      expect(res.status).toBe(200);
      expectRotated(res);
    });
    it('a failure AFTER the refresh still carries the rotated session (the spent token is gone)', async () => {
      failAfterRefresh();
      const res = await run();
      expect(res.status).toBe(503);
      expectRotated(res);
    });
    for (const mode of FAILURES) {
      it(`refresh ${mode}`, async () => {
        gateway(mode, () => json({}, 401));
        const res = await run();
        await expectC6(res, mode);
        if (mode === '401') expect((await res.json()).code).toBe('SESSION_EXPIRED');
      });
    }
  });
}

describe('api/payment/approve', () => {
  const run = async () => (await import('@/app/api/payment/approve/route')).POST(
    post('/api/payment/approve', SESSION, { payment_id: 'p-1', pi_payment_id: 'pi-1' }));
  it('ok → retried with the new token; the rotated session goes back (no hop through /api/auth/refresh)', async () => {
    gateway('ok', () => json({}, 401));
    const res = await run();
    expect(res.status).toBe(200);
    expectRotated(res);
    expect(calls.some((u) => u.includes('localhost/api/auth/refresh'))).toBe(false);
  });
  it('a failure AFTER the refresh still carries the rotated session (the spent token is gone)', async () => {
    failAfterRefresh();
    const res = await run();
    expect(res.status).toBe(500);
    expectRotated(res);
  });
  it('piId flow: the create is retried after a refresh, then the approve fails — the rotated session still goes back', async () => {
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/auth/refresh')) return refreshAnswer('ok');
      n += 1;
      if (n === 1) return json({}, 401);                                   // create → 401
      if (n === 2) return json({ data: { payment: { id: 'db-1' } } }, 201); // create retried
      return json({ error: 'approve failed' }, 502);                       // approve fails
    }));
    const res = await (await import('@/app/api/payment/approve/route')).POST(
      post('/api/payment/approve', SESSION, { paymentId: 'pi-2', amount: 1 }));
    expect(res.status).toBe(502);
    expectRotated(res);
  });
  for (const mode of FAILURES) it(`refresh ${mode}`, async () => { gateway(mode, () => json({}, 401)); await expectC6(await run(), mode); });
});

describe('api/auth/sso — a failed refresh never ends the session', () => {
  // The handoff refreshes through the Hub's own /api/auth/refresh and forwards its
  // Set-Cookie (✓ in §5.1). On any failure it continues with the existing token.
  const run = async () => (await import('@/app/api/auth/sso/route')).GET(new NextRequest(
    'http://localhost/api/auth/sso?target=https://life.tecosystem.app/app',
    { headers: { cookie: cookieHeader({ ...SESSION, tec_access_token: await expiredJwt() }) } }));
  const own = (mode: RefreshMode) => vi.stubGlobal('fetch', vi.fn(async () => {
    // The answers /api/auth/refresh gives since C-6: 401 refused; 503 for everything temporary.
    if (mode === 'ok') {
      const r = json({ token: 'new-access' });
      r.headers.append('Set-Cookie', 'tec_refresh_token=new-refresh; Path=/; HttpOnly');
      return r;
    }
    if (mode === 'timeout') throw Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    return json({}, mode === '401' ? 401 : 503);
  }));
  it('ok → forwards the rotated cookies', async () => {
    own('ok');
    const res = await run();
    expect(res.status).toBe(307);
    expect(setCookies(res).some((c) => c.startsWith('tec_refresh_token=new-refresh'))).toBe(true);
  });
  for (const mode of FAILURES) {
    it(`refresh ${mode} → the handoff continues; no cookie cleared`, async () => {
      own(mode);
      const res = await run();
      expect(res.status).toBe(307);
      expect(sessionCookieNames(res)).toEqual([]);
    });
  }
});

describe('the shared refresh itself', () => {
  it('two requests holding the same refresh token spend it once, and both get the same rotated session', async () => {
    gateway('ok', expired401);
    const { refreshSession } = await import('@/lib/server/session-refresh');
    const [a, b] = await Promise.all([refreshSession(post('/x', SESSION)), refreshSession(post('/y', SESSION))]);
    expect(calls.filter((u) => u.includes('/api/v1/auth/refresh'))).toHaveLength(1);
    expect(a).toEqual(b);
  });
  it('only 400, 401 and 403 are refusals; 408, 429 and any status the contract does not name are unavailable', async () => {
    const { refreshSession, resetRefreshFlightsForTests } = await import('@/lib/server/session-refresh');
    for (const [status, kind] of [
      [400, 'refused'], [401, 'refused'], [403, 'refused'],
      [408, 'unavailable'], [429, 'unavailable'], [404, 'unavailable'], [409, 'unavailable'], [422, 'unavailable'], [418, 'unavailable'],
    ] as const) {
      resetRefreshFlightsForTests();
      vi.stubGlobal('fetch', vi.fn(async () => json({}, status)));
      expect((await refreshSession(post('/x', SESSION))).kind, String(status)).toBe(kind);
    }
  });
  it('a 2xx with an access token but NO refresh token is temporary — the rotation contract is broken (review of #334)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ token: 'new-access' })));
    const { refreshSession } = await import('@/lib/server/session-refresh');
    const outcome = await refreshSession(post('/x', SESSION));
    expect(outcome).toEqual({ kind: 'unavailable', reason: 'no_refresh_token_in_response' });
  });
  it('the refresh route, given an access token alone: 503 + Retry-After, no cookie written or cleared', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ token: 'new-access', user: { id: 'u-1' } })));
    const res = await (await import('@/app/api/auth/refresh/route')).POST(post('/api/auth/refresh', SESSION));
    await expectC6(res, '503');
  });
  it('a BFF path, given an access token alone: 503, the old token NOT replaced by a lone access token', async () => {
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/auth/refresh')) return json({ token: 'new-access' });
      n += 1;
      return json({}, 401);
    }));
    const res = await (await import('@/app/api/payment/cancel/route')).POST(post('/api/payment/cancel', SESSION, { pi_payment_id: 'pi-1' }));
    await expectC6(res, '503');
    expect(n).toBe(1);   // no retry with a token that came without its pair
  });
  for (const status of [404, 409] as const) {
    it(`a ${status} from the refresh signs nobody out: 503 + Retry-After, no cookie — the refresh route and a BFF path`, async () => {
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes('/api/v1/auth/refresh') ? json({ error: 'x' }, status) : json({}, 401)));
      await expectC6(await (await import('@/app/api/auth/refresh/route')).POST(post('/api/auth/refresh', SESSION)), '503');
      const { resetRefreshFlightsForTests } = await import('@/lib/server/session-refresh');
      resetRefreshFlightsForTests();
      await expectC6(await (await import('@/app/api/payment/create/route')).POST(
        post('/api/payment/create', SESSION, { amount: 1, currency: 'PI', payment_method: 'pi' })), '503');
    });
  }
  it('a 2xx without a token is temporary, not a refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ data: {} })));
    const { refreshSession } = await import('@/lib/server/session-refresh');
    expect((await refreshSession(post('/x', SESSION))).kind).toBe('unavailable');
  });
  it('no refresh cookie → refused, and nothing is sent', async () => {
    gateway('ok', expired401);
    const { refreshSession } = await import('@/lib/server/session-refresh');
    expect((await refreshSession(post('/x', { tec_access_token: 'a' }))).kind).toBe('refused');
    expect(calls).toEqual([]);
  });
});
