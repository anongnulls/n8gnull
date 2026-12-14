import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

/**
 * n8gnull zero-updater stub for DesktopUpdateMarker.
 */
export const publish = Effect.fn("DesktopUpdateMarker.publish")(function* (_markerFile: string) {
  // Auto-updater is disabled in n8gnull.
});

export class DesktopUpdateMarker extends Context.Service<
  DesktopUpdateMarker,
  {
    readonly remainingWait: (markerFile: string) => Effect.Effect<Option.Option<number>>;
  }
>()("t3/desktopUpdate/DesktopUpdateMarker") {}

export const layer = Layer.succeed(
  DesktopUpdateMarker,
  DesktopUpdateMarker.of({
    remainingWait: Effect.fn("DesktopUpdateMarker.remainingWait")(function* () {
      return Option.none();
    }),
  }),
);
