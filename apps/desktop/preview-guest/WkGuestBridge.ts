type GuestListener = (event: unknown, ...args: unknown[]) => void;

const listeners = new Map<string, Set<GuestListener>>();

function postToNativeHost(channel: string, args: ReadonlyArray<unknown>): void {
  try {
    const win = window as unknown as {
      webkit?: {
        messageHandlers?: {
          t3Guest?: { postMessage(message: string): void };
        };
      };
    };
    win.webkit?.messageHandlers?.t3Guest?.postMessage(JSON.stringify({ channel, args }));
  } catch {
    // Ignore when running outside native WKWebView host.
  }
}

(
  window as unknown as {
    __t3GuestReceive?: (channel: string, ...args: unknown[]) => void;
  }
).__t3GuestReceive = (channel: string, ...args: unknown[]) => {
  const set = listeners.get(channel);
  if (!set) return;
  for (const listener of Array.from(set)) {
    try {
      listener({}, ...args);
    } catch {
      // Keep other listeners isolated.
    }
  }
};

export const ipcRenderer = {
  on(channel: string, listener: GuestListener): void {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(listener);
  },
  off(channel: string, listener: GuestListener): void {
    listeners.get(channel)?.delete(listener);
  },
  send(channel: string, ...args: unknown[]): void {
    postToNativeHost(channel, args);
  },
  sendToHost(channel: string, ...args: unknown[]): void {
    postToNativeHost(channel, args);
  },
};
