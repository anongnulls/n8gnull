import { BRAND } from "./brand.ts";
import { trimEndChars } from "./String.ts";

/**
 * The vendors' own install scripts for the CLIs n8gnull can set up on first run. The server runs
 * these and the clients show them, so both read this one table. None needs Node or sudo.
 */
const VENDOR_CLI_INSTALL_COMMANDS = {
  claudeAgent: {
    binary: "claude",
    posix: "curl -fsSL https://claude.ai/install.sh | bash",
    windows: "irm https://claude.ai/install.ps1 | iex",
  },
  codex: {
    binary: "codex",
    // CODEX_NON_INTERACTIVE skips the script's "Start Codex now?" prompt.
    posix: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
    windows: "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
  },
  antigravity: {
    binary: "agy",
    posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    windows: "irm https://antigravity.google/cli/install.ps1 | iex",
  },
} as const;

export type VendorCliInstallDriver = keyof typeof VENDOR_CLI_INSTALL_COMMANDS;

export function vendorCliInstallCommand(
  driver: VendorCliInstallDriver,
  platform: "darwin" | "linux" | "windows" | "unknown",
): string {
  const commands = VENDOR_CLI_INSTALL_COMMANDS[driver];
  return platform === "windows" ? commands.windows : commands.posix;
}

export function vendorCliBinary(driver: VendorCliInstallDriver): string {
  return VENDOR_CLI_INSTALL_COMMANDS[driver].binary;
}

function expandLeadingTilde(value: string, home: string, sep: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    const trimmedHome = trimEndChars(home, "/\\");
    return `${trimmedHome}${sep}${value.slice(2)}`;
  }
  return value;
}

export function vendorCliToolsBinDirectory(baseDir: string, platform: NodeJS.Platform): string {
  const sep = platform === "win32" ? "\\" : "/";
  const trimmed = trimEndChars(baseDir, "/\\");
  return `${trimmed}${sep}tools${sep}bin`;
}

/**
 * Isolated tool install folder (`<baseDir>/tools/bin`) where n8gnull confines vendor CLI
 * installations rather than touching host `~/.local/bin` or global app directories.
 */
export function vendorCliInstallDirectories(input: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly baseDir?: string | undefined;
}): ReadonlyArray<string> {
  const windows = input.platform === "win32";
  const sep = windows ? "\\" : "/";
  const read = (name: string) =>
    (windows
      ? Object.entries(input.env).findLast(([key]) => key.toUpperCase() === name)?.[1]
      : input.env[name]
    )?.trim() || undefined;
  const configuredBase = input.baseDir?.trim() || read("N8GNULL_HOME");
  const baseDir = configuredBase
    ? expandLeadingTilde(configuredBase, input.home, sep)
    : `${trimEndChars(input.home, "/\\")}${sep}${BRAND.dataDirName}`;
  return [vendorCliToolsBinDirectory(baseDir, input.platform)];
}
