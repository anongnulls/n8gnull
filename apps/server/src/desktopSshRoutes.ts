// @effect-diagnostics nodeBuiltinImport:off
/**
 * Authenticated loopback-only desktop SSH & port-forward bridge routes for the native
 * macOS shell (`apps/desktop/macos/main.m`). Delegates SSH host discovery, target
 * resolution, tunnel lifecycle, loopback remote API proxying, and real SSH `-L` port
 * forwards (`127.0.0.1` + `GatewayPorts=no`) to `@t3tools/ssh`.
 */

import * as NodeChildProcess from "node:child_process";

import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthOrchestrationOperateScope,
  AuthTokenExchangeGrantType,
  DesktopSshEnvironmentEnsureOptionsSchema,
  DesktopSshEnvironmentTargetSchema,
  type DesktopPortForward,
  type DesktopSshEnvironmentTarget,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NetService from "@t3tools/shared/Net";
import * as SshAuth from "@t3tools/ssh/auth";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  resolveSshCommand,
  resolveSshTarget,
  targetConnectionKey,
} from "@t3tools/ssh/command";
import { discoverSshHosts } from "@t3tools/ssh/config";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import packageJson from "../package.json" with { type: "json" };
import { ServerConfig } from "./config.ts";
import { startSshOriginProxy, type SshOriginProxy } from "./desktopSshOriginProxy.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { authenticateRawRouteWithScope } from "./http.ts";
import { isAllowedLoopbackOrAppOrigin } from "./httpCors.ts";

interface ActivePortForward {
  readonly forward: DesktopPortForward;
  readonly targetKey: string;
  readonly child: NodeChildProcess.ChildProcess;
}

interface ActiveOriginProxy {
  readonly proxy: SshOriginProxy;
  readonly targetKey: string;
}

interface DesktopSshBridgeState {
  readonly targetByHttpBaseUrl: Map<string, DesktopSshEnvironmentTarget>;
  readonly targetByEnvironmentId: Map<string, DesktopSshEnvironmentTarget>;
  readonly forwards: Map<string, ActivePortForward>;
  // Keyed by the SSH tunnel's base URL; the renderer only ever sees the proxy's URL.
  readonly originProxies: Map<string, ActiveOriginProxy>;
}

class DesktopSshBridge extends Context.Service<DesktopSshBridge, DesktopSshBridgeState>()(
  "t3/desktopSshRoutes/DesktopSshBridge",
) {}

function killChildSafely(child: NodeChildProcess.ChildProcess): void {
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore cleanup errors
  }
}

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const nonInteractivePasswordPrompt = SshAuth.SshPasswordPrompt.of({
  isAvailable: false,
  request: Effect.fn("desktopSshRoutes.passwordPrompt.request")(() => Effect.succeed(null)),
});

function closeOriginProxies(
  state: DesktopSshBridgeState,
  matches: (entry: ActiveOriginProxy) => boolean,
): Effect.Effect<void> {
  const closing: Array<Promise<void>> = [];
  for (const [upstream, entry] of state.originProxies) {
    if (!matches(entry)) continue;
    state.originProxies.delete(upstream);
    state.targetByHttpBaseUrl.delete(upstream);
    state.targetByHttpBaseUrl.delete(normalizeBaseUrlKey(entry.proxy.httpBaseUrl));
    closing.push(entry.proxy.close());
  }
  return closing.length === 0
    ? Effect.void
    : Effect.promise(() => Promise.all(closing).then(() => undefined));
}

const makeBridgeState = Effect.acquireRelease(
  Effect.sync<DesktopSshBridgeState>(() => ({
    targetByHttpBaseUrl: new Map(),
    targetByEnvironmentId: new Map(),
    forwards: new Map(),
    originProxies: new Map(),
  })),
  (state) =>
    Effect.sync(() => {
      for (const entry of state.forwards.values()) {
        try {
          entry.child.kill("SIGTERM");
        } catch {
          // ignore shutdown cleanup errors
        }
      }
      state.forwards.clear();
    }).pipe(Effect.andThen(closeOriginProxies(state, () => true))),
);

const layerBridgeState = Layer.effect(DesktopSshBridge, makeBridgeState);

function forwardKey(environmentId: string, remotePort: number): string {
  return `${environmentId}:${remotePort}`;
}

function normalizeBaseUrlKey(url: string): string {
  return url.trim().replace(/\/+$/u, "");
}

