// @effect-diagnostics nodeBuiltinImport:off -- Pure synchronous provider path and sha256 slug helpers run outside Effect contexts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import {
  BRAND,
  buildBareHostAllowlistEnv,
  type BareHostAllowlistOptions,
} from "@t3tools/shared/brand";
import { trimEndChars } from "@t3tools/shared/String";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  vendorCliInstallDirectories,
  vendorCliToolsBinDirectory,
} from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as ProviderHost from "./ProviderHost.ts";
import {
  ensureIsolatedMacOsKeychainSync,
  invalidateIsolatedMacOsKeychainCache,
  ISOLATED_MACOS_KEYCHAIN_FILENAME,
  resetIsolatedMacOsKeychainCache,
  resolveIsolatedMacOsKeychainPaths,
} from "./isolatedMacOsKeychain.ts";
import { expandHomePath, expandHomeVariable } from "./pathExpansion.ts";

export {
  ensureIsolatedMacOsKeychainSync,
  invalidateIsolatedMacOsKeychainCache,
  ISOLATED_MACOS_KEYCHAIN_FILENAME,
  resetIsolatedMacOsKeychainCache,
  resolveIsolatedMacOsKeychainPaths,
};

export interface IsolatedMcpServerPaths {
  readonly root: string;
  readonly home: string;
  readonly xdgConfig: string;
  readonly xdgData: string;
  readonly xdgState: string;
  readonly xdgCache: string;
  readonly tmp: string;
}

function providerDirectorySlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
  return trimEndChars(slug.replace(/^[.-]+/, ""), ".-");
}

function normalizeMcpServerDirectoryName(serverId: string): string {
  const cleaned = providerDirectorySlug(serverId);
  const suffix = NodeCrypto.createHash("sha256").update(serverId).digest("hex").slice(0, 12);
  return cleaned.length > 0 ? `${cleaned.slice(0, 40)}-${suffix}` : `mcp-${suffix}`;
}

/**
 * Resolves per-server isolated HOME/XDG/TMP directories for a local stdio MCP server
 * under `<baseDir>/mcp/<server-id>/`.
 */
export function resolveIsolatedMcpServerPaths(
  baseDir: string,
  serverId: string,
): IsolatedMcpServerPaths {
  const root = NodePath.resolve(baseDir, "mcp", normalizeMcpServerDirectoryName(serverId));
  return {
    root,
    home: NodePath.join(root, "home"),
    xdgConfig: NodePath.join(root, "xdg", "config"),
    xdgData: NodePath.join(root, "xdg", "data"),
    xdgState: NodePath.join(root, "xdg", "state"),
    xdgCache: NodePath.join(root, "xdg", "cache"),
    tmp: NodePath.join(root, "tmp"),
  };
}

export const ensureIsolatedMcpServerDirectories = Effect.fnUntraced(function* (
  paths: IsolatedMcpServerPaths,
) {
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const platform = yield* HostProcess.Platform;
  const dirs = [
    paths.root,
    paths.home,
    paths.xdgConfig,
    paths.xdgData,
    paths.xdgState,
    paths.xdgCache,
    paths.tmp,
  ];
  if (Option.isNone(fsOption)) {
    ensureDirectoriesSyncBestEffort(dirs, platform);
    return;
  }
  const fs = fsOption.value;
  for (const dir of dirs) {
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
    if (platform !== "win32") {
      yield* fs.chmod(dir, 0o700).pipe(Effect.ignore);
    }
  }
});

/**
 * Returns the isolated HOME/XDG/TMP environment overlay for a local stdio MCP server.
 */
export function isolatedMcpServerEnvVars(
  paths: IsolatedMcpServerPaths,
): Readonly<Record<string, string>> {
  return {
    HOME: paths.home,
    USERPROFILE: paths.home,
    XDG_CONFIG_HOME: paths.xdgConfig,
    XDG_DATA_HOME: paths.xdgData,
    XDG_STATE_HOME: paths.xdgState,
    XDG_CACHE_HOME: paths.xdgCache,
    TMPDIR: paths.tmp,
    TMP: paths.tmp,
    TEMP: paths.tmp,
  };
}

