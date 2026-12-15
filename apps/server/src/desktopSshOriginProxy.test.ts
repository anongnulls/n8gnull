// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - drives a real loopback proxy with Node sockets and fetch.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { afterEach, assert, it } from "@effect/vitest";

import { startSshOriginProxy, type SshOriginProxy } from "./desktopSshOriginProxy.ts";
import { isAllowedLoopbackOrAppOrigin } from "./httpCors.ts";

const UI_PORT = 50728;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

// Mirrors the server's loopback origin guard: a loopback Origin must match the Host port.
async function startStrictUpstream() {
  const seen: Array<NodeHttp.IncomingHttpHeaders> = [];
  const server = NodeHttp.createServer((request, response) => {
    seen.push(request.headers);
    if (
      !isAllowedLoopbackOrAppOrigin(request.headers.origin, { hostHeader: request.headers.host })
    ) {
      response.writeHead(403).end("cross-port");
      return;
    }
    response.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": "remote_session=1",
      ...(request.headers.origin ? { "access-control-allow-origin": request.headers.origin } : {}),
    });
    response.end(JSON.stringify({ ok: true }));
  });
  server.on("upgrade", (request, socket: NodeNet.Socket) => {
    seen.push(request.headers);
    if (
      !isAllowedLoopbackOrAppOrigin(request.headers.origin, { hostHeader: request.headers.host })
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
    );
    socket.on("data", (chunk) => socket.write(chunk));
    // HTTP servers are half-open; end the echo when the proxy hangs up.
    socket.on("end", () => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { baseUrl: `http://127.0.0.1:${port}/`, seen };
}

async function startProxy(upstreamBaseUrl: string): Promise<SshOriginProxy> {
  const proxy = await startSshOriginProxy({
    upstreamBaseUrl,
    isAllowedOrigin: (origin) => isAllowedLoopbackOrAppOrigin(origin, { allowedPort: UI_PORT }),
  });
  cleanups.unshift(proxy.close);
  return proxy;
}

it("lets the renderer origin through as a same-port request and maps CORS back", async () => {
  const upstream = await startStrictUpstream();
  const proxy = await startProxy(upstream.baseUrl);
  const uiOrigin = `http://127.0.0.1:${UI_PORT}`;

  const direct = await fetch(new URL("/api/x", upstream.baseUrl), {
    headers: { origin: uiOrigin },
  });
  assert.strictEqual(direct.status, 403, "the strict upstream refuses the renderer directly");

  const viaProxy = await fetch(new URL("/api/x", proxy.httpBaseUrl), {
    headers: { origin: uiOrigin, cookie: "t3_session=local-secret" },
  });
  assert.strictEqual(viaProxy.status, 200);
  assert.strictEqual(viaProxy.headers.get("access-control-allow-origin"), uiOrigin);
  assert.isNull(viaProxy.headers.get("set-cookie"));
  const forwarded = upstream.seen.at(-1);
  assert.isUndefined(forwarded?.cookie, "the local session cookie never reaches the remote");
  assert.strictEqual(forwarded?.origin, new URL(upstream.baseUrl).origin);
});

it("refuses origins the local server would refuse", async () => {
  const upstream = await startStrictUpstream();
  const proxy = await startProxy(upstream.baseUrl);
  const before = upstream.seen.length;
  const response = await fetch(new URL("/api/x", proxy.httpBaseUrl), {
    headers: { origin: "http://127.0.0.1:8080" },
  });
  assert.strictEqual(response.status, 403);
  assert.strictEqual(upstream.seen.length, before, "a refused request is never forwarded");
});

it("carries WebSocket upgrades from the renderer and refuses foreign ones", async () => {
  const upstream = await startStrictUpstream();
  const proxy = await startProxy(upstream.baseUrl);
  const port = Number(new URL(proxy.httpBaseUrl).port);
  const upgrade = (origin: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = NodeNet.connect(port, "127.0.0.1", () => {
        socket.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      let received = "";
      socket.on("data", (chunk) => {
        received += chunk.toString();
        if (received.includes("\r\n\r\n") && !received.includes("ping")) socket.write("ping");
        if (received.includes("ping") || received.startsWith("HTTP/1.1 403")) {
          socket.destroy();
          resolve(received);
        }
      });
      socket.on("error", reject);
    });
  const allowed = await upgrade(`http://127.0.0.1:${UI_PORT}`);
  assert.match(allowed, /^HTTP\/1\.1 101/u);
  assert.include(allowed, "ping");
  const refused = await upgrade("http://127.0.0.1:8080");
  assert.match(refused, /^HTTP\/1\.1 403/u);
});

it("refuses forged non-loopback Host headers and cross-site Sec-Fetch-Site on HTTP and WS", async () => {
  const upstream = await startStrictUpstream();
  const proxy = await startProxy(upstream.baseUrl);
  const port = Number(new URL(proxy.httpBaseUrl).port);
  const rawRequest = (payload: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = NodeNet.connect(port, "127.0.0.1", () => socket.write(payload));
      let received = "";
      socket.on("data", (chunk) => {
        received += chunk.toString();
        if (received.includes("\r\n\r\n")) {
          socket.destroy();
          resolve(received);
        }
      });
      socket.on("error", reject);
    });

  const before = upstream.seen.length;
  // DNS rebinding: forged Host with no Origin header must be rejected instead of rewritten.
  const rebindHttp = await rawRequest(
    `GET /api/x HTTP/1.1\r\nHost: attacker.example:${port}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(rebindHttp, /^HTTP\/1\.1 403/u);

  const crossSiteHttp = await rawRequest(
    `GET /api/x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Site: cross-site\r\nConnection: close\r\n\r\n`,
  );
  assert.match(crossSiteHttp, /^HTTP\/1\.1 403/u);

  const rebindWs = await rawRequest(
    `GET /ws HTTP/1.1\r\nHost: attacker.example:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
  );
  assert.match(rebindWs, /^HTTP\/1\.1 403/u);

  for (const headers of ["Connection: close", "Upgrade: websocket\r\nConnection: Upgrade"]) {
    for (const origin of ["", "Origin: \r\n", "Origin: null\r\n"]) {
      const denied = await rawRequest(
        `GET /api/x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${origin}${headers}\r\n\r\n`,
      );
      assert.match(denied, /^HTTP\/1\.1 403/u);
    }
    const wrongPort = await rawRequest(
      `GET /api/x HTTP/1.1\r\nHost: 127.0.0.1:1\r\nOrigin: http://127.0.0.1:${UI_PORT}\r\n${headers}\r\n\r\n`,
    );
    assert.match(wrongPort, /^HTTP\/1\.1 403/u);
  }

  const crossSiteWs = await rawRequest(
    `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Site: cross-site\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
  );
  assert.match(crossSiteWs, /^HTTP\/1\.1 403/u);

  assert.strictEqual(upstream.seen.length, before, "rejected requests must never reach upstream");
});
