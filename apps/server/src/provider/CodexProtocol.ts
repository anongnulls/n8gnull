import * as Schema from "effect/Schema";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";

// This module is imported on demand. Startup and offline provider discovery do
// not need to evaluate the generated app-server protocol.
export { CodexAppServerClient, layerChildProcess } from "effect-codex-app-server/client";
export { MAX_THREAD_GOAL_OBJECTIVE_CHARS } from "effect-codex-app-server/schema";

export const decodeTurnApprovalPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__AskForApproval, Schema.Null]),
);
export const decodeTurnSandboxPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__SandboxPolicy, Schema.Null]),
);
export const decodeTurnReasoningEffort = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__ReasoningEffort, Schema.Null]),
);

export const decodeCodexTurnStartParams = Schema.decodeUnknownEffect(CodexClient.V2TurnStartParams);
export const isCodexCyberAccessProgram = Schema.is(
  CodexSchema.V2TurnStartParams__CyberAccessProgram,
);
