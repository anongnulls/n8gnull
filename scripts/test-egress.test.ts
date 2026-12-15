// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  auditStraceNetworkLogContent,
  nodeObserver,
  verifyStraceNetworkLog,
} from "./test-egress.ts";

describe("scripts/test-egress verifyStraceNetworkLog", () => {
  it("allows loopback AF_INET/AF_INET6 and non-DNS AF_UNIX sockets", () => {
    const cleanLog = [
      '1234 connect(5, {sa_family=AF_INET, sin_port=htons(3773), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '1234 connect(6, {sa_family=AF_INET6, sin6_port=htons(3773), sin6_addr=inet_pton(AF_INET6, "::1")}, 28) = 0',
      '1234 connect(7, {sa_family=AF_UNIX, sun_path="/tmp/n8gnull-local.sock"}, 28) = 0',
    ].join("\n");

    const audit = auditStraceNetworkLogContent(cleanLog);
    expect(audit.inetCalls).toBe(2);
    expect(audit.unixCalls).toBe(1);
    expect(audit.violations).toEqual([]);

    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-strace-test-"));
    try {
      const logPath = NodePath.join(tmpDir, "clean.log");
      NodeFS.writeFileSync(logPath, cleanLog, "utf8");
      expect(() => verifyStraceNetworkLog(logPath)).not.toThrow();
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("flags AF_UNIX DNS escapes via systemd-resolved and live nscd (ignoring ENOENT nscd probes)", () => {
    const dnsEscapeLines = [
      '2786724 connect(5, {sa_family=AF_UNIX, sun_path="/run/systemd/resolve/io.systemd.Resolve"}, 42) = 0',
      '2786725 connect(6, {sa_family=AF_UNIX, sun_path="/var/run/nscd/socket"}, 23) = 0',
      '2786726 connect(7, {sa_family=AF_UNIX, sun_path="/run/systemd/resolve/stub-resolv.sock"}, 40) = 0',
      '2786727 connect(8, {sa_family=AF_UNIX, sun_path="/run/systemd-resolved/socket"}, 31) = 0',
    ];

    dnsEscapeLines.push(
      '123 connect(5, {sa_family=AF_UNIX, sun_path="./io.systemd.Resolve"}, 21) = -1 ENOENT',
    );
    for (const line of dnsEscapeLines) {
      const audit = auditStraceNetworkLogContent(line);
      expect(audit.violations.length, `Expected violation for: ${line}`).toBe(1);
      expect(audit.violations[0]).toContain("[AF_UNIX DNS escape]");
    }

    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-strace-fail-"));
    try {
      const logPath = NodePath.join(tmpDir, "escape.log");
      NodeFS.writeFileSync(logPath, dnsEscapeLines[0]!, "utf8");
      expect(() => verifyStraceNetworkLog(logPath)).toThrow(/AF_UNIX DNS escape/);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("requires a live observer before reporting successful startup", () => {
    const home = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-observer-"));
    try {
      const file = NodePath.join(home.path, "startup.log");
      NodeFS.writeFileSync(file, "42 +++ exited with 0 +++\n");
      expect(() => verifyStraceNetworkLog(file, true)).toThrow(/Missing expected/);
      expect(() => verifyStraceNetworkLog(file)).toThrow(/Missing expected/);
      NodeFS.writeFileSync(file, "42 getpid() = 42\n");
      expect(() => verifyStraceNetworkLog(file, true)).not.toThrow();
      expect(() => verifyStraceNetworkLog(file)).toThrow(/Missing expected/);
      NodeFS.writeFileSync(
        file,
        '42 accept4(4, {sa_family=AF_INET6, inet_pton(AF_INET6, "::1", &sin6_addr)}, [28], 0) = 5',
      );
      expect(() => verifyStraceNetworkLog(file)).not.toThrow();
    } finally {
      home.remove();
    }
  });

  it("observes the tested listening port even when accept4 omits the peer address", () => {
    const home = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-observer-"));
    try {
      const file = NodePath.join(home.path, "server.log");
      const accept = "accept4(4, NULL, NULL, SOCK_CLOEXEC|SOCK_NONBLOCK) = 5";
      const address = '{sa_family=AF_INET, sin_port=htons(3773), sin_addr=inet_addr("127.0.0.1")}';
      const bind = `bind(4, ${address}, 16) = 0`;
      const local = `getsockname(4, ${address}, [128 => 16]) = 0`;
      expect(() => verifyStraceNetworkLog(file, false, 3773)).toThrow(/log missing/);
      NodeFS.writeFileSync(file + ".42", accept);
      const verify = (observation: string) => {
        NodeFS.writeFileSync(file + ".43", observation);
        verifyStraceNetworkLog(file, false, 3773);
      };

      expect(() => verify(bind)).not.toThrow();
      expect(() => verify(local)).not.toThrow();
      expect(() => verify("")).toThrow(/Missing expected/);
      expect(() => verify(bind.replace("3773", "37730"))).toThrow(/Missing expected/);
      expect(() => verify(bind.replace("bind", "connect"))).toThrow(/Missing expected/);
      expect(() => verify(bind.replace("= 0", "= -1 EADDRINUSE"))).toThrow(/Missing expected/);
      expect(() => verify(bind.replace("inet_addr", "unknown"))).toThrow(/unrecognized/);
      NodeFS.writeFileSync(file + ".44", local.replace("127.0.0.1", "192.0.2.1"));
      expect(() => verify(bind)).toThrow(/non-loopback/);
    } finally {
      home.remove();
    }
  });

  it("counts failed DNS attempts and every destination in batched sends", () => {
    const local = '{sa_family=AF_INET, sin_port=htons(8080), sin_addr=inet_addr("127.0.0.1")}';
    const external = local.replace("127.0.0.1", "192.0.2.1");
    const v6 = '{sa_family=AF_INET6, sin6_port=htons(53), inet_pton(AF_INET6, "::1", &sin6_addr)}';
    const lines = [
      `sendmmsg(4, [{msg_name=${local}}, {msg_name=${external}}], 2, 0) = -1 ENETUNREACH`,
      `connect(5, ${local.replace("8080", "53")}, 16) = -1 ECONNREFUSED`,
      `sendto(5, "", 8, 0, ${v6}, 28) = -1 EPERM`,
      `bind(6, ${local.replace("8080", "53")}, 16) = 0`,
    ];
    const result = auditStraceNetworkLogContent(lines.join("\n"));
    expect(result.inetCalls).toBe(5);
    expect(result.violations).toHaveLength(3);
    expect(result.violations.filter((line) => line.includes("[DNS attempt]"))).toHaveLength(2);
  });

  it("rejects absent Node observers and mismatched controls", () => {
    const dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "network-observer-"));
    try {
      const observer = nodeObserver(dir.path, "sample");
      expect(() => observer.verify("cli")).toThrow();
      const quiet = NodeChildProcess.spawnSync(process.execPath, [...observer.args, "-e", ""]);
      expect(quiet.status).toBe(0);
      expect(() => observer.verify("cli")).not.toThrow();
      expect(() => observer.verify("server")).toThrow(/listening socket/);
      expect(() => observer.verify("control")).toThrow(/DNS=0, TCP=0/);
      NodeFS.appendFileSync(NodePath.join(dir.path, "sample.events"), "tcp\ndns\n");
      expect(() => observer.verify("control")).not.toThrow();
      expect(() => observer.verify("cli")).toThrow(/DNS=1, TCP=1/);
    } finally {
      dir.remove();
    }
  });

  it("still flags non-loopback AF_INET connections", () => {
    const line =
      '2786724 connect(5, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("140.82.121.3")}, 16) = -1';
    const audit = auditStraceNetworkLogContent(line);
    expect(audit.violations).toEqual([line]);
  });
});
