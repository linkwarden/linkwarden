import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAuthOrigin,
  getAuthSecret,
  getLegacyAuthSecrets,
  isAuthRateLimitEnabled,
  shouldUseSecureCookies,
} from "./config";

beforeEach(() => {
  for (const name of [
    "AUTH_SECRET",
    "NEXTAUTH_SECRET",
    "AUTH_URL",
    "NEXTAUTH_URL",
    "VERCEL",
    "DISABLE_AUTH_RATE_LIMIT",
  ])
    vi.stubEnv(name, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the auth secret", () => {
  it("prefers AUTH_SECRET, then NEXTAUTH_SECRET", () => {
    expect(getAuthSecret()).toBeUndefined();

    vi.stubEnv("NEXTAUTH_SECRET", "old");
    expect(getAuthSecret()).toBe("old");

    vi.stubEnv("AUTH_SECRET", "new");
    expect(getAuthSecret()).toBe("new");
  });

  it("ignores the BETTER_AUTH_* names that never shipped", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "unused");
    vi.stubEnv("BETTER_AUTH_URL", "https://unused.example.test");

    expect(getAuthSecret()).toBeUndefined();
    expect(getLegacyAuthSecrets()).toEqual([]);
    expect(getAuthOrigin()).toBeUndefined();
  });

  it("keeps every old secret for reading tokens, once each", () => {
    vi.stubEnv("AUTH_SECRET", "new");
    vi.stubEnv("NEXTAUTH_SECRET", "old");
    expect(getLegacyAuthSecrets()).toEqual(["new", "old"]);

    vi.stubEnv("NEXTAUTH_SECRET", "new");
    expect(getLegacyAuthSecrets()).toEqual(["new"]);
  });
});

describe("the auth URL", () => {
  it("takes the origin from NEXTAUTH_URL, which ended in /api/v1/auth", () => {
    vi.stubEnv("NEXTAUTH_URL", "https://links.example.test/api/v1/auth");

    expect(getAuthOrigin()).toBe("https://links.example.test");
    expect(shouldUseSecureCookies()).toBe(true);
  });

  it("prefers AUTH_URL", () => {
    vi.stubEnv("NEXTAUTH_URL", "https://old.example.test/api/v1/auth");
    vi.stubEnv("AUTH_URL", "http://new.example.test:3000/");

    expect(getAuthOrigin()).toBe("http://new.example.test:3000");
    expect(shouldUseSecureCookies()).toBe(false);
  });

  it("ignores a value that isn't an http(s) URL, like NextAuth couldn't use one", () => {
    vi.stubEnv("NEXTAUTH_URL", "localhost:3000/api/v1/auth");
    expect(getAuthOrigin()).toBeUndefined();

    vi.stubEnv("NEXTAUTH_URL", "not a url");
    expect(getAuthOrigin()).toBeUndefined();
  });

  it("only marks cookies secure for an https address, or on Vercel without one", () => {
    expect(shouldUseSecureCookies()).toBe(false);

    vi.stubEnv("VERCEL", "1");
    expect(shouldUseSecureCookies()).toBe(true);

    vi.stubEnv("NEXTAUTH_URL", "http://192.168.1.5:3000/api/v1/auth");
    expect(shouldUseSecureCookies()).toBe(false);
  });
});

describe("the rate limits", () => {
  it("are on in production only, like Better Auth's default", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(isAuthRateLimitEnabled()).toBe(true);

    vi.stubEnv("NODE_ENV", "development");
    expect(isAuthRateLimitEnabled()).toBe(false);

    vi.stubEnv("NODE_ENV", "test");
    expect(isAuthRateLimitEnabled()).toBe(false);
  });

  it("turn off with DISABLE_AUTH_RATE_LIMIT=true and nothing else", () => {
    vi.stubEnv("NODE_ENV", "production");

    vi.stubEnv("DISABLE_AUTH_RATE_LIMIT", "true");
    expect(isAuthRateLimitEnabled()).toBe(false);

    for (const value of ["false", "1", "TRUE", "yes", ""]) {
      vi.stubEnv("DISABLE_AUTH_RATE_LIMIT", value);
      expect(isAuthRateLimitEnabled()).toBe(true);
    }
  });
});
