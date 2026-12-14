import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EncryptJWT } from "jose";
import {
  decodeLegacyToken,
  encodeLegacyToken,
  expireLegacySessionCookies,
  getBearerToken,
  hasLegacySessionCookie,
  readLegacySessionCookie,
} from "./legacyToken";
import {
  NEXTAUTH_FIXTURE_SECRET,
  nextAuthTokens,
} from "./nextAuthTokenFixtures";

const SECRET_ENVS = [
  "BETTER_AUTH_SECRET",
  "NEXTAUTH_SECRET",
  "AUTH_SECRET",
  "BETTER_AUTH_URL",
  "NEXTAUTH_URL",
  "VERCEL",
];

beforeEach(() => {
  for (const name of SECRET_ENVS) vi.stubEnv(name, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("tokens next-auth made", () => {
  it("decodes an API key with NEXTAUTH_SECRET", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", NEXTAUTH_FIXTURE_SECRET);

    const token = await decodeLegacyToken(nextAuthTokens.apiKey);

    expect(token).toMatchObject({ id: 4242, jti: nextAuthTokens.apiKeyJti });
  });

  it("decodes a web session with its session id and version", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", NEXTAUTH_FIXTURE_SECRET);

    const token = await decodeLegacyToken(nextAuthTokens.webSession);

    expect(token).toMatchObject({
      id: 4242,
      sessionId: nextAuthTokens.webSessionId,
      sessionVersion: 0,
    });
  });

  it("still decodes them once BETTER_AUTH_SECRET is set to something else", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "a-brand-new-secret-for-better-auth");
    vi.stubEnv("NEXTAUTH_SECRET", NEXTAUTH_FIXTURE_SECRET);

    expect(await decodeLegacyToken(nextAuthTokens.apiKey)).toMatchObject({
      id: 4242,
    });
  });

  it("decodes them with AUTH_SECRET, which NextAuth also read", async () => {
    vi.stubEnv("AUTH_SECRET", NEXTAUTH_FIXTURE_SECRET);

    expect(await decodeLegacyToken(nextAuthTokens.apiKey)).toMatchObject({
      id: 4242,
    });
  });

  it("decodes them when BETTER_AUTH_SECRET took over the old value", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", NEXTAUTH_FIXTURE_SECRET);

    expect(await decodeLegacyToken(nextAuthTokens.apiKey)).toMatchObject({
      id: 4242,
    });
  });

  it("refuses an expired token", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", NEXTAUTH_FIXTURE_SECRET);

    expect(await decodeLegacyToken(nextAuthTokens.expired)).toBeNull();
  });

  it("refuses a token encrypted with another secret", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", NEXTAUTH_FIXTURE_SECRET);

    expect(await decodeLegacyToken(nextAuthTokens.otherSecret)).toBeNull();
  });

  it("refuses garbage, empty tokens and a missing secret", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", NEXTAUTH_FIXTURE_SECRET);

    expect(await decodeLegacyToken("not-a-token")).toBeNull();
    expect(await decodeLegacyToken("")).toBeNull();
    expect(await decodeLegacyToken(undefined)).toBeNull();

    vi.stubEnv("NEXTAUTH_SECRET", "");

    expect(await decodeLegacyToken(nextAuthTokens.apiKey)).toBeNull();
  });
});

describe("encodeLegacyToken", () => {
  it("makes tokens next-auth's format decodes, with its own iat, exp and jti", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "secret-one");

    const before = Math.floor(Date.now() / 1000);
    const token = await encodeLegacyToken({
      token: { id: 7, iat: 1, exp: 2, jti: "mine" },
      maxAge: 60,
    });
    const decoded = await decodeLegacyToken(token);

    expect(decoded?.id).toBe(7);
    expect(decoded?.jti).not.toBe("mine");
    expect(decoded?.iat).toBeGreaterThanOrEqual(before);
    expect(decoded?.exp).toBe((decoded?.iat as number) + 60);
  });

  it("uses BETTER_AUTH_SECRET over NEXTAUTH_SECRET", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "secret-one");
    vi.stubEnv("NEXTAUTH_SECRET", "secret-two");

    const token = await encodeLegacyToken({ token: { id: 7 } });

    vi.stubEnv("NEXTAUTH_SECRET", "");
    expect(await decodeLegacyToken(token)).toMatchObject({ id: 7 });

    vi.stubEnv("BETTER_AUTH_SECRET", "");
    vi.stubEnv("NEXTAUTH_SECRET", "secret-two");
    expect(await decodeLegacyToken(token)).toBeNull();
  });

  it("throws when no secret is set", async () => {
    await expect(encodeLegacyToken({ token: { id: 7 } })).rejects.toThrow();
  });

  it("isn't fooled by a token signed with the right key but another algorithm", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "secret-one");

    const forged = await new EncryptJWT({ id: 1 })
      .setProtectedHeader({ alg: "dir", enc: "A128GCM" })
      .setExpirationTime("1h")
      .encrypt(new Uint8Array(16));

    expect(await decodeLegacyToken(forged)).toBeNull();
  });
});

describe("legacy session cookies", () => {
  it("reads the plain cookie, and the secure one an https page gets", () => {
    expect(readLegacySessionCookie({ "next-auth.session-token": "a" })).toBe(
      "a"
    );
    expect(
      readLegacySessionCookie({ "__Secure-next-auth.session-token": "b" })
    ).toBe("b");
  });

  it("prefers the name the configured URL gives", () => {
    const cookies = {
      "next-auth.session-token": "plain",
      "__Secure-next-auth.session-token": "secure",
    };

    expect(readLegacySessionCookie(cookies)).toBe("plain");

    vi.stubEnv("NEXTAUTH_URL", "https://links.example.test/api/v1/auth");

    expect(readLegacySessionCookie(cookies)).toBe("secure");
  });

  it("joins a session NextAuth split into chunks, in order", () => {
    expect(
      readLegacySessionCookie({
        "next-auth.session-token.1": "second",
        "next-auth.session-token.0": "first",
        "next-auth.session-token.2": "third",
        "next-auth.session-token.x": "ignored",
      })
    ).toBe("firstsecondthird");
  });

  it("knows when there is one and expires every chunk", () => {
    const cookies = {
      "next-auth.session-token.0": "a",
      "next-auth.session-token.1": "b",
      "__Secure-next-auth.session-token": "c",
      "next-auth.csrf-token": "d",
      other: "e",
    };

    expect(hasLegacySessionCookie(cookies)).toBe(true);
    expect(hasLegacySessionCookie({ other: "e" })).toBe(false);

    const expired = expireLegacySessionCookies(cookies);

    expect(expired).toHaveLength(3);
    expect(expired.every((cookie) => cookie.includes("Max-Age=0"))).toBe(true);
    expect(expired.find((cookie) => cookie.startsWith("__Secure-"))).toContain(
      "Secure"
    );
  });
});

describe("getBearerToken", () => {
  it("reads and URL-decodes the token like next-auth", () => {
    expect(getBearerToken("Bearer abc")).toBe("abc");
    expect(getBearerToken("Bearer a%2Bb")).toBe("a+b");
    expect(getBearerToken("Bearer %E0%A4%A")).toBeUndefined();
    expect(getBearerToken("Basic abc")).toBeUndefined();
    expect(getBearerToken(undefined)).toBeUndefined();
    expect(getBearerToken("Bearer ")).toBeUndefined();
  });
});
