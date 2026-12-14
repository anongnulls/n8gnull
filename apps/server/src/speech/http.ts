import {
  EnvironmentHttpApi,
  EnvironmentVoiceBodyLimit,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { failEnvironmentInternal } from "../auth/http.ts";

const bodyLimit = Layer.succeed(EnvironmentVoiceBodyLimit, (effect) => effect);

const disabled = () =>
  failEnvironmentInternal("internal_error", new Error("Speech is disabled in n8gnull."));

/**
 * n8gnull zero-speech stub for EnvironmentHttpApi's voice route group.
 * Every speech/voice/OpenRouter endpoint immediately fails closed with zero external calls.
 */
export const speechHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "voice",
  (handlers) =>
    handlers
      .handle("synthesisModels", disabled)
      .handle("startSynthesis", disabled)
      .handle("synthesisTimings", disabled)
      .handle("speakMath", disabled)
      .handle("prepareSynthesisModel", disabled)
      .handle("downloadSynthesisModel", disabled)
      .handle("cancelSynthesisModel", disabled)
      .handle("removeSynthesisModel", disabled)
      .handle("linkSynthesisModels", disabled)
      .handle("cloudKeys", disabled)
      .handle("setCloudKey", disabled)
      .handle("startOpenRouterSignIn", disabled)
      .handle("finishOpenRouterSignIn", disabled)
      .handle("openRouterSignInStatus", disabled)
      .handle("openRouterCallback", () =>
        Effect.succeed(HttpServerResponse.text("Speech is disabled in n8gnull.", { status: 404 })),
      )
      .handle("cloudModels", disabled)
      .handle("transcribeCloud", disabled)
      .handle("status", disabled)
      .handle("prepareModel", disabled)
      .handle("unloadModel", disabled)
      .handle("models", disabled)
      .handle("downloadModel", disabled)
      .handle("selectModel", disabled)
      .handle("cancelModelDownload", disabled)
      .handle("removeModel", disabled)
      .handle("linkModels", disabled)
      .handle("updateAcceleration", disabled)
      .handle("updateModelUnloadTimeout", disabled)
      .handle("transcribe", disabled)
      .handle("postProcess", disabled),
).pipe(Layer.provide(bodyLimit));
