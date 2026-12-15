import {
  DESKTOP_READINESS_CHALLENGE_MAX_LENGTH,
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  desktopReadinessProof,
} from "@t3tools/shared/desktopReadinessProof";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as ServerConfig from "./config.ts";
import { requestUrl } from "./requestUrl.ts";

// The default body limit for API routes. Routes that take more set their own limit.
export const API_MAX_BODY_BYTES = 1024 * 1024;
export const layerApiBodyLimit = HttpRouter.middleware(
  Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
).layer;
// Answers only for a launch that was handed a readiness secret, so the desktop app can tell the
// backend it started from any other listener at the same address.
export const layerDesktopReadinessProofRoute = HttpRouter.add(
  "GET",
  DESKTOP_READINESS_PROOF_PATH,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const secret = config.desktopReadinessSecret;
    const challenge = Option.getOrUndefined(requestUrl(request))?.searchParams.get(
      DESKTOP_READINESS_CHALLENGE_PARAM,
    );
    if (
      secret === undefined ||
      !challenge ||
      challenge.length > DESKTOP_READINESS_CHALLENGE_MAX_LENGTH
    ) {
      return HttpServerResponse.empty({ status: 404 });
    }
    return HttpServerResponse.text(yield* desktopReadinessProof(secret, challenge));
  }),
);

// Desktop bootstrap and public discovery can complete before command readiness. Keep WebSockets,
// any upgrade, and every workspace or administrative route behind the command gate.
export function isDesktopStartupRequest(
  request: Pick<HttpServerRequest.HttpServerRequest, "method" | "url" | "headers">,
  backendAvailable = false,
) {
  if (request.headers.upgrade) return false;
  const path = request.url.split("?", 1)[0];
  // Keep discovery available while the main router finishes command recovery.
  if (request.method === "GET" && path === "/.well-known/t3/environment") return true;
  if (backendAvailable) return false;
  return (
    (request.method === "POST" && path === "/oauth/token") ||
    (request.method === "GET" &&
      (path === "/api/auth/session" || path === DESKTOP_READINESS_PROOF_PATH))
  );
}
