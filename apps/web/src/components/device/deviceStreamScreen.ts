import type { DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

export const deviceScreenKey = (environmentId: EnvironmentId, hostId: string, deviceId: string) =>
  `${environmentId}\u0000${hostId}\u0000${deviceId}`;

export const deviceStreamScreenAtom = Atom.family((viewId: string) =>
  Atom.make<DeviceScreenSize | null>(null).pipe(Atom.withLabel(`device-stream-screen:${viewId}`)),
);
