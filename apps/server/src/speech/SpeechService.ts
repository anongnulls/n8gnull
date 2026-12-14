import type {
  EnvironmentSpeechModelDownload,
  EnvironmentSpeechModels,
  EnvironmentSpeechStatus,
  SpeechAcceleration,
  SpeechModelUnloadTimeout,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export const MAX_SPEECH_BYTES = 0;

export class SpeechInvalidAudioError extends Schema.TaggedError<SpeechInvalidAudioError>()(
  "SpeechInvalidAudioError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export function decodeSpeechPcm(_pcmBytes: Uint8Array): Float32Array {
  return new Float32Array(0);
}

export class SpeechOperationError extends Schema.TaggedError<SpeechOperationError>()(
  "SpeechOperationError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return `Speech operation '${this.operation}' is disabled in n8gnull.`;
  }
}

export class SpeechUnsupportedPlatformError extends Schema.TaggedError<SpeechUnsupportedPlatformError>()(
  "SpeechUnsupportedPlatformError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export class SpeechBusyError extends Schema.TaggedError<SpeechBusyError>()("SpeechBusyError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export class SpeechModelNotFoundError extends Schema.TaggedError<SpeechModelNotFoundError>()(
  "SpeechModelNotFoundError",
  { modelId: Schema.String },
) {
  override get message() {
    return `Speech model '${this.modelId}' is unavailable in n8gnull.`;
  }
}

export class SpeechDownloadCancelledError extends Schema.TaggedError<SpeechDownloadCancelledError>()(
  "SpeechDownloadCancelledError",
  { modelId: Schema.String },
) {
  override get message() {
    return `Speech download cancelled for '${this.modelId}'.`;
  }
}

export type SpeechError =
  | SpeechInvalidAudioError
  | SpeechOperationError
  | SpeechUnsupportedPlatformError
  | SpeechBusyError
  | SpeechModelNotFoundError
  | SpeechDownloadCancelledError;

export type SpeechStream = {
  readonly feed: (pcm: Uint8Array) => Effect.Effect<{ readonly text: string }, SpeechError>;
  readonly finish: Effect.Effect<string, SpeechError>;
};

const disabledSpeechError = () =>
  Effect.fail(
    new SpeechUnsupportedPlatformError({
      detail: "Voice transcription and speech synthesis are disabled in n8gnull.",
    }),
  );

export class SpeechService extends Context.Service<
  SpeechService,
  {
    readonly status: Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
    readonly models: (
      includeBenchmarks: boolean,
    ) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    readonly downloadModel: (
      modelId: string,
    ) => Effect.Effect<Required<EnvironmentSpeechModelDownload>, SpeechError>;
    readonly selectModel: (modelId: string) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    readonly cancelDownload: (
      modelId: string,
    ) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    readonly removeModel: (modelId: string) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    readonly linkModels: (source: string) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    readonly prepareModel: Effect.Effect<void, SpeechError>;
    readonly unloadModel: () => Effect.Effect<void, SpeechError>;
    readonly transcribe: (
      pcmBytes: Uint8Array,
      options: SpeechTranscriptionOptions,
    ) => Effect.Effect<string, SpeechError>;
    readonly startStream: (
      options: SpeechTranscriptionOptions,
    ) => Effect.Effect<SpeechStream, SpeechError, Scope.Scope>;
    readonly updateAcceleration: (
      acceleration: SpeechAcceleration,
    ) => Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
    readonly updateModelUnloadTimeout: (
      timeout: SpeechModelUnloadTimeout,
    ) => Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
  }
>()("t3/speech/SpeechService") {}

export const layer = Layer.succeed(
  SpeechService,
  SpeechService.of({
    status: disabledSpeechError(),
    models: Effect.fn("SpeechService.models")(() => disabledSpeechError()),
    downloadModel: Effect.fn("SpeechService.downloadModel")(() => disabledSpeechError()),
    selectModel: Effect.fn("SpeechService.selectModel")(() => disabledSpeechError()),
    cancelDownload: Effect.fn("SpeechService.cancelDownload")(() => disabledSpeechError()),
    removeModel: Effect.fn("SpeechService.removeModel")(() => disabledSpeechError()),
    linkModels: Effect.fn("SpeechService.linkModels")(() => disabledSpeechError()),
    prepareModel: disabledSpeechError(),
    unloadModel: Effect.fn("SpeechService.unloadModel")(() => Effect.void),
    transcribe: Effect.fn("SpeechService.transcribe")(() => disabledSpeechError()),
    startStream: Effect.fn("SpeechService.startStream")(() => disabledSpeechError()),
    updateAcceleration: Effect.fn("SpeechService.updateAcceleration")(() => disabledSpeechError()),
    updateModelUnloadTimeout: Effect.fn("SpeechService.updateModelUnloadTimeout")(() =>
      disabledSpeechError(),
    ),
  }),
);
