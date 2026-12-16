import type { BusyInterval, Env, UserRow } from "./types";
import {
  buildGoogleAuthUrl,
  CALENDAR_SCOPES,
  missingCalendarScopes,
  tokenCanCreateEvents,
  tokenCanListCalendars,
  exchangeCode,
  fetchUserInfo,
  generatePkce,
  IDENTITY_SCOPES,
  newOAuthState,
  revokeGoogleToken,
  verifyGoogleIdToken,
} from "./auth/google";
import {
  buildOAuthStateCookieHeader,
  clearOAuthStateCookieHeaders,
  OAUTH_CAL_STATE_COOKIE,
  OAUTH_LOGIN_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SECONDS,
  readOAuthStateCookie,
  sealOAuthState,
  verifyOAuthState,
} from "./auth/oauth-state";
import {
  createSession,
  deleteSession,
  deleteSessionsForUser,
  getSession,
} from "./db/sessions";
import {
  countAdmins,
  getUserByEmail,
  getUserById,
  listUsers,
  markLogin,
  normalizeEmail,
  removeUser,
  setShareWindow,
  writeAudit,
} from "./db/users";
import {
  deleteRefreshToken,
  loadRefreshToken,
  loadTokenScopes,
  markTokenExpired,
  markTokenRevoked,
  storeRefreshToken,
} from "./db/tokens";
import {
  getSelectedCalendars,
  replaceSelectedCalendars,
} from "./db/calendars";
import { listGroupMemberIds } from "./db/groups";
import { handleAdmin } from "./admin/routes";
import { syncAccessFromDb } from "./access/sync";
import { findSharedSlots } from "./freebusy/intersect";
import { buildAvailabilityGrid, includedDayKeys } from "./freebusy/heatmap";
import { getHeatmapSettings } from "./db/heatmap-settings";
import {
  GoogleTokenExpiredError,
  GoogleTokenRevokedError,
  queryFreeBusy,
  refreshAccessToken,
} from "./calendar/freebusy-client";
import {
  clipRangeToShare,
  normalizeShareWindow,
  shareBounds,
  unsharedMasks,
} from "./calendar/share-window";
import { createCalendarEvent, deleteCalendarEvent } from "./calendar/events";
import {
  defaultCalendarSelection,
  listCalendars,
} from "./calendar/calendar-list";
import {
  assertCanFindSlots,
  assertSelectedPeopleForBusy,
  mergeSelectedUserIds,
} from "./slots/resolve";
import {
  clearAllSessionCookies,
  discardPendingSessionCookie,
  CSRF_HEADER,
  getSessionTokenFromCookies,
  isSecureRequest,
  jsonError,
  jsonOk,
  parseCookies,
  requireCsrf,
  requireSameOrigin,
  requireUser,
  sessionCookieHeader,
  settleSessionRotation,
  type Authed,
} from "./middleware/session";
import { applySecurityHeaders } from "./middleware/headers";
import { timingSafeEqualAsync } from "./crypto/tokens";
import {
  adminPage,
  calendarsPage,
  deletePage,
  escapeHtml,
  homePage,
  htmlPage,
  noticePage,
  toViewer,
} from "./ui/pages";

function oauthSigningSecret(env: Env): string {
  return env.SESSION_SECRET || env.GOOGLE_CLIENT_SECRET;
}

function isSecureOrigin(url: URL, env: Env): boolean {
  return url.protocol === "https:" || env.ENVIRONMENT !== "local";
}

function withClearedOAuthCookie(
  res: Response,
  baseName: string,
  secure: boolean,
  status?: number,
): Response {
  const headers = new Headers(res.headers);
  for (const cookie of clearOAuthStateCookieHeaders(baseName, secure)) {
    headers.append("set-cookie", cookie);
  }
  return new Response(res.body, {
    status: status ?? res.status,
    statusText: res.statusText,
    headers,
  });
}

async function loadUserBusy(
  env: Env,
  user: UserRow,
  rangeStart: Date,
  rangeEnd: Date,
  now = new Date(),
  options?: { unsharedIfDisconnected?: boolean },
): Promise<
  | {
      busy: BusyInterval[];
      shareFrom: string | null;
      shareUntil: string | null;
      unshared?: boolean;
      expired?: boolean;
    }
  | Response
