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
const CONTROL_CHAR_PATTERN = /[\r\n\0]/u;
const FORBIDDEN_ROOTS = new Set(["/", "/System", "/Library", "/Users", "/private"]);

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

function collectForbiddenHostHomes(): ReadonlySet<string> {
  const forbidden = new Set<string>(FORBIDDEN_ROOTS);
  const candidates: Array<string | undefined> = [];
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
    forbidden.add(NodePath.resolve(trimmed));
    forbidden.add(realPathOrResolve(trimmed));
  }
  return forbidden;
}

function isForbiddenTargetHome(candidatePath: string): boolean {
  const resolved = NodePath.resolve(candidatePath);
  if (NodePath.dirname(resolved) === resolved) return true;
  const canonical = realPathOrResolve(resolved);
  if (NodePath.dirname(canonical) === canonical) return true;
  const forbidden = collectForbiddenHostHomes();
  return forbidden.has(resolved) || forbidden.has(canonical);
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
  if (NodeFS.existsSync(targetPath)) {
    const realTarget = realPathOrResolve(targetPath);
    if (!realTarget.startsWith(`${canonicalHome}${NodePath.sep}`)) return false;
  }
  return true;
}

function escapeSecurityInteractiveArg(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function ensurePrivateDirectorySync(canonicalHome: string, dir: string): boolean {
  if (!isSafePathInsideHome(canonicalHome, dir)) return false;
  try {
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = NodeFS.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    if (!isSafePathInsideHome(canonicalHome, dir)) return false;
    NodeFS.chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

function createFreshPassFileSync(canonicalHome: string, passFilePath: string): string | null {
  if (!isSafePathInsideHome(canonicalHome, passFilePath)) return null;
  const candidate = NodeCrypto.randomBytes(32).toString("hex");
  try {
    NodeFS.writeFileSync(passFilePath, `${candidate}\n`, { flag: "wx", mode: 0o600 });
    NodeFS.chmodSync(passFilePath, 0o600);
    return candidate;
  } catch {
    return null;
  }
}

function readExistingPassFileSync(canonicalHome: string, passFilePath: string): string | null {
  if (!isSafePathInsideHome(canonicalHome, passFilePath)) return null;
  try {
    const stat = NodeFS.lstatSync(passFilePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    const existing = NodeFS.readFileSync(passFilePath, "utf8").trim();
    if (!PASS_HEX_PATTERN.test(existing)) return null;
    try {
      NodeFS.chmodSync(passFilePath, 0o600);
    } catch {
      // Best-effort permission tightening.
    }
    return existing;
  } catch {
    return null;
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
): boolean {
  const quotedKeychain = escapeSecurityInteractiveArg(paths.keychainPath);

  if (createFirst) {
    const createResult = runSecurityCommand(
      securityBin,
      ["-i"],
      canonicalHome,
      `create-keychain -p ${pass} ${quotedKeychain}\n`,
    );
    // Treat concurrent create-keychain race as benign if the file now exists and is safe.
    if (
      (createResult.error || createResult.status !== 0) &&
      (!NodeFS.existsSync(paths.keychainPath) ||
        !isSafePathInsideHome(canonicalHome, paths.keychainPath))
    ) {
      return false;
    }
  }

  // Always unlock in its own single-command `-i` call so exit status 0 strictly proves unlock.
  const unlockResult = runSecurityCommand(
    securityBin,
    ["-i"],
    canonicalHome,
    `unlock-keychain -p ${pass} ${quotedKeychain}\n`,
  );
  if (unlockResult.error || unlockResult.status !== 0) {
    return false;
  }

  if (!skipConfigure) {
    // Run each non-password configuration command directly so every exit code is checked.
    const settingsRes = runSecurityCommand(
      securityBin,
      ["set-keychain-settings", paths.keychainPath],
      canonicalHome,
    );
    if (settingsRes.error || settingsRes.status !== 0) return false;

    const defaultRes = runSecurityCommand(
      securityBin,
      ["default-keychain", "-d", "user", "-s", paths.keychainPath],
      canonicalHome,
    );
    if (defaultRes.error || defaultRes.status !== 0) return false;

    const listRes = runSecurityCommand(
      securityBin,
      ["list-keychains", "-d", "user", "-s", paths.keychainPath],
      canonicalHome,
    );
    if (listRes.error || listRes.status !== 0) return false;
  }

  for (const filePath of [paths.keychainPath, paths.securityPlistPath]) {
    if (!isSafePathInsideHome(canonicalHome, filePath)) return false;
    try {
      NodeFS.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort permission tightening.
    }
  }

  return NodeFS.existsSync(paths.keychainPath) && NodeFS.existsSync(paths.securityPlistPath);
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
  if (!trimmedHome || CONTROL_CHAR_PATTERN.test(trimmedHome)) {
    return false;
  }
  if (isForbiddenTargetHome(trimmedHome)) {
    return false;
  }

  if (options?.createHomeDir === true && !NodeFS.existsSync(trimmedHome)) {
    try {
      NodeFS.mkdirSync(trimmedHome, { recursive: true, mode: 0o700 });
      NodeFS.chmodSync(trimmedHome, 0o700);
    } catch {
      return false;
    }
  }

  let canonicalHome: string;
  try {
    const stat = NodeFS.statSync(trimmedHome);
    if (!stat.isDirectory()) return false;
    canonicalHome = NodeFS.realpathSync(trimmedHome);
  } catch {
    return false;
  }

  if (CONTROL_CHAR_PATTERN.test(canonicalHome) || isForbiddenTargetHome(canonicalHome)) {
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
    NodeFS.existsSync(paths.keychainPath) &&
    NodeFS.existsSync(paths.securityPlistPath) &&
    NodeFS.existsSync(paths.passFilePath);
  const cacheFresh = cachedAt !== undefined && now - cachedAt < KEYCHAIN_CACHE_TTL_MS && filesPresent;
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
  const keychainExists = NodeFS.existsSync(paths.keychainPath);
  let pass = readExistingPassFileSync(canonicalHome, paths.passFilePath);

  // If keychain exists with a matching valid pass file, try unlocking (fast path skips configure if fresh).
  if (keychainExists && pass !== null) {
    if (
      unlockAndConfigureKeychain(
        securityBin,
        canonicalHome,
        paths,
        pass,
        false,
        cacheFresh,
      )
    ) {
      if (!cacheFresh) configuredKeychains.set(paths.keychainPath, nowMonotonicMs());
      return true;
    }
    // Unlock or configure failed with existing pass: recover below by recreating the isolated keychain.
  }

  // If keychain existed without a valid pass (or unlock failed), reset the unrecoverable isolated DB.
  if (keychainExists) {
    if (
      !safeUnlinkInsideHome(canonicalHome, paths.keychainPath) ||
      !safeUnlinkInsideHome(canonicalHome, paths.passFilePath)
    ) {
      configuredKeychains.delete(paths.keychainPath);
      return false;
    }
    pass = null;
  } else if (pass === null && NodeFS.existsSync(paths.passFilePath)) {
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

  const ok = unlockAndConfigureKeychain(
    securityBin,
    canonicalHome,
    paths,
    pass,
    !NodeFS.existsSync(paths.keychainPath),
    false,
  );
  if (!ok) {
    configuredKeychains.delete(paths.keychainPath);
    return false;
  }

  configuredKeychains.set(paths.keychainPath, nowMonotonicMs());
  return true;
}
