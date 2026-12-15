// @effect-diagnostics nodeBuiltinImport:off
/**
 * Lets the renderer (`http://127.0.0.1:<server port>`) reach an SSH tunnel on another port without
 * relaxing any server's cross-port Origin rule: admits only the local server's Origins, presents
 * each request to the remote as same-port, maps CORS back, and drops cookies both ways.
 */
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

export interface SshOriginProxy {
  readonly upstreamBaseUrl: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly close: () => Promise<void>;
}

export interface SshOriginProxyOptions {
  /** The SSH tunnel's local base URL, e.g. `http://127.0.0.1:62502/`. */
  readonly upstreamBaseUrl: string;
  /** Origins admitted by the local server; anything else is refused with 403. */
  readonly isAllowedOrigin: (origin: string) => boolean;
}

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

const ALLOWED_SEC_FETCH_SITES = new Set(["same-origin", "same-site", "none"]);

function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[@/?#\s]/.test(trimmed)) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(trimmed)
    ) {
      return false;
    }
    if (parsed.port !== "") {
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isAllowedSecFetchSite(secFetchSite: string | ReadonlyArray<string> | undefined): boolean {
  if (secFetchSite === undefined) return true;
  const value = Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite;
  if (typeof value !== "string") return false;
  return ALLOWED_SEC_FETCH_SITES.has(value.trim().toLowerCase());
}

function forwardedRequestHeaders(
  request: NodeHttp.IncomingMessage,
  upstream: URL,
): NodeHttp.OutgoingHttpHeaders {
  const headers: NodeHttp.OutgoingHttpHeaders = { ...request.headers };
  delete headers.cookie;
  delete headers.referer;
  headers.host = upstream.host;
  if (request.headers.origin !== undefined) headers.origin = upstream.origin;
  return headers;
}

function refuse(socket: NodeNet.Socket, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function startSshOriginProxy(options: SshOriginProxyOptions): Promise<SshOriginProxy> {
  const upstream = new URL(options.upstreamBaseUrl);
  const upstreamPort = Number(upstream.port);
  const sockets = new Set<NodeNet.Socket>();
  const agent = new NodeHttp.Agent({ keepAlive: true });
  const track = (socket: NodeNet.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const originAllowed = (origin: string | undefined) =>
    origin === undefined || options.isAllowedOrigin(origin);

  const server = NodeHttp.createServer((request, response) => {
    if (!isAllowedLoopbackHostHeader(request.headers.host)) {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("Forbidden: missing or non-loopback Host header rejected.");
      return;
    }
    if (!isAllowedSecFetchSite(request.headers["sec-fetch-site"])) {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("Forbidden: cross-site request rejected.");
      return;
    }
    const origin = request.headers.origin;
    if (!originAllowed(origin)) {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("Forbidden: origin not allowed for this SSH environment.");
      return;
    }
    const headers = forwardedRequestHeaders(request, upstream);
    for (const name of HOP_BY_HOP_HEADERS) delete headers[name];
    const upstreamRequest = NodeHttp.request(
      {
        hostname: upstream.hostname,
        port: upstreamPort,
        method: request.method,
        path: request.url,
        headers,
        agent,
      },
      (upstreamResponse) => {
        const responseHeaders: NodeHttp.OutgoingHttpHeaders = { ...upstreamResponse.headers };
        for (const name of HOP_BY_HOP_HEADERS) delete responseHeaders[name];
        delete responseHeaders["set-cookie"];
        if (
          origin !== undefined &&
          responseHeaders["access-control-allow-origin"] === upstream.origin
        ) {
          responseHeaders["access-control-allow-origin"] = origin;
        }
        response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);
        upstreamResponse.pipe(response);
      },
    );
    upstreamRequest.on("error", () => {
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "text/plain" });
        response.end("SSH environment tunnel is unavailable.");
      } else {
        response.destroy();
      }
    });
    request.pipe(upstreamRequest);
  });

  server.on("connection", track);
  server.on("upgrade", (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket, head) => {
    if (
      !isAllowedLoopbackHostHeader(request.headers.host) ||
      !isAllowedSecFetchSite(request.headers["sec-fetch-site"]) ||
      !originAllowed(request.headers.origin)
    ) {
      refuse(socket, "403 Forbidden");
      return;
    }
    const headers = forwardedRequestHeaders(request, upstream);
    const upstreamSocket = NodeNet.connect(upstreamPort, upstream.hostname);
    track(upstreamSocket);
    const destroyBoth = () => {
      socket.destroy();
      upstreamSocket.destroy();
    };
    socket.on("error", destroyBoth);
    socket.on("close", destroyBoth);
    upstreamSocket.on("error", destroyBoth);
    upstreamSocket.on("close", destroyBoth);
    upstreamSocket.once("connect", () => {
      const lines = [`${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
      }
      upstreamSocket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("SSH origin proxy did not bind a TCP port."));
        return;
      }
      const base = `127.0.0.1:${address.port}/`;
      resolve({
        upstreamBaseUrl: options.upstreamBaseUrl,
        httpBaseUrl: `http://${base}`,
        wsBaseUrl: `ws://${base}`,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            agent.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
