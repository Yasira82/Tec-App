import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { withAccountId } from '@/lib/auth/account-id';

/**
 * The ONE server-side refresh of a Hub session (tec-core-backend
 * `tec-auth-service/docs/REFRESH_ROTATION_DESIGN.md` §5.3, C-1 + C-6).
 *
 * Every Hub server path that spends a refresh token goes through here:
 * `api/auth/refresh`, `createHandler` (every BFF route built with it),
 * `api/payment/create`, `api/payment/approve`, `lib/server/payment-gateway.ts`
 * (`payment/cancel`, `payment/resolve`, `payment/resolve-incomplete`) and
 * `api/bff/wallet/balance`.
 *
 * C-1: a refresh token is single-use. A path that spends one and does not hand the
 * rotated pair back to the browser leaves the browser with a spent token, and the next
 * refresh is refused. So a successful refresh returns everything the response must
 * set, and `writeRotated` sets all of it: the access token, the refresh token, a new
 * `tec_csrf` and `tec_user` (C-123 §2: a refresh renews the token WITH `tec_user` and
 * `tec_csrf`).
 *
 * C-6: there are three outcomes, kept apart.
 *   ok          2xx carrying BOTH a non-empty access token and a non-empty refresh token —
 *               the session goes on with the rotated pair.
 *   refused     auth-service refused the token: 401, 400 or 403 — exactly these three.
 *               Only this may end the session.
 *   unavailable everything else: 5xx, 408, 429, any status the contract does not name
 *               (404, 409, 422, …), a timeout, a network failure, or a 2xx without BOTH
 *               tokens. A status nobody defined is not a refusal of the token, and must
 *               not sign a person out (review of #334).
 *               A 2xx with an access token and no refresh token breaks the rotation contract:
 *               the old refresh token is spent, and accepting it would leave the browser
 *               holding the spent one (review of #334).
 *               Temporary: never 401, never `SESSION_EXPIRED`, no cookie cleared — the
 *               caller answers 503 with `Retry-After` (`sessionUnavailable`).
 *
 * Single-flight per refresh-token value (moved here from createHandler): the Hub fires
 * several requests at once, and without it each would spend the SAME single-use token
 * and all but one would be refused. The outcome — the new `tec_csrf` included — is
 * shared by every request that asked, so they all set the same cookies.
 */

const GATEWAY_TIMEOUT_MS = 8_000;
/** How long a finished outcome is reused by stragglers holding the old token. */
const REUSE_MS = 5_000;
export const RETRY_AFTER_S = 5;

export interface RefreshOk {
  kind:         'ok';
  accessToken:  string;
  /** Required: auth-service always rotates (tec-auth-service `refreshToken()`), so a pair or nothing. */
  refreshToken: string;
  csrf:         string;
  /** The account the new tokens are for (auth-service may move a duplicate's session). */
  accountId:    string | null;
}
export interface RefreshRefused     { kind: 'refused'; status: number; body: unknown }
export interface RefreshUnavailable { kind: 'unavailable'; reason: string }
export type RefreshOutcome = RefreshOk | RefreshRefused | RefreshUnavailable;

const inflight = new Map<string, Promise<RefreshOutcome>>();

/** For tests only: forget every in-flight and reused outcome. */
export function resetRefreshFlightsForTests(): void { inflight.clear(); }

/** The only answers that refuse the token. Every other non-2xx is unavailable (fail safe: no sign-out). */
const REFUSED = new Set([400, 401, 403]);

async function spend(refreshToken: string, timeoutMs: number): Promise<RefreshOutcome> {
  // No gateway configured → a relative URL, which fetch refuses on the server → unavailable.
  const gateway = process.env.API_GATEWAY_URL ?? '';

  let res: Response;
  try {
    res = await fetch(`${gateway}/api/v1/auth/refresh`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${refreshToken}` },
      cache:   'no-store',
      signal:  AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return { kind: 'unavailable', reason: reason.slice(0, 200) };
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    if (REFUSED.has(res.status)) return { kind: 'refused', status: res.status, body: data };
    return { kind: 'unavailable', reason: `gateway_${res.status}` };
  }

  const accessToken = data.token ?? data.accessToken ?? data.tokens?.accessToken
    ?? data.data?.token ?? data.data?.accessToken ?? null;
  if (typeof accessToken !== 'string' || !accessToken) {
    return { kind: 'unavailable', reason: 'no_token_in_response' };
  }
  const refresh = data.refreshToken ?? data.tokens?.refreshToken ?? data.data?.refreshToken ?? null;
  if (typeof refresh !== 'string' || !refresh) {
    return { kind: 'unavailable', reason: 'no_refresh_token_in_response' };
  }
  const accountId = data.user?.id ?? data.data?.user?.id ?? null;
  return {
    kind:         'ok',
    accessToken,
    refreshToken: refresh,
    csrf:         randomUUID(),
    accountId:    typeof accountId === 'string' && accountId ? accountId : null,
  };
}

/**
 * Spend the request's refresh token once at the gateway. No refresh cookie → refused
 * (there is nothing that could renew the session).
 */
export function refreshSession(req: NextRequest, timeoutMs = GATEWAY_TIMEOUT_MS): Promise<RefreshOutcome> {
  const refreshToken = req.cookies.get('tec_refresh_token')?.value;
  if (!refreshToken) {
    return Promise.resolve({ kind: 'refused', status: 401, body: { error: 'No refresh token found' } });
  }
  const existing = inflight.get(refreshToken);
  if (existing) return existing;

  const attempt = spend(refreshToken, timeoutMs);
  inflight.set(refreshToken, attempt);
  attempt.finally(() => { setTimeout(() => inflight.delete(refreshToken), REUSE_MS); });
  return attempt;
}

// sameSite:'none' — embedded Pi Browser rejects 'lax' cookies (July 2026 outage; C-123).
const COOKIE = { secure: true, sameSite: 'none' as const, partitioned: true, path: '/' };

/** Set the rotated session on `res`: access token, refresh token, `tec_csrf`, `tec_user`. */
export function writeRotated(res: NextResponse, req: NextRequest, ok: RefreshOk): void {
  res.cookies.set('tec_access_token', ok.accessToken, { ...COOKIE, httpOnly: false, maxAge: 60 * 60 * 24 });
  res.cookies.set('tec_csrf', ok.csrf, { ...COOKIE, httpOnly: false, maxAge: 60 * 60 * 24 });
  // Copied from the request, never invented — no cookie in, no cookie out (C-13 §1).
  // The one change: the account auth-service moved the session to (#395/#396).
  const user = withAccountId(req.cookies.get('tec_user')?.value, ok.accountId);
  if (user) res.cookies.set('tec_user', user, { ...COOKIE, httpOnly: false, maxAge: 60 * 60 * 24 });
  res.cookies.set('tec_refresh_token', ok.refreshToken, { ...COOKIE, httpOnly: true, maxAge: 60 * 60 * 24 * 7 });
}

/**
 * The answer for a temporary refresh failure: 503, `Retry-After`, never a sign-out.
 * `reason` (bounded, from `RefreshUnavailable`) names the hop that failed, for the refresh
 * route whose caller has always been told which hop died.
 */
export function sessionUnavailable(extraHeaders: Record<string, string> = {}, reason?: string): NextResponse {
  return NextResponse.json(
    {
      error: 'SESSION_REFRESH_UNAVAILABLE',
      message: 'The session could not be renewed right now. Try again shortly.',
      ...(reason && { reason: reason.slice(0, 200) }),
    },
    { status: 503, headers: { 'Retry-After': String(RETRY_AFTER_S), ...extraHeaders } },
  );
}
