export type DeviceStreamStatus = "connecting" | "streaming" | "error";

export interface DeviceScreenSize {
  readonly width: number;
  readonly height: number;
  readonly orientation?: "portrait" | "landscape_left" | "landscape_right" | "portrait_upside_down";
}

export type DeviceHardwareButton = "home" | "back" | "recents" | "power" | "appSwitcher";

export interface DeviceStreamTarget {
  readonly [key: string]: unknown;
}

export interface DeviceStreamEvents {
  readonly [key: string]: unknown;
}

export interface DuoPanelSinks {
  readonly [key: string]: unknown;
}

export interface DeviceStreamClient {
  readonly close: () => void;
  readonly [key: string]: unknown;
}

export function createDeviceStreamClient(_target?: unknown, _events?: unknown): DeviceStreamClient {
  return { close: () => {} };
}
