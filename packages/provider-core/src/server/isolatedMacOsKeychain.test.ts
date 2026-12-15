// @effect-diagnostics nodeBuiltinImport:off -- Tests real macOS isolated keychain behavior and safety rails.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  ensureIsolatedMacOsKeychainSync,
  invalidateIsolatedMacOsKeychainCache,
  resetIsolatedMacOsKeychainCache,
  resolveIsolatedMacOsKeychainPaths,
} from "./isolatedMacOsKeychain.ts";

describe("isolatedMacOsKeychain", () => {
  it("no-ops on non-darwin targets, missing dirs, control chars, system roots, and real host HOME", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-guards-"));
    try {
      expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "linux" })).toBe(false);
      expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "win32" })).toBe(false);
      expect(ensureIsolatedMacOsKeychainSync(undefined, { platform: "darwin" })).toBe(false);
      expect(
        ensureIsolatedMacOsKeychainSync(NodePath.join(tmp, "does-not-exist"), {
          platform: "darwin",
        }),
      ).toBe(false);
      expect(ensureIsolatedMacOsKeychainSync(`${tmp}\nnewline`, { platform: "darwin" })).toBe(
        false,
      );
      expect(ensureIsolatedMacOsKeychainSync(`${tmp}\\backslash`, { platform: "darwin" })).toBe(
        false,
      );
      expect(ensureIsolatedMacOsKeychainSync(`${tmp}"quote`, { platform: "darwin" })).toBe(false);
      expect(ensureIsolatedMacOsKeychainSync("/", { platform: "darwin" })).toBe(false);
      expect(ensureIsolatedMacOsKeychainSync("/System", { platform: "darwin" })).toBe(false);
      expect(ensureIsolatedMacOsKeychainSync("/SYSTEM", { platform: "darwin" })).toBe(false);
      expect(ensureIsolatedMacOsKeychainSync(NodeOS.homedir(), { platform: "darwin" })).toBe(false);
      expect(
        ensureIsolatedMacOsKeychainSync(NodeOS.homedir().toUpperCase(), { platform: "darwin" }),
      ).toBe(false);
      expect(
        ensureIsolatedMacOsKeychainSync(NodeOS.userInfo().homedir, { platform: "darwin" }),
      ).toBe(false);
      expect(
        ensureIsolatedMacOsKeychainSync(NodeOS.userInfo().homedir.toUpperCase(), {
          platform: "darwin",
        }),
      ).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(tmp, "Library"))).toBe(false);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "rejects symlink traversal beneath synthetic HOME without mutating symlink targets",
    () => {
      resetIsolatedMacOsKeychainCache();
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-sym-"));
      const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-outside-"));
      try {
        // Case 1: Library/Preferences is a symlink pointing outside synthetic HOME.
        NodeFS.mkdirSync(NodePath.join(tmp, "Library"), { recursive: true, mode: 0o700 });
        NodeFS.symlinkSync(outside, NodePath.join(tmp, "Library", "Preferences"));
        expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin" })).toBe(false);
        expect(NodeFS.readdirSync(outside)).toEqual([]);

        // Case 2: .keychain-pass is a symlink to an outside sentinel file.
        const tmp2 = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-sym2-"));
        const sentinelFile = NodePath.join(outside, "sentinel.txt");
        NodeFS.writeFileSync(sentinelFile, "do-not-overwrite", "utf8");
        try {
          NodeFS.mkdirSync(NodePath.join(tmp2, "Library", "Keychains"), {
            recursive: true,
            mode: 0o700,
          });
          NodeFS.symlinkSync(
            sentinelFile,
            NodePath.join(tmp2, "Library", "Keychains", ".keychain-pass"),
          );
          expect(ensureIsolatedMacOsKeychainSync(tmp2, { platform: "darwin" })).toBe(false);
          expect(NodeFS.readFileSync(sentinelFile, "utf8")).toBe("do-not-overwrite");
        } finally {
          NodeFS.rmSync(tmp2, { recursive: true, force: true });
        }
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
        NodeFS.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "provisions an isolated 0600 macOS keychain, supports Claude CLI security -i add/find/delete, survives lock+unlock and missing pass recovery, and never mutates host Keychain",
    () => {
      resetIsolatedMacOsKeychainCache();
      const hostDefaultBefore = NodeChildProcess.spawnSync(
        "/usr/bin/security",
        ["default-keychain"],
        { encoding: "utf8" },
      ).stdout;
      const hostListBefore = NodeChildProcess.spawnSync("/usr/bin/security", ["list-keychains"], {
        encoding: "utf8",
      }).stdout;

      const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated kc test-"));
      const tmp = NodePath.join(parent, "nested-home");
      try {
        expect(
          ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", createHomeDir: true }),
        ).toBe(true);
        const canonicalHome = NodeFS.realpathSync(tmp);

        const paths = resolveIsolatedMacOsKeychainPaths(canonicalHome);
        expect(NodeFS.existsSync(paths.keychainPath)).toBe(true);
        expect(NodeFS.existsSync(paths.passFilePath)).toBe(true);
        expect(NodeFS.existsSync(paths.securityPlistPath)).toBe(true);
        expect(NodeFS.statSync(paths.keychainsDir).mode & 0o777).toBe(0o700);
        expect(NodeFS.statSync(paths.preferencesDir).mode & 0o777).toBe(0o700);
        expect(NodeFS.statSync(paths.keychainPath).mode & 0o777).toBe(0o600);
        expect(NodeFS.statSync(paths.passFilePath).mode & 0o777).toBe(0o600);

        const isolatedEnv = { PATH: "/usr/bin:/bin", HOME: canonicalHome, USER: "testuser" };
        const defaultKc = NodeChildProcess.spawnSync("/usr/bin/security", ["default-keychain"], {
          encoding: "utf8",
          env: isolatedEnv,
        });
        expect(defaultKc.status).toBe(0);
        expect(defaultKc.stdout).toContain(paths.keychainPath);

        const service = "Claude Code-credentials-01234567";
        const payload = JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-token" } });
        const hex = Buffer.from(payload, "utf8").toString("hex");

        const addRes = NodeChildProcess.spawnSync("/usr/bin/security", ["-i"], {
          input: `add-generic-password -U -a "testuser" -s "${service}" -X "${hex}"\n`,
          encoding: "utf8",
          env: isolatedEnv,
        });
        expect(addRes.status).toBe(0);

        // Simulate reboot / logout by locking the keychain, then re-unlocking via helper.
        const lockRes = NodeChildProcess.spawnSync(
          "/usr/bin/security",
          ["lock-keychain", paths.keychainPath],
          { encoding: "utf8", env: isolatedEnv },
        );
        expect(lockRes.status).toBe(0);

        expect(
          ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", forceUnlock: true }),
        ).toBe(true);

        const findRes = NodeChildProcess.spawnSync(
          "/usr/bin/security",
          ["find-generic-password", "-a", "testuser", "-s", service, "-w"],
          { encoding: "utf8", env: isolatedEnv },
        );
        expect(findRes.status).toBe(0);
        expect(findRes.stdout.trim()).toBe(payload);

        // Deleting com.apple.security.plist must self-heal on next call.
        NodeFS.unlinkSync(paths.securityPlistPath);
        expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin" })).toBe(true);
        expect(NodeFS.existsSync(paths.securityPlistPath)).toBe(true);

        const delRes = NodeChildProcess.spawnSync(
          "/usr/bin/security",
          ["delete-generic-password", "-a", "testuser", "-s", service],
          { encoding: "utf8", env: isolatedEnv },
        );
        expect(delRes.status).toBe(0);

        // Corrupting or deleting .keychain-pass while keychain exists must recover cleanly instead of deadlocking.
        NodeFS.unlinkSync(paths.passFilePath);
        invalidateIsolatedMacOsKeychainCache(tmp);
        expect(
          ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", forceUnlock: true }),
        ).toBe(true);
        const addAfterRecover = NodeChildProcess.spawnSync("/usr/bin/security", ["-i"], {
          input: `add-generic-password -U -a "testuser" -s "${service}" -X "${hex}"\n`,
          encoding: "utf8",
          env: isolatedEnv,
        });
        expect(addAfterRecover.status).toBe(0);

        // Verify the host user's default keychain and search list were never touched.
        const hostDefaultAfter = NodeChildProcess.spawnSync(
          "/usr/bin/security",
          ["default-keychain"],
          { encoding: "utf8" },
        ).stdout;
        const hostListAfter = NodeChildProcess.spawnSync("/usr/bin/security", ["list-keychains"], {
          encoding: "utf8",
        }).stdout;
        expect(hostDefaultAfter).toBe(hostDefaultBefore);
        expect(hostListAfter).toBe(hostListBefore);
      } finally {
        NodeFS.rmSync(parent, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "never wipes an existing isolated keychain when unlock fails with a transient non-auth exit code",
    () => {
      resetIsolatedMacOsKeychainCache();
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-transient-"));
      const fakeBin = NodePath.join(tmp, "fake-security.sh");
      try {
        expect(
          ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", createHomeDir: true }),
        ).toBe(true);
        const canonicalHome = NodeFS.realpathSync(tmp);
        const paths = resolveIsolatedMacOsKeychainPaths(canonicalHome);
        const passBefore = NodeFS.readFileSync(paths.passFilePath, "utf8");
        const kcInodeBefore = NodeFS.statSync(paths.keychainPath).ino;

        // Fake security binary returning exit code 36 (transient I/O / lock error, not auth/corrupt).
        NodeFS.writeFileSync(fakeBin, "#!/bin/sh\nexit 36\n", { mode: 0o700 });
        invalidateIsolatedMacOsKeychainCache(tmp);
        expect(
          ensureIsolatedMacOsKeychainSync(tmp, {
            platform: "darwin",
            forceUnlock: true,
            securityBinary: fakeBin,
          }),
        ).toBe(false);

        // Both the keychain file and passfile must remain completely untouched.
        expect(NodeFS.existsSync(paths.keychainPath)).toBe(true);
        expect(NodeFS.statSync(paths.keychainPath).ino).toBe(kcInodeBefore);
        expect(NodeFS.readFileSync(paths.passFilePath, "utf8")).toBe(passBefore);
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
