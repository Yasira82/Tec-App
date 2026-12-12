import { z } from 'zod';
import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import { refreshSession, writeRotated, RETRY_AFTER_S, type RefreshOk } from '@/lib/server/session-refresh';

// ══════════════════════════════════════════════════════════════
//  BFF Handler Factory — v3
//  JWT cookie auth + KYC guard + Zod + structured errors
// ══════════════════════════════════════════════════════════════

// ─── Error Model ─────────────────────────────────────────────

export class AppError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
    public readonly code   = 'BAD_REQUEST',
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class UnauthorizedError extends AppError {
  constructor() { super('Unauthorized', 401, 'UNAUTHORIZED'); }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden') { super(message, 403, 'FORBIDDEN'); }
}

export class NotFoundError extends AppError {
  constructor(resource = 'Resource') { super(`${resource} not found`, 404, 'NOT_FOUND'); }
}

// ─── Context ──────────────────────────────────────────────────

export interface BFFContext {
  userId:      string;
  /**
   * The Pi username, from the VERIFIED token — never from the `tec_user` cookie.
   *
   * Some services key their own-scope rows on the Pi username rather than the auth
   * user id (Nexus runs and Intent approvals, for two), so a route that talks to them
   * needs it server-side. Taking it from the cookie would work and would be wrong: the
   * cookie is a convenience copy, while this claim was signed by the auth service and
   * checked three lines above. `null` when the token carries no such claim — a route
   * that needs it must then refuse, not guess (P6).
   */
  piUsername:  string | null;
  kycVerified: boolean;
  requestId:   string;
}

// ─── Auth Extractor ───────────────────────────────────────────

class TokenExpiredError extends AppError {
  constructor() { super('Token expired', 401, 'TOKEN_EXPIRED'); }
}

