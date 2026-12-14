/**
 * n8gnull zero-egress offline stub for `@t3tools/tailscale`.
 * Listed in `fork-stubs-manifest.json` (`protectedStubs`).
 *
 * Preserves all exported types, error classes, constants, and pure offline parsers/helpers
 * while never spawning `tailscale` subprocesses or issuing network requests.
 */

import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import type * as NetService from "@t3tools/shared/Net";
import { normalizeHostname } from "@t3tools/shared/hostClassification";

export const DEFAULT_TAILSCALE_SERVE_PORT = 443;

const TailscaleCommandContext = {
  executable: Schema.Literals(["tailscale", "tailscale.exe"]),
  subcommand: Schema.Literals(["status", "serve", "debug"]),
  argumentCount: Schema.Number,
};

export const TailscaleStderrDiagnostic = Schema.Literals([
  "no-existing-handler",
  "not-logged-in",
  "not-running",
  "permission-denied",
  "unsupported-target",
  "unknown",
]);
export type TailscaleStderrDiagnostic = typeof TailscaleStderrDiagnostic.Type;

export class TailscaleCommandSpawnError extends Schema.TaggedError<TailscaleCommandSpawnError>()(
  "TailscaleCommandSpawnError",
  {
    ...TailscaleCommandContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to spawn tailscale ${this.subcommand}.`;
  }
}

class TailscaleCommandOutputError extends Schema.TaggedError<TailscaleCommandOutputError>()(
  "TailscaleCommandOutputError",
  {
    ...TailscaleCommandContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read output from tailscale ${this.subcommand}.`;
  }
}

export class TailscaleCommandExitError extends Schema.TaggedError<TailscaleCommandExitError>()(
  "TailscaleCommandExitError",
  {
    ...TailscaleCommandContext,
    exitCode: Schema.Number,
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.Number,
    stderrDiagnostic: Schema.optional(TailscaleStderrDiagnostic),
  },
) {
  override get message(): string {
    return `tailscale ${this.subcommand} exited with code ${this.exitCode}.`;
  }
}

export class TailscaleCommandTimeoutError extends Schema.TaggedError<TailscaleCommandTimeoutError>()(
  "TailscaleCommandTimeoutError",
  {
    ...TailscaleCommandContext,
    timeoutMs: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `tailscale ${this.subcommand} timed out after ${this.timeoutMs}ms.`;
  }
}

export type TailscaleCommandError =
  | TailscaleCommandSpawnError
  | TailscaleCommandOutputError
  | TailscaleCommandExitError
  | TailscaleCommandTimeoutError;

export class TailscaleStatusParseError extends Schema.TaggedError<TailscaleStatusParseError>()(
  "TailscaleStatusParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to decode tailscale status JSON.";
  }
}

const TailscaleStatusSelf = Schema.Struct({
  DNSName: Schema.optional(Schema.Unknown),
  TailscaleIPs: Schema.optional(Schema.Unknown),
  CapMap: Schema.optional(Schema.Unknown),
});

const TailscaleStatusJson = Schema.Struct({
  BackendState: Schema.optional(Schema.Unknown),
  Self: Schema.optional(TailscaleStatusSelf),
});

export type TailscaleStatusJson = typeof TailscaleStatusJson.Type;

export interface TailscaleStatus {
  readonly running: boolean | null;
  readonly magicDnsName: string | null;
  readonly tailnetIpv4Addresses: readonly string[];
  readonly httpsServeEnabled: boolean | null;
}

export interface TailscaleExitNode {
  readonly name: string | null;
  readonly online: boolean;
}

export class TailscaleServeHttpsDisabledError extends Schema.TaggedError<TailscaleServeHttpsDisabledError>()(
  "TailscaleServeHttpsDisabledError",
  {},
) {
  override get message(): string {
    return "Tailscale Serve is disabled in n8gnull zero-egress builds.";
  }
}

export interface TailscaleServeRoute {
  readonly servePort: number;
  readonly mount?: string;
  readonly host?: string;
  readonly ambiguous?: string;
  readonly owner?: string;
}

export type TailscaleServeRootHolder =
  | { readonly ours: true }
  | { readonly ours: false; readonly loopback?: { readonly host: string; readonly port: number } };

const decodeTailscaleStatusJson = Schema.decodeEffect(Schema.fromJsonString(TailscaleStatusJson));

function normalizeMagicDnsName(status: TailscaleStatusJson): string | null {
  const dnsName = status.Self?.DNSName;
  if (typeof dnsName !== "string") {
    return null;
  }
  const normalized = dnsName.trim().replace(/\.$/u, "");
  return normalized.length > 0 ? normalized : null;
}

export function isTailscaleIpv4Address(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) {
    return false;
  }
  const [first, second, third, fourth] = parts.map((part) => Number.parseInt(part, 10));
  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    fourth === undefined ||
    [first, second, third, fourth].some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  return first === 100 && second >= 64 && second <= 127;
}

export const parseTailscaleStatus = (
  rawStatusJson: string,
): Effect.Effect<TailscaleStatus, TailscaleStatusParseError> =>
  decodeTailscaleStatusJson(rawStatusJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map((parsed) => {
      const rawIps = parsed.Self?.TailscaleIPs;
      const tailnetIpv4Addresses: Array<string> = [];
      if (Array.isArray(rawIps)) {
        for (const address of rawIps) {
          if (typeof address === "string" && isTailscaleIpv4Address(address)) {
            tailnetIpv4Addresses.push(address);
          }
        }
      }
      const capMap = parsed.Self?.CapMap;
      return {
        running: parsed.BackendState === undefined ? null : parsed.BackendState === "Running",
        magicDnsName: normalizeMagicDnsName(parsed),
        tailnetIpv4Addresses,
        httpsServeEnabled:
          typeof capMap === "object" && capMap !== null && !Array.isArray(capMap)
            ? Object.hasOwn(capMap, "https")
            : null,
      };
    }),
  );

