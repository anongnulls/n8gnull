import {
  type ServerSelfUpdateCapability,
  ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

/**
 * n8gnull zero-updater stub for ServerSelfUpdate.
 * Automatic server self-updates and remote binary downloads are permanently disabled.
 */
export function resolveServerSelfUpdateCapability(_input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
}): ServerSelfUpdateCapability | null {
  return null;
}

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/service/selfUpdate/ServerSelfUpdate") {}

export const pruneRuntimesOnStart = Effect.fn("cloud.server_self_update.prune_on_start")(
  function* (_input: { readonly baseDir: string; readonly managed: boolean }) {
    return [] as ReadonlyArray<string>;
  },
);

export function trackSwitchBlockReason(_input: unknown): string | null {
  return "Self-updates are disabled in n8gnull.";
}

export const make = Effect.fn("cloud.server_self_update.make")(function* () {
  return ServerSelfUpdate.of({
    update: Effect.fn("ServerSelfUpdate.update")(function* () {
      return yield* new ServerSelfUpdateError({
        reason: "Automatic server self-updates are permanently disabled in n8gnull.",
      });
    }),
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(function* () {
      return yield* new ServerSelfUpdateError({
        reason: "Automatic desktop updates are permanently disabled in n8gnull.",
      });
    }),
  });
});

export const layer = Layer.effect(ServerSelfUpdate, make());

export const updateProgressStream = (
  _service?: ServerSelfUpdate["Service"],
  _input?: ServerSelfUpdateInput,
): Stream.Stream<never, ServerSelfUpdateError> =>
  Stream.fail(
    new ServerSelfUpdateError({
      reason: "Automatic server self-updates are permanently disabled in n8gnull.",
    }),
  );
