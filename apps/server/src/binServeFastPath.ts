import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";

import { BRAND } from "@t3tools/shared/brand";
import * as NetService from "@t3tools/shared/Net";
import packageJson from "../package.json" with { type: "json" };
import { extendConnectionAttemptTimeout, keepOutboundFetchOnHttp1 } from "./outboundHttp.ts";
import { sharedServerCommandFlags } from "./cli/config.ts";
import { runDefaultServerCommand, serveCommand, startCommand } from "./cli/serveCommands.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

/**
 * Fast path for `n8gnull serve` — skips importing auxiliary CLI subcommands.
 */
export async function runServeFastPath() {
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  const fastCli = Command.make(BRAND.cliBin, { ...sharedServerCommandFlags }).pipe(
    Command.withDescription("Run the local n8gnull server. Providers and tools may use the network."),
    Command.withHandler(runDefaultServerCommand),
    Command.withSubcommands([serveCommand, startCommand]),
  );
  Command.run(fastCli, { version: packageJson.version }).pipe(
    Effect.scoped,
    Effect.provide(layerCliRuntime),
    NodeRuntime.runMain,
  );
}
