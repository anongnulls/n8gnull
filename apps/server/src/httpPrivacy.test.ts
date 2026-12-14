// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import * as ServerHttp from "./http.ts";

function makePrivacyTestLayer(
  baseDir: string,
  authResult:
    | { readonly kind: "unauthenticated" }
    | { readonly kind: "authenticated"; readonly scopes: ReadonlyArray<AuthEnvironmentScope> },
) {
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    baseDir,
    stateDir: baseDir,
    devUrl: undefined,
    devAllowedOrigins: [],
  } as unknown as ServerConfig.ServerConfig["Service"]);

  const authLayer = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () =>
      authResult.kind === "unauthenticated"
        ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
        : Effect.succeed({
            sessionId: AuthSessionId.make("sess-privacy-test"),
            subject: "desktop-bootstrap",
            scopes: authResult.scopes,
            method: "desktop-bootstrap" as const,
            issuedAt: DateTime.makeUnsafe(1_700_000_000_000),
            expiresAt: DateTime.makeUnsafe(1_700_000_060_000),
            client: { label: "test", deviceType: "desktop" as const },
            proofKeyThumbprint: null,
          }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

  return HttpRouter.serve(ServerHttp.layerPrivacyPolicyRoutes).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(configLayer),
    Layer.provide(authLayer),
    Layer.provide(NodeServices.layer),
  );
}

describe("ServerHttp.layerPrivacyPolicyRoutes authentication & 3-tier cookie grants", () => {
  it.effect(
    "redacts policy/grants on unauthenticated GET and rejects unauthenticated POST with 401",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "gnull-privacy-unauth-" });
        yield* Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const getRes = yield* client.execute(HttpClientRequest.get("/api/privacy"));
          expect(getRes.status).toBe(200);
          const getBody = (yield* getRes.json) as Record<string, unknown>;
          expect(getBody.authenticated).toBe(false);
          expect(getBody.firewall).toBeUndefined();
          expect(getBody.vault).toBeUndefined();
          expect(getBody.policy).toBeUndefined();
          expect(getBody.cookieGrants).toBeUndefined();

          const postRes = yield* client.execute(
            HttpClientRequest.post("/api/privacy").pipe(
              HttpClientRequest.bodyJsonUnsafe({ policy: { browserImportOptIn: true } }),
            ),
          );
          expect(postRes.status).toBe(401);
        }).pipe(Effect.provide(makePrivacyTestLayer(tmpDir, { kind: "unauthenticated" })));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects read-only sessions on POST /api/privacy with 403", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "gnull-privacy-readonly-" });
      yield* Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const getRes = yield* client.execute(HttpClientRequest.get("/api/privacy"));
        expect(getRes.status).toBe(200);
        const getBody = (yield* getRes.json) as Record<string, unknown>;
        expect(getBody.authenticated).toBe(true);
        expect(getBody.policy).toBeDefined();

        const postRes = yield* client.execute(
          HttpClientRequest.post("/api/privacy").pipe(
            HttpClientRequest.bodyJsonUnsafe({ policy: { browserImportOptIn: true } }),
          ),
        );
        expect(postRes.status).toBe(403);
      }).pipe(
        Effect.provide(
          makePrivacyTestLayer(tmpDir, {
            kind: "authenticated",
            scopes: [AuthOrchestrationReadScope],
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists policy updates and all 3 grant tiers for operate-scoped sessions while rejecting wildcards",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "gnull-privacy-operate-" });
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const prev = process.env.N8GNULL_DISABLE_BROWSER_IMPORT;
            delete process.env.N8GNULL_DISABLE_BROWSER_IMPORT;
            return prev;
          }),
          (prev) =>
            Effect.sync(() => {
              if (prev === undefined) {
                delete process.env.N8GNULL_DISABLE_BROWSER_IMPORT;
              } else {
                process.env.N8GNULL_DISABLE_BROWSER_IMPORT = prev;
              }
            }),
        );

        yield* Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          // Wildcard rejected with 400
          const wildRes = yield* client.execute(
            HttpClientRequest.post("/api/privacy").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                grant: { tier: "standing-domain", domains: ["*.example.com"] },
              }),
            ),
          );
          expect(wildRes.status).toBe(400);

          // Tier 1: single-thread
          const t1 = yield* client.execute(
            HttpClientRequest.post("/api/privacy").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                grant: {
                  id: "g-t1",
                  tier: "single-thread",
                  domains: ["app.example.com"],
                  threadId: "thread-1",
                },
              }),
            ),
          );
          expect(t1.status).toBe(200);

          // Tier 2: thread-tree
          const t2 = yield* client.execute(
            HttpClientRequest.post("/api/privacy").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                grant: {
                  id: "g-t2",
                  tier: "thread-tree",
                  domains: ["docs.example.org"],
                  threadTreeId: "root-tree-1",
                },
              }),
            ),
          );
          expect(t2.status).toBe(200);

          // Tier 3: standing-domain
          const t3 = yield* client.execute(
            HttpClientRequest.post("/api/privacy").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                policy: { browserImportOptIn: true },
                grant: {
                  id: "g-t3",
                  tier: "standing-domain",
                  domains: ["console.internal.test"],
                },
              }),
            ),
          );
          expect(t3.status).toBe(200);
          const body = (yield* t3.json) as {
            policy: { browserImportOptIn: boolean };
            cookieGrants: ReadonlyArray<{ id: string; tier: string }>;
          };
          expect(body.policy.browserImportOptIn).toBe(true);
          expect(body.cookieGrants.map((g) => g.id)).toEqual(["g-t1", "g-t2", "g-t3"]);

          // Wipe all grants
          const wipe = yield* client.execute(
            HttpClientRequest.post("/api/privacy").pipe(
              HttpClientRequest.bodyJsonUnsafe({ wipeAllGrants: true }),
            ),
          );
          expect(wipe.status).toBe(200);
          const wiped = (yield* wipe.json) as { cookieGrants: ReadonlyArray<unknown> };
          expect(wiped.cookieGrants).toEqual([]);
        }).pipe(
          Effect.provide(
            makePrivacyTestLayer(tmpDir, {
              kind: "authenticated",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
