import {
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ProviderInstanceId,
  TextGeneratorError,
} from "@t3tools/contracts";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * n8gnull zero-egress stub for TextGenerators.
 * Direct third-party OpenAI/Anthropic HTTP text generation is disabled.
 */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
  }
>()("t3/textGeneration/TextGenerators") {}

export const make = Effect.succeed(
  TextGenerators.of({
    runner: Effect.fn("TextGenerators.runner")(function* () {
      return undefined;
    }),
    listModels: Effect.fn("TextGenerators.listModels")(function* () {
      return yield* new TextGeneratorError({
        detail: "Remote text generators are disabled in n8gnull.",
      });
    }),
  }),
);

export const layer = Layer.effect(TextGenerators, make);
