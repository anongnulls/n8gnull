import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** n8gnull zero-cloud boundary stub: outbound agent-awareness relay publishing is permanently disabled. */
export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly start: () => Effect.Effect<void>;
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly requestCatchUp: Effect.Effect<void>;
  }
>()("t3/relay/AgentAwarenessRelay") {}

export const layer = Layer.succeed(AgentAwarenessRelay, {
  start: Effect.fn("AgentAwarenessRelay.start")(function* () {}),
  publishThread: Effect.fn("AgentAwarenessRelay.publishThread")(function* () {}),
  requestCatchUp: Effect.void,
});
