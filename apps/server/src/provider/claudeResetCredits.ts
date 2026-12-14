import type {
  ProviderConsumeResetCreditOutcome,
  ServerProviderResetCredits,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * n8gnull zero-egress stub for claudeResetCredits.
 * Never makes direct HTTP requests to api.anthropic.com from the n8gnull server.
 */

export class ClaudeResetCreditError extends Schema.TaggedError<ClaudeResetCreditError>()(
  "ClaudeResetCreditError",
  {
    message: Schema.String,
  },
) {}

export const isSettledClaudeResetCreditFailure = (_error: unknown): boolean => false;

export function claudeResetCreditsToContract(
  _input?: unknown,
): ServerProviderResetCredits | undefined {
  return undefined;
}

export const readClaudeResetCredits = Effect.fn("readClaudeResetCredits")(function* (
  ..._args: ReadonlyArray<unknown>
) {
  return undefined as ServerProviderResetCredits | undefined;
});

export interface ClaudeOauthAccountInfo {
  readonly organizationUuid?: string;
  readonly accountUuid?: string;
}

export const readClaudeOauthAccount = (
  _accountConfigPath: string,
): Effect.Effect<ClaudeOauthAccountInfo | undefined> => Effect.undefined;

export const readClaudeOrganizationId = (
  _accountConfigPath: string,
): Effect.Effect<string | undefined> => Effect.undefined;

export const claudeAccountConfigPath = Effect.fn("claudeAccountConfigPath")(function* (
  _input?: unknown,
) {
  return "";
});

export const consumeClaudeResetCredit = Effect.fn("consumeClaudeResetCredit")(function* (
  _input: unknown,
): Effect.fn.Return<ProviderConsumeResetCreditOutcome, ClaudeResetCreditError> {
  return yield* new ClaudeResetCreditError({
    message: "Remote Anthropic API calls from the server are disabled in n8gnull.",
  });
});
