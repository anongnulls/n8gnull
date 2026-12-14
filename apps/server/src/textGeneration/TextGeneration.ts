import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
  TextGenerationError,
  type ModelSelection,
  type ProjectId,
} from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { sanitizeThreadTitle } from "@t3tools/provider-core/server/textGenerationUtils";
import { formatGeneratedBranchName } from "@t3tools/shared/git";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "./TextGenerators.ts";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

function localBranch(message: string) {
  const subject = message.trim().split(/\r?\n/, 1)[0] ?? "";
  const words = subject
    .split(/\s+/)
    .filter((word) => /^[\p{Letter}]{2,18}$/u.test(word))
    .slice(0, 5);
  const prefix = /^(fix|docs|test|refactor|chore)$/i.test(words[0] ?? "")
    ? words.shift()!.toLowerCase()
    : "feat";
  return { prefix, slug: words.join("-") || "update" };
}

export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Could not read provider settings.",
            cause,
          }),
      ),
    );
    const unavailable = new TextGenerationError({
      operation,
      detail:
        "The selected model is unavailable for this action. Choose an enabled provider and model in Settings.",
    });
    if (!resolveProjectProviderInstanceEnabled(settings, projectId ?? null, selection.instanceId)) {
      return yield* unavailable;
    }
    // A provider change would send the user's input to a different account.
    return yield* installationGate.execute(
      selection.instanceId,
      Effect.gen(function* () {
        const instance = yield* registry.getInstance(selection.instanceId);
        if (!instance?.enabled) return yield* unavailable;
        const snapshot = yield* instance.snapshot.getSnapshot;
        if (
          !snapshot.enabled ||
          !isProviderAvailable(snapshot) ||
          !isProviderTextGenerationCapable(snapshot) ||
          snapshot.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (snapshot.status === "error" &&
            (!snapshot.installed || snapshot.auth.status === "unauthenticated")) ||
          exhaustedUsageWindow(
            snapshot,
            DateTime.toEpochMillis(yield* DateTime.now),
            selection.model,
          )
        ) {
          return yield* unavailable;
        }
        return yield* invoke(instance.textGeneration, selection);
      }),
    );
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      if (input.naming?.mode !== "custom") {
        const { prefix, slug } = localBranch(input.message);
        return Effect.succeed({
          branch: formatGeneratedBranchName(
            input.naming?.mode === "semantic" ? `${prefix}/${slug}` : slug,
            input.naming,
          ),
        });
      }
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          service.generateBranchName({
            ...input,
            modelSelection,
            attachments: undefined,
            message: input.message.slice(0, 512),
          }),
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      // Only a user-requested regeneration carries the existing title.
      if (input.previousTitle === undefined) {
        return Effect.succeed({ title: sanitizeThreadTitle(input.message) });
      }
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          service.generateThreadTitle({
            ...input,
            modelSelection,
            projectTitle: undefined,
          }),
      );
    }),
  });
});

export const layer = Layer.mergeAll(Layer.effect(TextGeneration, make), TextGenerators.layer);
