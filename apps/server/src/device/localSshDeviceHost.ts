import type { DeviceHostConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export function isLocalSshDeviceHost(_host: unknown): boolean {
  return false;
}

export function remoteSshDeviceHosts(
  _hosts: ReadonlyArray<DeviceHostConfig>,
): Effect.Effect<ReadonlyArray<never>> {
  return Effect.succeed([]);
}