export interface IsolatedProviderPaths {
  readonly root: string;
  readonly home: string;
  readonly xdgConfig: string;
  readonly xdgData: string;
  readonly xdgState: string;
  readonly xdgCache: string;
  readonly tmp: string;
  readonly toolsBin: string;
}

export function resolveDefaultN8gnullBaseDir(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.N8GNULL_HOME?.trim();
  return override
    ? NodePath.resolve(expandHomePath(override, home))
    : NodePath.join(home, BRAND.dataDirName);
}

function normalizeDriverDirectoryName(driver: string): string {
  if (driver === "claudeAgent") return "claude";
  const cleaned = providerDirectorySlug(driver);
  return cleaned.length > 0 ? cleaned : "provider";
}

// Check the lexical paths first. An alias for the profile itself is fine, but a
// redirected provider directory must never cause us to populate or chmod another home.
function checkClaudeStatePaths(baseDir: string, root: string): void {
  let current = NodePath.resolve(baseDir);
  const check = (target: string) => {
    if (NodeFS.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Claude's managed profile must not contain symbolic links to other state.");
    }
  };
  for (const part of NodePath.relative(current, root).split(NodePath.sep)) {
    current = NodePath.join(current, part);
    check(current);
  }
  for (const part of [
    "home",
    "tmp",
    "xdg",
    "xdg/config",
    "xdg/data",
    "xdg/cache",
    "xdg/state",
    ".credentials.json",
    ".claude.json",
  ]) {
    check(NodePath.join(root, part));
  }
}

/** Claude Code keys macOS credentials by the config directory spelling. On first
 * launch the final directory may still be missing. Resolve its nearest existing
 * parent while leaving relative instance overrides relative to the child's cwd. */
