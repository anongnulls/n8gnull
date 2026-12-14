# Effect services

A project operation may start in a WebSocket request, an HTTP route, an MCP tool or the CLI.
Put its logic in a shared server service so that callers agree on state changes and errors.

## Where a feature lives

Start with the service that owns the data under `apps/server/src`, for example `project/`,
`workspace/`, `git/` or `provider/`. Put filesystem access, process management, retries,
persistence and rollback there. Keep pure calculations in functions the service can call.

The project creation handler in [ws.ts](../../apps/server/src/ws.ts) delegates naming and
filesystem work to [ManagedProjectFolders](../../apps/server/src/project/ManagedProjectFolders.ts).
The transport decodes the request and translates failures for its caller. The handler takes
this form.

```ts
[WS_METHODS.projectsCreateNew]: (input) =>
  managedFolders.createNamedProject(input).pipe(
    Effect.mapError(
      (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
    ),
  ),
```

Check [RPC authorization](../../apps/server/src/auth/RpcAuthorization.ts) when adding a
method. Review [RPC instrumentation](../../apps/server/src/observability/RpcInstrumentation.ts)
before adding per-call metrics or spans. Keep private request data out of both.

## Shape of a service module

[WorkspacePaths](../../apps/server/src/workspace/WorkspacePaths.ts) shows the typical order
of schemas and errors, a `Context.Service` tag, the constructor and a layer. In this example,
the layer gets the filesystem from the Effect environment.

```ts
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class WriteError extends Schema.TaggedError<WriteError>()("WriteError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not write the file.";
  }
}

export class Writer extends Context.Service<
  Writer,
  { readonly write: (path: string, text: string) => Effect.Effect<void, WriteError> }
>()("workspace/Writer") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const write = Effect.fn("Writer.write")(function* (path: string, text: string) {
    yield* fs.writeFileString(path, text).pipe(Effect.mapError((cause) => new WriteError({ cause })));
  });
  return Writer.of({ write });
});

export const layer = Layer.effect(Writer, make);
```

- Import a service as a namespace, for example `import * as Writer from "./Writer.ts"`.
  Use `yield* Writer.Writer` to get the service and `Writer.layer` to provide it.
  The service type inside the defining module is `Writer["Service"]`.
- Obtain dependencies from the environment so callers can see the layer requirements.
  Keep configuration values and deliberate callbacks explicit. A singleton captured in a
  closure can make tests depend on each other.
- Keep `make` private unless callers need it. A constant service can use `Layer.succeed`.
  For synchronous construction, consider `Layer.sync`.
- When moving a service, update its consumers, tests and integration harnesses together.
  Exercise the real service with test layers for its external dependencies.

## Effect functions and tracing

Use `Effect.fn("Service.operation")` to name a reusable operation. Use `Effect.gen` for
inline programs and layer construction. Where an enclosing operation already provides the
needed context, `Effect.fnUntraced` can avoid a span for each event or chunk. Keep enough
context to diagnose the operation as a whole.

Place combinators after the generator body. A transform that needs the function's arguments
receives them after the effect. Use `Effect.fn.Return<A, E, R>` for explicit generator return
types. Preserve laziness, scope and interruption behavior when moving code.

## Runtime boundaries

Bridge to Promises at application entry points such as React, native callbacks, HTTP adapters
and the CLI. Keep `ManagedRuntime.make`, `runPromise` and `runPromiseExit` out of domain
services. Construct shared resources once in an application layer and provide the context to
the consumers. When acquisition can fail, expose a typed error or an explicit optional service.

## Errors

- Use `Schema.TaggedError` with a stable tag and enough context for callers to recover.
  Separate errors when they need different control flow or user messages.
- Keep the immediate underlying error in `cause` when wrapping failures. Build public
  messages from safe fields such as the operation and a bounded status category. Never copy
  a raw cause, prompt, command line, credential or signed URL into a message or annotation.
- Translate failures where the context is known. Pass through errors already in the target
  channel and map the rest at the boundary. Remember that messages can reach persisted state.
- A schema predicate can be exported as `export const isWriteError = Schema.is(WriteError)`.
  Use `Effect.catchTags` for known tags, `Effect.catchIf` for structural checks such as a
  platform error code, and `Effect.catch` when handling the entire error channel.

## Before you push

Check that each caller has the intended permissions and the same behavior on failure.
Follow [testing](./15_testing.md) to exercise the service and its transport boundaries.
