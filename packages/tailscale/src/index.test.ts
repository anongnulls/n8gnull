import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as NetService from "@t3tools/shared/Net";

import {
  DEFAULT_TAILSCALE_SERVE_PORT,
  buildTailscaleHttpsBaseUrl,
  disableTailscaleServe,
  disableTailscaleServeTcp,
  ensureTailscaleServe,
  isTailscaleIpv4Address,
  manageTailscaleServe,
  probeTailscaleHttpsEndpoint,
  readTailscaleExitNode,
  readTailscaleServeRootHolder,
  readTailscaleServeRoutesTo,
  readTailscaleSshEnabled,
  readTailscaleStatus,
} from "./index.ts";

describe("@t3tools/tailscale zero-spawn offline stub", () => {
  it.effect("never spawns tailscale subprocesses or performs HTTP probes", () =>
    Effect.gen(function* () {
      let spawnCount = 0;
      let httpCount = 0;

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          spawnCount += 1;
          return Effect.die(new Error("tailscale stub must never spawn subprocesses"));
        }),
      );
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          httpCount += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(null, { status: 500 })),
          );
        }),
      );
      const netLayer = Layer.succeed(NetService.NetService, {
        canListenOnHost: () => Effect.succeed(false),
        canConnect: () => Effect.succeed(false),
        findAvailablePort: () => Effect.succeed(0),
        isPortAvailableOnLoopback: () => Effect.succeed(false),
        reserveLoopbackPort: () => Effect.succeed(0),
      } as unknown as NetService.NetService["Service"]);

      const envLayer = Layer.mergeAll(spawnerLayer, httpLayer, netLayer);

      const statusExit = yield* Effect.exit(readTailscaleStatus).pipe(Effect.provide(envLayer));
      assert.isTrue(Exit.isFailure(statusExit));

      const ensureExit = yield* Effect.exit(
        ensureTailscaleServe({ localPort: 3773, servePort: DEFAULT_TAILSCALE_SERVE_PORT }),
      ).pipe(Effect.provide(envLayer));
      assert.isTrue(Exit.isFailure(ensureExit));

      assert.strictEqual(yield* readTailscaleExitNode.pipe(Effect.provide(envLayer)), null);
      assert.strictEqual(yield* readTailscaleSshEnabled.pipe(Effect.provide(envLayer)), false);
      assert.deepStrictEqual(
        yield* readTailscaleServeRoutesTo({ host: "127.0.0.1", port: 3773 }).pipe(
          Effect.provide(envLayer),
        ),
        [],
      );
      assert.strictEqual(
        yield* readTailscaleServeRootHolder(443, { host: "127.0.0.1", port: 3773 }).pipe(
          Effect.provide(envLayer),
        ),
        "none",
      );
      yield* disableTailscaleServe().pipe(Effect.provide(envLayer));
      yield* disableTailscaleServeTcp(443).pipe(Effect.provide(envLayer));
      yield* manageTailscaleServe({ localPort: 3773 }).pipe(
        Effect.scoped,
        Effect.provide(envLayer),
      );
      assert.strictEqual(
        yield* probeTailscaleHttpsEndpoint({
          baseUrl: "https://box.example.invalid",
          environmentId: "env-1",
        }).pipe(Effect.provide(envLayer)),
        false,
      );

      assert.strictEqual(spawnCount, 0);
      assert.strictEqual(httpCount, 0);
      assert.isTrue(isTailscaleIpv4Address("100.64.0.1"));
      assert.isFalse(isTailscaleIpv4Address("127.0.0.1"));
      assert.strictEqual(
        buildTailscaleHttpsBaseUrl({ magicDnsName: "box.example.invalid." }),
        "https://box.example.invalid",
      );
    }),
  );
});
