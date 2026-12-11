import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { clearGoogleJwksCache } from "../src/auth/google";
import { escapeHtml } from "../src/ui/pages";
import type { Env } from "../src/types";

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function signTestIdToken(
  privateKey: CryptoKey,
  claims: Record<string, unknown>,
): Promise<string> {
  const enc = new TextEncoder();
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "xss-kid" })));
  const payload = b64url(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      privateKey,
      enc.encode(`${header}.${payload}`),
    ),
  );
  return `${header}.${payload}.${b64url(sig)}`;
}

describe("escapeHtml", () => {
  it("escapes HTML metacharacters including single quotes", () => {
    expect(escapeHtml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&#39;");
  });
});

describe("OAuth callback uninvited email escaping", () => {
  afterEach(() => {
    clearGoogleJwksCache();
    vi.restoreAllMocks();
  });

  it("HTML-escapes uninvited email reflected on /auth/google/callback", async () => {
    const hostileEmail = `"<img src=x onerror=alert(1)>'"@example.com`;
    const base = "https://scheduler-staging.sovrnty.com";
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
      kid?: string;
      alg?: string;
      use?: string;
    };
    jwk.kid = "xss-kid";
    jwk.alg = "RS256";
    jwk.use = "sig";

    const db = {
      prepare() {
        const stmt = {
          bind() {
            return stmt;
          },
          async first() {
            return null;
          },
          async run() {
            return { success: true };
          },
        };
        return stmt;
      },
    } as unknown as D1Database;

    const env: Env = {
      DB: db,
      APP_NAME: "Operators: The Owners Scheduler",
      DEFAULT_TIMEZONE: "America/Chicago",
      ENVIRONMENT: "staging",
      ALLOW_PRODUCTION: "false",
      GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "secret",
      TOKEN_ENCRYPTION_KEY: "00".repeat(32),
      SESSION_SECRET: "session-secret",
      APP_BASE_URL: base,
    };

    const start = await worker.fetch(new Request(`${base}/auth/google/start`), env);
    expect(start.status).toBe(302);
    const authUrl = new URL(start.headers.get("location")!);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;
    const setCookie = start.headers.get("set-cookie")!;
    const idToken = await signTestIdToken(pair.privateKey, {
      iss: "https://accounts.google.com",
      aud: "cid.apps.googleusercontent.com",
      sub: "sub-1",
      email: hostileEmail,
      email_verified: true,
      nonce,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "at", id_token: idToken }), {
          status: 200,
        });
      }
      if (url.includes("oauth2/v3/certs")) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      if (url.includes("openidconnect.googleapis.com/v1/userinfo")) {
        return new Response(
          JSON.stringify({
            sub: "sub-1",
            email: hostileEmail,
            email_verified: true,
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const res = await worker.fetch(
      new Request(`${base}/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`, {
        headers: { cookie: setCookie.split(";")[0] },
      }),
      env,
    );

    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&#39;");
    expect(html).toContain("&quot;");
  });
});