export function canonicalClaudeConfigDirectory(
  directory: string,
  platform: NodeJS.Platform,
): string {
  if (platform !== "darwin" || !NodePath.isAbsolute(directory)) return directory;
  let parent = directory;
  while (!NodeFS.lstatSync(parent, { throwIfNoEntry: false })) {
    const next = NodePath.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  return NodePath.join(NodeFS.realpathSync.native(parent), NodePath.relative(parent, directory));
}

/**
 * Resolves the isolated directory tree for a provider driver instance under `<baseDir>/providers/`.
 * Default instances live at `<baseDir>/providers/<driver>/`; additional instances live at
 * `<baseDir>/providers/<driver>/instances/<sha256(instanceId)>/`.
 */
export function resolveIsolatedProviderPaths(
  baseDir: string,
  driver: string,
  instanceId: string,
  isDefault: boolean,
): IsolatedProviderPaths {
  const slug = normalizeDriverDirectoryName(driver);
  const root = isDefault
    ? NodePath.resolve(baseDir, "providers", slug)
    : NodePath.resolve(
        baseDir,
        "providers",
        slug,
        "instances",
        NodeCrypto.createHash("sha256").update(instanceId).digest("hex"),
      );
  if (slug === "claude") checkClaudeStatePaths(baseDir, root);
  return {
    root,
    home: NodePath.join(root, "home"),
    xdgConfig: NodePath.join(root, "xdg", "config"),
    xdgData: NodePath.join(root, "xdg", "data"),
    xdgState: NodePath.join(root, "xdg", "state"),
    xdgCache: NodePath.join(root, "xdg", "cache"),
    tmp: NodePath.join(root, "tmp"),
    toolsBin: NodePath.resolve(baseDir, "tools", "bin"),
  };
}

/**
 * Ensures the isolated provider directories exist with owner-only `0700` permissions when a
 * `FileSystem` service is in context. Errors on non-writable virtual/test roots are ignored.
 */
function ensureDirectoriesSyncBestEffort(
  dirs: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): void {
  for (const dir of dirs) {
    try {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (platform !== "win32") NodeFS.chmodSync(dir, 0o700);
    } catch {
      // Best-effort: tests using virtual or read-only roots still resolve paths cleanly.
    }
  }
}

export const ensureIsolatedProviderDirectories = Effect.fnUntraced(function* (
  paths: IsolatedProviderPaths,
) {
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const platform = yield* HostProcess.Platform;
  const dirs = [
    paths.root,
    paths.home,
    paths.xdgConfig,
    paths.xdgData,
    paths.xdgState,
    paths.xdgCache,
    paths.tmp,
  ];
  if (Option.isNone(fsOption)) {
    ensureDirectoriesSyncBestEffort(dirs, platform);
    return;
  }
  const fs = fsOption.value;
  for (const dir of dirs) {
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
    if (platform !== "win32") {
      yield* fs.chmod(dir, 0o700).pipe(Effect.ignore);
    }
  }
});

function prependPathDirectories(
  env: NodeJS.ProcessEnv,
  directories: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const key = windows
    ? Object.keys(env).findLast((name) => name.toUpperCase() === "PATH")
    : "PATH" in env
      ? "PATH"
      : undefined;
  const current = key === undefined ? undefined : env[key];
  if (key === undefined || current === undefined) return env;
  const delimiter = windows ? ";" : ":";
  const normalize = (entry: string) => {
    const path = windows ? entry.replaceAll("\\", "/").toLowerCase() : entry;
    return path.replace(/\/+$/u, "");
  };
  // Promote existing entries with their original spelling and preserve unrelated PATH entries.
  const entries = current.split(delimiter);
  const preferred = new Map<string, string>();
  for (const directory of directories) {
    const name = normalize(directory);
    preferred.set(name, entries.find((entry) => normalize(entry) === name) ?? directory);
  }
  const rest = entries.filter((entry) => !preferred.has(normalize(entry)));
  const next = [...preferred.values(), ...rest].join(delimiter);
  return next === current ? env : { ...env, [key]: next };
}

/**
 * Prepends n8gnull's isolated tool install folder (`<baseDir>/tools/bin`) before PATH's own
 * entries so CLIs installed by n8gnull resolve without touching host `~/.local/bin`. A PATH-less
 * env stays PATH-less.
 */
export const withVendorCliInstallPath = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  installEnv: NodeJS.ProcessEnv = env,
  options?: { readonly baseDir?: string | undefined },
) {
  const platform = yield* HostProcess.Platform;
  const hostOption = yield* Effect.serviceOption(ProviderHost.ProviderHost);
  const baseDir = options?.baseDir ?? Option.getOrUndefined(hostOption)?.paths.baseDir;
  const directories = vendorCliInstallDirectories({
    platform,
    home: yield* HostProcess.HomeDirectory,
    env: { ...(yield* HostProcess.Environment), ...installEnv },
    baseDir,
  });
  return prependPathDirectories(env, directories, platform);
});

export interface MergeProviderInstanceEnvironmentOptions {
  readonly baseDir?: string | undefined;
  readonly preserveMacOsUser?: boolean | undefined;
  readonly allowAmbientAuth?: boolean | undefined;
  readonly injectTelemetryOptOut?: boolean | undefined;
  readonly prependToolsBin?: boolean | undefined;
}

