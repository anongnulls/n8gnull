import { EnvironmentHttpApi, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpEffect, HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest } from "../auth/http.ts";
import { ServerConfig } from "../config.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import { discoveryDescriptor } from "./discovery.ts";
import { ServerEnvironmentIdentity } from "./ServerEnvironment.ts";

export const layerMetadata = <R>(
  descriptor: Effect.Effect<ExecutionEnvironmentDescriptor, never, R>,
) =>
  HttpApiBuilder.group(EnvironmentHttpApi, "metadata", (handlers) =>
    Effect.succeed(
      handlers.handle(
        "descriptor",
        Effect.fn("environment.metadata.descriptor")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
          );
          return yield* descriptor;
        }),
      ),
    ),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const identity = yield* ServerEnvironmentIdentity;
    const config = yield* ServerConfig;
    const metadata = discoveryDescriptor(
      yield* identity.getEnvironmentId,
      databaseMigrationHead(config.dbPath),
    );
    return layerMetadata(Effect.succeed(metadata));
  }),
);
