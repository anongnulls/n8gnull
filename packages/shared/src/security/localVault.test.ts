// @effect-diagnostics nodeBuiltinImport:off
/* oxlint-disable t3code/no-global-process-runtime -- Test checks POSIX permissions and env vars directly. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { LocalVault, atomicWrite0600 } from "./localVault.ts";

describe("n8gnull Keychain-free LocalVault", () => {
  const dirs: string[] = [];

  const makeTempDir = () => {
    const d = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-vault-test-"));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    delete process.env.N8GNULL_VAULT_KEY_FD;
    delete process.env.CREDENTIALS_DIRECTORY;
    for (const d of dirs.splice(0)) {
      NodeFS.rmSync(d, { recursive: true, force: true });
    }
  });

  it("encrypts and decrypts in unattended mode with 0700 dir and 0600 keyfile", () => {
    const dir = NodePath.join(makeTempDir(), "vault");
    const vault = new LocalVault(dir);
    const ciphertext = vault.encryptString("super-secret-token");
    expect(vault.status().mode).toBe("unattended-keyfile");
    expect(Buffer.from(ciphertext.subarray(0, 4)).toString("ascii")).toBe("VLT3");
    expect(vault.decryptString(ciphertext)).toBe("super-secret-token");

    if (process.platform !== "win32") {
      const dirMode = NodeFS.statSync(dir).mode & 0o777;
      const keyMode = NodeFS.statSync(NodePath.join(dir, "vault.key")).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(keyMode).toBe(0o600);
    }

    const tampered = Buffer.from(ciphertext);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0xff) & 0xff;
    expect(() => vault.decryptString(tampered)).toThrow();
  });

  it("binds GCM AAD to header, salt, and optional context, while still decrypting legacy VLT1", () => {
    const dir = NodePath.join(makeTempDir(), "vault-aad");
    const vault = new LocalVault(dir);
    const ctWithCtx = vault.encryptString("scoped-secret", "record:alpha");
    expect(vault.decryptString(ctWithCtx, undefined, "record:alpha")).toBe("scoped-secret");
    expect(() => vault.decryptString(ctWithCtx, undefined, "record:beta")).toThrow();
    expect(() => vault.decryptString(ctWithCtx)).toThrow();

    // Legacy VLT1 envelope (no AAD) created with the same vault.key still decrypts.
    const key = NodeFS.readFileSync(NodePath.join(dir, "vault.key"));
    const iv = NodeCrypto.randomBytes(12);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([cipher.update("legacy-secret", "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const vlt1 = Buffer.concat([Buffer.from("VLT1"), iv, tag, ct]);
    expect(vault.decryptString(vlt1)).toBe("legacy-secret");
  });

  it("rejects symlinked keyfile to prevent symlink attacks", () => {
    const base = makeTempDir();
    const targetFile = NodePath.join(base, "real.key");
    NodeFS.writeFileSync(targetFile, Buffer.alloc(32, 7));
    const vaultDir = NodePath.join(base, "vault");
    NodeFS.mkdirSync(vaultDir, { mode: 0o700 });
    NodeFS.symlinkSync(targetFile, NodePath.join(vaultDir, "vault.key"));

    const vault = new LocalVault(vaultDir);
    expect(() => vault.encryptString("should-fail")).toThrow(/symlink/i);
  });

  it("supports passphrase scrypt mode, rejects wrong passphrase, clears memory key on lock, and forbids VLT1/VLT3 downgrade", () => {
    const dir = NodePath.join(makeTempDir(), "vault-pass");
    const vault = new LocalVault(dir);
    vault.unlockWithPassphrase("correct-horse-battery-staple");
    expect(vault.status().mode).toBe("passphrase-memory");
    expect(vault.status().unlocked).toBe(true);

    const payload = vault.encryptString("passphrase-protected-secret", "ctx-1");
    expect(Buffer.from(payload.subarray(0, 4)).toString("ascii")).toBe("VLT4");
    expect(vault.decryptString(payload, undefined, "ctx-1")).toBe("passphrase-protected-secret");
    expect(() => vault.decryptString(payload, undefined, "ctx-wrong")).toThrow();

    // Craft a dummy VLT1 and VLT3 payload and ensure passphrase mode refuses both without creating vault.key.
    const fakeVlt1 = Buffer.concat([Buffer.from("VLT1"), Buffer.alloc(12 + 16 + 4, 1)]);
    const fakeVlt3 = Buffer.concat([Buffer.from("VLT3"), Buffer.alloc(12 + 16 + 4, 2)]);
    expect(() => vault.decryptString(fakeVlt1)).toThrow(/passphrase-memory/i);
    expect(() => vault.decryptString(fakeVlt3)).toThrow(/passphrase-memory/i);
    expect(NodeFS.existsSync(NodePath.join(dir, "vault.key"))).toBe(false);

    vault.lock();
    expect(vault.status().unlocked).toBe(false);
    expect(() => vault.encryptString("must-not-downgrade")).toThrow(/locked/i);
    expect(() => vault.decryptString(fakeVlt1)).toThrow(/passphrase-memory/i);
    expect(() => vault.decryptString(fakeVlt3)).toThrow(/passphrase-memory/i);
    expect(NodeFS.existsSync(NodePath.join(dir, "vault.key"))).toBe(false);
    expect(() => vault.unlockWithPassphrase("")).toThrow(/empty/i);
    expect(() => vault.decryptString(payload, undefined, "ctx-1")).toThrow();
    expect(() => vault.decryptString(payload, "wrong-passphrase", "ctx-1")).toThrow();
    expect(vault.decryptString(payload, "correct-horse-battery-staple", "ctx-1")).toBe(
      "passphrase-protected-secret",
    );
  });

  it("rejects encryptString and decryptString when unattended vault is explicitly locked", () => {
    const dir = NodePath.join(makeTempDir(), "vault-locked-unattended");
    const vault = new LocalVault(dir);
    const ct = vault.encryptString("before-lock");
    expect(vault.decryptString(ct)).toBe("before-lock");

    vault.lock();
    expect(vault.status().unlocked).toBe(false);
    expect(() => vault.encryptString("after-lock")).toThrow(/locked/i);
    expect(() => vault.decryptString(ct)).toThrow(/locked/i);
  });

  it("reads N8GNULL_VAULT_KEY_FD, closes the FD, deletes the env var, and produces identical keys to systemd-creds", () => {
    const base = makeTempDir();
    const rawKey = NodeCrypto.randomBytes(32);
    const hexKeyFile = NodePath.join(base, "fd-hex.key");
    NodeFS.writeFileSync(hexKeyFile, `${rawKey.toString("hex")}\n`, { mode: 0o600 });
    const fd = NodeFS.openSync(hexKeyFile, NodeFS.constants.O_RDONLY);

    process.env.N8GNULL_VAULT_KEY_FD = String(fd);
    const vaultDir = NodePath.join(base, "vault-fd");
    const vault = new LocalVault(vaultDir);
    const ct = vault.encryptString("fd-secret");
    expect(vault.status().mode).toBe("key-fd");
    expect(process.env.N8GNULL_VAULT_KEY_FD).toBeUndefined();
    expect(NodeFS.existsSync(NodePath.join(vaultDir, "vault.key"))).toBe(false);

    // FD must have been closed so child processes cannot inherit or re-read it.
    expect(() => NodeFS.fstatSync(fd)).toThrow();

    // Same 32-byte raw key via CREDENTIALS_DIRECTORY must decrypt the same ciphertext.
    const credDir = NodePath.join(base, "creds");
    NodeFS.mkdirSync(credDir, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(credDir, "n8gnull-vault-key"), rawKey, { mode: 0o600 });
    process.env.CREDENTIALS_DIRECTORY = credDir;
    const credVault = new LocalVault(NodePath.join(base, "vault-creds"));
    expect(credVault.decryptString(ct)).toBe("fd-secret");
    expect(credVault.status().mode).toBe("systemd-creds");
  });

  it("fails closed when N8GNULL_VAULT_KEY_FD or CREDENTIALS_DIRECTORY/n8gnull-vault-key is unreadable or malformed", () => {
    const base = makeTempDir();
    const vaultDir = NodePath.join(base, "vault-failclosed");

    // 1. Bad/closed FD must fail closed (never fall back to disk vault.key).
    process.env.N8GNULL_VAULT_KEY_FD = "99999";
    const vault1 = new LocalVault(vaultDir);
    expect(() => vault1.encryptString("nope")).toThrow(/N8GNULL_VAULT_KEY_FD/i);
    expect(process.env.N8GNULL_VAULT_KEY_FD).toBeUndefined();
    expect(NodeFS.existsSync(NodePath.join(vaultDir, "vault.key"))).toBe(false);

    // 2. Malformed hex key via FD (non-hex char) must fail closed, not silently truncate.
    const badHexFile = NodePath.join(base, "bad-hex.key");
    NodeFS.writeFileSync(badHexFile, `${"a".repeat(63)}z`, { mode: 0o600 });
    const badFd = NodeFS.openSync(badHexFile, NodeFS.constants.O_RDONLY);
    process.env.N8GNULL_VAULT_KEY_FD = String(badFd);
    const vault2 = new LocalVault(vaultDir);
    expect(() => vault2.encryptString("nope")).toThrow(/Invalid n8gnull vault key material/i);
    expect(() => NodeFS.fstatSync(badFd)).toThrow();
    expect(NodeFS.existsSync(NodePath.join(vaultDir, "vault.key"))).toBe(false);

    // 3. Symlinked or malformed CREDENTIALS_DIRECTORY/n8gnull-vault-key must fail closed.
    const credDir = NodePath.join(base, "bad-creds");
    NodeFS.mkdirSync(credDir, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(credDir, "n8gnull-vault-key"), "too-short", {
      mode: 0o600,
    });
    process.env.CREDENTIALS_DIRECTORY = credDir;
    const vault3 = new LocalVault(vaultDir);
    expect(() => vault3.encryptString("nope")).toThrow(/CREDENTIALS_DIRECTORY/i);
    expect(NodeFS.existsSync(NodePath.join(vaultDir, "vault.key"))).toBe(false);
  });

  it("atomicWrite0600 writes atomically with 0600 mode, tightens parent dir to 0700, and rejects symlink targets", () => {
    const dir = NodePath.join(makeTempDir(), "permissive-parent");
    NodeFS.mkdirSync(dir, { mode: 0o755 });
    if (process.platform !== "win32") {
      NodeFS.chmodSync(dir, 0o755);
    }
    const file = NodePath.join(dir, "secret.json");
    atomicWrite0600(file, Buffer.from('{"ok":true}'));
    expect(NodeFS.readFileSync(file, "utf8")).toBe('{"ok":true}');
    if (process.platform !== "win32") {
      expect(NodeFS.statSync(dir).mode & 0o777).toBe(0o700);
      expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
    }

    const link = NodePath.join(dir, "link.json");
    NodeFS.symlinkSync(file, link);
    expect(() => atomicWrite0600(link, Buffer.from("nope"))).toThrow(/symlink/i);
  });
});
