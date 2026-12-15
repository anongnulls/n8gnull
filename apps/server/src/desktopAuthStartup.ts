import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentHttpApi } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { HttpRouter, type HttpServerRequest } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as AuthHttp from "./auth/http.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { layerApiBodyLimit, layerDesktopReadinessProofRoute } from "./desktopStartupHttp.ts";
import * as MetadataHttp from "./environment/metadataHttp.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import type { BackendHandler } from "./server.ts";

class DesktopAuthApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.metadata) {}

const routes = Layer.merge(
  HttpApiBuilder.layer(DesktopAuthApi).pipe(
    Layer.provide(MetadataHttp.layer),
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(layerApiBodyLimit),
  ),
  layerDesktopReadinessProofRoute,
);

// Build these once in the listener's layer graph. The backend reuses the same SQLite
// connection, identity, policy, sessions and single-use grant store by layer identity.
export const layerDesktopAuth = (ready: Deferred.Deferred<BackendHandler>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes);
      type PerRequest = Scope.Scope | HttpServerRequest.HttpServerRequest;
      const services =
        yield* Effect.context<Exclude<Effect.Services<typeof handler>, PerRequest>>();
      yield* Deferred.succeed(
        ready,
        handler.pipe(
          Effect.updateContext((request: Context.Context<PerRequest>) =>
            Context.merge(services, request),
          ),
        ),
      );
    }),
  ).pipe(
    Layer.provide(EnvironmentAuth.layer),
    Layer.provide(ManagedPolicy.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(SqlitePersistence.layerConfig),
    Layer.provide(NodeCrypto.layer),
  );
