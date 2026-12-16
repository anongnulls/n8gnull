import { PREVIEW_URL_MAX_LENGTH, type DiscoveredLocalServer } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

import type { EnvironmentId } from "@t3tools/contracts";
import { resolveDiscoveredServerUrl } from "~/browser/browserTargetResolver";
import { scriptPreviewNavigationUrl } from "~/projectScripts";
import { useDiscoveredPortsState } from "~/portDiscoveryState";

export interface PreviewableServer extends DiscoveredLocalServer {
  source: "scanner" | "configured";
  /** Pre-resolution loopback URL used as the history key; remote navigation URLs are volatile. */
  requestedUrl: string;
}

interface UseDiscoveredLocalServersInput {
  environmentId: EnvironmentId;
  configuredUrls?: ReadonlyArray<string> | undefined;
}

export function useDiscoveredLocalServers(
  input: UseDiscoveredLocalServersInput,
): ReadonlyArray<PreviewableServer> {
  const scannerState = useDiscoveredPortsState(input.environmentId, input.configuredUrls);

  return mergeServers({
    scanner: scannerState.servers.map((server) => ({
      ...server,
      requestedUrl: server.url,
    })),
    // The RPC probe budget does not limit the targets of explicit clicks.
    configuredUrls: input.configuredUrls ?? [],
    configuredUrlProbing: scannerState.configuredUrlProbing,
  }).map((server) => ({
    ...server,
    url: resolveDiscoveredServerUrl(input.environmentId, server.requestedUrl),
  }));
}

export function mergeServers(input: {
  scanner: ReadonlyArray<DiscoveredLocalServer & { requestedUrl: string }>;
  configuredUrls: ReadonlyArray<string>;
  configuredUrlProbing?: boolean;
}): ReadonlyArray<PreviewableServer> {
  const configuredByServer = new Map<string, { host: string; port: number; url: string }>();

  for (const url of input.configuredUrls) {
    const parsed = parseLocalUrl(url);
    if (!parsed) continue;
    const key = canonicalKey(parsed.host, parsed.port);
    if (!configuredByServer.has(key)) configuredByServer.set(key, parsed);
  }

  const live: PreviewableServer[] = [];
  for (const server of input.scanner) {
    const key = canonicalKey(server.host, server.port);
    const configured = configuredByServer.get(key);
    // Only a successful probe can override the first requested path. Approval
    // for a later URL must not change the click target when that probe failed.
    const useConfiguredFallback =
      server.probeStatus === "failed" ||
      server.probeStatus === "not-probed" ||
      (server.probeStatus === undefined && input.configuredUrlProbing === false);
    const requestedUrl = scriptPreviewNavigationUrl(
      configured && useConfiguredFallback ? configured.url : server.requestedUrl,
    );
    if (!requestedUrl) continue;
    live.push({
      ...server,
      url: requestedUrl,
      requestedUrl,
      source: configured ? "configured" : "scanner",
    });
  }

  return live.toSorted((a, b) => {
    const sourceOrder: Record<PreviewableServer["source"], number> = {
      configured: 0,
      scanner: 1,
    };
    if (sourceOrder[a.source] !== sourceOrder[b.source]) {
      return sourceOrder[a.source] - sourceOrder[b.source];
    }
    return a.port - b.port;
  });
}

function canonicalKey(host: string, port: number): string {
  const normalizedHost = host.toLowerCase();
  return `${isLoopbackHost(normalizedHost) ? "loopback" : normalizedHost}:${port}`;
}

function parseLocalUrl(raw: string): { host: string; port: number; url: string } | null {
  try {
    if (raw.length > PREVIEW_URL_MAX_LENGTH || raw.trim() !== raw) return null;
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname) || parsed.href.length > PREVIEW_URL_MAX_LENGTH)
      return null;
    if (parsed.hostname === "0.0.0.0") parsed.hostname = "localhost";
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "http:"
        ? 80
        : 443;
    if (!Number.isFinite(port) || port <= 0) return null;
    return { host: parsed.hostname, port, url: parsed.href };
  } catch {
    return null;
  }
}
