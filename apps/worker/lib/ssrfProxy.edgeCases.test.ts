import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import net, { AddressInfo } from "node:net";
import { getSsrfProxyUrl } from "./ssrfProxy";

// Names the tests make up, resolved as if they were public. Everything else
// goes through the real check.
const resolved: Record<string, { address: string; family: 4 | 6 }[]> = {};

vi.mock("@linkwarden/lib/ssrf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@linkwarden/lib/ssrf")>();
  return {
    ...actual,
    resolveHostnameForServerSideFetch: vi.fn(
      async (hostname: string) =>
        resolved[hostname] ?? actual.resolveHostnameForServerSideFetch(hostname)
    ),
  };
});

let proxy: URL;
// Listens on every interface, so any loopback or "this host" form that got
// through would land here
let server: http.Server;
let port: number;
let connections = 0;
let lastHeaders: http.IncomingHttpHeaders = {};
let upstreamSockets: net.Socket[] = [];

beforeAll(async () => {
  vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", undefined);

  server = http.createServer((req, res) => {
    lastHeaders = req.headers;
    if (req.url?.startsWith("/hang")) return;
    res.end("internal");
  });
  server.on("connection", (socket) => {
    connections++;
    upstreamSockets.push(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::", resolve);
  });
  port = (server.address() as AddressInfo).port;

  proxy = new URL(await getSsrfProxyUrl());
});

afterAll(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const tunnelStatus = (authority: string) =>
  new Promise<number>((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: "CONNECT",
      path: authority,
    });
    req.setTimeout(10_000, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.end();
  });

// The status, or "closed" when the proxy closes the connection without one
const forwardStatus = (url: string, headers: Record<string, string> = {}) =>
  new Promise<number | "closed">((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        headers: { host: new URL(url).host, ...headers },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      }
    );
    req.setTimeout(10_000, () => req.destroy(new Error("timed out")));
    req.on("error", (error: NodeJS.ErrnoException) =>
      error.code === "ECONNRESET" ? resolve("closed") : reject(error)
    );
    req.end();
  });

describe("ssrfProxy, internal addresses in other spellings", () => {
  // How Chrome writes them after normalising the URL, and a few it leaves as
  // they are
  const hosts = [
    "0.0.0.0",
    "[::]",
    "[::ffff:7f00:1]",
    "[::ffff:127.0.0.1]",
    "[0:0:0:0:0:0:0:1]",
    "127.1",
    "2130706433",
    "0x7f000001",
    "LOCALHOST",
    "localhost.",
    "foo.localhost",
    "169.254.169.254",
    "[fe80::1]",
    "[fd00:ec2::254]",
    "10.0.0.1",
    "192.168.1.1",
  ];

  it.for(hosts)("refuses a tunnel to %s", async (host) => {
    connections = 0;
    expect(await tunnelStatus(`${host}:${port}`)).toBe(403);
    expect(connections).toBe(0);
  });

  it.for(hosts)("refuses to forward a request to %s", async (host) => {
    connections = 0;
    expect(await forwardStatus(`http://${host}:${port}/`)).toBe("closed");
    expect(connections).toBe(0);
  });
});

describe("ssrfProxy, forwarded plain HTTP requests", () => {
  // Headers meant for the proxy itself; a site that sees them knows a proxy
  // is in the way
  it("doesn't pass the browser's proxy headers on to the site", async () => {
    resolved["headers.test"] = [{ address: "127.0.0.1", family: 4 }];

    await forwardStatus(`http://headers.test:${port}/`, {
      "proxy-connection": "keep-alive",
      "proxy-authorization": "Basic dXNlcjpwYXNz",
    });

    expect(lastHeaders["proxy-connection"]).toBeUndefined();
    expect(lastHeaders["proxy-authorization"]).toBeUndefined();
  });

  // So the browser fails the page, instead of an empty error page being
  // archived as the site
  it("closes the connection when the site can't be reached", async () => {
    resolved["down.test"] = [{ address: "127.0.0.1", family: 4 }];
    const closed = http.createServer();
    await new Promise<void>((resolve) =>
      closed.listen(0, "127.0.0.1", resolve)
    );
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    expect(await forwardStatus(`http://down.test:${deadPort}/`)).toBe("closed");
  });

  it("closes the connection to a site that never answers once the browser gives up", async () => {
    resolved["hangs.test"] = [{ address: "127.0.0.1", family: 4 }];
    upstreamSockets = [];

    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      path: `http://hangs.test:${port}/hang`,
      headers: { host: `hangs.test:${port}` },
    });
    req.on("error", () => {});
    req.end();

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(upstreamSockets.length).toBe(1);
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    expect(upstreamSockets[0].destroyed).toBe(true);
  });
});
