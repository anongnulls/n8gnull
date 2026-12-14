import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export function faviconCandidates(_url: URL): ReadonlyArray<string> {
  return [];
}

export function redirectAllowed(from: URL, to: URL): boolean {
  return to.origin === from.origin;
}

/**
 * n8gnull zero-egress stub for McpServerIcons.
 * Never fetches remote favicons or contacts external MCP servers for icons.
 */
export class McpServerIcons extends Context.Service<
  McpServerIcons,
  {
    readonly iconFor: (
      url: string,
      headers?: Readonly<Record<string, string>>,
    ) => Effect.Effect<string | undefined>;
  }
>()("t3/mcp/McpServerIcons") {}

export const layer = Layer.succeed(
  McpServerIcons,
  McpServerIcons.of({
    iconFor: Effect.fn("McpServerIcons.iconFor")(() => Effect.undefined),
  }),
);
