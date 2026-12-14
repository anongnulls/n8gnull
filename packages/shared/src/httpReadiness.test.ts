import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import { waitForHttpReady } from "./httpReadiness.ts";

class TestReadinessError extends Schema.TaggedError<TestReadinessError>()("TestReadinessError", {
  cause: Schema.Defect(),
}) {}

describe("waitForHttpReady", () => {
  it.live("retries transient 503 responses until 200 OK", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const client = HttpClient.make((request) => {
        attempts += 1;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(attempts < 3 ? "starting" : "ok", { status: attempts < 3 ? 503 : 200 }),
          ),
        );
      });

      yield* waitForHttpReady({
        baseUrl: "http://127.0.0.1:52635/",
        timeoutMs: 2_000,
        intervalMs: 1,
        failFastStatuses: [401, 403],
        makeError: ({ cause }) => new TestReadinessError({ cause }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      expect(attempts).toBe(3);
    }),
  );

  it.effect("fails fast without retrying on configured failFastStatuses and captures body", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const client = HttpClient.make((request) => {
        attempts += 1;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("Forbidden: Host header rejected.", { status: 403 }),
          ),
        );
      });

      const error = yield* waitForHttpReady({
        baseUrl: "http://127.0.0.1:52635/",
        timeoutMs: 2_000,
        intervalMs: 1,
        failFastStatuses: [401, 403],
        makeError: ({ cause }) => new TestReadinessError({ cause }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);

      expect(attempts).toBe(1);
      expect(error.cause).toEqual({
        kind: "http-status",
        status: 403,
        body: "Forbidden: Host header rejected.",
        attempt: 1,
      });
    }),
  );
});
