import { NextRequest, NextResponse } from 'next/server';
import { refreshSession, sessionUnavailable, writeRotated } from '@/lib/server/session-refresh';

/**
 * The browser's refresh. The spend, its bound (the gateway is known to stall on an
 * upstream blip — an unbounded fetch is killed with the invocation and says nothing,
 * C-96), the three outcomes and the cookies all live in `lib/server/session-refresh.ts`,
 * shared with every other server path that refreshes (C-1 + C-6).
 *
 *   ok          → { token, accountId } + the rotated session cookies
 *   refused     → auth-service's status and body (401: «please sign in again»)
 *   unavailable → 503 + Retry-After. Never 401: a blip is not a signed-out person.
 */
export async function POST(req: NextRequest) {
  try {
    const outcome = await refreshSession(req);

    if (outcome.kind === 'refused') {
      return NextResponse.json(outcome.body ?? {}, { status: outcome.status });
    }
    if (outcome.kind === 'unavailable') {
      console.error('[refresh] unavailable', { reason: outcome.reason });
      return sessionUnavailable({}, outcome.reason);
    }

    // accountId: which account the session belongs to after this refresh — the client
    // reloads onto it when it is not the one on screen (lib-client/pi/account-check.ts).
    const res = NextResponse.json({ token: outcome.accessToken, accountId: outcome.accountId });
    writeRotated(res, req, outcome);
    return res;
  } catch (err) {
    console.error('[refresh] Error:', err);
    return sessionUnavailable();
  }
}
