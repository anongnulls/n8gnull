/**
 * Minimal offline-only release channel parser for n8gnull.
 * Contains zero remote release URLs, zero GitHub API endpoints, and zero auto-update downloads.
 */

export const CLI_RELEASE_BASE_URL_ENV = "N8GNULL_RELEASE_BASE_URL";
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";

export type CliReleaseChannel = "stable" | "nightly" | "preview";

export const CLI_ARCHIVE_PLATFORM_KEYS = ["darwin-arm64", "linux-arm64", "linux-x64"] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  if (/-nightly\b/i.test(version)) return "nightly";
  if (/-preview\b|-alpha\b|-beta\b|-rc\b/i.test(version)) return "preview";
  return "stable";
}

export function desktopUpdateChannelOf(version: string): "latest" | "nightly" {
  return cliReleaseChannelOf(version) === "nightly" ? "nightly" : "latest";
}

export function cliReleaseDownloadBaseUrl(_channel?: string, _override?: string): string {
  return "";
}

export function cliArchivePlatformKey(
  platform: string,
  arch: string,
): CliArchivePlatformKey | undefined {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  return undefined;
}

export function cliArchiveFileName(version: string, platformKey: CliArchivePlatformKey): string {
  return `n8gnull-${version}-${platformKey}.tar.gz`;
}

export function cliArchiveTarCommand(_platform?: string, _env?: NodeJS.ProcessEnv): string {
  return "tar";
}

export function cliReleaseAssetUrl(
  _version?: string,
  _fileName?: string,
  _baseUrl?: string,
): string {
  return "";
}

export function cliReleaseIndexPageUrl(_page?: number | string, _version?: string): string {
  return "";
}

export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!/^[\da-f]{64}\s/i.test(trimmed)) continue;
    const name = trimmed.slice(64).trimStart();
    const file = name.startsWith("*") && name.length > 1 ? name.slice(1).trimStart() : name;
    if (file) map.set(file, trimmed.slice(0, 64).toLowerCase());
  }
  return map;
}

export function crossesReleaseTrack(fromVersion: string, toVersion: string): boolean {
  return cliReleaseChannelOf(fromVersion) !== cliReleaseChannelOf(toVersion);
}

export function npmReleaseDatabaseMigration(_manifest: unknown): number | undefined {
  return undefined;
}

export function acceptsTrackSwitchRelease(..._args: ReadonlyArray<unknown>): boolean {
  return false;
}