> {
  if (options?.unsharedIfDisconnected && user.token_status !== "ok") {
    return {
      busy: [],
      shareFrom: null,
      shareUntil: null,
      unshared: true,
      expired: user.token_status === "expired" || user.token_status === "revoked",
    };
  }
  const window = normalizeShareWindow(user.share_window);
  const bounds = shareBounds(window, now);
  const shareFrom = window === "full" ? null : bounds.from.toISOString();
  const shareUntil = bounds.until ? bounds.until.toISOString() : null;
  const clip = clipRangeToShare(rangeStart, rangeEnd, bounds);
  const hidden = unsharedMasks(rangeStart, rangeEnd, bounds);
  if (!clip) {
    return { busy: hidden, shareFrom, shareUntil };
  }
  const refresh = await loadRefreshToken(
    env.DB,
    user.id,
    env.TOKEN_ENCRYPTION_KEY,
    env.TOKEN_ENCRYPTION_KEY_PREVIOUS,
  );
  if (!refresh) {
    if (options?.unsharedIfDisconnected) {
      return { busy: [], shareFrom: null, shareUntil: null, unshared: true };
    }
    return jsonError(400, `missing token: ${user.email}`);
  }
  let access: string;
  try {
    access = await refreshAccessToken(
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_CLIENT_SECRET,
      refresh,
    );
  } catch (err) {
    if (err instanceof GoogleTokenExpiredError) {
      console.error("google refresh token rejected", {
        userId: user.id,
        status: err.status,
        googleError: err.googleError,
      });
      await markTokenExpired(env.DB, user.id);
      if (options?.unsharedIfDisconnected) {
        return { busy: [], shareFrom: null, shareUntil: null, unshared: true, expired: true };
      }
      return jsonError(
        400,
        `Google Calendar access expired for ${user.email}. They need to reconnect Google Calendar.`,
      );
    }
    if (err instanceof GoogleTokenRevokedError) {
      await markTokenRevoked(env.DB, user.id);
      if (options?.unsharedIfDisconnected) {
        return { busy: [], shareFrom: null, shareUntil: null, unshared: true, expired: true };
      }
      return jsonError(400, `calendar access revoked or expired for ${user.email}`);
    }
    console.error("google refresh failed", {
      userId: user.id,
      message: err instanceof Error ? err.message : String(err),
    });
    if (options?.unsharedIfDisconnected) {
      return { busy: [], shareFrom: null, shareUntil: null, unshared: true };
    }
    throw err;
  }
  const cals = await getSelectedCalendars(env.DB, user.id);
  const ids = cals.map((c) => c.calendar_id);
  if (!ids.length) ids.push("primary");
  let visible: BusyInterval[];
  try {
    visible = await queryFreeBusy({
      timeMin: clip.start.toISOString(),
      timeMax: clip.end.toISOString(),
      calendarIds: ids,
      accessToken: access,
    });
  } catch (err) {
    console.error("google freeBusy failed", {
      userId: user.id,
      message: err instanceof Error ? err.message : String(err),
    });
    if (options?.unsharedIfDisconnected) {
      return { busy: [], shareFrom: null, shareUntil: null, unshared: true };
    }
    throw err;
  }
  return { busy: [...visible, ...hidden], shareFrom, shareUntil };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      const deliverRotation =
        request.method === "GET" && (path === "/" || path === "/api/me");
      const res = await settleSessionRotation(
        request,
        env.DB,
        await handle(request, env),
        deliverRotation,
      );
      return applySecurityHeaders(res, request, env);
    } catch (err) {
      console.error("unhandled", err instanceof Error ? err.message : err);
      return applySecurityHeaders(jsonError(500, "internal error"), request, env);
    }
  },
};

async function readLogoutCsrf(request: Request): Promise<string> {
  const header = request.headers.get(CSRF_HEADER);
  if (header) return header;
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    const text = await request.text();
    const params = new URLSearchParams(text);
    return params.get("csrf") ?? "";
  }
  return "";
}

