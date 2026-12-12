import { NextRequest, NextResponse } from 'next/server';
import { randomUUID }                from 'crypto';
import { isE2eMode }                 from '@/lib/server/e2e-mode';
import { fetchWithTimeout }          from '@/lib/server/fetch-with-timeout';
import { networkMetadata }           from '@/lib/pi-network';
import { checkAssetQuota }           from '@/lib/subscription/plan.server';
import { refreshSession, sessionUnavailable, writeRotated, type RefreshOk } from '@/lib/server/session-refresh';

const GATEWAY = process.env.API_GATEWAY_URL ?? '';

const REQUIRED_FIELDS = ['amount', 'currency', 'payment_method'] as const;

function getUserIdFromCookie(req: NextRequest): string | null {
  try {
    const raw = req.cookies.get('tec_user')?.value;
    if (!raw) return null;
    const user = JSON.parse(decodeURIComponent(raw));
    return user?.id ?? user?.uid ?? null;
  } catch { return null; }
}

export async function POST(req: NextRequest) {
  // A header carrying no real token ("Bearer null" / "Bearer undefined" — what a
  // page that cannot read the HttpOnly cookie used to send) is treated as absent,
  // so the session cookie is used instead of a token that cannot authenticate.
  const headerAuth = req.headers.get('authorization') ?? req.headers.get('Authorization');
  const headerToken = headerAuth?.startsWith('Bearer ') ? headerAuth.slice(7).trim() : '';
  const usableHeader = headerToken && headerToken !== 'null' && headerToken !== 'undefined' ? headerAuth : null;
  let authHeader =
    usableHeader ??
    (() => {
      const raw = req.cookies.get('tec_access_token')?.value;
      return raw ? `Bearer ${raw}` : null;
    })();

  if (!authHeader?.startsWith('Bearer ')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const requestId = req.headers.get('x-request-id') ?? randomUUID();
  // Once the refresh token is spent, the rotated pair is the only one that works:
  // EVERY answer after that point carries it, the catch below included (C-1).
  let rotated: RefreshOk | null = null;

  try {
    const body = await req.json();

    const userId = getUserIdFromCookie(req);

    if (!userId) {
      return NextResponse.json(
        { error: 'Cannot resolve userId from session', requestId },
        { status: 401, headers: { 'X-Request-ID': requestId } },
      );
    }

    // A NEW asset paid through the Hub's modal (Mode 1 — Assets' NFT upload sends
    // `product_id: nft:…`) meets the plan's asset cap HERE, before any π moves.
    // The cap was enforced only on /api/assets and /api/assets/provision, which an
    // app-minted NFT never passes: a FREE owner with 65 assets minted a 66th
    // (2026-10-03). Same check, same 402 shape as provision.
    const productId = String((body?.metadata as Record<string, unknown> | undefined)?.product_id ?? '');
    if (productId.startsWith('nft:')) {
      const quota = await checkAssetQuota(authHeader.slice(7), userId);
      if (!quota.allowed) {
        return NextResponse.json(
          {
            error:        `Your ${quota.plan} plan allows up to ${quota.limit} assets. Upgrade to Pro for unlimited assets.`,
            code:         'UPGRADE_REQUIRED',
            requiredPlan: 'PRO',
            limit:        quota.limit,
            owned:        quota.owned,
            requestId,
          },
          { status: 402, headers: { 'X-Request-ID': requestId } },
        );
      }
    }

    const missing = REQUIRED_FIELDS.filter(f => body[f] == null || body[f] === '');
    if (missing.length > 0) {
      return NextResponse.json(
        { error: 'Missing required fields', missing, requestId },
        { status: 400, headers: { 'X-Request-ID': requestId } },
      );
    }

    if (isE2eMode()) {
      return NextResponse.json(
        {
          success: true,
          data: {
            payment_id:     randomUUID(),
            status:         'pending',
            amount:         body.amount,
            currency:       body.currency ?? 'PI',
            payment_method: body.payment_method,
          },
          requestId,
        },
        { status: 201, headers: { 'X-Request-ID': requestId } },
      );
    }

    const idempotencyKey = randomUUID();

    /**
     * Which Pi network this payment settles on.
     *
     * This is THE Hub payment route — `pi-payment.ts`, `useExternalPayment`
     * (Mode 1, every other app's Hub modal), mint and checkout all post here.
     * `/api/bff/payment/create` is the ADR-009-shaped sibling and no production
     * code calls it, so a guard placed only there guards nothing.
     *
     * Derived from THIS route's own Host header: the Hub's Mainnet host and its
     * paired Testnet host are one deployment, and `NEXT_PUBLIC_*` is inlined at
     * build time, so an env var cannot tell them apart. Present only when true,
     * so a Mainnet payment's payload is byte-identical to what it always was.
     *
     * A client-sent `testnet` is REMOVED, not overwritten. On the Mainnet host
     * the derived object is EMPTY, so spreading it over the caller's bag
     * overwrites nothing and the claim survives — and payment-service reads
     * exactly this field to choose which Pi API key approves the payment
     * (`piTargetOf`), while commerce reads it to decide whether to grant PRO.
     * A caller that could set it could pay with free Test-Pi and have a
     * consumer grant something real.
     */
    const { metadata: clientMetadata, ...restOfBody } = body as Record<string, unknown>;
    const { testnet: _clientTestnet, ...callerMetadata } =
      (clientMetadata ?? {}) as Record<string, unknown>;

    // Built ONCE. The 401-refresh path below re-sends, and two literals is how
    // a retry quietly stops carrying what the first attempt carried.
    const upstreamBody = JSON.stringify({
      ...restOfBody,
      userId,
      metadata: { ...callerMetadata, ...networkMetadata(req.headers.get('host')) },
    });

    let res = await fetchWithTimeout(`${GATEWAY}/api/v1/payments/create`, {
      method:  'POST',
      headers: {
        'Content-Type':    'application/json',
        Authorization:     authHeader,
        ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
        'Idempotency-Key': idempotencyKey,
        'X-Request-ID':    requestId,
      },
      body: upstreamBody,
    });

    // 401 → refresh once (the shared refresh, C-1 + C-6) and try again. The rotated
    // session goes back on THIS response; a temporary failure is 503, never a sign-out.
    if (res.status === 401) {
      const outcome = await refreshSession(req);
      if (outcome.kind === 'unavailable') {
        console.error('[create] refresh unavailable', { reason: outcome.reason, requestId });
        return sessionUnavailable({ 'X-Request-ID': requestId });
      }

      if (outcome.kind === 'ok') {
        rotated = outcome;
        authHeader = `Bearer ${outcome.accessToken}`;
        res = await fetchWithTimeout(`${GATEWAY}/api/v1/payments/create`, {
          method:  'POST',
          headers: {
            'Content-Type':    'application/json',
            Authorization:     authHeader,
            ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
            'Idempotency-Key': idempotencyKey,
            'X-Request-ID':    requestId,
          },
          body: upstreamBody,
        });
      } else {
        return NextResponse.json(
          { error: 'Session expired — please login again' },
          { status: 401, headers: { 'X-Request-ID': requestId } },
        );
      }
    }

    const data = await res.json().catch(() => ({}));

    const out = NextResponse.json(data, {
      status:  res.status,
      headers: { 'X-Request-ID': requestId },
    });
    if (rotated) writeRotated(out, req, rotated);
    return out;
  } catch (err) {
    console.error('[create] error:', err);
    const out = NextResponse.json(
      { error: 'Service unavailable', requestId },
      { status: 503, headers: { 'X-Request-ID': requestId } },
    );
    if (rotated) writeRotated(out, req, rotated);
    return out;
  }
}
