import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

/**
 * Never trust X-Forwarded-Proto or X-Forwarded-Host headers.
 * Always resolve URLs strictly from the direct loopback socket request.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(request);