async function handle(request: Request, env: Env): Promise<Response> {
  if (env.ENVIRONMENT === "production" && env.ALLOW_PRODUCTION !== "true") {
    return jsonError(503, "production disabled until Eric approves");
  }

  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/health" && request.method === "GET") {
    return jsonOk({ ok: true });
  }

  if (path === "/" && request.method === "GET") {
    const secure = isSecureRequest(request, env);
    const cookies = parseCookies(request.headers.get("cookie"));
    const sid = getSessionTokenFromCookies(cookies, secure);
    if (!sid) return homePage({ appName: env.APP_NAME, signedIn: false });
    const authed = await requireUser(request, env);
    if (authed instanceof Response) {
      return homePage({ appName: env.APP_NAME, signedIn: false });
    }
    return homePage({
      appName: env.APP_NAME,
      signedIn: true,
      email: authed.user.email,
      name: authed.user.name,
      role: authed.user.role,
      calendarOk: authed.user.token_status === "ok",
      isGuest: authed.user.role === "guest",
      timeZone: env.DEFAULT_TIMEZONE,
      csrf: authed.clientCsrf,
    });
  }

  if (path === "/auth/google/start" && request.method === "GET") {
    const state = newOAuthState();
    const nonce = newOAuthState();
    const pkce = await generatePkce();
    const redirectUri = `${env.APP_BASE_URL}/auth/google/callback`;
    const loc = buildGoogleAuthUrl({
      clientId: env.GOOGLE_CLIENT_ID,
      redirectUri,
      scopes: IDENTITY_SCOPES,
      state,
      nonce,
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: pkce.codeChallengeMethod,
    });
    const sealed = await sealOAuthState(
      {
        state,
        codeVerifier: pkce.codeVerifier,
        nonce,
        exp: Date.now() + OAUTH_STATE_MAX_AGE_SECONDS * 1000,
      },
      oauthSigningSecret(env),
    );
    const secure = isSecureOrigin(url, env);
    // Response.redirect() headers are immutable (compat date 2026-11-05),
    // so appending Set-Cookie throws and the top-level catch returns 500.
    const headers = new Headers({ location: loc });
    headers.append(
      "set-cookie",
      buildOAuthStateCookieHeader(OAUTH_LOGIN_STATE_COOKIE, sealed, secure),
    );
    return new Response(null, { status: 302, headers });
  }

  if (path === "/auth/google/callback" && request.method === "GET") {
    const secure = isSecureOrigin(url, env);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const cookies = parseCookies(request.headers.get("cookie"));
    const verifiedState = await verifyOAuthState(
      readOAuthStateCookie(cookies, OAUTH_LOGIN_STATE_COOKIE, secure),
      state,
      oauthSigningSecret(env),
    );
    if (!code || !verifiedState) {
      return withClearedOAuthCookie(
        htmlPage(
          "Sign-in failed",
          `<h1>Sign-in failed</h1><p class="banner banner-bad">Invalid or expired OAuth state. Start again from the home page.</p><p><a class="btn" href="/">Home</a></p>`,
          env.APP_NAME,
        ),
        OAUTH_LOGIN_STATE_COOKIE,
        secure,
        400,
      );
    }
    const redirectUri = `${env.APP_BASE_URL}/auth/google/callback`;
    const tokens = await exchangeCode(
      env,
      code,
      redirectUri,
      fetch,
      verifiedState.codeVerifier,
    );
    if (!tokens.id_token) {
      return withClearedOAuthCookie(
        htmlPage(
          "Sign-in failed",
          `<p class="error">Missing OIDC identity token.</p>`,
          env.APP_NAME,
        ),
        OAUTH_LOGIN_STATE_COOKIE,
        secure,
        400,
      );
    }
    const idClaims = await verifyGoogleIdToken(tokens.id_token, {
      clientId: env.GOOGLE_CLIENT_ID,
      expectedNonce: verifiedState.nonce,
    });
    const info = await fetchUserInfo(tokens.access_token);
    if (
      info.sub !== idClaims.sub ||
      normalizeEmail(info.email) !== normalizeEmail(idClaims.email)
    ) {
      return withClearedOAuthCookie(
        htmlPage(
          "Sign-in failed",
          `<p class="error">Identity mismatch.</p>`,
          env.APP_NAME,
        ),
        OAUTH_LOGIN_STATE_COOKIE,
        secure,
        403,
      );
    }
    const email = normalizeEmail(idClaims.email);
    const user = await getUserByEmail(env.DB, email);
    if (!user) {
      await writeAudit(env, {
        action: "sign_in_denied",
        targetEmail: email,
      });
      return withClearedOAuthCookie(
        htmlPage(
          "Not invited",
          `<h1>Not invited</h1><p>Ask an admin to invite <strong>${escapeHtml(email)}</strong>.</p>`,
          env.APP_NAME,
        ),
        OAUTH_LOGIN_STATE_COOKIE,
        secure,
        403,
      );
    }
    if (user.google_sub && user.google_sub !== idClaims.sub) {
      await writeAudit(env, {
        actorUserId: user.id,
        action: "sign_in_sub_mismatch",
        targetEmail: email,
      });
      return withClearedOAuthCookie(
        htmlPage(
          "Sign-in denied",
          `<p class="error">This email is already linked to a different Google account. Ask an admin for help.</p>`,
          env.APP_NAME,
        ),
        OAUTH_LOGIN_STATE_COOKIE,
        secure,
        403,
      );
    }
    await markLogin(env.DB, user.id, idClaims.sub, info.name ?? idClaims.name ?? null);
    const session = await createSession(env.DB, user.id, env.SESSION_SECRET);
    await writeAudit(env, {
      actorUserId: user.id,
      action: "sign_in",
      targetEmail: email,
    });
    const headers = new Headers({ location: "/" });
    headers.append(
      "set-cookie",
      sessionCookieHeader(session.rawToken, session.expires_at, secure),
    );
    for (const c of clearOAuthStateCookieHeaders(OAUTH_LOGIN_STATE_COOKIE, secure)) {
      headers.append("set-cookie", c);
    }
    return new Response(null, { status: 302, headers });
  }

  if (path === "/auth/logout") {
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "method not allowed" }), {
        status: 405,
        headers: {
          "content-type": "application/json",
          allow: "POST",
        },
      });
    }
    const originErr = requireSameOrigin(request, env);
    if (originErr) return originErr;
    const secure = isSecureRequest(request, env);
    const cookies = parseCookies(request.headers.get("cookie"));
    const rawToken = getSessionTokenFromCookies(cookies, secure);
    if (rawToken) {
      const verified = await getSession(env.DB, rawToken, env.SESSION_SECRET);
      if (verified) {
        const token = await readLogoutCsrf(request);
        const presentedOk = await timingSafeEqualAsync(token, verified.csrfToken);
        const rotatedOk = verified.rotated
          ? await timingSafeEqualAsync(token, verified.rotated.csrfToken)
          : false;
        if (!presentedOk && !rotatedOk) {
          if (verified.rotated) await deleteSession(env.DB, verified.rotated.id);
          return jsonError(403, "csrf");
        }
        await deleteSession(env.DB, verified.row.id);
        if (verified.rotated) await deleteSession(env.DB, verified.rotated.id);
      }
    }
    const headers = new Headers({ location: "/" });
    for (const c of clearAllSessionCookies(secure)) {
      headers.append("set-cookie", c);
    }
    return new Response(null, { status: 302, headers });
  }

  const authed = await requireUser(request, env);
  if (authed instanceof Response) return authed;

  const originErr = requireSameOrigin(request, env);
  if (originErr) return originErr;
  const csrfErr = await requireCsrf(request, authed.csrfSecret);
  if (csrfErr) return csrfErr;

  const admin = await handleAdmin(request, env, path);
  if (admin) return admin;

  if (path === "/auth/google/calendar/start" && request.method === "GET") {
    if (authed.user.role === "guest") {
      return noticePage(toViewer(env, authed.user, authed.csrfSecret), {
        title: "Calendar optional",
        active: "calendars",
        heading: "Guests do not need a calendar",
        body: `<p>You can use Home to see when hosts and producers are free without connecting Google Calendar.</p>
         <p><a class="btn btn-primary" href="/">Home</a></p>`,
      });
    }
    const state = newOAuthState();
    const nonce = newOAuthState();
    const pkce = await generatePkce();
    const redirectUri = `${env.APP_BASE_URL}/auth/google/calendar/callback`;
    const loc = buildGoogleAuthUrl({
      clientId: env.GOOGLE_CLIENT_ID,
      redirectUri,
      scopes: ["openid", "email", ...CALENDAR_SCOPES],
      state,
      nonce,
      accessType: "offline",
      prompt: "consent",
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: pkce.codeChallengeMethod,
      loginHint: authed.user.email,
    });
    const sealed = await sealOAuthState(
      {
        state,
        codeVerifier: pkce.codeVerifier,
        nonce,
        userId: authed.user.id,
        sessionId: authed.presentedSessionId,
        exp: Date.now() + OAUTH_STATE_MAX_AGE_SECONDS * 1000,
      },
      oauthSigningSecret(env),
    );
    const secure = isSecureOrigin(url, env);
    const headers = new Headers({ location: loc });
    headers.append(
      "set-cookie",
      buildOAuthStateCookieHeader(OAUTH_CAL_STATE_COOKIE, sealed, secure),
    );
    return new Response(null, { status: 302, headers });
  }

  if (path === "/auth/google/calendar/callback" && request.method === "GET") {
    return handleCalendarCallback(request, env, url, authed);
  }

  if (path === "/api/calendars" && request.method === "GET") {
    return handleCalendarList(env, authed);
  }

  if (path === "/api/calendars" && request.method === "PUT") {
    if (authed.user.role === "guest") {
      return jsonError(400, "guests do not connect calendars");
    }
    const body = (await request.json()) as {
      calendars?: Array<{ id: string; summary?: string; primary?: boolean }>;
    };
    if (!body.calendars?.length) {
      return jsonError(400, "select at least one calendar");
    }
    await replaceSelectedCalendars(
      env.DB,
      authed.user.id,
      body.calendars.map((c) => ({
        id: c.id,
        summary: c.summary ?? c.id,
        primary: Boolean(c.primary),
      })),
    );
    await writeAudit(env, {
      actorUserId: authed.user.id,
      action: "calendar_selection",
      meta: { count: body.calendars.length },
    });
    return jsonOk({ ok: true });
  }

  if (path === "/calendars" && request.method === "GET") {
    return calendarsPage(toViewer(env, authed.user, authed.csrfSecret));
  }

  if (path === "/me/delete" && request.method === "POST") {
    return handleDeleteAccount(request, env, authed);
  }

  if (path === "/me/delete" && request.method === "GET") {
    return deletePage(toViewer(env, authed.user, authed.csrfSecret));
  }

  if (path === "/api/heatmap-settings" && request.method === "GET") {
    return jsonOk(await getHeatmapSettings(env.DB));
  }

  if (path === "/api/me" && request.method === "GET") {
    const scopes = await loadTokenScopes(env.DB, authed.user.id);
    return jsonOk({
      email: authed.user.email,
      role: authed.user.role,
      token_status: authed.user.token_status,
      guest: authed.user.role === "guest",
      calendarRequired: authed.user.role !== "guest",
      canCreateEvents:
        authed.user.token_status === "ok" && tokenCanCreateEvents(scopes),
      shareWindow: normalizeShareWindow(authed.user.share_window),
      csrf: authed.clientCsrf,
    });
  }

  if (path === "/api/me/share-window" && request.method === "POST") {
    if (authed.user.role === "guest") {
      return jsonError(400, "guests do not share a calendar");
    }
    const body = (await request.json()) as { window?: unknown };
    if (body.window !== "full" && body.window !== "week" && body.window !== "month") {
      return jsonError(400, "window must be full, week, or month");
    }
    try {
      await setShareWindow(env.DB, authed.user.id, body.window);
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (message.includes("no such column")) {
        return jsonError(
          503,
          "calendar sharing is not available until the database migration is applied",
        );
      }
      throw err;
    }
    await writeAudit(env, {
      actorUserId: authed.user.id,
      action: "share_window",
      meta: { window: body.window },
    });
    return jsonOk({ shareWindow: body.window });
  }

  if (path === "/api/slots" && request.method === "POST") {
    return handleSlots(request, env, authed);
  }

  if (path === "/api/availability" && request.method === "POST") {
    return handleAvailability(request, env, authed);
  }

  if (path === "/api/events" && request.method === "POST") {
    return handleCreateEvents(request, env, authed);
  }

  if (path === "/api/people" && request.method === "GET") {
    const users = await listUsers(env.DB);
    return jsonOk({
      people: users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        token_status: u.token_status,
      })),
    });
  }

  if (path === "/app" && request.method === "GET") {
    return new Response(null, { status: 302, headers: { location: "/" } });
  }

  if (path === "/admin" && request.method === "GET") {
    if (authed.user.role !== "admin") return jsonError(403, "admin only");
    return adminPage(toViewer(env, authed.user, authed.csrfSecret));
  }

  return jsonError(404, "not found");
}

