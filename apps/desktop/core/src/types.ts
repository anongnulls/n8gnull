/* Erased types for the 100% static scriptc desktop shell core. */

export interface WindowBounds {
  width: number;
  height: number;
  zoomFactor: number;
}

export interface PreviewTabEntry {
  tabId: string;
  url: string;
  title: string;
  zoomFactor: number;
  visible: boolean;
}

export interface DesktopShellState {
  version: number;
  revision: number;
  localEnvironmentEnabled: boolean;
  serverPort: number;
  bounds: WindowBounds;
  tabs: PreviewTabEntry[];
}

export type ShellAction =
  | { kind: "server.set_port"; port: number }
  | { kind: "window.set_bounds"; width: number; height: number }
  | { kind: "window.set_zoom"; zoomFactor: number }
  | { kind: "local_env.set_enabled"; enabled: boolean }
  | { kind: "preview.upsert"; tabId: string; url: string; title: string; visible: boolean }
  | { kind: "preview.remove"; tabId: string };
