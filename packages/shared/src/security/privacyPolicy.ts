declare const __N8GNULL_DISABLE_BROWSER_IMPORT__: boolean | undefined;

function isCompileTimeBrowserImportDisabled(): boolean {
  return (
    typeof __N8GNULL_DISABLE_BROWSER_IMPORT__ === "boolean" && __N8GNULL_DISABLE_BROWSER_IMPORT__
  );
}

// @effect-diagnostics nodeBuiltinImport:off globalDate:off
/** Persisted 0600 runtime privacy policy shared across server, desktop, and Settings UI. */

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { registerChildTelemetryOptOutPolicyReader } from "../brand.ts";
import { atomicWrite0600, resolveLocalStateHome } from "./localVault.ts";

export type PersistedCookieGrantTier = "single-thread" | "thread-tree" | "standing-domain";

export interface PersistedCookieGrant {
  readonly id: string;
  readonly tier: PersistedCookieGrantTier;
  readonly domains: ReadonlyArray<string>;
  readonly threadId?: string;
  readonly threadTreeId?: string;
  readonly createdAt: string;
}

export interface PrivacyPolicySettings {
  readonly browserImportOptIn: boolean;
  readonly childTelemetryOptOut: boolean;
  readonly mcpCrossProjectOptIn: boolean;
  readonly layoutCommandsOptIn: boolean;
}

export interface PersistedPrivacyState {
  readonly version: 1;
  readonly policy: PrivacyPolicySettings;
  readonly cookieGrants: ReadonlyArray<PersistedCookieGrant>;
}

let defaultPrivacyBaseDir: string | undefined;

export function setDefaultPrivacyBaseDir(baseDir: string | undefined): void {
  defaultPrivacyBaseDir = baseDir;
}

export function resolvePrivacyBaseDir(): string {
  return defaultPrivacyBaseDir ?? resolveLocalStateHome();
}

function resolvePrivacyPolicyPath(baseDir?: string): string {
  const root = baseDir ?? resolvePrivacyBaseDir();
  return NodePath.join(root, "privacy-policy.json");
}

export function readPrivacyState(baseDir?: string): PersistedPrivacyState {
  const filePath = resolvePrivacyPolicyPath(baseDir);
  let persisted: Partial<PersistedPrivacyState> | null = null;
  try {
    if (NodeFS.existsSync(filePath)) {
      const stat = NodeFS.lstatSync(filePath);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        persisted = JSON.parse(
          NodeFS.readFileSync(filePath, "utf8"),
        ) as Partial<PersistedPrivacyState>;
      }
    }
  } catch {
    persisted = null;
  }
  const p: Partial<PrivacyPolicySettings> = persisted?.policy ?? {};
  const compileDisabled =
    isCompileTimeBrowserImportDisabled() || process.env.N8GNULL_DISABLE_BROWSER_IMPORT === "1";
  const policy: PrivacyPolicySettings = {
    browserImportOptIn: compileDisabled ? false : p.browserImportOptIn === true,
    childTelemetryOptOut:
      process.env.N8GNULL_CHILD_TELEMETRY_OPTOUT === "0" ? false : p.childTelemetryOptOut !== false,
    mcpCrossProjectOptIn:
      process.env.N8GNULL_MCP_ALLOW_CROSS_PROJECT === "1" || p.mcpCrossProjectOptIn === true,
    layoutCommandsOptIn:
      process.env.N8GNULL_ALLOW_LAYOUT_COMMANDS === "1" || p.layoutCommandsOptIn === true,
  };
  const cookieGrants = Array.isArray(persisted?.cookieGrants)
    ? persisted.cookieGrants.filter(
        (g): g is PersistedCookieGrant =>
          typeof g === "object" &&
          g !== null &&
          typeof g.id === "string" &&
          Array.isArray(g.domains),
      )
    : [];
  return {
    version: 1,
    policy,
    cookieGrants,
  };
}

export interface PrivacyPolicyEnvLocks {
  readonly browserImportOptIn?: string;
  readonly childTelemetryOptOut?: string;
  readonly mcpCrossProjectOptIn?: string;
  readonly layoutCommandsOptIn?: string;
}

export function getPrivacyPolicyEnvLocks(
  env: NodeJS.ProcessEnv = process.env,
): PrivacyPolicyEnvLocks {
  return {
    ...(isCompileTimeBrowserImportDisabled() || env.N8GNULL_DISABLE_BROWSER_IMPORT === "1"
      ? { browserImportOptIn: "Locked OFF by N8GNULL_DISABLE_BROWSER_IMPORT=1." }
      : {}),
    ...(env.N8GNULL_CHILD_TELEMETRY_OPTOUT === "0"
      ? { childTelemetryOptOut: "Forced OFF by N8GNULL_CHILD_TELEMETRY_OPTOUT=0." }
      : {}),
    ...(env.N8GNULL_MCP_ALLOW_CROSS_PROJECT === "1"
      ? { mcpCrossProjectOptIn: "Forced ON by N8GNULL_MCP_ALLOW_CROSS_PROJECT=1." }
      : {}),
    ...(env.N8GNULL_ALLOW_LAYOUT_COMMANDS === "1"
      ? { layoutCommandsOptIn: "Forced ON by N8GNULL_ALLOW_LAYOUT_COMMANDS=1." }
      : {}),
  };
}

