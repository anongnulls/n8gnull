import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";

/**
 * n8gnull zero-egress stub for sourceControlMediaResponse.
 * Remote VCS media proxying is disabled.
 */
export const sourceControlMediaResponse = Effect.fn(
  "SourceControlMediaResponse.sourceControlMediaResponse",
)(function* (
  _asset: {
    readonly url: string;
    readonly cwd: string;
    readonly repository?: string;
    readonly expiresAt: number;
  },
  _requestHeaders: Record<string, string | undefined>,
) {
  return HttpServerResponse.text("Remote source-control media proxying is disabled in n8gnull.", {
    status: 404,
  });
});
