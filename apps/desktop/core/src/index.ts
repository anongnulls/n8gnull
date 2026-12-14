/* 100% static, async_free, SC4013 poison-proof scriptc native core for n8gnull Desktop. */

import type { DesktopShellState, PreviewTabEntry, ShellAction } from "./types.ts";
export type { DesktopShellState, PreviewTabEntry, ShellAction } from "./types.ts";

function defaultState(): DesktopShellState {
  return {
    version: 1,
    revision: 1,
    localEnvironmentEnabled: true,
    serverPort: 0,
    bounds: {
      width: 1380,
      height: 880,
      zoomFactor: 1,
    },
    tabs: [],
  };
}

let state: DesktopShellState = defaultState();

export function init(): DesktopShellState {
  state = defaultState();
  return state;
}

export function getStateJson(): string {
  return JSON.stringify(state);
}

export function resetStateJson(): string {
  state = defaultState();
  return JSON.stringify(state);
}

function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  if (z < 0.5) return 0.5;
  if (z > 3) return 3;
  return Math.round(z * 100) / 100;
}

function applyAction(action: ShellAction): void {
  if (action.kind === "server.set_port") {
    if (Number.isInteger(action.port) && action.port > 0 && action.port <= 65535) {
      state.serverPort = action.port;
      state.revision += 1;
    }
    return;
  }
  if (action.kind === "window.set_bounds") {
    if (Number.isFinite(action.width) && action.width >= 640) {
      state.bounds.width = Math.round(action.width);
    }
    if (Number.isFinite(action.height) && action.height >= 420) {
      state.bounds.height = Math.round(action.height);
    }
    state.revision += 1;
    return;
  }
  if (action.kind === "window.set_zoom") {
    state.bounds.zoomFactor = clampZoom(action.zoomFactor);
    state.revision += 1;
    return;
  }
  if (action.kind === "local_env.set_enabled") {
    state.localEnvironmentEnabled = action.enabled;
    state.revision += 1;
    return;
  }
  if (action.kind === "preview.upsert") {
    const tabId = action.tabId.trim();
    if (tabId.length === 0) return;
    let found = false;
    for (let i = 0; i < state.tabs.length; i++) {
      const existing = state.tabs[i];
      if (existing !== undefined && existing.tabId === tabId) {
        existing.url = action.url;
        existing.title = action.title;
        existing.visible = action.visible;
        found = true;
        break;
      }
    }
    if (!found) {
      const entry: PreviewTabEntry = {
        tabId,
        url: action.url,
        title: action.title,
        zoomFactor: 1,
        visible: action.visible,
      };
      state.tabs.push(entry);
    }
    state.revision += 1;
    return;
  }
  if (action.kind === "preview.remove") {
    const next: PreviewTabEntry[] = [];
    for (let i = 0; i < state.tabs.length; i++) {
      const existing = state.tabs[i];
      if (existing !== undefined && existing.tabId !== action.tabId) {
        next.push(existing);
      }
    }
    state.tabs = next;
    state.revision += 1;
  }
}

export function update(model: DesktopShellState, msg: ShellAction): DesktopShellState {
  state = model;
  applyAction(msg);
  return state;
}

export function dispatchJson(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as ShellAction;
    if (parsed !== null && typeof parsed === "object" && typeof parsed.kind === "string") {
      applyAction(parsed);
    }
  } catch {
    // SC4013 poison-proof: malformed JSON leaves state untouched
  }
  return JSON.stringify(state);
}

export function buildBackendBootstrapJson(
  port: number,
  host: string,
  t3Home: string,
  token: string,
): string {
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3773;
  const safeHost = host.trim().length > 0 ? host.trim() : "127.0.0.1";
  const payload = {
    mode: "desktop",
    noBrowser: true,
    port: safePort,
    t3Home,
    host: safeHost,
    shellEnvironmentPrepared: true,
    desktopBootstrapToken: token,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  };
  return JSON.stringify(payload);
}

export function normalizePreviewUrl(rawUrl: string): string {
  const s = rawUrl.trim();
  if (s.length === 0 || s === "about:blank") return "about:blank";
  const lower = s.toLowerCase();
  if (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("file://") ||
    lower.startsWith("about:")
  ) {
    return s;
  }
  if (lower.startsWith("localhost") || lower.startsWith("127.0.0.1") || lower.startsWith("[::1]")) {
    return "http://" + s;
  }
  return "https://" + s;
}
