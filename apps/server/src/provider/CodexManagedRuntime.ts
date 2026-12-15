import { resolveManagedCodexHomeLayout } from "./CodexManagedHome.ts";
import {
  type CodexSettings,
  ProviderSetupError,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ServerConfig from "../config.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import { makeCodexChatGptAuth } from "./CodexChatGptAuth.ts";

export interface CodexEffectiveRuntime {
  readonly config: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly revision: string;
}

export const MANAGED_CODEX_DISABLED_DETAIL =
  "Managed ChatGPT sign-in is disabled in this source-only build. Switch this Codex instance to existing Codex CLI setup in Settings.";

export const makeCodexManagedRuntime = Effect.fn("makeCodexManagedRuntime")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly config: CodexSettings;
}) {
  const installation = yield* CodexInstallation.CodexInstallation;
  const config = yield* ServerConfig.ServerConfig;
  const auth = yield* makeCodexChatGptAuth({
    instanceId: options.instanceId,
    defaultReturnUrl: new URL(
      "/welcome",
      config.devUrl ?? resolveLocalOrigin(config.host, config.port),
    ).toString(),
  });
  const homeLayout = yield* resolveManagedCodexHomeLayout(
    config.stateDir,
    options.instanceId,
    options.config,
  );
  const homePath = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
  const resolve: Effect.Effect<CodexEffectiveRuntime, ProviderSetupError> = Effect.fail(
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation: "runtime",
      detail: MANAGED_CODEX_DISABLED_DETAIL,
    }),
  );
  return { auth, resolve, installation, homePath, homeLayout };
});
