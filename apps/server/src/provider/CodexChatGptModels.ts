import type { ServerProviderModel } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ChatGptCatalogError extends Schema.TaggedError<ChatGptCatalogError>()(
  "ChatGptCatalogError",
  { status: Schema.Int },
) {}

export const chatGptModels = Effect.fn("chatGptModels")(
  (_accessToken: string, nativeModels: ReadonlyArray<ServerProviderModel>) =>
    // n8gnull zero-egress stub: never query https://api.openai.com/v1/models automatically;
    // rely solely on the user's configured local Codex model list/native runtime models.
    Effect.succeed(nativeModels),
);