export const desktopForwardArgs = Effect.fn("desktopSshRoutes.desktopForwardArgs")(function* (
  target: DesktopSshEnvironmentTarget,
  localPort: number,
  remotePort: number,
) {
  const hostSpec = yield* buildSshHostSpecEffect(target).pipe(
    Effect.mapError((cause) => extractErrorMessage(cause, "Invalid SSH host target.")),
  );
  return [
    ...baseSshArgs(target, { batchMode: "yes" }),
    "-N",
    "-T",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "GatewayPorts=no",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-L",
    `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    "--",
    hostSpec,
  ];
});

// Only the desktop bridge sends these requests. Map the currently advertised proxy URL
// back to its active tunnel instead of treating arbitrary loopback listeners as SSH peers.
export function activeTunnelUrl(
  proxies: Iterable<SshOriginProxy>,
  url: string,
): string | undefined {
  const key = normalizeBaseUrlKey(url);
  for (const proxy of proxies) {
    if (normalizeBaseUrlKey(proxy.httpBaseUrl) === key) return proxy.upstreamBaseUrl;
  }
  return undefined;
}

const resolveDesktopTunnel = Effect.fn("desktopSshRoutes.resolveDesktopTunnel")(function* (
  url: string,
) {
  const bridge = yield* DesktopSshBridge;
  const upstream = activeTunnelUrl(
    bridge.originProxies.values().map((entry) => entry.proxy),
    url,
  );
  if (!upstream)
    return yield* Effect.fail("This SSH connection is no longer active. Reconnect and try again.");
  return yield* SshTunnel.resolveLoopbackSshHttpBaseUrl(upstream).pipe(
    Effect.mapError((cause) => extractErrorMessage(cause, "Invalid loopback SSH URL.")),
  );
});

const readJsonBody = Effect.fn("desktopSshRoutes.readJsonBody")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const raw = yield* request.json.pipe(Effect.orElseSucceed(() => null));
  if (!raw || typeof raw !== "object") {
    return null;
  }
  return raw as Record<string, unknown>;
});

function jsonError(status: number, message: string) {
  return HttpServerResponse.jsonUnsafe({ message }, { status });
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
  }
  return fallback;
}

const decodeSshTarget = Schema.decodeUnknownEffect(DesktopSshEnvironmentTargetSchema);
const decodeEnsureOptions = Schema.decodeUnknownEffect(DesktopSshEnvironmentEnsureOptionsSchema);

const layerSshRoutes = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    "/api/desktop/ssh/discover",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const hosts = yield* discoverSshHosts({}).pipe(
        Effect.mapError((cause) => extractErrorMessage(cause, "Failed to discover SSH hosts.")),
      );
      return HttpServerResponse.jsonUnsafe(hosts);
    }).pipe(Effect.catch((msg) => Effect.succeed(jsonError(500, String(msg))))),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/ssh/resolve",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      const alias = typeof body?.alias === "string" ? body.alias.trim() : "";
      if (!alias) {
        return jsonError(400, "Missing SSH host alias.");
      }
      const target = yield* resolveSshTarget(alias).pipe(
        Effect.mapError((cause) => extractErrorMessage(cause, "Failed to resolve SSH host.")),
      );
      return HttpServerResponse.jsonUnsafe(target);
    }).pipe(Effect.catch((msg) => Effect.succeed(jsonError(400, String(msg))))),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/ssh/ensure",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      if (!body) return jsonError(400, "Invalid JSON payload.");
      const target = yield* decodeSshTarget(body.target).pipe(
        Effect.mapError(() => "Invalid SSH target."),
      );
      const options =
        body.options !== undefined && body.options !== null
          ? yield* decodeEnsureOptions(body.options).pipe(
              Effect.mapError(() => "Invalid SSH ensure options."),
            )
          : undefined;
      const manager = yield* SshTunnel.SshEnvironmentManager;
      const bridge = yield* DesktopSshBridge;
      const bootstrap = yield* manager.ensureEnvironment(target, options).pipe(
        Effect.provideService(SshAuth.SshPasswordPrompt, nonInteractivePasswordPrompt),
        Effect.tapCause((cause) =>
          Effect.logWarning("ssh.environment.ensure.failed", {
            alias: target.alias,
            hostname: target.hostname,
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.mapError((cause) => extractErrorMessage(cause, "Failed to start SSH environment.")),
        Effect.catchDefect((defect) =>
          Effect.fail(extractErrorMessage(defect, "Failed to start SSH environment.")),
        ),
      );
      const config = yield* ServerConfig;
      const targetKey = targetConnectionKey(target);
      const upstreamKey = normalizeBaseUrlKey(bootstrap.httpBaseUrl);
      // A tunnel rebuilt on another port leaves its old proxy pointing nowhere.
      yield* closeOriginProxies(
        bridge,
        (entry) =>
          entry.targetKey === targetKey &&
          normalizeBaseUrlKey(entry.proxy.upstreamBaseUrl) !== upstreamKey,
      );
      let active = bridge.originProxies.get(upstreamKey);
      if (active === undefined) {
        const allowedOrigins = [
          ...(config.devUrl ? [config.devUrl.origin] : []),
          ...config.devAllowedOrigins,
        ];
        const proxy = yield* Effect.tryPromise({
          try: () =>
            startSshOriginProxy({
              upstreamBaseUrl: bootstrap.httpBaseUrl,
              isAllowedOrigin: (origin) =>
                isAllowedLoopbackOrAppOrigin(origin, {
                  allowedPort: config.port,
                  allowedOrigins,
                }),
            }),
          catch: (cause) => extractErrorMessage(cause, "Failed to start SSH environment proxy."),
        });
        active = { proxy, targetKey };
        bridge.originProxies.set(upstreamKey, active);
      }
      bridge.targetByHttpBaseUrl.set(upstreamKey, target);
      bridge.targetByHttpBaseUrl.set(normalizeBaseUrlKey(active.proxy.httpBaseUrl), target);
      return HttpServerResponse.jsonUnsafe({
        ...bootstrap,
        httpBaseUrl: active.proxy.httpBaseUrl,
        wsBaseUrl: active.proxy.wsBaseUrl,
      });
    }).pipe(Effect.catch((msg) => Effect.succeed(jsonError(502, String(msg))))),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/ssh/release-claim",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      const claim = typeof body?.claim === "string" ? body.claim.trim() : "";
      if (!claim) return jsonError(400, "Missing SSH tunnel claim.");
      const retain = body?.retain === true;
      const manager = yield* SshTunnel.SshEnvironmentManager;
      yield* manager.finishTunnelClaim(claim, retain);
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/ssh/disconnect",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      if (!body) return jsonError(400, "Invalid JSON payload.");
      const target = yield* decodeSshTarget(body.target ?? body).pipe(
        Effect.mapError(() => "Invalid SSH target."),
      );
      const manager = yield* SshTunnel.SshEnvironmentManager;
      const bridge = yield* DesktopSshBridge;
      const key = targetConnectionKey(target);
      for (const [fwdKey, entry] of bridge.forwards.entries()) {
        if (entry.targetKey === key) {
          killChildSafely(entry.child);
          bridge.forwards.delete(fwdKey);
        }
      }
      yield* closeOriginProxies(bridge, (entry) => entry.targetKey === key);
      yield* manager.disconnectEnvironment(target).pipe(
        Effect.provideService(SshAuth.SshPasswordPrompt, nonInteractivePasswordPrompt),
        Effect.mapError((cause) =>
          extractErrorMessage(cause, "Failed to disconnect SSH environment."),
        ),
        Effect.catchDefect((defect) =>
          Effect.fail(extractErrorMessage(defect, "Failed to disconnect SSH environment.")),
        ),
      );
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }).pipe(Effect.catch((msg) => Effect.succeed(jsonError(500, String(msg))))),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/ssh/fetch-descriptor",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      const rawUrl = typeof body?.httpBaseUrl === "string" ? body.httpBaseUrl : "";
      const resolvedBase = yield* resolveDesktopTunnel(rawUrl);
      const httpClient = yield* HttpClient.HttpClient;
      const endpoint = `${normalizeBaseUrlKey(resolvedBase)}/.well-known/t3/environment`;
      const response = yield* httpClient
        .execute(HttpClientRequest.get(endpoint))
        .pipe(Effect.mapError((cause) => extractErrorMessage(cause, "Failed to reach SSH host.")));
      const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      if (response.status < 200 || response.status >= 300) {
        return jsonError(
          response.status,
          `[ssh_http:${response.status}] SSH remote API request failed during fetch-environment-descriptor.`,
        );
      }
      const parsed = (yield* decodeJsonUnknown(text).pipe(
        Effect.mapError(() => "Invalid JSON response from SSH host."),
      )) as Record<string, unknown>;
      const bridge = yield* DesktopSshBridge;
      const envId = typeof parsed.environmentId === "string" ? parsed.environmentId : null;
      const knownTarget = bridge.targetByHttpBaseUrl.get(normalizeBaseUrlKey(resolvedBase));
      if (envId && knownTarget) {
        bridge.targetByEnvironmentId.set(envId, knownTarget);
      }
      return HttpServerResponse.jsonUnsafe(parsed);
    }).pipe(Effect.catch((msg) => Effect.succeed(jsonError(502, String(msg))))),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/ssh/bootstrap-bearer",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      const rawUrl = typeof body?.httpBaseUrl === "string" ? body.httpBaseUrl : "";
      const credential = typeof body?.credential === "string" ? body.credential.trim() : "";
      if (!credential) return jsonError(400, "Missing SSH pairing credential.");
      const resolvedBase = yield* resolveDesktopTunnel(rawUrl);
      const httpClient = yield* HttpClient.HttpClient;
      const form = new URLSearchParams({
        grant_type: AuthTokenExchangeGrantType,
        subject_token: credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
      }).toString();
      const endpoint = `${normalizeBaseUrlKey(resolvedBase)}/oauth/token`;
      const req = HttpClientRequest.post(endpoint).pipe(
        HttpClientRequest.bodyText(form, "application/x-www-form-urlencoded"),
      );
      const response = yield* httpClient
        .execute(req)
        .pipe(Effect.mapError((cause) => extractErrorMessage(cause, "Failed to reach SSH host.")));
      const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      if (response.status < 200 || response.status >= 300) {
        return jsonError(
          response.status,
          `[ssh_http:${response.status}] SSH remote API request failed during bootstrap-bearer-session.`,
        );
      }
      const parsed = yield* decodeJsonUnknown(text).pipe(
        Effect.mapError(() => "Invalid JSON response from SSH host."),
      );
      return HttpServerResponse.jsonUnsafe(parsed);
    }).pipe(Effect.catch((msg) => Effect.succeed(jsonError(502, String(msg))))),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/ssh/fetch-session",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      const rawUrl = typeof body?.httpBaseUrl === "string" ? body.httpBaseUrl : "";
      const bearerToken = typeof body?.bearerToken === "string" ? body.bearerToken.trim() : "";
      if (!bearerToken) return jsonError(400, "Missing SSH bearer token.");
      const resolvedBase = yield* resolveDesktopTunnel(rawUrl);
      const httpClient = yield* HttpClient.HttpClient;
      const endpoint = `${normalizeBaseUrlKey(resolvedBase)}/api/auth/session`;
      const req = HttpClientRequest.get(endpoint).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${bearerToken}`),
      );
      const response = yield* httpClient
        .execute(req)
        .pipe(Effect.mapError((cause) => extractErrorMessage(cause, "Failed to reach SSH host.")));
      const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      if (response.status < 200 || response.status >= 300) {
        return jsonError(
          response.status,
          `[ssh_http:${response.status}] SSH remote API request failed during fetch-session-state.`,
        );
      }
      const parsed = yield* decodeJsonUnknown(text).pipe(
        Effect.mapError(() => "Invalid JSON response from SSH host."),
      );
      return HttpServerResponse.jsonUnsafe(parsed);
    }).pipe(Effect.catch((msg) => Effect.succeed(jsonError(502, String(msg))))),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/port-forwards/shares-loopback",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      const envId = typeof body?.environmentId === "string" ? body.environmentId.trim() : "";
      const serverEnv = yield* ServerEnvironment.ServerEnvironment;
      const localId = yield* serverEnv.getEnvironmentId;
      return HttpServerResponse.jsonUnsafe({
        sharesLoopback: envId.length === 0 || envId === localId,
      });
    }),
  ),

  HttpRouter.add(
    "GET",
    "/api/desktop/port-forwards",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const bridge = yield* DesktopSshBridge;
      return HttpServerResponse.jsonUnsafe(
        [...bridge.forwards.values()].map((entry) => entry.forward),
      );
    }),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/port-forwards/start",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      const environmentId = (
        typeof body?.environmentId === "string" ? body.environmentId.trim() : ""
      ) as EnvironmentId;
      const remotePort = Number(body?.remotePort);
      if (!environmentId || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
        return jsonError(400, "Invalid environmentId or remotePort.");
      }

      const serverEnv = yield* ServerEnvironment.ServerEnvironment;
      const localId = yield* serverEnv.getEnvironmentId;
      if (environmentId === localId) {
        const direct: DesktopPortForward = {
          environmentId,
          remotePort,
          localPort: remotePort,
        };
        return HttpServerResponse.jsonUnsafe(direct);
      }

      const bridge = yield* DesktopSshBridge;
      const key = forwardKey(environmentId, remotePort);
      const existing = bridge.forwards.get(key);
      if (existing && existing.child.exitCode === null && !existing.child.killed) {
        return HttpServerResponse.jsonUnsafe(existing.forward);
      }

      const target = bridge.targetByEnvironmentId.get(environmentId);
      if (!target) {
        return jsonError(
          400,
          `SSH environment "${environmentId}" is not connected; cannot establish port forward for port ${remotePort}.`,
        );
      }

      const net = yield* NetService.NetService;
      const localPort = yield* net
        .reserveLoopbackPort("127.0.0.1")
        .pipe(Effect.mapError((cause) => extractErrorMessage(cause, "No free loopback port.")));
      const sshBin = yield* resolveSshCommand;
      const args = yield* desktopForwardArgs(target, localPort, remotePort);
      const child = NodeChildProcess.spawn(sshBin, args, {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderrTail = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
      });

      const forward: DesktopPortForward = {
        environmentId,
        remotePort,
        localPort,
      };
      const entry: ActivePortForward = {
        forward,
        targetKey: targetConnectionKey(target),
        child,
      };
      bridge.forwards.set(key, entry);
      child.once("exit", () => {
        if (bridge.forwards.get(key) === entry) {
          bridge.forwards.delete(key);
        }
      });

      // Wait up to 8s for ssh -L to bind 127.0.0.1:<localPort>.
      const deadline = (yield* Clock.currentTimeMillis) + 8_000;
      let bound = false;
      while ((yield* Clock.currentTimeMillis) < deadline) {
        if (child.exitCode !== null) {
          bridge.forwards.delete(key);
          return jsonError(
            502,
            `SSH port forward failed (exit ${String(child.exitCode)}): ${stderrTail.trim() || "tunnel exited early"}`,
          );
        }
        const listening = yield* net.hasListenerOnHost(localPort, "127.0.0.1");
        if (listening) {
          bound = true;
          break;
        }
        yield* Effect.sleep("100 millis");
      }

      if (!bound) {
        killChildSafely(child);
        bridge.forwards.delete(key);
        return jsonError(
          504,
          `Timed out waiting for SSH port forward 127.0.0.1:${localPort} -> 127.0.0.1:${remotePort}.`,
        );
      }

      return HttpServerResponse.jsonUnsafe(forward);
    }).pipe(Effect.catch((msg) => Effect.succeed(jsonError(500, String(msg))))),
  ),

  HttpRouter.add(
    "POST",
    "/api/desktop/port-forwards/stop",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody();
      const environmentId =
        typeof body?.environmentId === "string" ? body.environmentId.trim() : "";
      const remotePort = Number(body?.remotePort);
      if (!environmentId || !Number.isInteger(remotePort)) {
        return jsonError(400, "Invalid environmentId or remotePort.");
      }
      const bridge = yield* DesktopSshBridge;
      const key = forwardKey(environmentId, remotePort);
      const existing = bridge.forwards.get(key);
      if (existing) {
        killChildSafely(existing.child);
        bridge.forwards.delete(key);
      }
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
);

