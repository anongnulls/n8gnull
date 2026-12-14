/* oxlint-disable t3code/no-global-process-runtime -- POSIX permission & XDG checks inspect host platform directly. */
// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off
/** Keychain-free two-mode AES-256-GCM local vault (0600 keyfile, systemd-creds, key-fd, or scrypt passphrase). */

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { BRAND } from "../brand.ts";

// Legacy v1/v2 envelopes (no GCM AAD) — accepted on decrypt for backwards compatibility.
const VAULT_MAGIC_UNATTENDED_V1 = Buffer.from("VLT1");
const VAULT_MAGIC_PASSPHRASE_V2 = Buffer.from("VLT2");
// Hardened v3/v4 envelopes (GCM AAD binds magic header, salt for passphrase mode, and optional context).
const VAULT_MAGIC_UNATTENDED_V3 = Buffer.from("VLT3");
const VAULT_MAGIC_PASSPHRASE_V4 = Buffer.from("VLT4");

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 32;
const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const STRICT_HEX_KEY_RE = /^[0-9a-f]{64}$/i;

export type LocalVaultMode =
  | "unattended-keyfile"
  | "systemd-creds"
  | "passphrase-memory"
  | "key-fd";

export interface LocalVaultStatus {
  readonly mode: LocalVaultMode;
  readonly unlocked: boolean;
  readonly vaultDir: string;
}

function assertNotSymlink(filePath: string): void {
  try {
    const st = NodeFS.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`n8gnull vault refuses symlink path: "${filePath}"`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function isAsciiHexByte(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x46) ||
    (byte >= 0x61 && byte <= 0x66)
  );
}

/** Parses key material consistently across `key-fd` and `systemd-creds` */
function parseKeyMaterial(raw: Buffer, sourceLabel: string): Buffer {
  if (raw.length === KEY_BYTES) {
    return Buffer.from(raw);
  }
  let start = 0;
  let end = raw.length;
  while (start < end && isAsciiWhitespace(raw[start]!)) start++;
  while (end > start && isAsciiWhitespace(raw[end - 1]!)) end--;
  const trimmedLen = end - start;
  if (trimmedLen === KEY_BYTES * 2) {
    let allHex = true;
    for (let i = start; i < end; i++) {
      if (!isAsciiHexByte(raw[i]!)) {
        allHex = false;
        break;
      }
    }
    if (allHex) {
      const ascii = raw.subarray(start, end).toString("ascii");
      if (STRICT_HEX_KEY_RE.test(ascii)) {
        const decoded = Buffer.from(ascii, "hex");
        if (decoded.length === KEY_BYTES) {
          return decoded;
        }
        decoded.fill(0);
      }
    }
  }
  throw new Error(
    `Invalid n8gnull vault key material from ${sourceLabel} (expected 32 raw bytes or 64 hex chars).`,
  );
}

function readRegularFileNoFollow(
  filePath: string,
  options?: { readonly tightenMode0600?: boolean },
): Buffer {
  assertNotSymlink(filePath);
  const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = NodeFS.openSync(filePath, NodeFS.constants.O_RDONLY | noFollow);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new Error(`n8gnull vault refuses symlink path: "${filePath}"`, { cause: err });
    }
    throw err;
  }
  try {
    const st = NodeFS.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`n8gnull vault requires a regular file at "${filePath}".`);
    }
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw new Error(`n8gnull vault refuses file not owned by current user: "${filePath}".`);
      }
      if (options?.tightenMode0600 && (st.mode & 0o077) !== 0) {
        try {
          NodeFS.fchmodSync(fd, 0o600);
        } catch {
          // Ignore on filesystems without POSIX modes.
        }
      }
    }
    return NodeFS.readFileSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

function tightenDir0700(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const st = NodeFS.lstatSync(dir);
    if (st.isSymbolicLink()) {
      throw new Error(`n8gnull vault refuses symlink path: "${dir}"`);
    }
    if ((st.mode & 0o077) !== 0) {
      NodeFS.chmodSync(dir, 0o700);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("symlink")) {
      throw err;
    }
    // Ignore on filesystems without POSIX chmod support.
  }
}

