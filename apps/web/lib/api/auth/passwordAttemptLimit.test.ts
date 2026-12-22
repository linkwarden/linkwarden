import type { IncomingHttpHeaders } from "http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { limitPasswordAttempts } from "./passwordAttemptLimit";

// Linkwarden's Better Auth setup leaves the client address options at their defaults
vi.mock("./index", () => ({ auth: { options: {} } }));

const T0 = new Date("2026-03-01T12:00:00.000Z").getTime();

let nextAddress = 1;

// A fresh address for each test, since the counts outlive a test
const uniqueAddress = () => `198.51.100.${nextAddress++}`;

const from = (forwardedFor?: string): IncomingHttpHeaders =>
  forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor };

const attemptAt = (
  ms: number,
  headers: IncomingHttpHeaders,
  scope = "session"
) => {
  vi.setSystemTime(T0 + ms);
  return limitPasswordAttempts(headers, scope);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("DISABLE_AUTH_RATE_LIMIT", "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("limitPasswordAttempts", () => {
  it("takes 3 attempts in 10 seconds from one address, then refuses until 10 seconds after the last one", () => {
    const headers = from(uniqueAddress());

    expect(attemptAt(0, headers)).toEqual({ allowed: true });
    expect(attemptAt(1000, headers)).toEqual({ allowed: true });
    expect(attemptAt(2000, headers)).toEqual({ allowed: true });

    expect(attemptAt(3000, headers)).toEqual({
      allowed: false,
      retryAfter: 9,
      message: "Too many attempts. Please try again in 9 seconds.",
    });

    // A refused attempt doesn't push the wait back
    expect(attemptAt(11_999, headers)).toEqual({
      allowed: false,
      retryAfter: 1,
      message: "Too many attempts. Please try again in 1 second.",
    });

    expect(attemptAt(12_000, headers)).toEqual({ allowed: true });
    expect(attemptAt(12_000, headers)).toEqual({ allowed: true });
    expect(attemptAt(12_000, headers)).toEqual({ allowed: true });
    expect(attemptAt(12_000, headers)).toMatchObject({
      allowed: false,
      retryAfter: 10,
    });
  });

  it("starts over after a quiet 10 seconds", () => {
    const headers = from(uniqueAddress());

    for (let i = 0; i < 3; i++) attemptAt(0, headers);
    expect(attemptAt(9_999, headers).allowed).toBe(false);

    for (let i = 0; i < 3; i++)
      expect(attemptAt(20_000 + i, headers).allowed).toBe(true);
  });

  it("counts each address and each scope on its own", () => {
    const address = uniqueAddress();

    for (let i = 0; i < 3; i++) attemptAt(0, from(address));

    expect(attemptAt(1, from(address)).allowed).toBe(false);
    expect(attemptAt(1, from(uniqueAddress())).allowed).toBe(true);
    expect(attemptAt(1, from(address), "account-password").allowed).toBe(true);
  });

  it("trusts an X-Forwarded-For with one address, like Better Auth", () => {
    const address = uniqueAddress();

    for (let i = 0; i < 3; i++) attemptAt(0, from(` ${address} `));

    expect(attemptAt(1, from(address)).allowed).toBe(false);
  });

  it("puts every request without an address it can trust in one count", () => {
    // A list of proxies could start with anything, and so could a header that isn't an address
    attemptAt(0, from());
    attemptAt(0, from("203.0.113.1, 198.51.100.200"));
    attemptAt(0, from("unknown"));

    expect(attemptAt(1, from("203.0.113.2, 198.51.100.201")).allowed).toBe(
      false
    );
    expect(attemptAt(1, from()).allowed).toBe(false);
  });

  it("counts IPv6 addresses by their /64 and mapped IPv4 addresses as IPv4, like Better Auth", () => {
    for (let i = 1; i <= 3; i++) attemptAt(0, from(`2001:db8:1:1::${i}`));

    expect(attemptAt(1, from("2001:db8:1:1:ffff::9")).allowed).toBe(false);
    expect(attemptAt(1, from("2001:db8:1:2::1")).allowed).toBe(true);

    const address = uniqueAddress();
    for (let i = 0; i < 3; i++) attemptAt(0, from(`::ffff:${address}`));

    expect(attemptAt(1, from(address)).allowed).toBe(false);
  });

  it("keeps at most 100,000 counts, dropping the oldest first", () => {
    const headers = from(uniqueAddress());

    for (let i = 0; i < 3; i++) attemptAt(0, headers, "first");
    expect(attemptAt(0, headers, "first").allowed).toBe(false);

    for (let i = 0; i < 100_000; i++) attemptAt(1, headers, `filler-${i}`);

    // "first" was the oldest count, so it had to go
    expect(attemptAt(2, headers, "first").allowed).toBe(true);
    expect(attemptAt(2, headers, "filler-99999").allowed).toBe(true);
  });

  it("lets every attempt through outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    const headers = from(uniqueAddress());

    for (let i = 0; i < 10; i++)
      expect(attemptAt(0, headers)).toEqual({ allowed: true });
  });

  it("lets every attempt through with DISABLE_AUTH_RATE_LIMIT=true", () => {
    vi.stubEnv("DISABLE_AUTH_RATE_LIMIT", "true");
    const headers = from(uniqueAddress());

    for (let i = 0; i < 10; i++)
      expect(attemptAt(0, headers)).toEqual({ allowed: true });
  });
});
