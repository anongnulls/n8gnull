import * as Context from "effect/Context";

export const LINKED_ENVIRONMENTS_OFF = "Linked environments are unavailable in this build.";

// Only a simulated historical peer in loopback tests supplies this capability.
// No production layer, user setting or managed policy can opt into peer credentials.
export const LegacyPeerCredentials = Context.Reference<boolean>(
  "n8gnull/peer/LegacyPeerCredentials",
  { defaultValue: () => false },
);
