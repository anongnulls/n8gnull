import type { PreviewClearProfileError, PreviewReportProfilesInput } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export class ServerBrowserTabNotFoundError extends Schema.TaggedError<ServerBrowserTabNotFoundError>()(
  "ServerBrowserTabNotFoundError",
  { threadId: Schema.String, tabId: Schema.String },
) {
  override get message() {
    return `Server browser is disabled in n8gnull (tab ${this.tabId}).`;
  }
}

export class ServerBrowserLaunchError extends Schema.TaggedError<ServerBrowserLaunchError>()(
  "ServerBrowserLaunchError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export type ServerBrowserViewerOutput = { readonly type: string; readonly [key: string]: unknown };

export interface ServerBrowserViewer {
  readonly output: Stream.Stream<ServerBrowserViewerOutput>;
  readonly send: (input: unknown) => Effect.Effect<void>;
}

export type ProfileReporter = (input: PreviewReportProfilesInput) => Effect.Effect<void>;

/**
 * n8gnull zero-egress stub for ServerBrowser.
 * Server-side Playwright/Chromium downloads are permanently removed; Preview runs
 * strictly in the native desktop app's isolated WKWebView partitions.
 */
export class ServerBrowser extends Context.Service<
  ServerBrowser,
  {
    readonly attachViewer: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly maxWidth: number;
      readonly maxHeight: number;
      readonly quality: number;
      readonly canOperate: boolean;
      readonly paused?: boolean;
    }) => Effect.Effect<
      ServerBrowserViewer,
      ServerBrowserTabNotFoundError | ServerBrowserLaunchError,
      Scope.Scope
    >;
    readonly answerFileChooser: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly chooserId: string;
      readonly files: ReadonlyArray<{
        readonly name: string;
        readonly mimeType: string;
        readonly buffer: Buffer;
      }>;
    }) => Effect.Effect<boolean>;
    readonly openDownload: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly downloadId: string;
    }) => Effect.Effect<Option.Option<{ readonly path: string; readonly fileName: string }>>;
    readonly clearProfile: (profileId: string) => Effect.Effect<void, PreviewClearProfileError>;
    readonly profileReporter: Effect.Effect<ProfileReporter, never, Scope.Scope>;
  }
>()("t3/preview/ServerBrowser") {}

export const layer = Layer.succeed(
  ServerBrowser,
  ServerBrowser.of({
    attachViewer: Effect.fn("ServerBrowser.attachViewer")(function* () {
      return yield* new ServerBrowserLaunchError({
        detail: "Server-side headless Chromium is permanently removed in n8gnull.",
      });
    }),
    answerFileChooser: Effect.fn("ServerBrowser.answerFileChooser")(function* () {
      return false;
    }),
    openDownload: Effect.fn("ServerBrowser.openDownload")(function* () {
      return yield* Effect.succeedNone;
    }),
    clearProfile: Effect.fn("ServerBrowser.clearProfile")(function* () {}),
    profileReporter: Effect.succeed(() => Effect.void),
  }),
);
