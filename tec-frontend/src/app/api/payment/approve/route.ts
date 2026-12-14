import { NextRequest, NextResponse } from 'next/server';
import { randomUUID }                from 'crypto';
import { isE2eMode }                 from '@/lib/server/e2e-mode';
import { fetchWithTimeout }          from '@/lib/server/fetch-with-timeout';
import { refreshSession, sessionUnavailable, writeRotated, type RefreshOk } from '@/lib/server/session-refresh';

const GATEWAY = process.env.API_GATEWAY_URL ?? '';

function getUserIdFromCookie(req: NextRequest): string | null {
  try {
    const raw = req.cookies.get('tec_user')?.value;
    if (!raw) return null;
    const user = JSON.parse(decodeURIComponent(raw));
    return user?.id ?? user?.uid ?? null;
  } catch { return null; }
}

export async function POST(req: NextRequest) {
  // Once the refresh token is spent, the rotated pair is the only one that works:
  // EVERY answer after that point carries it (C-1). `respond` is the only way out.
  let rotated: RefreshOk | null = null;
  const respond = (body: unknown, init?: { status?: number }) => {
    const res = NextResponse.json(body, init);
    if (rotated) writeRotated(res, req, rotated);
    return res;
  };
  /** The shared refresh (C-6): the new token; a 401 or 503 answer to return instead. */
  const renew = async (): Promise<string | NextResponse> => {
    const outcome = await refreshSession(req);
    if (outcome.kind === 'refused') return NextResponse.json({ error: 'Session expired' }, { status: 401 });
    if (outcome.kind === 'unavailable') {
      console.error('[approve] refresh unavailable', { reason: outcome.reason });
      return sessionUnavailable();
    }
    rotated = outcome;
    return outcome.accessToken;
  };

  try {
    let authHeader =
      req.headers.get('Authorization') ??
      req.headers.get('authorization') ??
      (() => {
        const raw = req.cookies.get('tec_access_token')?.value;
        return raw ? `Bearer ${raw}` : null;
      })();

    if (!authHeader?.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const { payment_id, paymentId, pi_payment_id } = body;

    // Pi's access token from Pi.authenticate in this app, so the payment service can
    // check (Pi /v2/me) that the Pioneer paying is the signed-in account
    // (Tec-core-backend #589). Optional until every client sends it; passed through
    // to approve only, never stored or logged here.
    const piToken: unknown = body?.pi_access_token;
    if (piToken !== undefined && (typeof piToken !== 'string' || piToken.length < 1 || piToken.length > 4096)) {
      return NextResponse.json({ error: 'Invalid pi_access_token' }, { status: 400 });
    }
    const piTokenField = typeof piToken === 'string' ? { pi_access_token: piToken } : {};

    // ✅ لو payment_id موجود → approve بس (الـ flow القديم)
    if (payment_id) {
      if (isE2eMode()) {
        return NextResponse.json({ success: true, data: { payment_id, status: 'approved' } });
      }
      let res = await fetchWithTimeout(`${GATEWAY}/api/v1/payments/approve`, {
        method: 'POST',
        headers: {
          'Content-Type':    'application/json',
          Authorization:     authHeader,
          ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify({ payment_id, pi_payment_id, ...piTokenField }),
      });
      if (res.status === 401) {
        const t = await renew();
        if (typeof t !== 'string') return t;
        authHeader = `Bearer ${t}`;
        res = await fetchWithTimeout(`${GATEWAY}/api/v1/payments/approve`, {
          method: 'POST',
          headers: {
            'Content-Type':    'application/json',
            Authorization:     authHeader,
            ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
            'Idempotency-Key': randomUUID(),
          },
          body: JSON.stringify({ payment_id, pi_payment_id, ...piTokenField }),
        });
      }
      const data = await res.json().catch(() => ({}));
      return respond(data, { status: res.status });
    }

    // ✅ لو paymentId (Pi ID) بس — create + approve
    const piId = paymentId ?? pi_payment_id;
    if (!piId) {
      return NextResponse.json({ error: 'Missing payment_id or paymentId' }, { status: 400 });
    }

    const userId = getUserIdFromCookie(req);
    const amount = body.amount ?? 1;

    if (isE2eMode()) {
      const fakeId = randomUUID();
      return NextResponse.json({ success: true, data: { payment_id: fakeId, status: 'approved' }, payment_id: fakeId });
    }

    // Step 1: Create
    let createRes = await fetchWithTimeout(`${GATEWAY}/api/v1/payments/create`, {
      method: 'POST',
      headers: {
        'Content-Type':    'application/json',
        Authorization:     authHeader,
        ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
        'Idempotency-Key': `create-${piId}`,
      },
      body: JSON.stringify({
        userId,
        amount,
        currency: 'PI',
        payment_method: 'pi',
        metadata: { pi_payment_id: piId },
      }),
    });

    if (createRes.status === 401) {
      const t = await renew();
      if (typeof t !== 'string') return t;
      authHeader = `Bearer ${t}`;
      createRes = await fetchWithTimeout(`${GATEWAY}/api/v1/payments/create`, {
        method: 'POST',
        headers: {
          'Content-Type':    'application/json',
          Authorization:     authHeader,
          ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
          'Idempotency-Key': `create-${piId}`,
        },
        body: JSON.stringify({
          userId, amount, currency: 'PI', payment_method: 'pi',
          metadata: { pi_payment_id: piId },
        }),
      });
    }

    const createData = await createRes.json().catch(() => ({}));
    if (!createRes.ok) return respond(createData, { status: createRes.status });

    const dbPaymentId = createData?.data?.payment?.id
      ?? createData?.data?.id
      ?? createData?.payment?.id
      ?? createData?.id;

    if (!dbPaymentId) return respond({ error: 'Failed to get payment ID' }, { status: 500 });

    // Step 2: Approve
    const approveRes = await fetchWithTimeout(`${GATEWAY}/api/v1/payments/approve`, {
      method: 'POST',
      headers: {
        'Content-Type':    'application/json',
        Authorization:     authHeader,
        ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
        'Idempotency-Key': `approve-${piId}`,
      },
      body: JSON.stringify({ payment_id: dbPaymentId, pi_payment_id: piId, ...piTokenField }),
    });

    const approveData = await approveRes.json().catch(() => ({}));
    return respond(
      { ...approveData, payment_id: dbPaymentId },
      { status: approveRes.status },
    );
  } catch (error) {
    console.error('[approve] error:', error);
    return respond({ error: 'Internal Server Error' }, { status: 500 });
  }
}