function applyInstanceEnvironmentOverrides(
  base: NodeJS.ProcessEnv,
  environment: ProviderInstanceEnvironment | undefined,
  home: string,
  windows: boolean,
): NodeJS.ProcessEnv {
  if (!environment || environment.length === 0) return base;
  const next: NodeJS.ProcessEnv = { ...base };
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") delete next[name];
    else next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv?: NodeJS.ProcessEnv,
  options?: MergeProviderInstanceEnvironmentOptions,
) {
  const resolvedBaseEnv = baseEnv ?? (yield* HostProcess.Environment);
  const platform = yield* HostProcess.Platform;
  const hostOption = yield* Effect.serviceOption(ProviderHost.ProviderHost);
  const baseDir = options?.baseDir ?? Option.getOrUndefined(hostOption)?.paths.baseDir;
  const allowlistOptions: BareHostAllowlistOptions = {
    platform,
    preserveMacOsUser: options?.preserveMacOsUser,
    allowAmbientAuth: options?.allowAmbientAuth,
    baseDir,
    injectTelemetryOptOut: options?.injectTelemetryOptOut,
  };
  // Build from the strict bare host allowlist: strip AppImage mount libraries, dev-toolchain
  // pointers, host HOME/XDG dirs, and ambient host credentials (unless N8GNULL_ALLOW_AMBIENT_AUTH).
  let hostEnv: NodeJS.ProcessEnv = buildBareHostAllowlistEnv(
    stripAppImageRuntimeEnv(resolvedBaseEnv),
    allowlistOptions,
  );
  if (options?.prependToolsBin === true && baseDir !== undefined) {
    hostEnv = prependPathDirectories(
      hostEnv,
      [vendorCliToolsBinDirectory(baseDir, platform)],
      platform,
    );
  }
  const home = yield* HostProcess.HomeDirectory;
  return applyInstanceEnvironmentOverrides(hostEnv, environment, home, platform === "win32");
});

export interface BuildIsolatedHarnessEnvOptions {
  readonly baseDir?: string | undefined;
  readonly driver: string;
  readonly instanceId: string;
  readonly isDefault: boolean;
  readonly instanceEnvironment?: ProviderInstanceEnvironment | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly driverEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly preserveMacOsUser?: boolean | undefined;
  readonly allowAmbientAuth?: boolean | undefined;
  readonly injectTelemetryOptOut?: boolean | undefined;
  readonly ensureDirectories?: boolean | undefined;
}

export interface IsolatedHarnessEnvResult {
  readonly paths: IsolatedProviderPaths;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Builds a bare isolated harness environment with private HOME/XDG/TMPDIR under
 * `<baseDir>/providers/<driver>/`, `<baseDir>/tools/bin` on PATH, telemetry opt-out, and overrides.
 */
export const buildIsolatedHarnessEnv = Effect.fn("buildIsolatedHarnessEnv")(function* (
  options: BuildIsolatedHarnessEnvOptions,
): Effect.fn.Return<IsolatedHarnessEnvResult> {
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const rawBaseEnv = options.baseEnv ?? (yield* HostProcess.Environment);
  const hostOption = yield* Effect.serviceOption(ProviderHost.ProviderHost);
  const baseDir =
    options.baseDir ??
    Option.getOrUndefined(hostOption)?.paths.baseDir ??
    resolveDefaultN8gnullBaseDir(home, rawBaseEnv);
  const paths = resolveIsolatedProviderPaths(
    baseDir,
    options.driver,
    options.instanceId,
    options.isDefault,
  );
  if (options.ensureDirectories !== false) {
    yield* ensureIsolatedProviderDirectories(paths);
    if (platform === "darwin" && options.preserveMacOsUser === true) {
      ensureIsolatedMacOsKeychainSync(paths.home, { platform });
    }
  }

  let env: NodeJS.ProcessEnv = buildBareHostAllowlistEnv(stripAppImageRuntimeEnv(rawBaseEnv), {
    platform,
    preserveMacOsUser: options.preserveMacOsUser,
    allowAmbientAuth: options.allowAmbientAuth,
    baseDir,
    injectTelemetryOptOut: options.injectTelemetryOptOut,
  });
  env = prependPathDirectories(env, [vendorCliToolsBinDirectory(baseDir, platform)], platform);

  env = {
    ...env,
    HOME: paths.home,
    USERPROFILE: paths.home,
    XDG_CONFIG_HOME: paths.xdgConfig,
    XDG_DATA_HOME: paths.xdgData,
    XDG_STATE_HOME: paths.xdgState,
    XDG_CACHE_HOME: paths.xdgCache,
    TMPDIR: paths.tmp,
    TMP: paths.tmp,
    TEMP: paths.tmp,
  };

  if (options.driverEnv !== undefined) {
    for (const [key, value] of Object.entries(options.driverEnv)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }

  env = applyInstanceEnvironmentOverrides(
    env,
    options.instanceEnvironment,
    home,
    platform === "win32",
  );
  return { paths, env };
});
