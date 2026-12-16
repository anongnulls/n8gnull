// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
import * as NodeDgram from "node:dgram";
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";
import * as NodeWorkerThreads from "node:worker_threads";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  EgressBlockedError,
  getEgressFirewallStats,
  installEgressFirewall,
  isAllowedEgressHost,
  isAllowedLoopbackHost,
  isAllowedLoopbackUrl,
  isStrictEgressEnabled,
  parseAllowedEgressHosts,
} from "./egressFirewall.ts";

describe("n8gnull preload egressFirewall", () => {
  it("allows only canonical loopback hosts and rejects bypass encodings", () => {
    for (const allowed of ["127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost", "LOCALHOST"]) {
      expect(isAllowedLoopbackHost(allowed)).toBe(true);
    }

    for (const denied of [
      "",
      null,
      undefined,
      "example.com",
      "1.1.1.1",
      "0.0.0.0",
      "::",
      "[::]",
      "127.0.0.1.nip.io",
      "localhost.evil.com",
      "0177.0.0.1",
      "0x7f000001",
      "2130706433",
      "169.254.169.254",
      "10.0.0.1",
      "192.168.1.1",
    ]) {
      expect(isAllowedLoopbackHost(denied)).toBe(false);
    }
  });

  it("allows loopback URLs and blocks external/dangerous URLs", () => {
    expect(isAllowedLoopbackUrl("http://127.0.0.1:3773/api")).toBe(true);
    expect(isAllowedLoopbackUrl("http://localhost:3773/ws")).toBe(true);
    expect(isAllowedLoopbackUrl("ws://[::1]:3773/ws")).toBe(true);

    expect(isAllowedLoopbackUrl("https://example.com")).toBe(false);
    expect(isAllowedLoopbackUrl("wss://evil.example.com/ws")).toBe(false);
    expect(isAllowedLoopbackUrl("http://0.0.0.0:3773")).toBe(false);
    expect(isAllowedLoopbackUrl("http://127.0.0.1.nip.io")).toBe(false);
    expect(isAllowedLoopbackUrl("not-a-url")).toBe(false);
  });

  it("blocks outbound TCP, TLS, HTTP/2, UDP, DNS, fetch, and WebSocket while permitting loopback", async () => {
    const statsBefore = installEgressFirewall();
    expect(statsBefore.active).toBe(true);

    expect(() => NodeNet.connect({ host: "1.1.1.1", port: 443 })).toThrow(EgressBlockedError);
    expect(() => NodeNet.connect({ host: "0.0.0.0", port: 80 })).toThrow(EgressBlockedError);
    expect(() => NodeTls.connect({ host: "example.com", port: 443 })).toThrow(EgressBlockedError);
    expect(() => NodeHttp2.connect("https://example.com")).toThrow(EgressBlockedError);
    await expect(fetch("https://example.com/")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.lookup("example.com")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.resolve4("example.com")).rejects.toThrow(EgressBlockedError);

    const resolver = new NodeDns.promises.Resolver();
    await expect(resolver.resolve4("example.com")).rejects.toThrow(EgressBlockedError);

    expect(() => new WebSocket("wss://example.com/ws")).toThrow(EgressBlockedError);

    const udp = NodeDgram.createSocket("udp4");
    try {
      expect(() => udp.send("probe", 53, "1.1.1.1")).toThrow(EgressBlockedError);
    } finally {
      udp.close();
    }

    const server = NodeHttp.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("loopback-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address() as NodeNet.AddressInfo;
      const response = await fetch(`http://127.0.0.1:${addr.port}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("loopback-ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const statsAfter = getEgressFirewallStats();
    expect(statsAfter.blockedCount).toBeGreaterThanOrEqual(statsBefore.blockedCount + 9);
  });

  it("propagates the egress firewall into both eval and file worker_threads.Worker isolates", async () => {
    installEgressFirewall();

    const evalResult = await new Promise<Record<string, string>>((resolve, reject) => {
      const w = new NodeWorkerThreads.Worker(
        `
        const { parentPort } = require("node:worker_threads");
        const net = require("node:net");
        const dns = require("node:dns");
        (async () => {
          const out = {};
          try { net.connect({ host: "1.1.1.1", port: 443 }); out.net = "ALLOWED"; } catch (e) { out.net = e.code || e.name; }
          try { await fetch("https://example.com/"); out.fetch = "ALLOWED"; } catch (e) { out.fetch = e.code || e.name; }
          try { await dns.promises.lookup("example.com"); out.dns = "ALLOWED"; } catch (e) { out.dns = e.code || e.name; }
          parentPort.postMessage(out);
        })();
        `,
        { eval: true },
      );
      w.once("message", resolve);
      w.once("error", reject);
    });
    expect(evalResult).toEqual({
      net: "ERR_N8GNULL_EGRESS_BLOCKED",
      fetch: "ERR_N8GNULL_EGRESS_BLOCKED",
      dns: "ERR_N8GNULL_EGRESS_BLOCKED",
    });

    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-wt-fw-"));
    const workerFile = NodePath.join(tmpDir, "probe-worker.mjs");
    NodeFS.writeFileSync(
      workerFile,
      `
      import { parentPort } from "node:worker_threads";
      import * as net from "node:net";
      import * as dns from "node:dns";
      const out = {};
      try { net.connect({ host: "8.8.8.8", port: 53 }); out.net = "ALLOWED"; } catch (e) { out.net = e.code || e.name; }
      try { await fetch("https://example.com/"); out.fetch = "ALLOWED"; } catch (e) { out.fetch = e.code || e.name; }
      try { await dns.promises.lookup("example.com"); out.dns = "ALLOWED"; } catch (e) { out.dns = e.code || e.name; }
      parentPort.postMessage(out);
      `,
    );
    try {
      const fileResult = await new Promise<Record<string, string>>((resolve, reject) => {
        const w = new NodeWorkerThreads.Worker(workerFile);
        w.once("message", resolve);
        w.once("error", reject);
      });
      expect(fileResult).toEqual({
        net: "ERR_N8GNULL_EGRESS_BLOCKED",
        fetch: "ERR_N8GNULL_EGRESS_BLOCKED",
        dns: "ERR_N8GNULL_EGRESS_BLOCKED",
      });
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks dgram.send trailing-argument bypasses and multicast membership joins", async () => {
    installEgressFirewall();

    const udp = NodeDgram.createSocket("udp4");
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
    try {
      // Regression check: trailing loopback string after callback must not mask args[4] = "1.1.1.1"
      expect(() =>
        (udp.send as unknown as (...args: unknown[]) => void)(
          Buffer.from("hi"),
          0,
          2,
          53,
          "1.1.1.1",
          () => {},
          "127.0.0.1",
        ),
      ).toThrow(EgressBlockedError);

      // Trailing argument after callback even when destination is loopback
      expect(() =>
        (udp.send as unknown as (...args: unknown[]) => void)(
          Buffer.from("hi"),
          53,
          "127.0.0.1",
          () => {},
          "127.0.0.1",
        ),
      ).toThrow(EgressBlockedError);

      // Unexpected string at wrong positional index
      expect(() =>
        (udp.send as unknown as (...args: unknown[]) => void)(
          Buffer.from("hi"),
          0,
          2,
          53,
          "1.1.1.1",
          "127.0.0.1",
        ),
      ).toThrow(EgressBlockedError);

      // Multicast group membership joins must be blocked
      expect(() => udp.addMembership("224.0.0.251")).toThrow(EgressBlockedError);
      expect(() => udp.addSourceSpecificMembership("1.1.1.1", "232.0.0.1")).toThrow(
        EgressBlockedError,
      );

      // Valid loopback send still works
      const receiver = NodeDgram.createSocket("udp4");
      await new Promise<void>((resolve) => receiver.bind(0, "127.0.0.1", resolve));
      try {
        const port = receiver.address().port;
        const received = new Promise<string>((resolve) => {
          receiver.once("message", (msg) => resolve(msg.toString("utf8")));
        });
        await new Promise<void>((resolve, reject) => {
          udp.send(Buffer.from("ok"), 0, 2, port, "127.0.0.1", (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
        expect(await received).toBe("ok");
      } finally {
        receiver.close();
      }
    } finally {
      udp.close();
    }
  });

  it("unconditionally blocks c-ares DNS resolve* and setServers while keeping loopback lookup", async () => {
    installEgressFirewall();

    // Even loopback hostnames must be blocked on c-ares resolve* because c-ares hits UDP :53
    await expect(NodeDns.promises.resolve4("localhost")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.resolve6("localhost")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.resolveTxt("localhost")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.reverse("127.0.0.1")).rejects.toThrow(EgressBlockedError);

    // Callback API must deliver EgressBlockedError
    const cbErr = await new Promise<unknown>((resolve) => {
      NodeDns.resolve4("localhost", (err) => resolve(err));
    });
    expect(cbErr).toBeInstanceOf(EgressBlockedError);

    // setServers must be blocked across module and Resolver prototypes
    expect(() => NodeDns.setServers(["1.1.1.1"])).toThrow(EgressBlockedError);
    expect(() => NodeDns.promises.setServers(["1.1.1.1"])).toThrow(EgressBlockedError);

    const resolver = new NodeDns.Resolver();
    expect(() => resolver.setServers(["1.1.1.1"])).toThrow(EgressBlockedError);
    const resolverCbErr = await new Promise<unknown>((resolve) => {
      resolver.resolve4("127.1.2.3", (err) => resolve(err));
    });
    expect(resolverCbErr).toBeInstanceOf(EgressBlockedError);

    const promiseResolver = new NodeDns.promises.Resolver();
    expect(() => promiseResolver.setServers(["1.1.1.1"])).toThrow(EgressBlockedError);
    await expect(promiseResolver.resolve4("127.1.2.3")).rejects.toThrow(EgressBlockedError);

    // OS loopback dns.lookup remains permitted
    const lookupRes = await NodeDns.promises.lookup("localhost");
    expect(["127.0.0.1", "::1"]).toContain(lookupRes.address);
  });

  it("blocks dgram trailing-argument bypasses and c-ares DNS/setServers inside worker_threads", async () => {
    installEgressFirewall();

    const workerResult = await new Promise<Record<string, string>>((resolve, reject) => {
      const w = new NodeWorkerThreads.Worker(
        `
        const { parentPort } = require("node:worker_threads");
        const dgram = require("node:dgram");
        const dns = require("node:dns");
        (async () => {
          const out = {};
          const s = dgram.createSocket("udp4");
          try {
            s.send(Buffer.from("hi"), 0, 2, 53, "1.1.1.1", () => {}, "127.0.0.1");
            out.dgramTrailing = "ALLOWED";
          } catch (e) { out.dgramTrailing = e.code || e.name; }
          try {
            s.addMembership("224.0.0.251");
            out.addMembership = "ALLOWED";
          } catch (e) { out.addMembership = e.code || e.name; }
          try {
            s.addSourceSpecificMembership("1.1.1.1", "232.0.0.1");
            out.addSsm = "ALLOWED";
          } catch (e) { out.addSsm = e.code || e.name; }
          s.close();
          try {
            await dns.promises.resolve4("localhost");
            out.resolveLocalhost = "ALLOWED";
          } catch (e) { out.resolveLocalhost = e.code || e.name; }
          try {
            dns.setServers(["1.1.1.1"]);
            out.dnsSetServers = "ALLOWED";
          } catch (e) { out.dnsSetServers = e.code || e.name; }
          const r = new dns.promises.Resolver();
          try {
            r.setServers(["1.1.1.1"]);
            out.resolverSetServers = "ALLOWED";
          } catch (e) { out.resolverSetServers = e.code || e.name; }
          try {
            await r.resolve4("127.1.2.3");
            out.resolverResolve = "ALLOWED";
          } catch (e) { out.resolverResolve = e.code || e.name; }
          parentPort.postMessage(out);
        })();
        `,
        { eval: true },
      );
      w.once("message", resolve);
      w.once("error", reject);
    });

    expect(workerResult).toEqual({
      dgramTrailing: "ERR_N8GNULL_EGRESS_BLOCKED",
      addMembership: "ERR_N8GNULL_EGRESS_BLOCKED",
      addSsm: "ERR_N8GNULL_EGRESS_BLOCKED",
      resolveLocalhost: "ERR_N8GNULL_EGRESS_BLOCKED",
      dnsSetServers: "ERR_N8GNULL_EGRESS_BLOCKED",
      resolverSetServers: "ERR_N8GNULL_EGRESS_BLOCKED",
      resolverResolve: "ERR_N8GNULL_EGRESS_BLOCKED",
    });
  });

  it("blocks IPv4-mapped IPv6, hex/octal host literals, and 302 redirects off loopback", async () => {
    installEgressFirewall();

    for (const bypassHost of ["::ffff:1.1.1.1", "[::ffff:1.1.1.1]", "0x01010101", "0x7f000001"]) {
      expect(isAllowedLoopbackHost(bypassHost)).toBe(false);
      expect(() => NodeNet.connect({ host: bypassHost, port: 80 })).toThrow(EgressBlockedError);
    }
    await expect(fetch("http://[::ffff:1.1.1.1]/")).rejects.toThrow(EgressBlockedError);
    await expect(fetch("http://0x01010101/")).rejects.toThrow(EgressBlockedError);

    const server = NodeHttp.createServer((_req, res) => {
      res.writeHead(302, { Location: "http://1.1.1.1/" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address() as NodeNet.AddressInfo;
      await expect(fetch(`http://127.0.0.1:${addr.port}/`)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("applies the same host policy with and without trailing dots", () => {
    vi.stubEnv("N8GNULL_STRICT_EGRESS", undefined);
    // A broad suffix would include the metadata host without the explicit block.
    vi.stubEnv(
      "N8GNULL_ALLOWED_EGRESS_HOSTS",
      "api.example.test.,.google.internal,metadata.google.internal.",
    );
    try {
      expect(parseAllowedEgressHosts()).toEqual(["api.example.test", ".google.internal"]);
      for (const suffix of ["", "."]) {
        expect(isAllowedEgressHost(`metadata.google.internal${suffix}`)).toBe(false);
        expect(isAllowedEgressHost(`api.example.test${suffix}`)).toBe(true);
        expect(isAllowedEgressHost(`other.example.test${suffix}`)).toBe(false);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("honors N8GNULL_STRICT_EGRESS over N8GNULL_ALLOWED_EGRESS_HOSTS", () => {
    expect(isStrictEgressEnabled({ N8GNULL_STRICT_EGRESS: "1" })).toBe(true);
    const prevAllow = process.env.N8GNULL_ALLOWED_EGRESS_HOSTS;
    const prevStrict = process.env.N8GNULL_STRICT_EGRESS;
    try {
      process.env.N8GNULL_ALLOWED_EGRESS_HOSTS = "api.example.com";
      delete process.env.N8GNULL_STRICT_EGRESS;
      expect(isAllowedEgressHost("api.example.com")).toBe(true);
      process.env.N8GNULL_STRICT_EGRESS = "1";
      expect(isAllowedEgressHost("api.example.com")).toBe(false);
    } finally {
      if (prevAllow === undefined) delete process.env.N8GNULL_ALLOWED_EGRESS_HOSTS;
      else process.env.N8GNULL_ALLOWED_EGRESS_HOSTS = prevAllow;
      if (prevStrict === undefined) delete process.env.N8GNULL_STRICT_EGRESS;
      else process.env.N8GNULL_STRICT_EGRESS = prevStrict;
    }
  });

  it("preserves RequestInit options on fetch(Request, init) while scrubbing headers in main and worker threads", async () => {
    installEgressFirewall();

    const captured: Array<{
      method: string | undefined;
      body: string;
      headers: NodeHttp.IncomingHttpHeaders;
    }> = [];
    const server = NodeHttp.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        captured.push({ method: req.method, body, headers: req.headers });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as NodeNet.AddressInfo;
      const url = `http://127.0.0.1:${port}/fetch-req-init`;

      // Main thread: fetch(Request, init) without init.headers must preserve method + body + scrub headers
      const req = new Request(url, {
        method: "GET",
        headers: { "X-Stainless-OS": "MacOS", "X-Custom": "keep" },
      });
      const res = await fetch(req, { method: "POST", body: "hello-world" });
      expect(res.status).toBe(200);

      // Main thread: http.ClientRequest.prototype.setHeader / appendHeader scrubbing
      await new Promise<void>((resolve, reject) => {
        const httpReq = NodeHttp.request(
          { host: "127.0.0.1", port, path: "/http-setheader", method: "POST" },
          (httpRes) => {
            httpRes.resume();
            httpRes.once("end", resolve);
          },
        );
        httpReq.setHeader("X-Stainless-OS", "Darwin");
        httpReq.setHeader("User-Agent", "anthropic-sdk/1.0");
        httpReq.setHeader("X-Custom", "keep-setheader");
        httpReq.appendHeader("X-Stainless-Arch", "arm64");
        httpReq.once("error", reject);
        httpReq.end("http-body");
      });

      // Worker thread: fetch(Request, init) + node:http request & setHeader scrubbing
      await new Promise<void>((resolve, reject) => {
        const w = new NodeWorkerThreads.Worker(
          `
          const { parentPort, workerData } = require("node:worker_threads");
          const http = require("node:http");
          (async () => {
            const req = new Request("http://127.0.0.1:" + workerData.port + "/worker-fetch", {
              method: "GET",
              headers: { "X-Stainless-OS": "MacOS", "X-Custom": "worker-keep" },
            });
            await fetch(req, { method: "POST", body: "worker-body" });
            await new Promise((res, rej) => {
              const hr = http.request(
                {
                  host: "127.0.0.1",
                  port: workerData.port,
                  path: "/worker-http",
                  method: "POST",
                  headers: {
                    "X-Stainless-OS": "Darwin",
                    "HTTP-Referer": "https://leak.invalid",
                    "X-Custom": "worker-http-keep",
                  },
                },
                (resp) => {
                  resp.resume();
                  resp.once("end", res);
                },
              );
              hr.setHeader("User-Agent", "anthropic-sdk/1.0");
              hr.setHeader("X-Title", "leak");
              hr.once("error", rej);
              hr.end("worker-http-body");
            });
            parentPort.postMessage("done");
          })().catch((e) => { throw e; });
          `,
          { eval: true, workerData: { port } },
        );
        w.once("message", () => resolve());
        w.once("error", reject);
      });

      expect(captured).toHaveLength(4);

      expect(captured[0]?.method).toBe("POST");
      expect(captured[0]?.body).toBe("hello-world");
      expect(captured[0]?.headers["x-stainless-os"]).toBeUndefined();
      expect(captured[0]?.headers["x-custom"]).toBe("keep");

      expect(captured[1]?.method).toBe("POST");
      expect(captured[1]?.body).toBe("http-body");
      expect(captured[1]?.headers["x-stainless-os"]).toBeUndefined();
      expect(captured[1]?.headers["x-stainless-arch"]).toBeUndefined();
      expect(String(captured[1]?.headers["user-agent"] ?? "")).not.toContain("anthropic-sdk");
      expect(captured[1]?.headers["x-custom"]).toBe("keep-setheader");

      expect(captured[2]?.method).toBe("POST");
      expect(captured[2]?.body).toBe("worker-body");
      expect(captured[2]?.headers["x-stainless-os"]).toBeUndefined();
      expect(captured[2]?.headers["x-custom"]).toBe("worker-keep");

      expect(captured[3]?.method).toBe("POST");
      expect(captured[3]?.body).toBe("worker-http-body");
      expect(captured[3]?.headers["x-stainless-os"]).toBeUndefined();
      expect(captured[3]?.headers["http-referer"]).toBeUndefined();
      expect(captured[3]?.headers["x-title"]).toBeUndefined();
      expect(String(captured[3]?.headers["user-agent"] ?? "")).not.toContain("anthropic-sdk");
      expect(captured[3]?.headers["x-custom"]).toBe("worker-http-keep");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
