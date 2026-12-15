// @effect-diagnostics nodeBuiltinImport:off -- Own the listener and the desktop readiness channel.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { HttpRouter, HttpServerRequest, HttpServer } from "effect/http";

import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";
import { resolveServerAuthPolicy } from "./auth/serverAuthPolicy.ts";
import { layerBrowserApiCors } from "./browserApiCors.ts";
import * as ServerConfig from "./config.ts";
import { isDesktopStartupRequest } from "./desktopStartupHttp.ts";
import { desktopAttachSecretPath } from "./desktopAttachSecret.ts";
import {
  exemptLongUploadsFromRequestTimeout,
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import * as ManagedLimits from "./policy/managedLimits.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as SpawnWorker from "./process/SpawnWorker.ts";
import * as ProcessRunner from "./processRunner.ts";
import { withRootRequestSpans, withUntracedRequests } from "./requestTracing.ts";
import type { BackendHandler } from "./server.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import { closeNonPrivateNetworkConnections } from "./startupAccess.ts";
import { layerHttpCompression, layerStartupRoutes } from "./staticHttp.ts";

// WebSocket finalizers close existing connections. Pending requests must be interruptible on quit.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const layerSpawner = SpawnWorker.layerServer.pipe(Layer.provide(NodeServices.layer));
const layerFileSystem = AsarSafeFileSystem.layer.pipe(Layer.provide(NodeServices.layer));

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const migrationProgress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    // Before binding: a host the policy does not allow must never listen, not even briefly.
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const bindHost = yield* ManagedLimits.checkServerReachability(policy, {
      authPolicy: resolveServerAuthPolicy(config),
      host: config.host,
      tailscaleServeEnabled: config.tailscaleServeEnabled,
      privateNetworkOnly: config.privateNetworkOnly,
    });
    yield* ManagedLimits.closeTailscaleServeTo(policy, { host: bindHost, port: config.port });
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    return NodeHttpServer.layer(
      () => {
        const server = rejectRequestsUntilServing(
          exemptLongUploadsFromRequestTimeout(
            keepIdleConnections(guardHttpResponseWriteErrors(NodeHttp.createServer())),
          ),
          () => Ref.getUnsafe(migrationProgress.current),
        );
        if (config.privateNetworkOnly) {
          runSync(closeNonPrivateNetworkConnections(server));
        }
        return server;
      },
      {
        host: bindHost,
        port: config.port,
        gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
        // Context takeover stays enabled (ws default) so the compression
        // window is shared across frames — that also makes small frames cheap
        // to compress, so no size threshold is set (ws only honors
        // `threshold` when context takeover is disabled).
        websocket: { perMessageDeflate: true },
      },
    ).pipe(Layer.merge(layerSpawner), Layer.merge(layerFileSystem));
  }),
).pipe(
  Layer.provide(ManagedPolicy.layer),
  // NodeHttpServer.layer also outputs NodeServices, whose spawner would shadow the wrapped one.
  (layer) => ProcessLauncher.layerServer.pipe(Layer.provideMerge(layer)),
);

function signalListening(config: ServerConfig.ServerConfig["Service"], port: number) {
  const control = config.desktopTelemetryControlFd;
  if (control !== undefined) {
    NodeFS.writeSync(control, '{"version":1,"type":"serverReady"}\n');
  }
  if (config.readyFd !== undefined) {
    try {
      NodeFS.writeSync(config.readyFd, JSON.stringify({ ready: true, port }) + "\n");
    } finally {
      NodeFS.closeSync(config.readyFd);
    }
  }
}

// One listener, one ownership lock, one request policy. The desktop can paint
// the workspace before loading providers or waiting for database recovery.
export const runServer = Layer.launch(
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      // Before anything opens the database: one server per n8gnull home.
      const ownership = yield* ServerOwnership.acquireServerOwnership(
        config.serverRuntimeStatePath,
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachSecretPath = desktopAttachSecretPath(path, config.stateDir);
      // Clear any stale desktop-attach-secret (or symlink) immediately upon acquiring ownership.
      yield* fs.remove(attachSecretPath).pipe(Effect.ignore);
      if (config.desktopAttachSecret) {
        yield* Effect.addFinalizer(() => fs.remove(attachSecretPath).pipe(Effect.ignore));
      }
      const backend = yield* Deferred.make<BackendHandler>();
      const desktop = config.mode === "desktop" && config.desktopBootstrapToken !== undefined;
      const auth = yield* Deferred.make<BackendHandler>();
      let exchange: Deferred.Deferred<void> | undefined;
      const route = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const early = desktop && isDesktopStartupRequest(request, yield* Deferred.isDone(backend));
        if (!early) return yield* yield* Deferred.await(backend);
        if (request.method !== "POST" || exchange) return yield* yield* Deferred.await(auth);
        const finished = yield* Deferred.make<void>();
        exchange = finished;
        return yield* Deferred.await(auth).pipe(
          Effect.flatten,
          Effect.ensuring(Deferred.succeed(finished, undefined)),
        );
      });
      const listener = HttpRouter.serve(
        layerStartupRoutes(route).pipe(
          Layer.provide(layerBrowserApiCors),
          Layer.provide(layerHttpCompression),
        ),
        { disableLogger: !config.logWebSocketEvents },
      ).pipe(withUntracedRequests, withRootRequestSpans, Layer.provideMerge(layerHttpServer));
      return Layer.unwrap(
        Effect.gen(function* () {
          const { address } = yield* HttpServer.HttpServer;
          signalListening(config, "port" in address ? address.port : config.port);
          const runtime = Layer.unwrap(
            Effect.gen(function* () {
              // The import occupies the event loop. Let an in-flight desktop token
              // exchange finish first, with a bound even if its client stalls.
              if (exchange) {
                yield* Deferred.await(exchange).pipe(Effect.timeoutOption("30 millis"));
                // Allow the token response to flush before evaluating the backend graph.
                yield* Effect.promise(() => NodeTimersPromises.setImmediate());
              }
              const { layerBackend } = yield* Effect.promise(() => import("./server.ts"));
              return layerBackend(ownership, backend);
            }),
          );
          if (!desktop) return runtime;
          const { layerDesktopAuth } = yield* Effect.promise(
            () => import("./desktopAuthStartup.ts"),
          );
          return runtime.pipe(Layer.provide(layerDesktopAuth(auth)));
        }),
      ).pipe(Layer.provide(listener), Layer.provide(DatabaseMigrationProgress.layer));
    }),
  ).pipe(Layer.provide(ProcessRunner.layer)),
);