async function handleCalendarCallback(
  request: Request,
  env: Env,
  url: URL,
  authed: Authed,
): Promise<Response> {
  const secure = isSecureOrigin(url, env);
  if (authed.user.role === "guest") {
    return withClearedOAuthCookie(
      jsonError(403, "guests do not connect calendars"),
      OAUTH_CAL_STATE_COOKIE,
      secure,
    );
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookies = parseCookies(request.headers.get("cookie"));
  const verifiedState = await verifyOAuthState(
    readOAuthStateCookie(cookies, OAUTH_CAL_STATE_COOKIE, secure),
    state,
    oauthSigningSecret(env),
    {
      expectedUserId: authed.user.id,
      expectedSessionId: authed.presentedSessionId,
    },
  );
  if (!code || !verifiedState) {
    return withClearedOAuthCookie(
      htmlPage(
        "Calendar connect failed",
        `<h1>Calendar connect failed</h1><p class="banner banner-bad">Invalid or expired state. Try connecting again.</p>`,
        env.APP_NAME,
      ),
      OAUTH_CAL_STATE_COOKIE,
      secure,
      400,
    );
  }
  const redirectUri = `${env.APP_BASE_URL}/auth/google/calendar/callback`;
  const tokens = await exchangeCode(
    env,
    code,
    redirectUri,
    fetch,
    verifiedState.codeVerifier,
  );
  if (!tokens.id_token) {
    if (tokens.refresh_token) await revokeGoogleToken(tokens.refresh_token);
    return withClearedOAuthCookie(
      htmlPage(
        "Calendar connect failed",
        `<p class="error">Could not verify the Google account for this calendar.</p>`,
        env.APP_NAME,
      ),
      OAUTH_CAL_STATE_COOKIE,
      secure,
      400,
    );
  }
  const idClaims = await verifyGoogleIdToken(tokens.id_token, {
    clientId: env.GOOGLE_CLIENT_ID,
    expectedNonce: verifiedState.nonce,
  });
  const accountEmailMatches =
    normalizeEmail(idClaims.email) === authed.user.email_normalized;
  const accountSubMatches =
    !authed.user.google_sub || idClaims.sub === authed.user.google_sub;
  if (!accountEmailMatches || !accountSubMatches) {
    await revokeGoogleToken(tokens.refresh_token ?? tokens.access_token);
    await writeAudit(env, {
      actorUserId: authed.user.id,
      action: "calendar_connect_account_mismatch",
      targetEmail: authed.user.email,
    });
    return withClearedOAuthCookie(
      htmlPage(
        "Wrong Google account",
        `<h1>Wrong Google account</h1><p class="error">Please connect Google Calendar using <strong>${escapeHtml(authed.user.email)}</strong>, the same Google account you signed in with.</p>`,
        env.APP_NAME,
      ),
      OAUTH_CAL_STATE_COOKIE,
      secure,
      403,
    );
  }
  if (!tokens.refresh_token) {
    return withClearedOAuthCookie(
      htmlPage(
        "Calendar connect failed",
        `<h1>Calendar connect failed</h1><p class="banner banner-bad">No refresh token returned. Revoke app access in your Google Account and try again.</p>`,
        env.APP_NAME,
      ),
      OAUTH_CAL_STATE_COOKIE,
      secure,
      400,
    );
  }
  await storeRefreshToken(
    env.DB,
    authed.user.id,
    tokens.refresh_token,
    (tokens.scope ?? CALENDAR_SCOPES.join(" ")).split(/\s+/),
    env.TOKEN_ENCRYPTION_KEY,
  );

  let selection = defaultCalendarSelection([]);
  try {
    const entries = await listCalendars(tokens.access_token);
    selection = defaultCalendarSelection(entries);
  } catch {
    // fall back to primary
  }
  await replaceSelectedCalendars(env.DB, authed.user.id, selection);

  await writeAudit(env, {
    actorUserId: authed.user.id,
    action: "calendar_connect",
    targetEmail: authed.user.email,
  });
  const headers = new Headers({ location: "/calendars" });
  for (const c of clearOAuthStateCookieHeaders(OAUTH_CAL_STATE_COOKIE, secure)) {
    headers.append("set-cookie", c);
  }
  return new Response(null, { status: 302, headers });
}

async function handleCalendarList(env: Env, authed: Authed): Promise<Response> {
  if (authed.user.role === "guest") {
    return jsonError(400, "guests do not connect calendars");
  }
  if (authed.user.token_status !== "ok") {
    return jsonError(400, "calendar not connected");
  }
  const scopes = await loadTokenScopes(env.DB, authed.user.id);
  const missingScopes = missingCalendarScopes(scopes);
  const selectedRows = await getSelectedCalendars(env.DB, authed.user.id);
  const selected = selectedRows.map((c) => ({
    id: c.calendar_id,
    summary: c.summary ?? c.calendar_id,
    primary: Boolean(c.is_primary),
  }));
  if (!tokenCanListCalendars(scopes)) {
    return jsonOk({
      available: [],
      selected,
      listError: "missing_scope",
      missingScopes,
    });
  }
  try {
    const refresh = await loadRefreshToken(
      env.DB,
      authed.user.id,
      env.TOKEN_ENCRYPTION_KEY,
      env.TOKEN_ENCRYPTION_KEY_PREVIOUS,
    );
    if (!refresh) {
      return jsonOk({
        available: [],
        selected,
        listError: "list_failed",
        missingScopes,
      });
    }
    const access = await refreshAccessToken(
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_CLIENT_SECRET,
      refresh,
    );
    const available = await listCalendars(access);
    return jsonOk({
      available: available.map((c) => ({
        id: c.id,
        summary: c.summary,
        primary: c.primary,
      })),
      selected,
      listError: null,
      missingScopes,
    });
  } catch (err) {
    console.error(
      "calendar list failed",
      err instanceof Error ? err.name : "error",
    );
    if (err instanceof GoogleTokenExpiredError) {
      await markTokenExpired(env.DB, authed.user.id);
    } else if (err instanceof GoogleTokenRevokedError) {
      await markTokenRevoked(env.DB, authed.user.id);
    }
    return jsonOk({
      available: [],
      selected,
      listError: "list_failed",
      missingScopes,
    });
  }
}

async function handleDeleteAccount(
  request: Request,
  env: Env,
  authed: Authed,
): Promise<Response> {
  if (authed.user.role === "admin" && (await countAdmins(env.DB)) <= 1) {
    return jsonError(400, "cannot delete the last admin");
  }
  let refresh: string | null = null;
  try {
    refresh = await loadRefreshToken(
      env.DB,
      authed.user.id,
      env.TOKEN_ENCRYPTION_KEY,
      env.TOKEN_ENCRYPTION_KEY_PREVIOUS,
    );
  } catch {
    // Best-effort decrypt for remote revocation; always continue local wipe.
  }
  if (refresh) {
    await revokeGoogleToken(refresh);
  }
  await deleteRefreshToken(env.DB, authed.user.id);
  await deleteSession(env.DB, authed.sessionId);
  await deleteSessionsForUser(env.DB, authed.user.id);
  await writeAudit(env, {
    actorUserId: authed.user.id,
    action: "calendar_disconnect",
    targetEmail: authed.user.email,
  });
  await removeUser(env.DB, authed.user.id);
  await syncAccessFromDb(env);
  discardPendingSessionCookie(request);
  const secure = isSecureRequest(request, env);
  const headers = new Headers({ location: "/" });
  for (const c of clearAllSessionCookies(secure)) {
    headers.append("set-cookie", c);
  }
  return new Response(null, { status: 302, headers });
}

async function handleSlots(
  request: Request,
  env: Env,
  authed: Authed,
): Promise<Response> {
  const can = assertCanFindSlots(authed.user);
  if (!can.ok) return jsonError(403, can.error);

  const body = (await request.json()) as {
    userIds?: string[];
    groupId?: string;
    rangeStart?: string;
    rangeEnd?: string;
    durationMinutes?: number;
    windowStartMinutes?: number;
    windowEndMinutes?: number;
  };
  if (!body.rangeStart || !body.rangeEnd || !body.durationMinutes) {
    return jsonError(400, "range and duration required");
  }

  let groupMemberIds: string[] = [];
  if (body.groupId) {
    groupMemberIds = await listGroupMemberIds(env.DB, body.groupId);
  }
  const selectedIds = mergeSelectedUserIds({
    userIds: body.userIds,
    groupId: body.groupId,
    groupMemberIds,
  });

  const selectedUsers = [];
  for (const uid of selectedIds) {
    const u = await getUserById(env.DB, uid);
    if (!u) return jsonError(400, `unknown user: ${uid}`);
    selectedUsers.push(u);
  }

  const busyCheck = assertSelectedPeopleForBusy(selectedUsers);
  if (!busyCheck.ok) return jsonError(400, busyCheck.error);

  if (
    authed.user.role === "guest" &&
    selectedIds.includes(authed.user.id) &&
    authed.user.token_status !== "ok"
  ) {
    return jsonError(
      400,
      "guests cannot include themselves in busy selection without a connected calendar",
    );
  }

  const rangeStart = new Date(body.rangeStart);
  const rangeEnd = new Date(body.rangeEnd);
  if (!(rangeStart < rangeEnd)) return jsonError(400, "bad range");
  if (rangeEnd.getTime() - rangeStart.getTime() > 14 * 86400_000) {
    return jsonError(400, "range max 14 days");
  }

  const busyByUser: BusyInterval[][] = [];
  for (const u of selectedUsers) {
    const loaded = await loadUserBusy(env, u, rangeStart, rangeEnd);
    if (loaded instanceof Response) return loaded;
    busyByUser.push(loaded.busy);
  }

  const slots = findSharedSlots({
    busyByUser,
    rangeStart,
    rangeEnd,
    durationMinutes: body.durationMinutes,
    windowStartMinutes: body.windowStartMinutes ?? 9 * 60,
    windowEndMinutes: body.windowEndMinutes ?? 17 * 60,
    timeZone: env.DEFAULT_TIMEZONE,
  });

  await writeAudit(env, {
    actorUserId: authed.user.id,
    action: "find_slots",
    meta: {
      count: slots.length,
      users: selectedIds.length,
      groupId: body.groupId ?? null,
      actorRole: authed.user.role,
    },
  });

  return jsonOk({
    timezone: env.DEFAULT_TIMEZONE,
    selectedUserIds: selectedIds,
    slots: slots.map((s) => ({
      start: s.start.toISOString(),
      end: s.end.toISOString(),
      startCt: s.startCt,
      endCt: s.endCt,
    })),
  });
}

async function handleAvailability(
  request: Request,
  env: Env,
  authed: Authed,
): Promise<Response> {
  const can = assertCanFindSlots(authed.user);
  if (!can.ok) return jsonError(403, can.error);

  const body = (await request.json()) as {
    userIds?: string[];
    groupId?: string;
    rangeStart?: string;
    rangeEnd?: string;
    includeWeekends?: boolean;
  };
  if (!body.rangeStart || !body.rangeEnd) {
    return jsonError(400, "range required");
  }

  let groupMemberIds: string[] = [];
  if (body.groupId) {
    groupMemberIds = await listGroupMemberIds(env.DB, body.groupId);
  }
  const selectedIds = mergeSelectedUserIds({
    userIds: body.userIds,
    groupId: body.groupId,
    groupMemberIds,
  });

  const selectedUsers = [];
  for (const uid of selectedIds) {
    const u = await getUserById(env.DB, uid);
    if (!u) return jsonError(400, `unknown user: ${uid}`);
    selectedUsers.push(u);
  }

  if (selectedUsers.length === 0) {
    return jsonError(400, "select at least one person (or a group with members)");
  }

  const rangeStart = new Date(body.rangeStart);
  const rangeEnd = new Date(body.rangeEnd);
  if (!(rangeStart < rangeEnd)) return jsonError(400, "bad range");
  const settings = await getHeatmapSettings(env.DB);
  const includeWeekends = settings.showWeekends;
  const calendarDays = includedDayKeys(
    rangeStart,
    rangeEnd,
    env.DEFAULT_TIMEZONE,
    true,
  ).length;
  const included = includedDayKeys(
    rangeStart,
    rangeEnd,
    env.DEFAULT_TIMEZONE,
    includeWeekends,
  );
  if (included.length === 0) {
    return jsonError(
      400,
      includeWeekends ? "no days in range" : "no weekdays in range",
    );
  }
  if (included.length > settings.dayCount) {
    return jsonError(400, `range max ${settings.dayCount} days`);
  }
  if (calendarDays > 24) return jsonError(400, `range max ${settings.dayCount} days`);
  const windowStartMinutes = settings.windowStartMinutes;
  const windowEndMinutes = settings.windowEndMinutes;

  const busyByPerson: BusyInterval[][] = [];
  const needsReconnect: Array<{ id: string; name: string | null; email: string }> = [];
  const shareByPerson: Array<{
    shareFrom: string | null;
    shareUntil: string | null;
    unshared?: boolean;
  }> = [];
  for (const u of selectedUsers) {
    const loaded = await loadUserBusy(env, u, rangeStart, rangeEnd, new Date(), {
      unsharedIfDisconnected: true,
    });
    if (loaded instanceof Response) return loaded;
    if (loaded.expired) needsReconnect.push({ id: u.id, name: u.name, email: u.email });
    busyByPerson.push(loaded.busy);
    shareByPerson.push({
      shareFrom: loaded.shareFrom,
      shareUntil: loaded.shareUntil,
      unshared: loaded.unshared === true,
    });
  }

  const grid = buildAvailabilityGrid({
    people: selectedUsers.map((u, index) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      shareFrom: shareByPerson[index]?.shareFrom ?? null,
      shareUntil: shareByPerson[index]?.shareUntil ?? null,
      unshared: shareByPerson[index]?.unshared === true,
    })),
    busyByPerson,
    rangeStart,
    rangeEnd,
    windowStartMinutes,
    windowEndMinutes,
    slotMinutes: 30,
    showWeekends: includeWeekends,
    timeZone: env.DEFAULT_TIMEZONE,
  });

  await writeAudit(env, {
    actorUserId: authed.user.id,
    action: "availability_grid",
    meta: {
      users: selectedIds.length,
      days: grid.days.length,
      groupId: body.groupId ?? null,
      actorRole: authed.user.role,
    },
  });

  return jsonOk({
    timezone: grid.timeZone,
    slotMinutes: grid.slotMinutes,
    total: grid.total,
    windowStartMinutes,
    windowEndMinutes,
    dayCount: settings.dayCount,
    showWeekends: settings.showWeekends,
    includeWeekends,
    people: selectedUsers.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
    })),
    needsReconnect,
    days: grid.days,
    rows: grid.rows,
    cells: grid.cells.map((cell) => ({
      day: cell.day,
      minutes: cell.minutes,
      label: cell.label,
      start: cell.start,
      end: cell.end,
      freeCount: cell.freeCount,
      people: cell.people.map((p) => ({
        id: p.id,
        name: p.name,
        email: p.email,
        status: p.status,
      })),
    })),
  });
}

