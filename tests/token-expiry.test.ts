import { describe, expect, it } from "vitest";
import {
  GoogleTokenExpiredError,
  refreshAccessToken,
} from "../src/calendar/freebusy-client";

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("refreshAccessToken", () => {
  it("returns the access token on success", async () => {
    await expect(
      refreshAccessToken("cid", "sec", "rt", fakeFetch(200, { access_token: "at" })),
    ).resolves.toBe("at");
  });

  it("classifies invalid_grant (expired Testing-mode token) as GoogleTokenExpiredError", async () => {
    const p = refreshAccessToken(
      "cid",
      "sec",
      "rt",
      fakeFetch(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }),
    );
    await expect(p).rejects.toBeInstanceOf(GoogleTokenExpiredError);
    await expect(p).rejects.toMatchObject({ status: 400, googleError: "invalid_grant" });
  });

  it("classifies 401 as GoogleTokenExpiredError", async () => {
    await expect(
      refreshAccessToken("cid", "sec", "rt", fakeFetch(401, { error: "unauthorized_client" })),
    ).rejects.toBeInstanceOf(GoogleTokenExpiredError);
  });

  it("keeps other 400s (e.g. invalid_client) as generic errors", async () => {
    const p = refreshAccessToken("cid", "sec", "rt", fakeFetch(400, { error: "invalid_client" }));
    await expect(p).rejects.not.toBeInstanceOf(GoogleTokenExpiredError);
    await expect(p).rejects.toThrow("refresh failed: 400 invalid_client");
  });

  it("never puts the refresh token in the error message", async () => {
    let message = "";
    try {
      await refreshAccessToken(
        "cid",
        "sec",
        "super-secret-refresh",
        fakeFetch(400, { error: "invalid_grant" }),
      );
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("invalid_grant");
    expect(message).not.toContain("super-secret-refresh");
  });
});
