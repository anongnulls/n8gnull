import type {
  OtlpEndpointCheckInput,
  OtlpEndpointCheckResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class OtlpEndpointCheck extends Context.Service<
  OtlpEndpointCheck,
  {
    readonly check: (input: OtlpEndpointCheckInput) => Effect.Effect<OtlpEndpointCheckResult>;
  }
>()("t3/observability/OtlpEndpointCheck") {}

// OTLP telemetry export is removed in n8gnull; keep the RPC interface inert with zero outbound HTTP.
const checkOtlpEndpoint = Effect.fn("OtlpEndpointCheck.check")(function* (
  _input: OtlpEndpointCheckInput,
) {
  return { _tag: "Unreachable", timedOut: false } as const;
});

export const layer = Layer.succeed(
  OtlpEndpointCheck,
  OtlpEndpointCheck.of({
    check: checkOtlpEndpoint,
  }),
);