async function contextFromToken(token: string, req: NextRequest): Promise<BFFContext> {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET not configured');

  try {
    const encoded       = new TextEncoder().encode(secret);
    const { payload }   = await jwtVerify(token, encoded, {
      algorithms: ['HS256'],
    });

    const userId = payload.sub;
    if (!userId) throw new UnauthorizedError();

    const claimedUsername = (payload as Record<string, unknown>).pi_username;

    return {
      userId,
      piUsername:  typeof claimedUsername === 'string' && claimedUsername.trim()
        ? claimedUsername
        : null,
      kycVerified: (payload as Record<string, unknown>).kycVerified === true,
      requestId:   req.headers.get('x-request-id') ?? crypto.randomUUID(),
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Expired is recoverable (server-side refresh below); anything else is not.
    if ((err as { code?: string })?.code === 'ERR_JWT_EXPIRED') throw new TokenExpiredError();
    throw new UnauthorizedError();
  }
}

async function extractContext(req: NextRequest): Promise<BFFContext> {
  // Cookie-independent session transport (C-123 §7): an Authorization header
  // takes precedence — Pi Browser contexts that refuse cookies entirely still
  // authenticate via the in-memory token. Verified with the same JWT_SECRET
  // path as the cookie, so no trust difference.
  const bearer = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
  const cookie = req.cookies.get('tec_access_token')?.value;
  const token  = bearer || cookie;
  if (!token) throw new UnauthorizedError();

  const ctx = await contextFromToken(token, req);
  // Handlers read the token from req.cookies to call the gateway. Give them THE token
  // the context was read from — always, not only when no cookie exists. With both
  // present and naming different accounts (a fresh sign-in held in memory, an older
  // cookie), the handler asked the gateway as the cookie's account for the header's
  // account's data: the owner's profile said one account and his balance read
  // another's wallet (2026-10-09). One request, one identity.
  if (bearer) req.cookies.set('tec_access_token', bearer);
  return ctx;
}

// ─── Server-side token refresh ────────────────────────────────
// The access token lives ~1h and the backend rotates refresh tokens (single-use).
// Refreshing from the BROWSER proved fragile in Pi Browser (the rotated cookie didn't
// persist → "Refresh token already used" → dead session). So the BFF refreshes HERE,
// through the ONE shared refresh (lib/server/session-refresh.ts: single-flight, the
// three outcomes, every rotated cookie — tec_csrf and tec_user included, C-123 §2).
//   ok          → run the handler with the new token; EVERY response carries the pair
//   refused     → 401 TOKEN_EXPIRED, as before
//   unavailable → 503 + Retry-After — never 401: a blip is not a signed-out person (C-6)

class SessionUnavailableError extends AppError {
  constructor() { super('The session could not be renewed right now. Try again shortly.', 503, 'SESSION_REFRESH_UNAVAILABLE'); }
}

// ─── Handler Config ───────────────────────────────────────────

export interface HandlerConfig<TInput, TOutput> {
  schema?:      z.ZodSchema<TInput>;
  requireAuth?: boolean;  // default: true
  requireKYC?:  boolean;  // default: false
  handler: (args: {
    input: TInput;
    ctx:   BFFContext;
    req:   NextRequest;
    /**
     * For a handler whose gateway call answers TOKEN_EXPIRED although the token
     * verified here: refresh once through the shared refresh and get the new token.
     * The rotated session is then set on whatever this route answers. Throws 401
     * TOKEN_EXPIRED when refused, 503 SESSION_REFRESH_UNAVAILABLE when temporary.
     */
    renewSession: () => Promise<string>;
  }) => Promise<TOutput>;
}

// ─── Factory ──────────────────────────────────────────────────

export function createHandler<TInput = Record<string, never>, TOutput = unknown>(
  config: HandlerConfig<TInput, TOutput>,
) {
  return async (req: NextRequest): Promise<Response> => {
    const startMs = Date.now();
    let ctx: BFFContext = { userId: 'anonymous', piUsername: null, kycVerified: false, requestId: crypto.randomUUID() };

    // Set when the access token expired and the gateway gave us a new pair;
    // every response path below must carry these cookies back to the browser.
    let refreshed: RefreshOk | null = null;
    const respond = (body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response => {
      const res = NextResponse.json(body, init);
      if (refreshed) writeRotated(res, req, refreshed);
      return res;
    };
    /** The shared refresh, once per request: the new token, or a 401 / 503 thrown. */
    const renew = async (expired: AppError): Promise<string> => {
      if (refreshed) return refreshed.accessToken;
      const outcome = await refreshSession(req);
      if (outcome.kind === 'refused') throw expired;
      if (outcome.kind === 'unavailable') {
        console.warn('[BFF] refresh unavailable', { path: req.nextUrl.pathname, reason: outcome.reason });
        throw new SessionUnavailableError();
      }
      refreshed = outcome;
      // Handlers read the token from req.cookies — give them the fresh one.
      req.cookies.set('tec_access_token', outcome.accessToken);
      return outcome.accessToken;
    };

    try {
      // 1) Auth — expired token → refresh at the gateway and continue
      if (config.requireAuth !== false) {
        try {
          ctx = await extractContext(req);
        } catch (authErr) {
          if (!(authErr instanceof TokenExpiredError)) throw authErr;
          ctx = await contextFromToken(await renew(authErr), req);
        }
      }

      // 2) KYC guard
      if (config.requireKYC && !ctx.kycVerified) {
        throw new ForbiddenError('KYC_REQUIRED');
      }

      // 3) Parse + validate body
      let input: TInput = {} as TInput;
      if (config.schema) {
        let body: unknown = {};
        try { body = await req.json(); } catch { /* empty body ok */ }
        input = config.schema.parse(body);
      }

      // 4) Execute handler
      const result = await config.handler({
        input, ctx, req,
        renewSession: () => renew(new TokenExpiredError()),
      });

      // 5) Log success
      console.info('[BFF]', {
        path:      req.nextUrl.pathname,
        method:    req.method,
        userId:    ctx.userId,
        requestId: ctx.requestId,
        ms:        Date.now() - startMs,
        status:    200,
      });

      return respond(result, {
        headers: { 'X-Request-Id': ctx.requestId },
      });

    } catch (err) {
      // Zod validation error
      if (err instanceof z.ZodError) {
        console.warn('[BFF] Validation error', {
          path:      req.nextUrl.pathname,
          requestId: ctx.requestId,
          errors:    err.flatten(),
        });
        return respond(
          { error: 'VALIDATION_ERROR', details: err.flatten() },
          { status: 400, headers: { 'X-Request-Id': ctx.requestId } },
        );
      }

      // Known app error
      if (err instanceof AppError) {
        console.warn('[BFF] App error', {
          path:      req.nextUrl.pathname,
          requestId: ctx.requestId,
          code:      err.code,
          message:   err.message,
        });
        return respond(
          { error: err.code, message: err.message },
          {
            status: err.status,
            headers: {
              'X-Request-Id': ctx.requestId,
              ...(err instanceof SessionUnavailableError && { 'Retry-After': String(RETRY_AFTER_S) }),
            },
          },
        );
      }

      /**
       * A deliberate 4xx that did not come through `AppError`.
       *
       * Several routes proxy a service and re-throw its refusal as
       * `Object.assign(new Error(message), { status })` — the obvious shape,
       * and until now a silent one: it is not an `AppError`, so it fell to the
       * branch below and the caller got **500 "Something went wrong"** while
       * the real sentence went only to the server log. A pioneer told "this Pi
       * wallet has already claimed" saw a crash instead, and the difference
       * between those two is the difference between knowing what to do and
       * believing the platform is broken.
       *
       * Only 4xx passes through. A 5xx from an upstream service is not a
       * sentence for a person — it is our failure, and its text can carry
       * internals — so it keeps the generic message below.
       */
      const status = (err as { status?: unknown })?.status;
      if (typeof status === 'number' && status >= 400 && status < 500 && err instanceof Error) {
        console.warn('[BFF] Upstream refusal', {
          path:      req.nextUrl.pathname,
          requestId: ctx.requestId,
          status,
          message:   err.message,
        });
        return respond(
          { error: 'UPSTREAM_REFUSED', message: err.message },
          { status, headers: { 'X-Request-Id': ctx.requestId } },
        );
      }

      // Unknown error
      console.error('[BFF] Unexpected error', {
        path:      req.nextUrl.pathname,
        requestId: ctx.requestId,
        err,
      });
      return respond(
        { error: 'INTERNAL_ERROR', message: 'Something went wrong' },
        { status: 500, headers: { 'X-Request-Id': ctx.requestId } },
      );
    }
  };
}
