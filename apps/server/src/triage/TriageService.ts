import {
  ServerPrepareTriageError,
  type ServerPrepareTriageInput,
  type ServerPrepareTriageResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * n8gnull zero-egress stub for TriageService.
 */
export class TriageService extends Context.Service<
  TriageService,
  {
    readonly prepare: (
      input: ServerPrepareTriageInput,
    ) => Effect.Effect<ServerPrepareTriageResult, ServerPrepareTriageError>;
  }
>()("t3/triage/TriageService") {}

export const pickSourceRef = (_lsRemoteOutput: string, _version: string) => "main";

export const layer = Layer.succeed(
  TriageService,
  TriageService.of({
    prepare: Effect.fn("TriageService.prepare")(function* () {
      return yield* new ServerPrepareTriageError({
        cause: "Upstream triage is disabled in n8gnull.",
      });
    }),
  }),
);
