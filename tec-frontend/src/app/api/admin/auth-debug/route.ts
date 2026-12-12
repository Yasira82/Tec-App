import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';

/**
 * Diagnostic: why is a session failing? Reports what the Hub can see of the caller's OWN
 * cookies — presence, and a local `jwtVerify` of each token. No token or secret value is
 * returned.
 *
 * It never calls refresh (tec-core-backend REFRESH_ROTATION_DESIGN.md §5.3, C-2). A
 * refresh token is single-use: asking the gateway «is this one still good?» SPENDS it, and
 * the browser is left holding the spent one — the next refresh signs the person out. This
 * route used to do exactly that, on a GET (which the CSRF middleware does not check), so a
 * page on any other site could spend a signed-in person's token by loading this URL.
 *
 * What a local verify cannot tell: whether auth-service has already spent the token (that
 * is in its Redis). Only a refresh answers that, and a refresh spends it — so it is
 * reported as unknown, never asked.
 */

type Verify = { verify: 'OK' | 'FAIL'; error?: string; type?: unknown; exp?: number | null; expired?: boolean | null; secondsSinceExpiry?: number | null };

async function verify(token: string, secret: string): Promise<Verify> {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { algorithms: ['HS256'] });
    const now = Math.floor(Date.now() / 1000);
    const exp = typeof payload.exp === 'number' ? payload.exp : null;
    return { verify: 'OK', type: (payload as Record<string, unknown>).type ?? null, exp, expired: exp === null ? null : exp < now, secondsSinceExpiry: exp === null ? null : now - exp };
  } catch (e) {
    return { verify: 'FAIL', error: (e as { code?: string; name?: string })?.code ?? (e as { name?: string })?.name ?? 'unknown' };
  }
}

export async function GET(req: NextRequest) {
  const access  = req.cookies.get('tec_access_token')?.value;
  const refresh = req.cookies.get('tec_refresh_token')?.value;
  const jwtSecret     = process.env.JWT_SECRET;
  // auth-service signs refresh tokens with JWT_REFRESH_SECRET, falling back to JWT_SECRET.
  const refreshSecret = process.env.JWT_REFRESH_SECRET ?? jwtSecret;

  const out: Record<string, unknown> = {
    accessPresent:       !!access,
    refreshPresent:      !!refresh,
    jwtSecretConfigured: !!jwtSecret,
    refreshVerifiedWith: process.env.JWT_REFRESH_SECRET ? 'JWT_REFRESH_SECRET'
      : jwtSecret ? 'JWT_SECRET (auth-service\'s fallback — FAIL here may only mean auth-service uses its own JWT_REFRESH_SECRET)'
      : 'none',
  };

  if (access && jwtSecret)   out.access  = await verify(access, jwtSecret);
  if (refresh && refreshSecret) {
    out.refresh = {
      ...(await verify(refresh, refreshSecret)),
      spent: 'unknown — only a refresh can tell, and a refresh spends the token; never asked here',
    };
  }

  return NextResponse.json(out, { headers: { 'Cache-Control': 'no-store' } });
}
