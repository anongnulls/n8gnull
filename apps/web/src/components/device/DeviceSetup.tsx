export const incompleteListings = (_state?: unknown): ReadonlyArray<never> => [];
export const isAndroidDiscoveryUncertain = (_state?: unknown): boolean => false;
export function deviceHubReadiness(_state?: unknown) {
  return { ready: false, busy: false, status: "disabled" as const };
}
export function platformSetupStatus(_state?: unknown, _platform?: string) {
  return { ready: false, busy: false, status: "disabled" as const };
}
export function DeviceSetup(_props: Record<string, unknown>): null {
  return null;
}
export function DeviceHubSetupStatus(_props: Record<string, unknown>): null {
  return null;
}
export function AgentDeviceSetupStatus(_props: Record<string, unknown>): null {
  return null;
}
