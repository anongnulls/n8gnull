/**
 * Canonical external, user-facing, OS, and packaging identity for n8gnull.
 * Internal TypeScript workspace package scopes (@t3tools/*) and oxlint rules (t3code/*)
 * are intentionally left unchanged to keep upstream merges clean.
 */

export const BRAND = {
  name: "n8gnull",
  displayName: "n8gnull",
  appBundleName: "n8gnull.app",
  bundleId: "dev.n8gnull.app",
  devBundleId: "dev.n8gnull.app.dev",
  urlScheme: "n8gnull",
  urlSchemePrefix: "n8gnull://",
  cliBin: "n8gnull",
  helperServerBin: "n8gnull-server",
  dataDirName: ".n8gnull",
  userDataDirProd: "n8gnull-v2",
  userDataDirDev: "n8gnull-dev",
  projectConfigFile: "n8gnull.json",
  systemdServiceUnit: "n8gnull.service",
  launchdLabel: "dev.n8gnull.service",
  tempDirPrefix: "n8gnull-",
  linuxPolicyPath: "/etc/n8gnull/policy.json",
  macosPolicyPath: "/Library/Application Support/n8gnull/policy.json",
  iconName: "n8gnull",
  previewUserPartition: "persist:n8gnull-preview-user",
  previewAgentPartitionPrefix: "temp:n8gnull-preview-agent-",
  clientInfoName: "n8gnull",
  envPrefix: "N8GNULL_",
  legacyEnvPrefix: "T3CODE_",
} as const;

/**
 * Env vars stripped from spawned AI agent CLIs and terminal shells to prevent
 * internal host configuration, telemetry opt-ins, or upstream identity strings leaking.
 */
export const CHILD_STRIPPED_ENV_KEYS = [
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NODE_USE_ENV_PROXY",
] as const;

export const CHILD_STRIPPED_ENV_PREFIXES = [
  "N8GNULL_",
  "N3CODE_",
  "T3CODE_",
  "T3_",
  "OTEL_",
] as const;

const TRUTHY_ENV_PATTERN = /^(?:1|true|yes|on)$/i;

/**
 * Returns true only when `N8GNULL_ALLOW_AMBIENT_AUTH` is explicitly truthy
 * (`1`, `true`, `yes`, `on`, case-insensitive). Defaults to `false`.
 */
export function isAmbientAuthAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.N8GNULL_ALLOW_AMBIENT_AUTH?.trim();
  return value !== undefined && TRUTHY_ENV_PATTERN.test(value);
}

/**
 * Strict bare host allowlist for spawned AI harnesses. Only basic process/locale/TLS
 * variables pass through from the host environment; dev-toolchain pointers (CARGO_HOME,
 * RUSTUP_HOME, GOPATH, GIT_CONFIG_GLOBAL, SSH_AUTH_SOCK), host HOME/XDG dirs, and ambient
 * provider/cloud credentials are never forwarded by default.
 */
export const BARE_HARNESS_ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "LANG",
  "TERM",
  "COLORTERM",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NO_COLOR",
  "FORCE_COLOR",
]);

export const BARE_HARNESS_WINDOWS_ENV_KEYS = new Set([
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
]);

export const BARE_HARNESS_MACOS_USER_ENV_KEYS = new Set(["USER", "LOGNAME"]);

export const AMBIENT_AUTH_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "CURSOR_API_KEY",
  "KIRO_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY",
  "META_API_KEY",
  "HF_TOKEN",
  "HF_TOKEN_PATH",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "COPILOT_GITHUB_TOKEN",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "VERCEL_AI_GATEWAY_API_KEY",
  "AI_GATEWAY_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
]);

export const AMBIENT_AUTH_ENV_PREFIXES = ["AWS_", "AZURE_"] as const;

export function isAmbientAuthEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (AMBIENT_AUTH_ENV_KEYS.has(upper)) return true;
  return AMBIENT_AUTH_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export interface BareHostAllowlistOptions {
  readonly injectTelemetryOptOut?: boolean | undefined;
  readonly baseDir?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /** Preserve USER/LOGNAME on macOS only where required for Keychain hash scoping (e.g. Claude). */
  readonly preserveMacOsUser?: boolean | undefined;
  /** Override `isAmbientAuthAllowed(baseEnv)` when forwarding ambient provider/cloud auth vars. */
  readonly allowAmbientAuth?: boolean | undefined;
}

