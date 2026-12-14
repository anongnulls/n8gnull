import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** n8gnull zero-cloud boundary stub: T3 Connect relay is permanently disabled. */
export const CLOUD_REPLAY_MARKER_PREFIXES = [] as const;

const DISABLED_LINK_STATE: EnvironmentCloudLinkStateResult = {
  linked: false,
  cloudUserId: null,
  relayUrl: null,
  relayIssuer: null,
  publishAgentActivity: false,
};

export class CloudLink extends Context.Service<
  CloudLink,
  {
    readonly linkState: () => Effect.Effect<EnvironmentCloudLinkStateResult>;
  }
>()("t3/cloud/CloudLink") {}

export const layer = Layer.succeed(CloudLink, {
  linkState: Effect.fn("CloudLink.linkState")(function* () {
    return DISABLED_LINK_STATE;
  }),
});
