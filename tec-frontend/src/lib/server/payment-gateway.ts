import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { fetchWithTimeout } from './fetch-with-timeout';
import { refreshSession, writeRotated, RETRY_AFTER_S, type RefreshOk } from './session-refresh';

/**
 * Single source for authenticated POSTs to the API Gateway from payment BFF
 * routes (create / approve / complete / resolve-incomplete / cancel).
 *
 * Why this exists (ADR-009 follow-up): the resolve/cancel routes used to call
 * the gateway with the raw access token and NO refresh. When the token expired
 * the gateway returned TOKEN_EXPIRED, the incomplete-payment resolver failed,
 * and the pending payment stayed stuck — blocking all new payments. This helper
 * makes every payment mutation:
 *   1. read the access token from the cookie (preferred) or Authorization header
 *   2. attach x-internal-key (the only internal-auth header the gateway accepts)
 *   3. refresh the access token ONCE on 401 and retry — so an expired session
 *      never leaves a payment in a stuck state.
 * The refresh is the shared one (session-refresh.ts, C-1 + C-6): a successful refresh
 * comes back as `rotated`, and the route MUST write it (`respondGateway`); a refused one
 * is 401 SESSION_EXPIRED; a temporary failure is 503 + Retry-After, never a sign-out.
 */
const GATEWAY = process.env.API_GATEWAY_URL ?? '';

export function getAccessToken(req: NextRequest): string | null {
  const cookie = req.cookies.get('tec_access_token')?.value;
  if (cookie) return cookie;
  const h = req.headers.get('authorization') ?? req.headers.get('Authorization');
  return h?.startsWith('Bearer ') ? h.slice(7) : null;
}

export interface GatewayResult {
  ok:      boolean;
  status:  number;
  data:    unknown;
  /** Set when the token was refreshed: the rotated session the response must carry. */
  rotated?: RefreshOk;
  /** Seconds, when the answer is a temporary refresh failure (503). */
  retryAfter?: number;
}

/**
 * POST to the gateway with the user's token + internal key, refreshing the
 * access token once on 401 (expired) and retrying.
 *
 * @param path gateway path including any query string, e.g.
 *             '/api/payment/resolve-incomplete?pi_payment_id=abc'
 */
export async function gatewayPost(
  req:  NextRequest,
  path: string,
  body: Record<string, unknown>,
): Promise<GatewayResult> {
  const token = getAccessToken(req);
  if (!token) return { ok: false, status: 401, data: { error: 'Unauthorized' } };

  const call = (t: string) =>
    fetchWithTimeout(
      `${GATEWAY}${path}`,
      {
        method:  'POST',
        headers: {
          'Content-Type':    'application/json',
          Authorization:     `Bearer ${t}`,
          ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify(body),
      },
      15_000,
    );

  // Once the refresh token is spent, the rotated pair is the only one that works:
  // every result after that point carries it, the failure below included (C-1).
  let rotated: RefreshOk | undefined;
  try {
    let res = await call(token);

    // Expired session → refresh once and retry so the payment never gets stuck.
    if (res.status === 401) {
      const outcome = await refreshSession(req);
      if (outcome.kind === 'refused') {
        return { ok: false, status: 401, data: { error: 'Session expired — please log in again', code: 'SESSION_EXPIRED' } };
      }
      if (outcome.kind === 'unavailable') {
        return {
          ok: false, status: 503, retryAfter: RETRY_AFTER_S,
          data: { error: 'SESSION_REFRESH_UNAVAILABLE', message: 'The session could not be renewed right now. Try again shortly.' },
        };
      }
      rotated = outcome;
      res = await call(outcome.accessToken);
    }

    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data, ...(rotated && { rotated }) };
  } catch {
    return { ok: false, status: 503, data: { error: 'Service unavailable' }, ...(rotated && { rotated }) };
  }
}

/** The route's answer for a `gatewayPost` result: its status and body, the rotated session, Retry-After. */
export function respondGateway(req: NextRequest, r: GatewayResult): NextResponse {
  const res = NextResponse.json(r.data, {
    status: r.status,
    ...(r.retryAfter && { headers: { 'Retry-After': String(r.retryAfter) } }),
  });
  if (r.rotated) writeRotated(res, req, r.rotated);
  return res;
}
