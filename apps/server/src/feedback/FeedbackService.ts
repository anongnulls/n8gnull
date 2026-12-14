import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  type FeedbackAwaitingApproval,
  type FeedbackInput,
  type FeedbackLimitError,
  type FeedbackNotRequestedError,
  FeedbackOffError,
  type FeedbackReport,
  type FeedbackSource,
  type FeedbackStorageError,
} from "./FeedbackReport.ts";

export class FeedbackApprovalError extends Schema.TaggedError<FeedbackApprovalError>()(
  "FeedbackApprovalError",
  {},
) {
  override get message() {
    return "Agent feedback is unavailable.";
  }
}

export interface FeedbackCaller {
  readonly source: FeedbackSource;
  readonly threadId?: ThreadId;
}

/**
 * n8gnull zero-telemetry boundary stub for FeedbackService.
 */
export class FeedbackService extends Context.Service<
  FeedbackService,
  {
    readonly submit: (
      input: FeedbackInput,
      caller: FeedbackCaller,
    ) => Effect.Effect<
      FeedbackReport | FeedbackAwaitingApproval,
      | FeedbackOffError
      | FeedbackNotRequestedError
      | FeedbackApprovalError
      | FeedbackLimitError
      | FeedbackStorageError
    >;
  }
>()("t3/feedback/FeedbackService") {}

export const layer = (_mcpToolNames?: () => ReadonlyArray<string>) =>
  Layer.succeed(
    FeedbackService,
    FeedbackService.of({
      submit: Effect.fn("FeedbackService.submit")(() => Effect.fail(new FeedbackOffError({}))),
    }),
  );
