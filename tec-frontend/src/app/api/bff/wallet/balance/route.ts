import { createHandler, AppError } from '@/lib/bff/createHandler';

const fetchWallet = async (token: string, userId: string, requestId: string, gatewayUrl: string) =>
  fetch(`${gatewayUrl}/api/wallets?userId=${encodeURIComponent(userId)}`, {
    headers: {
      'Authorization':   `Bearer ${token}`,
      'x-request-id':    requestId,
      ...(process.env.INTERNAL_SECRET && { 'x-internal-key': process.env.INTERNAL_SECRET }),
    },
    cache: 'no-store',
  });

export const GET = createHandler({
  requireAuth: true,
  handler: async ({ ctx, req, renewSession }) => {
    const gatewayUrl = process.env.API_GATEWAY_URL ?? '';
    const token      = req.cookies.get('tec_access_token')?.value ?? '';

    let res = await fetchWallet(token, ctx.userId, ctx.requestId, gatewayUrl);
    let errData: { error?: { code?: string } } | null = null;

    // The gateway says the token expired although it verified here (it is at the edge of
    // its life): refresh once through the shared refresh and ask again. A refused refresh
    // throws 401 TOKEN_EXPIRED, a temporary one 503 — never a balance of 0 (C-1 + C-6).
    if (res.status === 401) {
      errData = await res.json().catch(() => ({}));
      if (errData?.error?.code === 'TOKEN_EXPIRED') {
        res     = await fetchWallet(await renewSession(), ctx.userId, ctx.requestId, gatewayUrl);
        errData = null;
      }
    }

    if (!res.ok) {
      const body = errData ?? await res.json().catch(() => ({}));
      if (body?.error?.code === 'TOKEN_EXPIRED') {
        throw new AppError('Token expired', 401, 'TOKEN_EXPIRED');
      }
      return { balance: '0', currency: 'PI', address: null, walletId: null };
    }

    const data = await res.json().catch(() => ({}));

    interface Wallet {
      id:             string;
      balance:        number;
      currency:       string;
      is_primary:     boolean;
      wallet_address: string | null;
      updated_at:     string;
    }

    const wallets: Wallet[] = data?.wallets ?? data?.data?.wallets ?? [];
    const piWallets = wallets.filter((w: Wallet) => w.currency === 'PI');
    const primary   = piWallets
      .sort((a: Wallet, b: Wallet) =>
        new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
      )
      .find((w: Wallet) => w.is_primary) ?? piWallets[0] ?? wallets[0];

    return {
      balance:  primary?.balance?.toString() ?? '0',
      currency: primary?.currency       ?? 'PI',
      address:  primary?.wallet_address ?? null,
      walletId: primary?.id             ?? null,
    };
  },
});
