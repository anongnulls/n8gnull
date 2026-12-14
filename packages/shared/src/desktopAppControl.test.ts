import { describe, expect, it } from "vite-plus/test";

import { resolveDesktopAppControlAddress } from "./desktopAppControl.ts";

describe("resolveDesktopAppControlAddress", () => {
  it.each([
    ["linux", "/tmp", "/tmp/n8gnull-1000", 107],
    ["linux", `/tmp/${"x".repeat(120)}`, "/tmp/n8gnull-1000", 107],
    ["darwin", `/tmp/${"x".repeat(55)}`, `/tmp/${"x".repeat(55)}/n8gnull-1000`, 103],
  ] as const)("keeps %s sockets short under %s", (platform, tempDir, directory, maxBytes) => {
    const first = resolveDesktopAppControlAddress({
      stateDir: `/home/user/${"long/".repeat(40)}userdata`,
      platform,
      tempDir,
      userId: 1000,
      runtimeDir: "",
      joinPath: (...segments) => segments.join("/"),
    });
    const second = resolveDesktopAppControlAddress({
      stateDir: "/home/user/.t3/other/userdata",
      platform,
      tempDir,
      userId: 1000,
      runtimeDir: "",
      joinPath: (...segments) => segments.join("/"),
    });

    expect(new TextEncoder().encode(first.address).byteLength).toBeLessThanOrEqual(maxBytes);
    expect(first.directory).toBe(directory);
    expect(first.address).not.toBe(second.address);
  });

  it("uses a Windows named pipe", () => {
    const result = resolveDesktopAppControlAddress({
      stateDir: "C:\\Users\\user\\.t3\\userdata",
      platform: "win32",
      tempDir: "C:\\Temp",
      userId: undefined,
      joinPath: (...segments) => segments.join("\\"),
    });

    expect(result.directory).toBeNull();
    expect(result.address).toMatch(/^\\\\\.\\pipe\\n8gnull-app-[a-f0-9]{24}$/);
  });
});

describe("resolveDesktopAppControlAddress Linux per-user isolation", () => {
  it("prefers XDG_RUNTIME_DIR/n8gnull on Linux instead of shared /tmp", () => {
    const res = resolveDesktopAppControlAddress({
      stateDir: "/home/user/.n8gnull/userdata",
      platform: "linux",
      tempDir: "/tmp",
      runtimeDir: "/run/user/1000",
      userId: 1000,
      joinPath: (...segments) => segments.join("/"),
    });
    expect(res.directory).toBe("/run/user/1000/n8gnull");
    expect(res.address.startsWith("/run/user/1000/n8gnull/")).toBe(true);
  });

  it("falls back to per-user stateDir/run when XDG_RUNTIME_DIR is unset and path fits", () => {
    const res = resolveDesktopAppControlAddress({
      stateDir: "/home/user/.n8gnull/userdata",
      platform: "linux",
      tempDir: "/tmp",
      runtimeDir: "",
      userId: 1000,
      joinPath: (...segments) => segments.join("/"),
    });
    expect(res.directory).toBe("/home/user/.n8gnull/userdata/run");
  });
});
