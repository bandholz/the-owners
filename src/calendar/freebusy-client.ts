import type { BusyInterval } from "../types";

const FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";
const FETCH_TIMEOUT_MS = 8000;

export class GoogleTokenRevokedError extends Error {
  status: number;
  constructor(status: number) {
    super(`google token revoked: ${status}`);
    this.name = "GoogleTokenRevokedError";
    this.status = status;
  }
}

/**
 * Google refused the stored refresh token (invalid_grant / 401). The token is
 * dead: expired (Testing-mode consent screens expire refresh tokens after
 * 7 days), revoked by the user, or the password changed. The user must
 * reconnect Google Calendar. Never carries the token itself.
 *
 * Subclass of GoogleTokenRevokedError so revocation checks still match, while
 * the heatmap can mark the connection expired and ask for a reconnect.
 */
export class GoogleTokenExpiredError extends GoogleTokenRevokedError {
  constructor(
    public readonly status: number,
    public readonly googleError: string,
  ) {
    super(status);
    this.name = "GoogleTokenExpiredError";
    this.message = `refresh token rejected: ${status} ${googleError}`;
  }
}

export interface FreeBusyQuery {
  timeMin: string; // RFC3339
  timeMax: string;
  calendarIds: string[];
  accessToken: string;
}

/**
 * Calls Google FreeBusy. Returns busy intervals only — never persists the payload.
 */
export async function queryFreeBusy(
  q: FreeBusyQuery,
  fetchImpl: typeof fetch = fetch,
): Promise<BusyInterval[]> {
  const res = await fetchImpl(FREEBUSY_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${q.accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      timeMin: q.timeMin,
      timeMax: q.timeMax,
      items: q.calendarIds.map((id) => ({ id })),
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`freeBusy failed: ${res.status}`);
  const data = (await res.json()) as {
    calendars?: Record<
      string,
      { busy?: { start: string; end: string }[]; errors?: unknown[] }
    >;
  };
  const busy: BusyInterval[] = [];
  for (const cal of Object.values(data.calendars ?? {})) {
    for (const b of cal.busy ?? []) {
      busy.push({ start: new Date(b.start), end: new Date(b.end) });
    }
  }
  return busy;
}

export async function refreshAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let googleError = "";
    try {
      googleError = String((JSON.parse(text) as { error?: unknown }).error ?? "");
    } catch {
      googleError = "";
    }
    const rejected =
      res.status === 401 ||
      googleError === "invalid_grant" ||
      (res.status === 400 && text.includes("invalid_grant"));
    if (rejected) {
      throw new GoogleTokenExpiredError(
        res.status,
        googleError || "invalid_grant",
      );
    }
    throw new Error(
      `refresh failed: ${res.status}${googleError ? " " + googleError : ""}`,
    );
  }
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}
