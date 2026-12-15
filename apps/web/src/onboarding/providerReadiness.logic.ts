import {
  ClaudeSettings,
  CodexSettings,
  type ExecutionEnvironmentPlatformOs,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const SAFE_SHELL_BINARY_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;
const SAFE_POSIX_ENV_VALUE_PATTERN = /^[A-Za-z0-9_./:@%+=,-]+$/;

function quoteProviderBinary(
  binaryPath: string,
  fallback: string,
  platform: ExecutionEnvironmentPlatformOs,
): string {
  if (
    SAFE_SHELL_BINARY_PATTERN.test(binaryPath) &&
    (platform === "windows" || !binaryPath.includes("\\"))
  ) {
    return binaryPath;
  }
  if (platform === "windows") return `& '${binaryPath.replaceAll("'", "''")}'`;
  if (platform === "darwin" || platform === "linux") {
    if (binaryPath.startsWith("~/") || binaryPath.startsWith("~\\")) {
      return `~/'${binaryPath.slice(2).replaceAll("'", `'"'"'`)}'`;
    }
    return `'${binaryPath.replaceAll("'", `'"'"'`)}'`;
  }
  return fallback;
}

function sanitizeEnvHomePath(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || /\p{Cc}/u.test(trimmed)) return null;
  return trimmed;
}

function findInstanceEnvString(
  instance: ServerSettings["providerInstances"][ProviderInstanceId] | undefined,
  name: string,
): string | null {
  const entry = instance?.environment?.find((variable) => variable.name === name);
  return typeof entry?.value === "string" ? sanitizeEnvHomePath(entry.value) : null;
}

function quoteShellEnvValue(value: string, platform: ExecutionEnvironmentPlatformOs): string {
  if (platform === "windows") {
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    const rest = value.slice(2);
    return SAFE_POSIX_ENV_VALUE_PATTERN.test(rest)
      ? `~/${rest}`
      : `~/'${rest.replaceAll("'", `'"'"'`)}'`;
  }
  if (SAFE_POSIX_ENV_VALUE_PATTERN.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function prefixProviderEnvCommand(
  variable: "CLAUDE_CONFIG_DIR" | "CODEX_HOME",
  homePath: string | null,
  command: string,
  platform: ExecutionEnvironmentPlatformOs,
): string {
  if (homePath === null) return command;
  if (platform === "windows") {
    return `$env:${variable}=${quoteShellEnvValue(homePath, platform)}; ${command}`;
  }
  if (platform === "darwin" || platform === "linux") {
    return `${variable}=${quoteShellEnvValue(homePath, platform)} ${command}`;
  }
  return command;
}

function resolveIsolatedClaudeConfigDir(
  provider: ServerProvider,
  instance: ServerSettings["providerInstances"][ProviderInstanceId] | undefined,
  config: Option.Option<ClaudeSettings>,
): string | null {
  const runtimeHome = sanitizeEnvHomePath(provider.runtimePaths?.homePath);
  if (runtimeHome) return runtimeHome;
  const configuredHome = Option.isSome(config) ? sanitizeEnvHomePath(config.value.homePath) : null;
  if (configuredHome) return configuredHome;
  const envHome = findInstanceEnvString(instance, "CLAUDE_CONFIG_DIR");
  if (envHome) return envHome;
  const groupKey = provider.continuation?.groupKey;
  if (groupKey?.startsWith("claude:home:")) {
    return sanitizeEnvHomePath(groupKey.slice("claude:home:".length));
  }
  return null;
}

function resolveIsolatedCodexHome(
  provider: ServerProvider,
  instance: ServerSettings["providerInstances"][ProviderInstanceId] | undefined,
  config: Option.Option<CodexSettings>,
): string | null {
  const runtimeShadow = sanitizeEnvHomePath(provider.runtimePaths?.shadowHomePath);
  if (runtimeShadow) return runtimeShadow;
  const configuredShadow = Option.isSome(config)
    ? sanitizeEnvHomePath(config.value.shadowHomePath)
    : null;
  if (configuredShadow) return configuredShadow;
  const runtimeHome = sanitizeEnvHomePath(provider.runtimePaths?.homePath);
  if (runtimeHome) return runtimeHome;
  const configuredHome = Option.isSome(config) ? sanitizeEnvHomePath(config.value.homePath) : null;
  if (configuredHome) return configuredHome;
  const envHome = findInstanceEnvString(instance, "CODEX_HOME");
  if (envHome) return envHome;
  const groupKey = provider.continuation?.groupKey;
  if (groupKey?.startsWith("codex:home:")) {
    return sanitizeEnvHomePath(groupKey.slice("codex:home:".length));
  }
  return null;
}

// An offline check can confirm that the executable is present without opening an account session.
export function isCliSignInUnchecked(provider: ServerProvider): boolean {
  return (
    (provider.driver === "codex" || provider.driver === "claudeAgent") &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status === "unknown"
  );
}

export function getOnboardingProviderState(provider: ServerProvider | undefined) {
  if (provider === undefined) return "checking";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (!provider.installed && provider.status === "warning" && provider.auth.status === "unknown")
    return "checking";
  if (!provider.installed) return "install";
  if (provider.auth.status === "unauthenticated") return "signIn";
  if (isCliSignInUnchecked(provider)) return "unchecked";
  if (provider.status === "ready") return "ready";
  return "attention";
}

/** The terminal sign-in command for Claude Code and Codex; other agents have none. */
export function resolveOnboardingProviderLoginCommand(
  provider: ServerProvider,
  settings: ServerSettings,
  platform: ExecutionEnvironmentPlatformOs,
): string | null {
  const instance = settings.providerInstances[provider.instanceId];

  if (provider.driver === "claudeAgent") {
    const config = decodeClaudeSettings(instance?.config ?? {});
    const binaryPath = Option.isSome(config) ? config.value.binaryPath : "claude";
    if (/\p{Cc}/u.test(binaryPath)) return null;
    const baseCommand = `${quoteProviderBinary(binaryPath, "claude", platform)} auth login`;
    const configDir = resolveIsolatedClaudeConfigDir(provider, instance, config);
    const isolatedHome =
      sanitizeEnvHomePath(provider.runtimePaths?.isolatedHomePath) ??
      findInstanceEnvString(instance, "HOME");
    const withConfigDir = prefixProviderEnvCommand(
      "CLAUDE_CONFIG_DIR",
      configDir,
      baseCommand,
      platform,
    );
    if (platform === "darwin" && isolatedHome !== null) {
      return `HOME=${quoteShellEnvValue(isolatedHome, platform)} ${withConfigDir}`;
    }
    return withConfigDir;
  }

  if (provider.driver === "codex") {
    const config = decodeCodexSettings(instance?.config ?? {});
    const binaryPath = Option.isSome(config) ? config.value.binaryPath : "codex";
    if (/\p{Cc}/u.test(binaryPath)) return null;
    const baseCommand = `${quoteProviderBinary(binaryPath, "codex", platform)} login`;
    const codexHome = resolveIsolatedCodexHome(provider, instance, config);
    return prefixProviderEnvCommand("CODEX_HOME", codexHome, baseCommand, platform);
  }

  return null;
}
