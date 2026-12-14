import { useAtomValue } from "@effect/atom-react";
import type {
  DesktopPreviewBridge,
  DesktopPreviewWebviewConfig,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { previewBridge } from "~/components/preview/previewBridge";
import { environmentCatalog } from "~/connection/catalog";

import { tunnelsEnvironmentLoopback } from "./browserTargetResolver";

const PREVIEW_CONFIG_STALE_TIME_MS = 5 * 60_000;
const PREVIEW_CONFIG_IDLE_TTL_MS = 10 * 60_000;

export class PreviewWebviewBridgeUnavailableError extends Schema.TaggedError<PreviewWebviewBridgeUnavailableError>()(
  "PreviewWebviewBridgeUnavailableError",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Desktop preview configuration is unavailable for environment "${this.environmentId}".`;
  }
}

export class PreviewWebviewConfigLoadError extends Schema.TaggedError<PreviewWebviewConfigLoadError>()(
  "PreviewWebviewConfigLoadError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to load desktop preview configuration for environment "${this.environmentId}".`;
  }
}

export const PreviewWebviewConfigError = Schema.Union([
  PreviewWebviewBridgeUnavailableError,
  PreviewWebviewConfigLoadError,
]);
export type PreviewWebviewConfigError = typeof PreviewWebviewConfigError.Type;

type PreviewConfigBridge = Pick<DesktopPreviewBridge, "getPreviewConfig">;

export interface PreviewWebviewConfigOptions {
  readonly threadId?: ThreadId;
  readonly serverDriven?: boolean;
}

const loadPreviewWebviewConfig = (
  environmentId: EnvironmentId,
  profileId: string | undefined,
  tunnelLoopback: boolean,
  options?: PreviewWebviewConfigOptions,
  bridge: PreviewConfigBridge | null = previewBridge,
): Effect.Effect<DesktopPreviewWebviewConfig, PreviewWebviewConfigError> => {
  if (bridge === null) {
    return Effect.fail(new PreviewWebviewBridgeUnavailableError({ environmentId }));
  }

  return Effect.tryPromise({
    try: () =>
      options?.serverDriven === true
        ? bridge.getPreviewConfig(environmentId, profileId, tunnelLoopback, {
            ...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
            serverDriven: true,
          })
        : bridge.getPreviewConfig(environmentId, profileId, tunnelLoopback),
    catch: (cause) => new PreviewWebviewConfigLoadError({ environmentId, cause }),
  });
};

const configKey = (
  environmentId: EnvironmentId,
  profileId: string | undefined,
  options?: PreviewWebviewConfigOptions,
): string =>
  JSON.stringify([
    environmentId,
    profileId ?? "",
    options?.serverDriven === true ? 1 : 0,
    options?.serverDriven === true ? (options.threadId ?? "") : "",
  ]);

const parseConfigKey = (
  key: string,
): {
  environmentId: EnvironmentId;
  profileId?: string;
  options?: PreviewWebviewConfigOptions;
} => {
  const [environmentId, profileId, serverDrivenFlag, threadId] = JSON.parse(key) as [
    EnvironmentId,
    string,
    number,
    string,
  ];
  const serverDriven = serverDrivenFlag === 1;
  return {
    environmentId,
    ...(profileId === "" ? {} : { profileId }),
    ...(serverDriven
      ? {
          options: {
            serverDriven: true,
            ...(threadId !== "" ? { threadId: threadId as ThreadId } : {}),
          },
        }
      : {}),
  };
};

const previewWebviewConfigAtom = Atom.family((key: string) => {
  const { environmentId, profileId, options } = parseConfigKey(key);
  // The catalog knows the target before the environment connects, and a change re-routes the partition.
  return Atom.make((get) =>
    loadPreviewWebviewConfig(
      environmentId,
      profileId,
      tunnelsEnvironmentLoopback(
        get(environmentCatalog.catalogValueAtom).entries.get(environmentId)?.target,
      ),
      options,
    ),
  ).pipe(
    Atom.swr({
      staleTime: PREVIEW_CONFIG_STALE_TIME_MS,
      revalidateOnMount: true,
    }),
    Atom.setIdleTTL(PREVIEW_CONFIG_IDLE_TTL_MS),
    Atom.withLabel(`preview:webview-config:${key}`),
  );
});

export function usePreviewWebviewConfig(
  environmentId: EnvironmentId,
  profileId?: string,
  options?: PreviewWebviewConfigOptions,
): DesktopPreviewWebviewConfig | null {
  const result = useAtomValue(
    previewWebviewConfigAtom(configKey(environmentId, profileId, options)),
  );
  return AsyncResult.getOrElse(result, () => null);
}
