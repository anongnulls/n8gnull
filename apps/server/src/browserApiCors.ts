import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  HttpEffect,
  HttpMiddleware,
  HttpRouter,
  HttpServerResponse,
  HttpServerRequest,
} from "effect/http";

import * as ServerConfig from "./config.ts";
import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
  DESKTOP_RENDERER_ORIGINS,
  isAllowedLoopbackOrAppOrigin,
  MCP_HTTP_PATH,
} from "./httpCors.ts";

function withVaryOrigin(
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse {
  const existing = response.headers.vary;
  if (
    existing !== undefined &&
    existing.split(",").some((token) => token.trim().toLowerCase() === "origin")
  ) {
    return response;
  }
  return HttpServerResponse.setHeader(
    response,
    "vary",
    existing ? `${existing}, Origin` : "Origin",
  );
}

export const layerBrowserApiCors = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const devOrigin = config.devUrl?.origin;
    const explicitAllowedOrigins = [...(devOrigin ? [devOrigin] : []), ...config.devAllowedOrigins];
    const hasIncomingSocket = (request: HttpServerRequest.HttpServerRequest): boolean => {
      try {
        return NodeHttpServerRequest.toIncomingMessage(request) !== undefined;
      } catch {
        return false;
      }
    };
    const resolveEffectiveHostHeader = (
      request: HttpServerRequest.HttpServerRequest,
      hasSocket: boolean,
    ): string | undefined => {
      if (request.headers.host) return request.headers.host;
      if (hasSocket) return undefined;
      try {
        const parsed = new URL(request.url);
        return parsed.host || undefined;
      } catch {
        return undefined;
      }
    };
    const isAllowedOriginForRequest = (origin: string, hostHeader: string | undefined): boolean =>
      isAllowedLoopbackOrAppOrigin(origin, {
        hostHeader,
        allowedOrigins: explicitAllowedOrigins,
      });
    const isAllowedLoopbackHostHeader = (hostHeader: string | undefined): boolean => {
      if (!hostHeader) return false;
      const trimmed = hostHeader.trim().toLowerCase();
      if (!trimmed || /[@/?#\s]/.test(trimmed)) return false;
      try {
        const parsed = new URL(`http://${trimmed}`);
        if (
          parsed.username !== "" ||
          parsed.password !== "" ||
          !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(trimmed)
        ) {
          return false;
        }
        // Allow any valid TCP port on explicit loopback literals so SSH local port forwards
        // (`ssh -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>`) work while still blocking
        // DNS rebinding (which sends a non-loopback attacker hostname in Host).
        if (parsed.port !== "") {
          const port = Number(parsed.port);
          if (!Number.isInteger(port) || port < 1 || port > 65_535) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    };
    return HttpRouter.middleware(
      (httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const hasSocket = hasIncomingSocket(request);
          const effectiveHost = resolveEffectiveHostHeader(request, hasSocket);
          // DNS rebinding defense: require Host header resolving to loopback.
          if (!isAllowedLoopbackHostHeader(effectiveHost)) {
            return Effect.succeed(
              HttpServerResponse.text("Forbidden: missing or non-loopback Host header rejected.", {
                status: 403,
              }),
            );
          }
          // Reject cross-site or cross-port Origin headers that do not match the request Host port.
          const origin = request.headers.origin;
          if (origin !== undefined && !isAllowedOriginForRequest(origin, effectiveHost)) {
            return Effect.succeed(
              HttpServerResponse.text("Forbidden: cross-origin or cross-port Origin rejected.", {
                status: 403,
              }),
            );
          }
          // Block cross-site / cross-port requests regardless of Origin header presence,
          // exempting verified desktop custom-protocol origins (`n8gnull://app`) whose loopback
          // requests may carry unrelated host-scoped `127.0.0.1` cookies alongside explicit Bearer/wsTicket auth.
          const isTrustedDesktopOrigin =
            origin !== undefined &&
            (DESKTOP_RENDERER_ORIGINS as readonly string[]).includes(origin);
          const secFetchSite = request.headers["sec-fetch-site"];
          const secFetchMode = request.headers["sec-fetch-mode"];
          if (
            !isTrustedDesktopOrigin &&
            !(origin && explicitAllowedOrigins.includes(origin)) &&
            (secFetchSite === "cross-site" ||
              (secFetchSite === "same-site" && secFetchMode !== "navigate"))
          ) {
            return Effect.succeed(
              HttpServerResponse.text("Forbidden: cross-site request rejected.", {
                status: 403,
              }),
            );
          }
          const path = request.url.split("?", 1)[0];
          if (path === MCP_HTTP_PATH || path?.startsWith(`${MCP_HTTP_PATH}/up/`)) return httpEffect;
          const strictCors = HttpMiddleware.cors({
            allowedOrigins: (candidate) => isAllowedOriginForRequest(candidate, effectiveHost),
            credentials: true,
            allowedMethods: browserApiCorsAllowedMethods,
            allowedHeaders: browserApiCorsAllowedHeaders,
            exposedHeaders: browserApiCorsExposedHeaders,
            maxAge: 600,
          });
          const withStrictCors = strictCors(httpEffect);
          if (origin !== undefined) return withStrictCors;
          if (request.method === "OPTIONS") {
            return Effect.map(withStrictCors, withVaryOrigin);
          }
          return HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(withVaryOrigin(response)),
          ).pipe(Effect.andThen(withStrictCors));
        }),
      { global: true },
    );
  }),
);
