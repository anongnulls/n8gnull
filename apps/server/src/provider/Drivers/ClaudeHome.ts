import type {
  ClaudeSettings,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  buildIsolatedHarnessEnv,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { buildBareHostAllowlistEnv } from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import {
  resolveClaudeBaseDir,
  resolveClaudeHomePath,
  withClaudeConfigDirectory,
} from "./ClaudeConfigDirectory.ts";
import { readClaudeSettingsEnv } from "./ClaudeSkills.ts";

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export { resolveClaudeHomePath };

function readOsUsername(): string | undefined {
  try {
    const username = NodeOS.userInfo().username.trim();
    return username.length > 0 ? username : undefined;
  } catch {
    return undefined;
  }
}

const cleanClaudeHostEnvironment = (
  host: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = buildBareHostAllowlistEnv(host, {
    platform,
    preserveMacOsUser: true,
  });
  for (const name of CLAUDE_HOST_SESSION_VARIABLES) delete environment[name];
  delete environment.ELECTRON_RUN_AS_NODE;
  // On macOS, Claude Code derives its Keychain account name from USER; missing USER causes
  // stored OAuth logins to read as signed out under extendEnv: false.
  if (platform === "darwin" && !environment.USER?.trim()) {
    const fallbackUser =
      environment.LOGNAME?.trim() || (host.HOME?.trim() ? readOsUsername() : undefined);
    if (fallbackUser) environment.USER = fallbackUser;
  }
  return environment;
};

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  baseEnv?: NodeJS.ProcessEnv,
  instanceId?: ProviderInstanceId | string,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const resolvedBaseEnv =
    baseEnv ??
    cleanClaudeHostEnvironment(yield* HostProcess.Environment, yield* HostProcess.Platform);
  return yield* withClaudeConfigDirectory(config, resolvedBaseEnv, instanceId);
});

// Keep the launching session, its account and its config out of the selected instance.
const CLAUDE_HOST_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_PLUGIN_DIRS",
  "CLAUDE_CODE_ACCOUNT_UUID",
  "CLAUDE_CODE_ORGANIZATION_UUID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];

/**
 * Base env for the Claude processes n8gnull runs, including its isolated synthetic HOME/XDG
 * and selected CLAUDE_CONFIG_DIR. Claude Code reads its entrypoint from the process env, not
 * its settings `env`, so n8gnull applies that override itself.
 */
export const mergeClaudeProcessEnvironment = Effect.fn("mergeClaudeProcessEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "enabled">,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
  instanceId?: ProviderInstanceId | string,
) {
  const platform = yield* HostProcess.Platform;
  const baseDir = yield* resolveClaudeBaseDir();
  const id = instanceId?.trim() || "claudeAgent";
  const isDefault = id === "claudeAgent" || id === "claude";
  const isolated = yield* buildIsolatedHarnessEnv({
    baseDir,
    driver: "claudeAgent",
    instanceId: id,
    isDefault,
    instanceEnvironment,
    baseEnv: hostEnvironment,
    preserveMacOsUser: true,
    driverEnv: {
      CLAUDE_CONFIG_DIR: yield* resolveClaudeHomePath(config, undefined, undefined, id),
    },
  });
  let environment: NodeJS.ProcessEnv = { ...isolated.env };
  // Preserve explicit homePath over instance CLAUDE_CONFIG_DIR when configured.
  if (config.homePath.trim().length > 0) {
    environment = yield* withClaudeConfigDirectory(config, environment, id);
  }
  // On macOS, Claude Code derives its Keychain account name from USER; missing USER causes
  // stored OAuth logins to read as signed out under extendEnv: false.
  if (platform === "darwin" && !environment.USER?.trim()) {
    const fallbackUser =
      environment.LOGNAME?.trim() ||
      (hostEnvironment.HOME?.trim() || environment.HOME?.trim() ? readOsUsername() : undefined);
    if (fallbackUser) environment.USER = fallbackUser;
  }
  environment = yield* withVendorCliInstallPath(environment, hostEnvironment, { baseDir });
  // A turned-off Claude never runs, so its settings stay unread.
  if (!config.enabled) return environment;
  const settingsEntrypoint = (yield* readClaudeSettingsEnv(config, undefined, environment))
    .CLAUDE_CODE_ENTRYPOINT;
  return settingsEntrypoint
    ? { ...environment, CLAUDE_CODE_ENTRYPOINT: settingsEntrypoint }
    : environment;
});

/** System-wide managed-mcp.json paths are intentionally not read to preserve host isolation. */
export const hasClaudeManagedMcpConfig = Effect.fn("hasClaudeManagedMcpConfig")(function* () {
  return false;
});

// A worktree's .git file points at <main>/.git/worktrees/<name>, whose commondir leads back to
// <main>/.git. A bare repository has no main checkout, so its worktree keeps its own file.
// Untraced because claudeLocalSettingsDirectory already owns the span.
const mainCheckoutRoot = Effect.fnUntraced(function* (checkout: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(checkout, ".git")).pipe(
    Effect.flatMap((pointer) => {
      const gitDir = parseGitfileTarget(pointer);
      if (gitDir === undefined) return Effect.succeed(checkout);
      const worktreeGitDir = path.resolve(checkout, gitDir);
      return fileSystem.readFileString(path.join(worktreeGitDir, "commondir")).pipe(
        Effect.map((commonDir) => {
          const common = path.resolve(worktreeGitDir, commonDir.trim());
          return path.basename(common) === ".git" ? path.dirname(common) : checkout;
        }),
      );
    }),
    Effect.orElseSucceed(() => checkout),
  );
});