// The remote side runs the same release as this server, pre-installed under
// ~/.n8gnull/runtime/versions/<version>/n8gnull or as `n8gnull` on PATH (no remote downloads).
export const resolveRemoteCliRunner = (): SshTunnel.RemoteT3RunnerOptions => ({
  archiveVersion: packageJson.version,
});

// Remote servers record this ID as their owner, so it has to outlive restarts,
// updates and edits to a saved connection. Without a stored one there is none.
export const readOrCreateLauncherId = Effect.fn("desktopSshRoutes.readOrCreateLauncherId")(
  function* (filePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    // Any other read failure may hide a stored ID, which a new one would overwrite.
    const stored = yield* fileSystem.readFileString(filePath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    if (/^[0-9a-f]{32}$/u.test(stored.trim())) return stored.trim();
    const launcherId = (yield* random.uuidV4()).replace(/-/g, "");
    yield* fileSystem.writeFileString(filePath, `${launcherId}\n`);
    return launcherId;
  },
  Effect.orElseSucceed(() => null),
);

const layerSshEnvironmentManager = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const path = yield* Path.Path;
    const context = yield* Effect.context<FileSystem.FileSystem | SecureRandom.SecureRandom>();
    const resolveLauncherId = yield* Effect.cached(
      readOrCreateLauncherId(path.join(config.stateDir, "ssh-launcher-id")).pipe(
        Effect.provide(context),
      ),
    );
    return SshTunnel.SshEnvironmentManager.layer({
      resolveCliRunner: Effect.sync(resolveRemoteCliRunner),
      resolveLauncherId,
    });
  }),
);

export const layerServices = Layer.mergeAll(layerSshEnvironmentManager, layerBridgeState).pipe(
  Layer.provide(Layer.mergeAll(NetService.layer, NodeCrypto.layer)),
);

export const layer = layerSshRoutes;
