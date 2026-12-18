import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import net, { AddressInfo } from "node:net";
import { getSsrfProxyUrl } from "./ssrfProxy";

// Names the tests make up, resolved as if they were public. Everything else
// goes through the real check, so loopback stays blocked.
const resolved: Record<string, { address: string; family: 4 | 6 }[]> = {};
const lookups: string[] = [];

vi.mock("@linkwarden/lib/ssrf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@linkwarden/lib/ssrf")>();
  return {
    ...actual,
    resolveHostnameForServerSideFetch: vi.fn(async (hostname: string) => {
      lookups.push(hostname);
      return (
        resolved[hostname] ?? actual.resolveHostnameForServerSideFetch(hostname)
      );
    }),
  };
});

let proxy: URL;
let server: http.Server;
let port: number;
let slowResponseMs = 0;

beforeAll(async () => {
  vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", undefined);

  server = http.createServer((req, res) => {
    setTimeout(() => res.end(`hello from ${req.url}`), slowResponseMs);
  });
  // IPv4 only, so ::1 on the same port refuses
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;

  proxy = new URL(await getSsrfProxyUrl());
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// Opens a CONNECT tunnel to `authority` and sends a plain HTTP request through it
const viaTunnel = (authority: string, timeoutMs = 10_000) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: "CONNECT",
      path: authority,
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.on("connect", (res, socket: net.Socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return resolve({ status: res.statusCode ?? 0, body: "" });
      }

      let body = "";
      socket.on("data", (chunk) => (body += chunk.toString()));
      socket.on("error", reject);
      socket.on("close", () => resolve({ status: 200, body }));
      socket.write(
        `GET /tunnel HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`
      );
    });
    req.end();
  });

// Sends a plain HTTP request through the proxy, the way a browser does
const viaForward = (url: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        headers: { host: new URL(url).host },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.setTimeout(10_000, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });

describe("ssrfProxy", () => {
  it("refuses a tunnel to an internal address", async () => {
    for (const authority of [
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
    ]) {
      expect((await viaTunnel(authority)).status, authority).toBe(403);
    }
  });

  // Closing the connection is what makes a browser fail the request, rather
  // than show an error page as the site's
  it("refuses to forward a request to an internal address", async () => {
    for (const url of [
      `http://127.0.0.1:${port}/`,
      `http://localhost:${port}/`,
      `http://[::1]:${port}/`,
    ]) {
      await expect(viaForward(url), url).rejects.toThrow("socket hang up");
    }
  });

  it("connects to the address it checked, without looking the name up again", async () => {
    // Not a name that resolves anywhere, so a second lookup would fail
    resolved["checked.test"] = [{ address: "127.0.0.1", family: 4 }];
    lookups.length = 0;

    const tunnel = await viaTunnel(`checked.test:${port}`);
    const forward = await viaForward(`http://checked.test:${port}/forward`);

    expect(tunnel.body).toContain("hello from /tunnel");
    expect(forward.body).toContain("hello from /forward");
    expect(lookups).toEqual(["checked.test", "checked.test"]);
  });

  it("tries the next address when the first one doesn't answer", async () => {
    resolved["two-addresses.test"] = [
      { address: "::1", family: 6 },
      { address: "127.0.0.1", family: 4 },
    ];

    const tunnel = await viaTunnel(`two-addresses.test:${port}`);
    const forward = await viaForward(
      `http://two-addresses.test:${port}/forward`
    );

    expect(tunnel.body).toContain("hello from /tunnel");
    expect(forward.body).toContain("hello from /forward");
  });

  // A page load waits 30 seconds for the first byte
  it("keeps a tunnel open for a server that takes a while to answer", async () => {
    resolved["slow.test"] = [{ address: "127.0.0.1", family: 4 }];
    slowResponseMs = 16_000;

    try {
      const tunnel = await viaTunnel(`slow.test:${port}`, 25_000);
      expect(tunnel.body).toContain("hello from /tunnel");
    } finally {
      slowResponseMs = 0;
    }
  }, 30_000);
});
