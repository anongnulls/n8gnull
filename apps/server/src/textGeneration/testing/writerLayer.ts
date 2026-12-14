import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../TextGeneration.ts";

// The provider registry is synthetic. Requests still use the real service, gate and selected writer.
export function writerLayer(
  writer: ProviderInstance["textGeneration"],
  overrides: Partial<ServerProvider> = {},
) {
  const instanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const instance: ProviderInstance = {
    instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: instanceId },
    displayName: undefined,
    enabled: true,
    snapshot: {
      getSnapshot: Effect.succeed<ServerProvider>({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...overrides,
      }),
    } as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: writer,
  };
  return TextGeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.die("do not enumerate accounts"),
          getInstance: (id) =>
            id === instanceId ? Effect.succeed(instance) : Effect.die("unexpected account"),
        }),
        ServerSettings.layerTest({
          providerInstances: { [instanceId]: { driver, enabled: true } },
          projectSettingsOverrides: {
            [ProjectId.make("disabled")]: {
              providerInstances: { [instanceId]: { enabled: false } },
            },
          },
        }),
        ProviderInstallationGate.layer,
      ),
    ),
  );
}