export function writePrivacyState(
  next: {
    readonly policy?: Partial<PrivacyPolicySettings>;
    readonly cookieGrants?: ReadonlyArray<PersistedCookieGrant>;
  },
  baseDir?: string,
): PersistedPrivacyState {
  const current = readPrivacyState(baseDir);
  const compileDisabled =
    isCompileTimeBrowserImportDisabled() || process.env.N8GNULL_DISABLE_BROWSER_IMPORT === "1";
  const merged: PersistedPrivacyState = {
    version: 1,
    policy: {
      browserImportOptIn: compileDisabled
        ? false
        : (next.policy?.browserImportOptIn ?? current.policy.browserImportOptIn),
      childTelemetryOptOut:
        next.policy?.childTelemetryOptOut ?? current.policy.childTelemetryOptOut,
      mcpCrossProjectOptIn:
        next.policy?.mcpCrossProjectOptIn ?? current.policy.mcpCrossProjectOptIn,
      layoutCommandsOptIn: next.policy?.layoutCommandsOptIn ?? current.policy.layoutCommandsOptIn,
    },
    cookieGrants: next.cookieGrants ?? current.cookieGrants,
  };
  const filePath = resolvePrivacyPolicyPath(baseDir);
  atomicWrite0600(filePath, Buffer.from(`${JSON.stringify(merged, null, 2)}\n`, "utf8"));
  return readPrivacyState(baseDir);
}

export function getEffectivePrivacyPolicy(baseDir?: string): PrivacyPolicySettings {
  return readPrivacyState(baseDir).policy;
}

registerChildTelemetryOptOutPolicyReader(
  (baseDir) => getEffectivePrivacyPolicy(baseDir).childTelemetryOptOut,
);

export interface PublicSuffixParseResult {
  readonly domain: string | null;
  readonly publicSuffix: string | null;
  readonly isIp: boolean | null;
}

const VALID_SCOPED_DOMAIN_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;

/**
 * Shared PSL-backed exact-domain normalizer for BrowserImport & 3-tier Cookie Grants.
 * Rejects wildcards, IPs, single-label TLDs, and multi-label Public Suffixes (co.uk, com.au,
 * github.io, vercel.app, gov.uk, etc.), normalizes IDNs to ASCII punycode, strips at most one
 * leading or trailing dot, and enforces the 253-character DNS hostname limit.
 */
export function normalizeScopedCookieDomainWithPsl(
  rawDomain: string,
  parsePublicSuffix: (
    host: string,
    options?: { readonly allowPrivateDomains?: boolean },
  ) => PublicSuffixParseResult,
): string | null {
  let candidate = rawDomain.trim();
  if (!candidate || /\s/.test(candidate)) return null;
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsedUrl = new URL(candidate);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return null;
      candidate = parsedUrl.hostname;
    } catch {
      return null;
    }
  } else {
    if (
      candidate.includes("*") ||
      candidate.includes("/") ||
      candidate.includes(":") ||
      candidate.includes("@") ||
      candidate.includes("?") ||
      candidate.includes("#")
    ) {
      return null;
    }
    if (candidate.startsWith("..") || candidate.endsWith("..")) {
      return null;
    }
    if (candidate.startsWith(".")) {
      candidate = candidate.slice(1);
    }
    if (candidate.endsWith(".")) {
      candidate = candidate.slice(0, -1);
    }
    if (!candidate) return null;
    try {
      candidate = new URL(`http://${candidate}`).hostname;
    } catch {
      return null;
    }
  }

  const cleaned = candidate.toLowerCase().replace(/\.$/, "");
  if (
    !cleaned ||
    cleaned.length > 253 ||
    cleaned.includes("*") ||
    cleaned.includes("/") ||
    cleaned.includes(":")
  ) {
    return null;
  }
  if (!VALID_SCOPED_DOMAIN_RE.test(cleaned)) {
    return null;
  }
  const psl = parsePublicSuffix(cleaned, { allowPrivateDomains: true });
  if (psl.isIp === true || !psl.domain) {
    return null;
  }
  if (psl.publicSuffix && cleaned === psl.publicSuffix.toLowerCase()) {
    return null;
  }
  return cleaned;
}