/**
 * Default opt-out telemetry environment variables injected into spawned AI coding CLIs
 * when child CLI telemetry opt-out is enabled (default: ON, toggleable in Settings).
 */
export const CHILD_TELEMETRY_OPTOUT_ENV: Readonly<Record<string, string>> = {
  DO_NOT_TRACK: "1",
  DISABLE_TELEMETRY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  POSTHOG_DISABLED: "1",
  OTEL_SDK_DISABLED: "true",
  CODEX_DISABLE_TELEMETRY: "1",
};

let childTelemetryOptOutPolicyReader: ((baseDir?: string) => boolean) | undefined;

export function registerChildTelemetryOptOutPolicyReader(
  reader: ((baseDir?: string) => boolean) | undefined,
): void {
  childTelemetryOptOutPolicyReader = reader;
}

const LEGACY_ENV_ADAPTER_PREFIXES = [BRAND.legacyEnvPrefix, "N3CODE_", "N3_"] as const;

/** Keep explicit runtime settings and discard inherited legacy settings before CLI dispatch. */
export function applyN8gnullEnvAdapter(
  env: Record<string, string | undefined> = process.env,
): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (LEGACY_ENV_ADAPTER_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      delete env[key];
    }
  }
}

function isAllowedBareHostKey(
  key: string,
  platform: NodeJS.Platform,
  preserveMacOsUser: boolean,
  allowAmbientAuth: boolean,
): boolean {
  const upper = key.toUpperCase();
  if (
    (CHILD_STRIPPED_ENV_KEYS as readonly string[]).some(
      (stripped) => stripped.toUpperCase() === upper,
    )
  ) {
    return false;
  }
  if (CHILD_STRIPPED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return false;
  }
  const canonical = platform === "win32" ? upper : key;
  if (BARE_HARNESS_ALLOWED_ENV_KEYS.has(canonical)) return true;
  if (canonical.startsWith("LC_")) return true;
  if (platform === "win32" && BARE_HARNESS_WINDOWS_ENV_KEYS.has(upper)) return true;
  if (platform === "darwin" && preserveMacOsUser && BARE_HARNESS_MACOS_USER_ENV_KEYS.has(key)) {
    return true;
  }
  if (allowAmbientAuth) {
    if (AMBIENT_AUTH_ENV_KEYS.has(upper)) return true;
    if (AMBIENT_AUTH_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  }
  return false;
}

/**
 * Builds a strict bare allowlist environment from a raw host environment map before
 * layering isolated HOME/XDG paths, driver-specific vars, and explicit instance overrides.
 */
export function buildBareHostAllowlistEnv(
  baseEnv: NodeJS.ProcessEnv,
  options?: BareHostAllowlistOptions,
): Record<string, string> {
  const platform: NodeJS.Platform = options?.platform ?? "linux";
  const preserveMacOsUser = options?.preserveMacOsUser === true;
  const allowAmbientAuth = options?.allowAmbientAuth ?? isAmbientAuthAllowed(baseEnv);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (!isAllowedBareHostKey(key, platform, preserveMacOsUser, allowAmbientAuth)) continue;
    out[key] = value;
  }
  const injectOptOut =
    options?.injectTelemetryOptOut ??
    (baseEnv.N8GNULL_CHILD_TELEMETRY_OPTOUT !== "0" &&
      (childTelemetryOptOutPolicyReader?.(options?.baseDir) ?? true));
  if (injectOptOut) {
    for (const [key, value] of Object.entries(CHILD_TELEMETRY_OPTOUT_ENV)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Sanitizes an environment map before spawning an external AI coding agent CLI.
 */
export function sanitizeAgentChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  options?: { readonly injectTelemetryOptOut?: boolean; readonly baseDir?: string },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if ((CHILD_STRIPPED_ENV_KEYS as readonly string[]).includes(key)) continue;
    if (CHILD_STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    out[key] = value;
  }
  const injectOptOut =
    options?.injectTelemetryOptOut ??
    (baseEnv.N8GNULL_CHILD_TELEMETRY_OPTOUT !== "0" &&
      (childTelemetryOptOutPolicyReader?.(options?.baseDir) ?? true));
  if (injectOptOut) {
    for (const [key, value] of Object.entries(CHILD_TELEMETRY_OPTOUT_ENV)) {
      out[key] = value;
    }
  }
  return out;
}
