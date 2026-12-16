import { expect, it, vi } from "vite-plus/test";

import { serveWorker } from "./worker-rpc";

it("dispatches registered worker methods without exposing the object prototype", async () => {
  const worker = new EventTarget();
  const postMessage = vi.fn();
  vi.stubGlobal("self", Object.assign(worker, { postMessage }));
  try {
    serveWorker<{ preview: { input: string; output: string } }>({ preview: (text) => text });
    for (const [id, method] of ["constructor", "toString", ["preview"], "preview"].entries()) {
      worker.dispatchEvent(new MessageEvent("message", { data: { id, method, input: "ok" } }));
    }
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(4));
    expect(postMessage.mock.calls.map(([reply]) => reply)).toMatchObject([
      { id: 0, ok: false },
      { id: 1, ok: false },
      { id: 2, ok: false, message: "Invalid method" },
      { id: 3, ok: true, value: "ok" },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
