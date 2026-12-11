import type { Env, UserRow } from "../types";
import { deleteSession, getSession } from "../db/sessions";
import { getUserById } from "../db/users";
import { timingSafeEqualAsync } from "../crypto/tokens";

export const SESSION_COOKIE = "ots_session";
export const HOST_SESSION_COOKIE = "__Host-ots_session";
export const CSRF_HEADER = "x-csrf-token";

/**
 * Parse Cookie header safely:
 * - Null-prototype object avoids prototype pollution / key collisions.
 * - First occurrence wins (RFC 6265 sends host-only / most-specific cookies first,
 *   preventing broader parent-domain cookies from shadowing app cookies).
 * - Malformed percent-encoding never throws a 500 URIError.
 */
export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (!k || k in out) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(raw);
    } catch {
      out[k] = raw;
    }
  }
  return out;
}

export function isSecureRequest(
  request: Request,
  env: Pick<Env, "ENVIRONMENT">,
): boolean {
  return new URL(request.url).protocol === "https:" || env.ENVIRONMENT !== "local";
}

export function sessionCookieName(secure: boolean): string {
  return secure ? HOST_SESSION_COOKIE : SESSION_COOKIE;
}

export function getSessionTokenFromCookies(
  cookies: Record<string, string>,
  secure: boolean,
): string | undefined {
  return secure ? cookies[HOST_SESSION_COOKIE] : cookies[SESSION_COOKIE];
}

export function sessionCookieHeader(
  rawSessionToken: string,
  expiresAt: string,
  secure: boolean,
): string {
  const name = sessionCookieName(secure);
  const parts = [
    `${name}=${encodeURIComponent(rawSessionToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  const name = sessionCookieName(secure);
  const parts = [
    `${name}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** Clears both __Host- and legacy session cookie names on sign-out/delete. */
export function clearAllSessionCookies(secure: boolean): string[] {
  const out = [clearSessionCookie(secure)];
  if (secure) {
    out.push(`${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`);
  }
  return out;
}

export interface Authed {
  user: UserRow;
  /** Stored hash ID of the session that should continue (rotated row when rotated). */
  sessionId: string;
  /** Hash ID of the session cookie presented on this request (pre-rotation). */
  presentedSessionId: string;
  /**
   * CSRF token bound to the cookie presented on this request.
   * requireCsrf checks this value so an in-flight call still succeeds
   * when the session token is rotated during the same request.
   */
  csrfSecret: string;
  /**
   * CSRF token the browser should store. Equals csrfSecret unless this
   * response also sets a rotated session cookie, in which case it is the
   * new session's token.
   */
  clientCsrf: string;
  /** Present when the session token was rotated; attach via Set-Cookie. */
  rotatedCookie?: string;
}

interface PendingRotation {
  cookie: string;
  oldId: string;
  oldExpiresAt: string;
  rotatedId: string;
}

const pendingRotations = new WeakMap<Request, PendingRotation>();

function rememberRotatedCookie(request: Request, pending: PendingRotation): void {
  pendingRotations.set(request, pending);
}

/** Drop a rotated cookie that must not be sent (account deletion already wiped rows). */
export function discardPendingSessionCookie(request: Request): void {
  pendingRotations.delete(request);
}

/**
 * Session rotation has to travel with the CSRF token the browser will use next.
 * Deliver the new cookie only when the response body carries clientCsrf
 * (home and /api/me). Otherwise roll the rotation back so the presented
 * session keeps its full lifetime and the existing CSRF token stays valid.
 */
export async function settleSessionRotation(
  request: Request,
  db: D1Database,
  response: Response,
  deliver: boolean,
): Promise<Response> {
  const pending = pendingRotations.get(request);
  if (!pending) return response;
  pendingRotations.delete(request);
  if (deliver) {
    const headers = new Headers(response.headers);
    headers.append("set-cookie", pending.cookie);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  await deleteSession(db, pending.rotatedId);
  await db
    .prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
    .bind(pending.oldExpiresAt, pending.oldId)
    .run();
  return response;
}

export function attachRotatedCookie(response: Response, authed: Authed): Response {
  if (!authed.rotatedCookie) return response;
  const headers = new Headers(response.headers);
  headers.append("set-cookie", authed.rotatedCookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function requireUser(
  request: Request,
  env: Env,
): Promise<Authed | Response> {
  const secure = isSecureRequest(request, env);
  const cookies = parseCookies(request.headers.get("cookie"));
  const rawToken = getSessionTokenFromCookies(cookies, secure);
  if (!rawToken) return jsonError(401, "not signed in");
  const verified = await getSession(env.DB, rawToken, env.SESSION_SECRET);
  if (!verified) return jsonError(401, "session expired");
  const user = await getUserById(env.DB, verified.row.user_id);
  if (!user) return jsonError(401, "user gone");
  const rotatedCookie = verified.rotated
    ? sessionCookieHeader(
        verified.rotated.rawToken,
        verified.rotated.expires_at,
        secure,
      )
    : undefined;
  if (rotatedCookie && verified.rotated) {
    rememberRotatedCookie(request, {
      cookie: rotatedCookie,
      oldId: verified.row.id,
      oldExpiresAt: verified.previousExpiresAt ?? verified.row.expires_at,
      rotatedId: verified.rotated.id,
    });
  }
  return {
    user,
    sessionId: verified.rotated ? verified.rotated.id : verified.row.id,
    presentedSessionId: verified.row.id,
    csrfSecret: verified.csrfToken,
    clientCsrf: verified.rotated?.csrfToken ?? verified.csrfToken,
    rotatedCookie,
  };
}

export async function requireCsrf(
  request: Request,
  csrfSecret: string,
): Promise<Response | null> {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const token = request.headers.get(CSRF_HEADER) ?? "";
  if (!(await timingSafeEqualAsync(token, csrfSecret))) {
    return jsonError(403, "csrf");
  }
  return null;
}

export function requireSameOrigin(
  request: Request,
  env: Pick<Env, "APP_BASE_URL">,
): Response | null {
  if (
    request.method === "GET" ||
    request.method === "HEAD" ||
    request.method === "OPTIONS"
  ) {
    return null;
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite.toLowerCase() === "cross-site") {
    return jsonError(403, "cross-site request blocked");
  }
  const origin = request.headers.get("origin");
  if (origin) {
    let expectedOrigin = new URL(request.url).origin;
    if (env.APP_BASE_URL) {
      try {
        expectedOrigin = new URL(env.APP_BASE_URL).origin;
      } catch {
        // fall back to request origin when APP_BASE_URL is malformed
      }
    }
    if (origin !== expectedOrigin) {
      return jsonError(403, "origin mismatch");
    }
  }
  return null;
}

export function requireAdmin(user: UserRow): Response | null {
  if (user.role !== "admin") return jsonError(403, "admin only");
  return null;
}

export function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export function jsonOk(data: unknown, init: ResponseInit = {}): Response {
  return Response.json(data, init);
}