async function handleCreateEvents(
  request: Request,
  env: Env,
  authed: Authed,
): Promise<Response> {
  const body = (await request.json()) as {
    title?: string;
    ranges?: Array<{ start?: string; end?: string }>;
    userIds?: string[];
  };
  const title = body.title?.trim() ?? "";
  if (!title || title.length > 140) {
    return jsonError(400, "title required");
  }
  const ranges = body.ranges ?? [];
  if (!ranges.length || ranges.length > 8) {
    return jsonError(400, "select one or more time ranges");
  }
  for (const range of ranges) {
    const start = new Date(range.start ?? "");
    const end = new Date(range.end ?? "");
    if (!(start < end)) return jsonError(400, "bad time range");
    if (end.getTime() - start.getTime() > 12 * 3600_000) {
      return jsonError(400, "each event must be 12 hours or less");
    }
  }
  const userIds = [...new Set((body.userIds ?? []).filter(Boolean))];
  if (!userIds.length) return jsonError(400, "select at least one person");

  if (authed.user.token_status !== "ok") {
    return jsonError(400, "Connect Google Calendar before creating an event.");
  }
  const scopes = await loadTokenScopes(env.DB, authed.user.id);
  if (!tokenCanCreateEvents(scopes)) {
    return Response.json(
      {
        error:
          "Reconnect Google Calendar to create events. The current connection can only read free/busy.",
        reconnect: true,
      },
      { status: 403 },
    );
  }

  const attendees: string[] = [];
  for (const uid of userIds) {
    const person = await getUserById(env.DB, uid);
    if (!person) return jsonError(400, `unknown user: ${uid}`);
    const email = person.email?.trim();
    if (!email) return jsonError(400, "a selected person has no email");
    if (normalizeEmail(email) === normalizeEmail(authed.user.email)) continue;
    if (!attendees.some((existing) => normalizeEmail(existing) === normalizeEmail(email))) {
      attendees.push(email);
    }
  }

  const refresh = await loadRefreshToken(
    env.DB,
    authed.user.id,
    env.TOKEN_ENCRYPTION_KEY,
    env.TOKEN_ENCRYPTION_KEY_PREVIOUS,
  );
  if (!refresh) {
    return jsonError(400, "Connect Google Calendar before creating an event.");
  }
  let access: string;
  try {
    access = await refreshAccessToken(
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_CLIENT_SECRET,
      refresh,
    );
  } catch (err) {
    if (err instanceof GoogleTokenExpiredError) {
      await markTokenExpired(env.DB, authed.user.id);
      return jsonError(
        400,
        "Your Google Calendar access expired. Reconnect Google Calendar, then try again.",
      );
    }
    if (err instanceof GoogleTokenRevokedError) {
      await markTokenRevoked(env.DB, authed.user.id);
      return jsonError(
        400,
        "Your Google Calendar access expired. Reconnect Google Calendar, then try again.",
      );
    }
    throw err;
  }

  const created: Array<{ id: string; htmlLink: string | null; start: string; end: string }> = [];
  try {
    for (const range of ranges) {
      const event = await createCalendarEvent(access, {
        title,
        start: new Date(range.start ?? "").toISOString(),
        end: new Date(range.end ?? "").toISOString(),
        attendeeEmails: attendees,
        timeZone: env.DEFAULT_TIMEZONE,
      });
      created.push({
        id: event.id,
        htmlLink: event.htmlLink,
        start: new Date(range.start ?? "").toISOString(),
        end: new Date(range.end ?? "").toISOString(),
      });
    }
  } catch (err) {
    const leftover: string[] = [];
    for (const event of created) {
      try {
        await deleteCalendarEvent(access, event.id);
      } catch {
        if (event.htmlLink) leftover.push(event.htmlLink);
      }
    }
    if (err instanceof Error && err.message === "reconnect") {
      return Response.json(
        {
          error:
            "Reconnect Google Calendar to create events. The current connection can only read free/busy.",
          reconnect: true,
          leftover,
        },
        { status: 403 },
      );
    }
    return Response.json(
      {
        error: leftover.length
          ? "Could not create every event. Remove the ones already added in Google Calendar and try again."
          : "Could not create every event. Nothing was left on the calendar.",
        leftover,
      },
      { status: 502 },
    );
  }

  await writeAudit(env, {
    actorUserId: authed.user.id,
    action: "create_events",
    meta: { count: created.length, attendees: attendees.length },
  });

  return jsonOk({
    created: created.map((event) => ({
      htmlLink: event.htmlLink,
      start: event.start,
      end: event.end,
    })),
  });
}
