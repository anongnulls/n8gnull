import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = ["etag"] as const;

export const DESKTOP_RENDERER_ORIGINS = ["n8gnull://app", "n8gnull-dev://app"] as const;

const LOOPBACK_ORIGIN_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function effectiveUrlPort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

function extractHostHeaderPort(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[@/?#\s]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(`http://${trimmed}`);
    return parsed.port || "80";
  } catch {
    return undefined;
  }
}

export interface LoopbackOriginPolicy {
  readonly hostHeader?: string | undefined;
  readonly allowedPort?: number | undefined;
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
}

/**
 * Validates that an HTTP/WS `Origin` header (when present) is either one of n8gnull's
 * desktop custom protocol origins, an explicitly configured dev origin, or a same-port
 * loopback HTTP(S) origin. Cross-port loopback origins are rejected to prevent local-port
 * CSRF and WebSocket hijacking.
 */
export function isAllowedLoopbackOrAppOrigin(
  origin: string | undefined,
  policy?: LoopbackOriginPolicy,
): boolean {
  if (origin === undefined || origin === "") return true;
  if ((DESKTOP_RENDERER_ORIGINS as readonly string[]).includes(origin)) return true;
  if (policy?.allowedOrigins?.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (!LOOPBACK_ORIGIN_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    const expectedPort =
      policy?.allowedPort !== undefined
        ? String(policy.allowedPort)
        : extractHostHeaderPort(policy?.hostHeader);
    if (expectedPort !== undefined && effectiveUrlPort(parsed) !== expectedPort) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
