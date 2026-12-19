/**
 * The Hub's own Pi payment (createU2APayment) sends Pi's access token from this
 * app's handshake with approve, so the payment service can check the payer
 * (Tec-core-backend #589). No token in the session → the field is left out.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const session = vi.hoisted(() => ({ token: null as string | null }));

vi.mock('@/lib-client/pi/pi-auth', () => ({
  getAccessToken: vi.fn(() => 'test-token'),
  getStoredUser:  vi.fn(() => ({ id: 'user-123' })),
  waitForPiSDK:   vi.fn(() => Promise.resolve()),
}));

vi.mock('@/lib-client/pi/payment-timeouts', () => ({
  APPROVAL_TIMEOUT_MS:        60000,
  COMPLETION_TIMEOUT_MS:      60000,
  RETRIABLE_STATUS_CODES:     new Set([404, 429]),
  NON_RETRIABLE_STATUS_CODES: new Set([400, 401, 403, 500]),
  MAX_RETRIES:                0,
  RETRY_BASE_DELAY_MS:        0,
}));

vi.mock('@/lib-client/pi/pi-session', () => ({
  piSession: {
    isAuthenticated:     true,
    hasScope:            true,
    ensureAuth:          vi.fn(() => Promise.resolve(true)),
    ensurePaymentsReady: vi.fn(() => Promise.resolve(true)),
    acquirePaymentLock:  vi.fn(() => Promise.resolve(true)),
    releasePaymentLock:  vi.fn(),
    reset:               vi.fn(),
    reInit:              vi.fn(),
    lastError:           null,
    get accessToken(): string | null { return session.token; },
  },
}));

vi.mock('@/lib/request-id', () => ({
  buildHeaders: vi.fn().mockReturnValue({ 'x-request-id': 'test-request-id' }),
}));

import { createU2APayment } from '@/lib-client/pi/pi-payment';

type Callbacks = {
  onReadyForServerApproval: (id: string) => Promise<void>;
  onReadyForServerCompletion: (id: string, txid: string) => Promise<void>;
};

async function approveBody(): Promise<Record<string, unknown>> {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const u = String(url);
    if (u.includes('payment/create'))
      return { ok: true, status: 200, json: async () => ({ data: { id: 'internal-id' } }) } as Response;
    if (u.includes('payment/approve'))
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    if (u.includes('payment/complete'))
      return { ok: true, status: 200, json: async () => ({ success: true, status: 'completed', amount: 1, memo: 'Test' }) } as Response;
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });
  const createPayment = vi.fn();
  (window as unknown as { __TEC_PI_READY: boolean }).__TEC_PI_READY = true;
  (window as unknown as { Pi: unknown }).Pi = { createPayment, authenticate: vi.fn(), init: vi.fn() };

  const p = createU2APayment(1, 'Test');
  await vi.waitFor(() => expect(createPayment).toHaveBeenCalled());
  const cb = createPayment.mock.calls[0][1] as Callbacks;
  await cb.onReadyForServerApproval('pi-pay-1');
  await cb.onReadyForServerCompletion('pi-pay-1', 'txid-abc');
  await p;

  const call = fetchSpy.mock.calls.find(([url]) => String(url).includes('payment/approve'));
  expect(call).toBeDefined();
  return JSON.parse((call![1] as RequestInit).body as string) as Record<string, unknown>;
}

describe('createU2APayment sends the Pi access token with approve', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    session.token = null;
  });

  it('adds pi_access_token from the session when the handshake gave one', async () => {
    session.token = 'pi-token-from-this-app';
    const body = await approveBody();
    expect(body).toEqual({
      payment_id: 'internal-id', pi_payment_id: 'pi-pay-1', pi_access_token: 'pi-token-from-this-app',
    });
  });

  it('leaves the field out when the session holds no token', async () => {
    const body = await approveBody();
    expect(body).toEqual({ payment_id: 'internal-id', pi_payment_id: 'pi-pay-1' });
    expect(body).not.toHaveProperty('pi_access_token');
  });
});