export function buildTailscaleHttpsBaseUrl(input: {
  readonly magicDnsName: string;
  readonly servePort?: number;
}): string {
  const servePort = input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
  const host = normalizeHostname(input.magicDnsName).replace(/\.$/u, "");
  return servePort === DEFAULT_TAILSCALE_SERVE_PORT
    ? `https://${host}`
    : `https://${host}:${servePort}`;
}

export const tailscaleServeOffArgs = (
  route: TailscaleServeRoute,
): ReadonlyArray<string> | undefined =>
  route.owner === "foreground"
    ? undefined
    : [
        "serve",
        ...(route.owner === undefined ? [] : [`--service=${route.owner}`]),
        ...(route.mount === undefined
          ? [`--tcp=${route.servePort}`]
          : [`--https=${route.servePort}`, `--set-path=${route.mount}`]),
        "off",
      ];

const decodeTailscaleServeStatusJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
);

export const parseTailscaleServeRoutesTo = (
  rawServeStatusJson: string,
  _target: { readonly host: string; readonly port: number },
): ReadonlyArray<TailscaleServeRoute> | undefined =>
  Option.isNone(decodeTailscaleServeStatusJson(rawServeStatusJson)) ? undefined : [];

export const parseTailscaleServeRootHolders = (
  rawServeStatusJson: string,
  _servePort: number,
  _target: { readonly host: string; readonly port: number },
): ReadonlyArray<TailscaleServeRootHolder> | undefined =>
  Option.isNone(decodeTailscaleServeStatusJson(rawServeStatusJson)) ? undefined : [];

const disabledTailscaleError = (subcommand: "status" | "serve" | "debug"): TailscaleCommandError =>
  new TailscaleCommandExitError({
    executable: "tailscale",
    subcommand,
    argumentCount: 0,
    exitCode: 1,
    stderrLength: 0,
    stderrDiagnostic: "not-running",
  });

/** Zero-spawn offline stub: Tailscale CLI is disabled in n8gnull. */
export const readTailscaleStatus: Effect.Effect<
  TailscaleStatus,
  TailscaleCommandError | TailscaleStatusParseError,
  ChildProcessSpawner.ChildProcessSpawner
> = Effect.fail(disabledTailscaleError("status"));

/** Zero-spawn offline stub: Tailscale CLI is disabled in n8gnull. */
export const readTailscaleExitNode: Effect.Effect<
  TailscaleExitNode | null,
  TailscaleCommandError | TailscaleStatusParseError,
  ChildProcessSpawner.ChildProcessSpawner
> = Effect.succeed(null);

/** Zero-spawn offline stub: Tailscale CLI is disabled in n8gnull. */
export const readTailscaleSshEnabled: Effect.Effect<
  boolean,
  TailscaleCommandError,
  ChildProcessSpawner.ChildProcessSpawner
> = Effect.succeed(false);

/** Zero-spawn offline stub: Tailscale Serve is disabled in n8gnull. */
export const ensureTailscaleServe = (_input: {
  readonly localPort: number;
  readonly servePort?: number;
  readonly localHost?: string;
}): Effect.Effect<
  void,
  TailscaleCommandError | TailscaleServeHttpsDisabledError,
  ChildProcessSpawner.ChildProcessSpawner
> => Effect.fail(disabledTailscaleError("serve"));

/** Zero-spawn offline stub: Tailscale Serve is disabled in n8gnull. */
export const disableTailscaleServe = (
  _input: {
    readonly servePort?: number;
    readonly mount?: string;
  } = {},
): Effect.Effect<void, TailscaleCommandError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.void;

/** Zero-spawn offline stub: Tailscale Serve is disabled in n8gnull. */
export const disableTailscaleServeTcp = (
  _servePort: number,
): Effect.Effect<void, TailscaleCommandError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.void;

/** Zero-spawn offline stub: Tailscale Serve is disabled in n8gnull. */
export const readTailscaleServeRoutesTo = (_target: {
  readonly host: string;
  readonly port: number;
}): Effect.Effect<
  ReadonlyArray<TailscaleServeRoute>,
  TailscaleCommandError,
  ChildProcessSpawner.ChildProcessSpawner
> => Effect.succeed([]);

/** Zero-spawn offline stub: Tailscale Serve is disabled in n8gnull. */
export const readTailscaleServeRootHolder = (
  _servePort: number,
  _target: { readonly host: string; readonly port: number },
): Effect.Effect<
  "none" | "ours" | "dead" | "other",
  TailscaleCommandError | TailscaleStatusParseError,
  ChildProcessSpawner.ChildProcessSpawner | NetService.NetService
> => Effect.succeed("none");

/** Zero-spawn offline stub: Tailscale Serve is disabled in n8gnull. */
export const manageTailscaleServe = (_input: {
  readonly localPort: number;
  readonly servePort?: number;
  readonly localHost?: string;
  readonly bindHost?: string;
}): Effect.Effect<
  void,
  never,
  ChildProcessSpawner.ChildProcessSpawner | NetService.NetService | Scope.Scope
> => Effect.void;

/** Zero-egress offline stub: never probes remote Tailscale HTTPS endpoints. */
export const probeTailscaleHttpsEndpoint = (_input: {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly timeout?: Duration.Input;
}): Effect.Effect<boolean, never, HttpClient.HttpClient> => Effect.succeed(false);
