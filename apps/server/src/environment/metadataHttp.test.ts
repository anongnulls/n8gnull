import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";

import * as ServerConfig from "../config.ts";
import { BUILD_MIGRATION_HEAD } from "../persistence/databaseMigrationHead.ts";
import { ServerEnvironmentIdentity } from "./ServerEnvironment.ts";
import * as MetadataHttp from "./metadataHttp.ts";

class DiscoveryApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.metadata) {}

it.effect("only publishes pairing and protocol fields before authentication", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("dea6137d-85aa-4ac4-bb53-880c2ef0a535");
    const routes = HttpApiBuilder.layer(DiscoveryApi).pipe(
      Layer.provide(MetadataHttp.layer),
      Layer.provide(
        Layer.succeed(ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "discovery-test-" })),
      Layer.provideMerge(NodeHttpPlatform.layer),
      Layer.provideMerge(Etag.layerWeak),
      Layer.provideMerge(NodeServices.layer),
    );
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      ({ dispose }) => Effect.promise(() => dispose()),
    );
    const response = yield* Effect.promise(() =>
      server.handler(new Request("http://127.0.0.1/.well-known/t3/environment")),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(yield* Effect.promise(() => response.json())).toEqual({
      environmentId,
      label: "Computer dea6137d",
      platform: { os: "unknown", arch: "other" },
      databaseMigration: BUILD_MIGRATION_HEAD,
      serverVersion: expect.any(String),
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        accessTokenRenewal: true,
        sessionKeyPairing: true,
        peerLinks: false,
        peerLinkPairingCodes: false,
        shellThreadFamilies: true,
        shellOlderSettled: true,
        runScopedThreadWait: true,
        wsAckWindow: expect.any(Number),
        mcpModeLimitHeader: true,
        linkFence: false,
        linkThreadStream: false,
        linkClientPairing: false,
        linkPairingForLink: false,
      },
    });
  }).pipe(Effect.scoped),
);
