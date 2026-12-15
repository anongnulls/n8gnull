// @effect-diagnostics nodeBuiltinImport:off -- Synchronous macOS isolated keychain bootstrap for synthetic provider homes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";

export const ISOLATED_MACOS_KEYCHAIN_FILENAME = "isolated.keychain-db";
export const ISOLATED_MACOS_KEYCHAIN_PASS_FILENAME = ".keychain-pass";

const SECURITY_BINARY = "/usr/bin/security";
const KEYCHAIN_CACHE_TTL_MS = 60_000;
const KEYCHAIN_COMMAND_TIMEOUT_MS = 5_000;
const PASS_HEX_PATTERN = /^[0-9a-f]{32,128}$/u;
// Reject control characters, backslashes, and double quotes so `/usr/bin/security -i`
// line tokenization can never mis-parse or corrupt keychain paths.
const UNSAFE_PATH_CHAR_PATTERN = /[\r\n\0\\"]/u;
// Security.framework unlock-keychain exit codes that warrant recreation (never wipe on transient errors):
// 49 = errSecInvalidKeychain, 50 = errSecNoSuchKeychain, 51 = errSecAuthFailed.
const AUTH_OR_CORRUPT_UNLOCK_EXIT_CODES = new Set([49, 50, 51]);
const FORBIDDEN_ROOTS = ["/", "/System", "/Library", "/Users", "/private"];

const configuredKeychains = new Map<string, number>();

export interface IsolatedMacOsKeychainPaths {
  readonly libraryDir: string;
  readonly keychainsDir: string;
  readonly preferencesDir: string;
  readonly keychainPath: string;
  readonly passFilePath: string;
  readonly securityPlistPath: string;
}

export interface EnsureIsolatedMacOsKeychainOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly forceUnlock?: boolean | undefined;
  readonly createHomeDir?: boolean | undefined;
  readonly securityBinary?: string | undefined;
}

type KeychainOpOutcome = "ok" | "auth_or_corrupt" | "transient_error";

export function resolveIsolatedMacOsKeychainPaths(homeDir: string): IsolatedMacOsKeychainPaths {
  const libraryDir = NodePath.join(homeDir, "Library");
  const keychainsDir = NodePath.join(libraryDir, "Keychains");
  const preferencesDir = NodePath.join(libraryDir, "Preferences");
  return {
    libraryDir,
    keychainsDir,
    preferencesDir,
    keychainPath: NodePath.join(keychainsDir, ISOLATED_MACOS_KEYCHAIN_FILENAME),
    passFilePath: NodePath.join(keychainsDir, ISOLATED_MACOS_KEYCHAIN_PASS_FILENAME),
    securityPlistPath: NodePath.join(preferencesDir, "com.apple.security.plist"),
  };
}

export function resetIsolatedMacOsKeychainCache(): void {
  configuredKeychains.clear();
}

export function invalidateIsolatedMacOsKeychainCache(homeDir: string | undefined): void {
  const trimmed = homeDir?.trim();
  if (!trimmed) return;
  const canonical = realPathOrResolve(trimmed);
  configuredKeychains.delete(resolveIsolatedMacOsKeychainPaths(canonical).keychainPath);
}

function nowMonotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function realPathOrResolve(target: string): string {
  const resolved = NodePath.resolve(target);
  try {
    return NodeFS.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizePathCase(value: string): string {
  // macOS APFS is case-insensitive by default and realpathSync preserves input casing.
  return value.toLowerCase();
}

function statInodeKey(targetPath: string): string | null {
  try {
    const stat = NodeFS.statSync(targetPath);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

function pathExistsNoFollow(targetPath: string): boolean {
  try {
    return !NodeFS.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function collectForbiddenHostHomes(): {
  readonly paths: ReadonlySet<string>;
  readonly inodes: ReadonlySet<string>;
} {
  const paths = new Set<string>();
  const inodes = new Set<string>();
  const candidates: Array<string | undefined> = [...FORBIDDEN_ROOTS];
  try {
    candidates.push(NodeOS.homedir());
  } catch {
    // Ignore when unavailable.
  }
  try {
    candidates.push(NodeOS.userInfo().homedir);
  } catch {
    // Ignore when unavailable.
  }
  try {
    candidates.push(HostProcess.Environment.defaultValue().HOME);
  } catch {
    // Ignore when unavailable.
  }
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    const resolved = NodePath.resolve(trimmed);
    const canonical = realPathOrResolve(resolved);
    paths.add(normalizePathCase(resolved));
    paths.add(normalizePathCase(canonical));
    const inode = statInodeKey(canonical);
    if (inode !== null) inodes.add(inode);
  }
  return { paths, inodes };
}

function isForbiddenTargetHome(candidatePath: string): boolean {
  const resolved = NodePath.resolve(candidatePath);
  if (NodePath.dirname(resolved) === resolved) return true;
  const canonical = realPathOrResolve(resolved);
  if (NodePath.dirname(canonical) === canonical) return true;
  const forbidden = collectForbiddenHostHomes();
  if (
    forbidden.paths.has(normalizePathCase(resolved)) ||
    forbidden.paths.has(normalizePathCase(canonical))
  ) {
    return true;
  }
  const inode = statInodeKey(canonical);
  return inode !== null && forbidden.inodes.has(inode);
}

function hasUnsafeSymlinkAncestor(targetPath: string): boolean {
  const resolved = NodePath.resolve(targetPath);
  const forbidden = collectForbiddenHostHomes();
  const root = NodePath.parse(resolved).root;
  const segments = resolved.slice(root.length).split(NodePath.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    current = NodePath.join(current, segments[i]!);
    try {
      const stat = NodeFS.lstatSync(current);
      if (stat.isSymbolicLink()) {
        // Reject if target itself is a symlink, or if an ancestor symlink redirects into a forbidden home/root.
        if (i === segments.length - 1) return true;
        const linkReal = realPathOrResolve(current);
        if (forbidden.paths.has(normalizePathCase(linkReal))) return true;
        const linkInode = statInodeKey(linkReal);
        if (linkInode !== null && forbidden.inodes.has(linkInode)) return true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        break;
      }
      return true;
    }
  }
  return false;
}

function isSafePathInsideHome(canonicalHome: string, targetPath: string): boolean {
  const relative = NodePath.relative(canonicalHome, targetPath);
  if (!relative || relative.startsWith("..") || NodePath.isAbsolute(relative)) {
    return false;
  }
  let current = canonicalHome;
  for (const segment of relative.split(NodePath.sep)) {
    current = NodePath.join(current, segment);
    try {
      const stat = NodeFS.lstatSync(current);
      if (stat.isSymbolicLink()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      return false;
    }
  }
  if (pathExistsNoFollow(targetPath)) {
    const realTarget = realPathOrResolve(targetPath);
    if (!normalizePathCase(realTarget).startsWith(`${normalizePathCase(canonicalHome)}${NodePath.sep}`)) {
      return false;
    }
  }
  return true;
}

function fchmodNoFollowSync(targetPath: string, mode: number, expectDirectory: boolean): boolean {
  const flags =
    NodeFS.constants.O_RDONLY |
    NodeFS.constants.O_NOFOLLOW |
    (expectDirectory ? NodeFS.constants.O_DIRECTORY : 0);
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(targetPath, flags);
    const stat = NodeFS.fstatSync(fd);
    if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) return false;
    NodeFS.fchmodSync(fd, mode);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function escapeSecurityInteractiveArg(value: string): string | null {
  if (UNSAFE_PATH_CHAR_PATTERN.test(value)) {
    return null;
  }
  return `"${value}"`;
}

function ensurePrivateDirectorySync(canonicalHome: string, dir: string): boolean {
  if (!isSafePathInsideHome(canonicalHome, dir)) return false;
  try {
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isSafePathInsideHome(canonicalHome, dir)) return false;
    return fchmodNoFollowSync(dir, 0o700, true);
  } catch {
    return false;
  }
}

function createFreshPassFileSync(canonicalHome: string, passFilePath: string): string | null {
  if (!isSafePathInsideHome(canonicalHome, passFilePath)) return null;
  const candidate = NodeCrypto.randomBytes(32).toString("hex");
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(
      passFilePath,
      NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        NodeFS.constants.O_WRONLY |
        NodeFS.constants.O_NOFOLLOW,
      0o600,
    );
    NodeFS.writeSync(fd, `${candidate}\n`, undefined, "utf8");
    NodeFS.fchmodSync(fd, 0o600);
    return candidate;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function readExistingPassFileSync(canonicalHome: string, passFilePath: string): string | null {
  if (!isSafePathInsideHome(canonicalHome, passFilePath)) return null;
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(passFilePath, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile() || stat.size > 512) return null;
    const existing = NodeFS.readFileSync(fd, "utf8").trim();
    if (!PASS_HEX_PATTERN.test(existing)) return null;
    try {
      NodeFS.fchmodSync(fd, 0o600);
    } catch {
      // Best-effort permission tightening.
    }
    return existing;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function safeUnlinkInsideHome(canonicalHome: string, targetPath: string): boolean {
  if (!isSafePathInsideHome(canonicalHome, targetPath)) return false;
  try {
    const stat = NodeFS.lstatSync(targetPath);
    if (stat.isSymbolicLink()) return false;
    NodeFS.unlinkSync(targetPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function runSecurityCommand(
  securityBin: string,
  args: ReadonlyArray<string>,
  canonicalHome: string,
  stdin?: string,
) {
  return NodeChildProcess.spawnSync(securityBin, args, {
    ...(stdin === undefined ? {} : { input: stdin }),
    encoding: "utf8",
    timeout: KEYCHAIN_COMMAND_TIMEOUT_MS,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: canonicalHome,
    },
    stdio: [stdin === undefined ? "ignore" : "pipe", "ignore", "pipe"],
  });
}

function unlockAndConfigureKeychain(
  securityBin: string,
  canonicalHome: string,
  paths: IsolatedMacOsKeychainPaths,
  pass: string,
  createFirst: boolean,
  skipConfigure: boolean,
): KeychainOpOutcome {
  const quotedKeychain = escapeSecurityInteractiveArg(paths.keychainPath);
  if (quotedKeychain === null) {
    return "transient_error";
  }

  if (createFirst) {
    const createResult = runSecurityCommand(
      securityBin,
      ["-i"],
      canonicalHome,
      `create-keychain -p ${pass} ${quotedKeychain}\n`,
    );
    // Treat concurrent create-keychain race as benign if the file now exists and is safe.
    if (
      (createResult.error || createResult.signal !== null || createResult.status !== 0) &&
      (!pathExistsNoFollow(paths.keychainPath) ||
        !isSafePathInsideHome(canonicalHome, paths.keychainPath))
    ) {
      return "transient_error";
    }
  }

  // Always unlock in its own single-command `-i` call so exit status 0 strictly proves unlock.
  const unlockResult = runSecurityCommand(
    securityBin,
    ["-i"],
    canonicalHome,
    `unlock-keychain -p ${pass} ${quotedKeychain}\n`,
  );
  if (unlockResult.error || unlockResult.signal !== null) {
    return "transient_error";
  }
  if (unlockResult.status !== 0) {
    return unlockResult.status !== null && AUTH_OR_CORRUPT_UNLOCK_EXIT_CODES.has(unlockResult.status)
      ? "auth_or_corrupt"
      : "transient_error";
  }

  if (!skipConfigure) {
    // Run each non-password configuration command directly so every exit code is checked.
    const settingsRes = runSecurityCommand(
      securityBin,
      ["set-keychain-settings", paths.keychainPath],
      canonicalHome,
    );
    if (settingsRes.error || settingsRes.signal !== null || settingsRes.status !== 0) {
      return "transient_error";
    }

    const defaultRes = runSecurityCommand(
      securityBin,
      ["default-keychain", "-d", "user", "-s", paths.keychainPath],
      canonicalHome,
    );
    if (defaultRes.error || defaultRes.signal !== null || defaultRes.status !== 0) {
      return "transient_error";
    }

    const listRes = runSecurityCommand(
      securityBin,
      ["list-keychains", "-d", "user", "-s", paths.keychainPath],
      canonicalHome,
    );
    if (listRes.error || listRes.signal !== null || listRes.status !== 0) {
      return "transient_error";
    }
  }

  for (const filePath of [paths.keychainPath, paths.securityPlistPath]) {
    if (!isSafePathInsideHome(canonicalHome, filePath)) return "transient_error";
    fchmodNoFollowSync(filePath, 0o600, false);
  }

  return pathExistsNoFollow(paths.keychainPath) && pathExistsNoFollow(paths.securityPlistPath)
    ? "ok"
    : "transient_error";
}

/**
 * Provisions and unlocks an isolated macOS file keychain inside a synthetic `HOME`
 * (`<homeDir>/Library/Keychains/isolated.keychain-db`) so `/usr/bin/security` never touches
 * host Keychain or prompts "Keychain Not Found". Non-`login` naming avoids PAM unlock errors.
 */
export function ensureIsolatedMacOsKeychainSync(
  homeDir: string | undefined,
  options?: EnsureIsolatedMacOsKeychainOptions,
): boolean {
  const hostPlatform = HostProcess.Platform.defaultValue();
  const targetPlatform = options?.platform ?? hostPlatform;
  if (targetPlatform !== "darwin" || hostPlatform !== "darwin") {
    return false;
  }
  const trimmedHome = homeDir?.trim();
  if (!trimmedHome || UNSAFE_PATH_CHAR_PATTERN.test(trimmedHome)) {
    return false;
  }
  if (isForbiddenTargetHome(trimmedHome) || hasUnsafeSymlinkAncestor(trimmedHome)) {
    return false;
  }

  if (options?.createHomeDir === true && !pathExistsNoFollow(trimmedHome)) {
    try {
      NodeFS.mkdirSync(trimmedHome, { recursive: true, mode: 0o700 });
      if (!fchmodNoFollowSync(trimmedHome, 0o700, true)) return false;
    } catch {
      return false;
    }
  }

  let canonicalHome: string;
  try {
    const lstat = NodeFS.lstatSync(trimmedHome);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    canonicalHome = NodeFS.realpathSync(trimmedHome);
  } catch {
    return false;
  }

  if (UNSAFE_PATH_CHAR_PATTERN.test(canonicalHome) || isForbiddenTargetHome(canonicalHome)) {
    return false;
  }

  const paths = resolveIsolatedMacOsKeychainPaths(canonicalHome);
  for (const pathToCheck of [
    paths.libraryDir,
    paths.keychainsDir,
    paths.preferencesDir,
    paths.keychainPath,
    paths.passFilePath,
    paths.securityPlistPath,
  ]) {
    if (!isSafePathInsideHome(canonicalHome, pathToCheck)) {
      return false;
    }
  }

  const now = nowMonotonicMs();
  const cachedAt = configuredKeychains.get(paths.keychainPath);
  const filesPresent =
    pathExistsNoFollow(paths.keychainPath) &&
    pathExistsNoFollow(paths.securityPlistPath) &&
    pathExistsNoFollow(paths.passFilePath);
  const cacheFresh =
    cachedAt !== undefined && now - cachedAt < KEYCHAIN_CACHE_TTL_MS && filesPresent;
  if (cacheFresh && options?.forceUnlock !== true) {
    return true;
  }

  if (
    !ensurePrivateDirectorySync(canonicalHome, paths.libraryDir) ||
    !ensurePrivateDirectorySync(canonicalHome, paths.keychainsDir) ||
    !ensurePrivateDirectorySync(canonicalHome, paths.preferencesDir)
  ) {
    return false;
  }

  const securityBin = options?.securityBinary ?? SECURITY_BINARY;
  const keychainExists = pathExistsNoFollow(paths.keychainPath);
  let pass = readExistingPassFileSync(canonicalHome, paths.passFilePath);

  // If keychain exists with a matching valid pass file, try unlocking (fast path skips configure if fresh).
  if (keychainExists && pass !== null) {
    const outcome = unlockAndConfigureKeychain(
      securityBin,
      canonicalHome,
      paths,
      pass,
      false,
      cacheFresh,
    );
    if (outcome === "ok") {
      if (!cacheFresh) configuredKeychains.set(paths.keychainPath, nowMonotonicMs());
      return true;
    }
    // Never wipe a user's valid keychain on transient errors (timeout, spawn failure, lock contention).
    if (outcome === "transient_error") {
      configuredKeychains.delete(paths.keychainPath);
      return false;
    }
    // outcome === "auth_or_corrupt": fall through to recreate the unrecoverable isolated keychain.
  }

  // Only reset an existing isolated keychain when passfile is missing/corrupt or unlock failed with auth error.
  if (keychainExists) {
    if (
      !safeUnlinkInsideHome(canonicalHome, paths.keychainPath) ||
      !safeUnlinkInsideHome(canonicalHome, paths.passFilePath)
    ) {
      configuredKeychains.delete(paths.keychainPath);
      return false;
    }
    pass = null;
  } else if (pass === null && pathExistsNoFollow(paths.passFilePath)) {
    if (!safeUnlinkInsideHome(canonicalHome, paths.passFilePath)) {
      configuredKeychains.delete(paths.keychainPath);
      return false;
    }
  }

  if (pass === null) {
    pass =
      createFreshPassFileSync(canonicalHome, paths.passFilePath) ??
      readExistingPassFileSync(canonicalHome, paths.passFilePath);
  }
  if (pass === null) {
    configuredKeychains.delete(paths.keychainPath);
    return false;
  }

  const outcome = unlockAndConfigureKeychain(
    securityBin,
    canonicalHome,
    paths,
    pass,
    !pathExistsNoFollow(paths.keychainPath),
    false,
  );
  if (outcome !== "ok") {
    configuredKeychains.delete(paths.keychainPath);
    return false;
  }

  configuredKeychains.set(paths.keychainPath, nowMonotonicMs());
  return true;
}
