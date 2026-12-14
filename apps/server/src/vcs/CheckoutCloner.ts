// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class CheckoutCloneError extends Schema.TaggedError<CheckoutCloneError>()(
  "CheckoutCloneError",
  {
    source: Schema.String,
    destination: Schema.String,
    errno: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not clone ${this.source} to ${this.destination}${this.errno === undefined ? "" : ` (errno ${this.errno})`}.`;
  }
}

/**
 * Copies a file or a whole folder copy-on-write on macOS via `/bin/cp -cRP` (APFS clonefile(2)),
 * zero native FFI required.
 */
export const CheckoutCloner = Context.Reference<
  ((source: string, destination: string) => Effect.Effect<void, CheckoutCloneError>) | undefined
>("t3/vcs/CheckoutCloner", { defaultValue: () => undefined });

export const layer = Layer.effect(
  CheckoutCloner,
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "darwin") return undefined;
    return Effect.fn("CheckoutCloner.clonefile")(function* (source: string, destination: string) {
      yield* Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            NodeChildProcess.execFile(
              "/bin/cp",
              ["-cRP", "--", source, destination],
              (error) => {
                if (error) reject(error);
                else resolve();
              },
            );
          }),
        catch: (cause) => new CheckoutCloneError({ source, destination, cause }),
      });
    });
  }),
);
