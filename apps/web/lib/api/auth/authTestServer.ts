import { createHmac } from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import { vi } from "vitest";

// For integration tests: serves the real /api/v1/auth/[...all] route over
// HTTP, so requests go through Better Auth's whole pipeline (origin check,
// rate limits, hooks), and keeps cookies like a browser would

export async function startAuthServer(env: Record<string, string> = {}) {
  let handler: ((req: any, res: any) => unknown) | undefined;

  const server = http.createServer((req, res) => handler?.(req, res));

  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );

  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Read when the auth module loads, so the configured URL is this server's
  vi.stubEnv("NEXTAUTH_URL", `${origin}/api/v1/auth`);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

  handler = (await import("@/pages/api/v1/auth/[...all]")).default;

  return {
    origin,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

type Options = {
  method?: string;
  json?: unknown;
  form?: Record<string, string | undefined>;
  headers?: Record<string, string>;
};

export type Browser = ReturnType<typeof createBrowser>;

export function createBrowser(origin: string) {
  const jar = new Map<string, string>();

  const applySetCookies = (setCookies: string[]) => {
    for (const header of setCookies) {
      const [pair, ...attributes] = header
        .split(";")
        .map((part) => part.trim());
      const name = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(pair.indexOf("=") + 1);

      if (attributes.some((attribute) => /^max-age=0$/i.test(attribute)))
        jar.delete(name);
      else jar.set(name, value);
    }
  };

  const cookieHeader = () =>
    Array.from(jar)
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");

  async function request(path: string, options: Options = {}) {
    const method =
      options.method ?? (options.json || options.form ? "POST" : "GET");
    const headers = new Headers(options.headers);

    if (jar.size && !headers.has("cookie"))
      headers.set("cookie", cookieHeader());
    // What a browser sends with a request from the page itself; an empty
    // origin sends none, like a script would
    if (method !== "GET" && !headers.has("origin"))
      headers.set("origin", origin);
    if (headers.get("origin") === "") headers.delete("origin");

    let body: string | undefined;

    if (options.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.json);
    } else if (options.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(
        Object.entries(options.form).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      ).toString();
    }

    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body,
      redirect: "manual",
    });

    const setCookies = response.headers.getSetCookie();
    applySetCookies(setCookies);

    const text = await response.text();
    let json: any = undefined;

    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {}

    return {
      status: response.status,
      headers: response.headers,
      location: response.headers.get("location"),
      body: json,
      setCookies,
    };
  }

  return {
    request,
    jar,
    cookieHeader,
    // The request a Next.js API route gets from this browser
    asNextRequest: (): {
      headers: Record<string, string>;
      cookies: Record<string, string>;
    } => ({
      headers: jar.size ? { cookie: cookieHeader() } : {},
      cookies: Object.fromEntries(jar),
    }),
  };
}

export const SESSION_COOKIE = "better-auth.session_token";

// A Better Auth web session for the user, as the cookie a signed in browser
// sends, without going through a login
export async function createWebSession(userId: number) {
  const { auth } = await import("@/lib/api/auth");
  const ctx = await auth.$context;
  const session = await ctx.internalAdapter.createSession(String(userId));
  const signature = createHmac("sha256", ctx.secret)
    .update(session.token)
    .digest("base64");
  const name = ctx.authCookies.sessionToken.name;
  const value = `${session.token}.${signature}`;

  return {
    headers: { cookie: `${name}=${encodeURIComponent(value)}` },
    cookies: { [name]: value },
  };
}