export function writeFileExclusive0600(filePath: string, data: Buffer | Uint8Array): void {
  assertNotSymlink(filePath);
  const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
  const fd = NodeFS.openSync(
    filePath,
    NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | noFollow,
    0o600,
  );
  try {
    if (process.platform !== "win32") {
      try {
        NodeFS.fchmodSync(fd, 0o600);
      } catch {
        // Ignore on filesystems without POSIX chmod support.
      }
    }
    NodeFS.writeFileSync(fd, data);
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function atomicWrite0600(filePath: string, data: Buffer | Uint8Array): void {
  const dir = NodePath.dirname(filePath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir);
  tightenDir0700(dir);
  assertNotSymlink(filePath);
  const tempPath = `${filePath}.${NodeCrypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileExclusive0600(tempPath, data);
    NodeFS.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      NodeFS.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
}

function buildAad(header: Buffer, context?: string): Buffer {
  if (!context || context.length === 0) {
    return header;
  }
  return Buffer.concat([header, Buffer.from(context, "utf8")]);
}

/** Resolve the same local home before the server has loaded its configuration. */
export function resolveLocalStateHome(): string {
  const configured = process.env.N8GNULL_HOME?.trim();
  if (!configured) return NodePath.join(NodeOS.homedir(), BRAND.dataDirName);
  if (configured === "~") return NodeOS.homedir();
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return NodePath.resolve(NodeOS.homedir(), configured.slice(2));
  }
  return NodePath.resolve(configured);
}

export class LocalVault {
  private readonly vaultDir: string;
  private readonly keyFilePath: string;
  private mode: LocalVaultMode = "unattended-keyfile";
  private memoryKey: Buffer | null = null;
  private passphraseSalt: Buffer | null = null;
  private explicitlyLocked = false;

  constructor(vaultDir?: string) {
    this.vaultDir = vaultDir ?? NodePath.join(resolveLocalStateHome(), "vault");
    this.keyFilePath = NodePath.join(this.vaultDir, "vault.key");
  }

  /**
   * Reads the master key from `N8GNULL_VAULT_KEY_FD`, unconditionally closes the descriptor and
   * removes `N8GNULL_VAULT_KEY_FD` from `process.env` so child processes never inherit it.
   * Fails closed if `N8GNULL_VAULT_KEY_FD` is configured but invalid, unreadable, or malformed.
   */
  private tryReadKeyFd(): Buffer | null {
    const rawFd = process.env.N8GNULL_VAULT_KEY_FD;
    if (rawFd === undefined || rawFd === "") return null;
    // Remove immediately from process.env so no child process inherits the FD number.
    delete process.env.N8GNULL_VAULT_KEY_FD;

    const trimmed = rawFd.trim();
    const fd = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
    if (!Number.isInteger(fd) || fd < 3) {
      throw new Error(
        `Invalid N8GNULL_VAULT_KEY_FD value "${rawFd}": expected an integer file descriptor >= 3.`,
      );
    }

    let raw: Buffer | null = null;
    try {
      raw = NodeFS.readFileSync(fd);
      const key = parseKeyMaterial(raw, `N8GNULL_VAULT_KEY_FD=${fd}`);
      this.mode = "key-fd";
      return key;
    } catch (error) {
      throw new Error(
        `Failed to load n8gnull vault key from N8GNULL_VAULT_KEY_FD=${fd}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    } finally {
      if (raw) raw.fill(0);
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore EBADF if the descriptor was already invalid/closed.
      }
    }
  }

  /**
   * Loads the master key from `$CREDENTIALS_DIRECTORY/n8gnull-vault-key` if present.
   * Fails closed if the credential file exists (or is a symlink) but is unreadable or malformed.
   */
  private tryReadSystemdCredential(): Buffer | null {
    const credDir = process.env.CREDENTIALS_DIRECTORY;
    if (!credDir) return null;
    const credPath = NodePath.join(credDir, "n8gnull-vault-key");
    try {
      NodeFS.lstatSync(credPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw new Error(
        `Failed to inspect systemd vault credential at "${credPath}": ${
          err instanceof Error ? err.message : String(err)
        }`,
        { cause: err },
      );
    }

    let raw: Buffer | null = null;
    try {
      raw = readRegularFileNoFollow(credPath);
      const key = parseKeyMaterial(raw, `CREDENTIALS_DIRECTORY/n8gnull-vault-key`);
      this.mode = "systemd-creds";
      return key;
    } catch (error) {
      throw new Error(
        `Failed to load n8gnull vault key from CREDENTIALS_DIRECTORY/n8gnull-vault-key: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    } finally {
      if (raw) raw.fill(0);
    }
  }

  private ensureUnattendedKey(): Buffer {
    if (this.mode === "passphrase-memory") {
      throw new Error(
        "n8gnull vault is in passphrase-memory mode and will not fall back to unattended keyfile.",
      );
    }
    if (this.explicitlyLocked) {
      throw new Error("n8gnull vault is locked; unlock before accessing keys.");
    }
    if (this.memoryKey) return this.memoryKey;
    const fromFd = this.tryReadKeyFd();
    if (fromFd) {
      this.memoryKey = fromFd;
      this.explicitlyLocked = false;
      return fromFd;
    }
    const fromSystemd = this.tryReadSystemdCredential();
    if (fromSystemd) {
      this.memoryKey = fromSystemd;
      this.explicitlyLocked = false;
      return fromSystemd;
    }

    NodeFS.mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
    tightenDir0700(this.vaultDir);
    assertNotSymlink(this.vaultDir);

    let keyExists = false;
    try {
      NodeFS.lstatSync(this.keyFilePath);
      keyExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }

    if (keyExists) {
      const key = readRegularFileNoFollow(this.keyFilePath, { tightenMode0600: true });
      if (key.length !== KEY_BYTES) {
        key.fill(0);
        throw new Error(`Invalid n8gnull vault key length (${key.length} bytes).`);
      }
      this.mode = "unattended-keyfile";
      this.memoryKey = key;
      this.explicitlyLocked = false;
      return key;
    }

    const freshKey = NodeCrypto.randomBytes(KEY_BYTES);
    writeFileExclusive0600(this.keyFilePath, freshKey);
    this.mode = "unattended-keyfile";
    this.memoryKey = freshKey;
    this.explicitlyLocked = false;
    return freshKey;
  }

  /** Enables hardened at-rest passphrase mode (key derived via scrypt, kept in memory only). */
  unlockWithPassphrase(passphrase: string, existingSalt?: Buffer): void {
    if (!passphrase || passphrase.length === 0) {
      throw new Error("n8gnull vault passphrase must not be empty.");
    }
    const salt = existingSalt ?? NodeCrypto.randomBytes(SALT_BYTES);
    const derived = NodeCrypto.scryptSync(passphrase, salt, KEY_BYTES, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
    if (this.memoryKey) this.memoryKey.fill(0);
    this.memoryKey = derived;
    this.passphraseSalt = Buffer.from(salt);
    this.mode = "passphrase-memory";
    this.explicitlyLocked = false;
  }

  lock(): void {
    this.explicitlyLocked = true;
    if (this.memoryKey) {
      this.memoryKey.fill(0);
      this.memoryKey = null;
    }
  }

  status(): LocalVaultStatus {
    const unattendedReady = !this.explicitlyLocked && this.mode === "unattended-keyfile";
    return {
      mode: this.mode,
      unlocked: !this.explicitlyLocked && (this.memoryKey !== null || unattendedReady),
      vaultDir: this.vaultDir,
    };
  }

  encryptString(plaintext: string, context?: string): Uint8Array {
    if (this.explicitlyLocked) {
      throw new Error("n8gnull vault is locked; unlock before encrypting.");
    }
    const iv = NodeCrypto.randomBytes(IV_BYTES);
    if (this.mode === "passphrase-memory") {
      if (!this.memoryKey || !this.passphraseSalt) {
        throw new Error("n8gnull vault is locked; unlock with passphrase before encrypting.");
      }
      const header = Buffer.concat([VAULT_MAGIC_PASSPHRASE_V4, this.passphraseSalt]);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", this.memoryKey, iv);
      cipher.setAAD(buildAad(header, context));
      const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([header, iv, tag, ct]);
    }
    const key = this.ensureUnattendedKey();
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(buildAad(VAULT_MAGIC_UNATTENDED_V3, context));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([VAULT_MAGIC_UNATTENDED_V3, iv, tag, ct]);
  }

  decryptString(payload: Uint8Array, passphrase?: string, context?: string): string {
    const buf = Buffer.from(payload);
    if (buf.length < 4 + IV_BYTES + TAG_BYTES) {
      throw new Error("Invalid n8gnull vault ciphertext: too short.");
    }
    const magic = buf.subarray(0, 4);
    const isPassphraseV2 = magic.equals(VAULT_MAGIC_PASSPHRASE_V2);
    const isPassphraseV4 = magic.equals(VAULT_MAGIC_PASSPHRASE_V4);
    if (isPassphraseV2 || isPassphraseV4) {
      if (buf.length < 4 + SALT_BYTES + IV_BYTES + TAG_BYTES) {
        throw new Error("Invalid n8gnull passphrase vault ciphertext.");
      }
      const salt = buf.subarray(4, 4 + SALT_BYTES);
      const iv = buf.subarray(4 + SALT_BYTES, 4 + SALT_BYTES + IV_BYTES);
      const tag = buf.subarray(4 + SALT_BYTES + IV_BYTES, 4 + SALT_BYTES + IV_BYTES + TAG_BYTES);
      const ct = buf.subarray(4 + SALT_BYTES + IV_BYTES + TAG_BYTES);

      let key: Buffer | null = null;
      let ephemeral = false;
      const canUseMemoryKey =
        !this.explicitlyLocked &&
        this.mode === "passphrase-memory" &&
        this.memoryKey !== null &&
        this.passphraseSalt !== null &&
        this.passphraseSalt.equals(salt) &&
        passphrase === undefined;

      if (canUseMemoryKey) {
        key = this.memoryKey!;
      } else {
        if (!passphrase) {
          throw new Error("Vault is locked; passphrase required to decrypt.");
        }
        key = NodeCrypto.scryptSync(passphrase, salt, KEY_BYTES, {
          N: SCRYPT_N,
          r: SCRYPT_R,
          p: SCRYPT_P,
          maxmem: SCRYPT_MAXMEM,
        });
        ephemeral = true;
      }

      let plaintextBuf: Buffer | null = null;
      try {
        const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
        if (isPassphraseV4) {
          decipher.setAAD(buildAad(buf.subarray(0, 4 + SALT_BYTES), context));
        }
        decipher.setAuthTag(tag);
        plaintextBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
        return plaintextBuf.toString("utf8");
      } finally {
        if (plaintextBuf) plaintextBuf.fill(0);
        if (ephemeral) key.fill(0);
      }
    }

    const isUnattendedV1 = magic.equals(VAULT_MAGIC_UNATTENDED_V1);
    const isUnattendedV3 = magic.equals(VAULT_MAGIC_UNATTENDED_V3);
    if (isUnattendedV1 || isUnattendedV3) {
      if (this.mode === "passphrase-memory") {
        throw new Error(
          "n8gnull vault refuses unattended ciphertext while in passphrase-memory mode.",
        );
      }
      if (this.explicitlyLocked) {
        throw new Error("n8gnull vault is locked; unlock before decrypting.");
      }
      const iv = buf.subarray(4, 4 + IV_BYTES);
      const tag = buf.subarray(4 + IV_BYTES, 4 + IV_BYTES + TAG_BYTES);
      const ct = buf.subarray(4 + IV_BYTES + TAG_BYTES);
      const key = this.ensureUnattendedKey();
      let plaintextBuf: Buffer | null = null;
      try {
        const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
        if (isUnattendedV3) {
          decipher.setAAD(buildAad(magic, context));
        }
        decipher.setAuthTag(tag);
        plaintextBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
        return plaintextBuf.toString("utf8");
      } finally {
        if (plaintextBuf) plaintextBuf.fill(0);
      }
    }

    throw new Error("Unrecognized n8gnull vault payload format.");
  }
}

const vaultsByDir = new Map<string, LocalVault>();
export function getDefaultLocalVault(baseDir?: string): LocalVault {
  const vaultDir = NodePath.join(baseDir ?? resolveLocalStateHome(), "vault");
  let existing = vaultsByDir.get(vaultDir);
  if (!existing) {
    existing = new LocalVault(vaultDir);
    vaultsByDir.set(vaultDir, existing);
  }
  return existing;
}