// Claude Code keeps .claude/settings.local.json at the repository root, or in cwd outside a
// repository, on Windows, or when the root is home. Its owner check is skipped, so callers must
// stay safe when Claude Code ignores the root file.
export const claudeLocalSettingsDirectory = Effect.fn("claudeLocalSettingsDirectory")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) === "win32") return cwd;
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    const isCheckout = yield* fileSystem
      .exists(path.join(directory, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isCheckout) {
      const root = yield* mainCheckoutRoot(directory);
      return root === (yield* HostProcess.HomeDirectory) ? cwd : root;
    }
    if (path.dirname(directory) === directory) return cwd;
  }
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    environment?: NodeJS.ProcessEnv,
    instanceId?: ProviderInstanceId | string,
  ): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
    const fileSystem = yield* FileSystem.FileSystem;
    const resolved = yield* makeClaudeEnvironment(config, environment, instanceId);
    const home = yield* resolveClaudeHomePath(config, resolved, undefined, instanceId);
    // Two instances that reach one Claude home through a symlink share sessions, so they can resume.
    // Only the key uses the real path: the spawn keeps the literal path, which names the Keychain login.
    const canonicalHomePath = yield* fileSystem
      .realPath(home)
      .pipe(Effect.orElseSucceed(() => home));
    return `claude:home:${canonicalHomePath}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
    cwd?: string,
    environment?: NodeJS.ProcessEnv,
    instanceId?: ProviderInstanceId | string,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolved = yield* makeClaudeEnvironment(config, environment, instanceId);
    const home = yield* resolveClaudeHomePath(config, resolved, undefined, instanceId);
    return `${config.binaryPath}\0${home}\0${cwd ?? ""}`;
  },
);

const SAFE_POSIX_ENV_VALUE_PATTERN = /^[A-Za-z0-9_./:@%+=,-]+$/;
const ABSOLUTE_CONFIG_DIR_PATTERN = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

function quotePosixEnvValue(value: string): string {
  return SAFE_POSIX_ENV_VALUE_PATTERN.test(value)
    ? value
    : `'${value.replaceAll("'", `'"'"'`)}'`;
}

function formatClaudeLoginCommand(
  configDir: string,
  platform: NodeJS.Platform,
  isolatedHomeDir?: string | undefined,
): string {
  if (platform === "win32") {
    return `$env:CLAUDE_CONFIG_DIR='${configDir.replaceAll("'", "''")}'; claude auth login`;
  }
  const trimmedHome = isolatedHomeDir?.trim() || undefined;
  const homePrefix =
    platform === "darwin" && trimmedHome !== undefined
      ? `HOME=${quotePosixEnvValue(trimmedHome)} `
      : "";
  return `${homePrefix}CLAUDE_CONFIG_DIR=${quotePosixEnvValue(configDir)} claude auth login`;
}

/** Separate spawn env from login commands to preserve literal paths, including relative inherited values. */
export const claudeSignedOutMessage = (input: {
  readonly configDir: string | undefined;
  readonly isolatedHomeDir?: string | undefined;
  readonly cwd: string;
  readonly context?: "turn" | "status";
  readonly platform?: NodeJS.Platform;
}): string => {
  const context = input.context ?? "turn";
  const configDir = input.configDir?.trim() || undefined;
  if (configDir === undefined) {
    return context === "status"
      ? "Claude Code is not signed in. Sign in to Claude Code in this provider's settings, or run `claude auth login`, then try again."
      : "Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run `claude auth login` on this environment's machine, then start a new thread. For API-key authentication, check this instance's configured credentials.";
  }
  const resolvedPlatform = input.platform ?? HostProcess.Platform.defaultValue();
  const loginCommand = formatClaudeLoginCommand(
    configDir,
    resolvedPlatform,
    input.isolatedHomeDir,
  );
  const managedWrapperHint =
    resolvedPlatform === "darwin" && input.isolatedHomeDir?.trim()
      ? " (or `n8gnull auth claude-login` to unlock the isolated macOS keychain automatically)"
      : "";
  const fromCwd = ABSOLUTE_CONFIG_DIR_PATTERN.test(configDir)
    ? ""
    : ` from ${quotePath(input.cwd)}`;
  return context === "status"
    ? `Claude Code is not signed in for this instance's isolated Claude profile (${quotePath(configDir)}, separate from ~/.claude). Sign in to Claude Code in this provider's settings, or run \`${loginCommand}\`${fromCwd}${managedWrapperHint}, then try again.`
    : `Claude could not authenticate in this instance's isolated Claude profile (${quotePath(configDir)}, separate from ~/.claude). Sign in to Claude Code in this provider's settings, or run \`${loginCommand}\` on this environment's machine${fromCwd}${managedWrapperHint}, then start a new thread. For API-key authentication, check this instance's configured credentials.`;
};
