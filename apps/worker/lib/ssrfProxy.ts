import http from "http";
import net from "net";
import { pipeline } from "stream";
import { resolveHostnameForServerSideFetch } from "@linkwarden/lib/ssrf";

/**
 * A localhost-only forward proxy that pins every outbound connection to an IP
 * that has just been validated by the SSRF allow-list.
 *
 * Subprocesses like `monolith` and the local Chromium (see launchBrowser)
 * perform their own DNS resolution and fetching, outside `safeFetch`, so a
 * hostname can pass a separate validation check and then resolve to an
 * internal address when the subprocess connects (DNS rebinding / TOCTOU).
 * Routing the subprocess through this proxy (via HTTP(S)_PROXY, or Chromium's
 * proxy setting) closes that gap: the proxy resolves the host once,
 * validates it, and connects the socket to that exact IP. For HTTPS the TLS
 * session stays end-to-end between the subprocess and the origin through the
 * CONNECT tunnel, so certificates and SNI are unaffected — only the IP the
 * socket lands on is constrained.
 */

let serverPromise: Promise<string> | null = null;

const CONNECT_TIMEOUT_MS = 15_000;

// How long an open connection may sit with nothing sent either way. A page
// load waits 30 seconds for a slow server to answer, so this has to be longer.
const IDLE_TIMEOUT_MS = 60_000;

// How long each of a host's addresses gets to answer before the next one is
// tried. Node's default, 250ms, gives up on far-away servers, and on any
// server after one lost packet, and the address it moves on to may be one
// this machine can't reach at all (IPv6 where there's none).
const ATTEMPT_TIMEOUT_MS = 2_500;

// Headers meant for the proxy rather than the site. Chrome's Proxy-Connection
// would tell the site a proxy is in use.
const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
];

// Resolves the host once and returns a lookup that hands back only the
// addresses that passed the check, so the socket can't land anywhere else and
// can still try the next address when the first one doesn't answer.
// resolveHostnameForServerSideFetch throws UnsafeUrlError if the host is
// blocked or resolves to a blocked address. Node skips the lookup for an IP
// literal, which is then the address that was checked.
async function resolvePinnedLookup(
  hostname: string
): Promise<net.LookupFunction> {
  const addresses = await resolveHostnameForServerSideFetch(hostname);

  return ((_hostname, options, callback) => {
    if (options.all) {
      callback(null, [...addresses]);
    } else {
      callback(null, addresses[0].address, addresses[0].family);
    }
  }) as net.LookupFunction;
}

function stripBrackets(host: string): string {
  return host.replace(/^\[/, "").replace(/\]$/, "");
}

// Split a CONNECT authority ("host:port" or "[::1]:port") into host and port.
function splitAuthority(authority: string): { host: string; port: number } {
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    const host = authority.slice(1, end);
    const port = Number(authority.slice(end + 2));
    return { host, port: port || 443 };
  }

  const idx = authority.lastIndexOf(":");
  if (idx === -1) return { host: authority, port: 443 };

  return {
    host: authority.slice(0, idx),
    port: Number(authority.slice(idx + 1)) || 443,
  };
}

// HTTPS (and any tunneled protocol): validate the host, then tunnel raw bytes
// to the validated IP.
function handleConnect(
  req: http.IncomingMessage,
  clientSocket: net.Socket,
  head: Buffer
) {
  clientSocket.on("error", () => clientSocket.destroy());

  const { host, port } = splitAuthority(req.url || "");

  resolvePinnedLookup(host)
    .then((lookup) => {
      const serverSocket = net.connect(
        {
          host,
          port,
          lookup,
          autoSelectFamily: true,
          autoSelectFamilyAttemptTimeout: ATTEMPT_TIMEOUT_MS,
        },
        () => {
          serverSocket.setTimeout(IDLE_TIMEOUT_MS);
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head && head.length) serverSocket.write(head);
          serverSocket.pipe(clientSocket);
          clientSocket.pipe(serverSocket);
        }
      );

      serverSocket.setTimeout(CONNECT_TIMEOUT_MS, () => serverSocket.destroy());
      serverSocket.on("error", () => clientSocket.destroy());
      serverSocket.on("close", () => clientSocket.destroy());
      clientSocket.on("close", () => serverSocket.destroy());
    })
    .catch(() => {
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
    });
}

function headersForSite(req: http.IncomingMessage, host: string) {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  const named = String(req.headers.connection ?? "")
    .toLowerCase()
    .split(",")
    .map((name) => name.trim());

  for (const name of HOP_BY_HOP_HEADERS.concat(named)) delete headers[name];

  // Preserve the original Host so virtual-hosted servers respond correctly
  // even though we connect by IP.
  headers.host = host;
  return headers;
}

// Plain HTTP forward-proxy requests arrive in absolute form ("GET http://...").
// When the site isn't allowed or can't be reached, the connection is closed
// without an answer, so the browser fails the request the way it would
// without a proxy, rather than showing (and archiving) a blank error page.
function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  let target: URL;
  try {
    target = new URL(req.url || "");
  } catch {
    res.writeHead(400).end();
    return;
  }

  if (target.protocol !== "http:") {
    res.writeHead(400).end();
    return;
  }

  const hostname = stripBrackets(target.hostname);

  resolvePinnedLookup(hostname)
    .then((lookup) => {
      // http passes the socket options it doesn't use on to net.connect,
      // though its types don't list them
      const options: http.RequestOptions &
        Pick<net.TcpNetConnectOpts, "autoSelectFamilyAttemptTimeout"> = {
        host: hostname,
        lookup,
        autoSelectFamilyAttemptTimeout: ATTEMPT_TIMEOUT_MS,
        port: Number(target.port) || 80,
        method: req.method,
        path: target.pathname + target.search,
        headers: headersForSite(req, target.host),
        timeout: IDLE_TIMEOUT_MS,
      };

      const proxyReq = http.request(options, (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        // An answer cut off on one side is cut off on the other
        pipeline(proxyRes, res, () => {});
      });

      proxyReq.on("timeout", () => proxyReq.destroy());
      proxyReq.on("error", () => res.destroy());

      // The browser gave up before the answer came through
      res.on("close", () => {
        if (!res.writableFinished) proxyReq.destroy();
      });

      req.pipe(proxyReq);
    })
    .catch(() => res.destroy());
}

/**
 * Starts the proxy on first use (bound to 127.0.0.1, ephemeral port) and
 * returns its URL, e.g. "http://127.0.0.1:54321". The single instance is
 * reused for the lifetime of the worker.
 */
export function getSsrfProxyUrl(): Promise<string> {
  if (!serverPromise) {
    serverPromise = new Promise<string>((resolve, reject) => {
      const server = http.createServer(handleRequest);
      server.on("connect", handleConnect);
      server.on("error", reject);

      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address && typeof address === "object") {
          resolve(`http://127.0.0.1:${address.port}`);
        } else {
          reject(new Error("Failed to determine SSRF proxy address."));
        }
      });

      // Don't keep the process alive solely for the proxy.
      server.unref();
    });
  }

  return serverPromise;
}
