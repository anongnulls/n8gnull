import { expect, it, vi } from "vite-plus/test";

import { readMediaPng, videoSourceUrl } from "./mediaContent";

it("accepts playback URLs but rejects executable and ambiguous sources", () => {
  expect(videoSourceUrl("/asset/clip.mp4")).toBe("/asset/clip.mp4");
  expect(videoSourceUrl("https://example.com/clip")).toBe("https://example.com/clip");
  expect(videoSourceUrl("blob:https://example.com/id")).toBe("blob:https://example.com/id");
  expect(videoSourceUrl("data:video/mp4,")).toBe("data:video/mp4,");
  for (const value of [
    "javascript:void(0)",
    "java\nscript:void(0)",
    "data:text/html,",
    "/\\other",
    "file:///test",
  ]) {
    expect(videoSourceUrl(value)).toBeNull();
  }
});

it("serializes workspace paths without turning normalized paths into authorities", () => {
  expect(videoSourceUrl("/asset/dir/../my clip.mp4?token=a%2Fb#t=1")).toBe(
    "/asset/my%20clip.mp4?token=a%2Fb#t=1",
  );
  expect(videoSourceUrl("/asset/..//another.example/file")).toBeNull();
  vi.stubGlobal("document", { baseURI: "app://desktop/path/thread?mode=play" });
  try {
    expect(videoSourceUrl("./my clip.mp4")).toBe("/path/my%20clip.mp4");
    expect(videoSourceUrl("#t=1")).toBe("/path/thread?mode=play#t=1");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("validates playback on browsers without URL.parse", () => {
  using parse = vi.spyOn(URL, "parse").mockImplementation(() => {
    throw new Error("URL.parse unavailable");
  });
  expect(videoSourceUrl("/asset/clip.mp4")).toBe("/asset/clip.mp4");
  expect(videoSourceUrl("https://example.com/clip")).toBe("https://example.com/clip");
  expect(videoSourceUrl("javascript:void(0)")).toBeNull();
  expect(videoSourceUrl("/\\other")).toBeNull();
  expect(parse).not.toHaveBeenCalled();
});

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

it("copies a data URL image without fetching it", async () => {
  // The desktop renderer's connect-src rejects data: URLs the way fetch rejects a CORS failure.
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const src = `data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`;

  const png = await readMediaPng(src);

  expect(fetch).not.toHaveBeenCalled();
  expect(png.type).toBe("image/png");
  expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
});

it("reads media the renderer cannot fetch through the desktop main process", async () => {
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const readMedia = vi.fn().mockResolvedValue({
    status: 200,
    mimeType: "image/png",
    data: new Uint8Array(PNG_BYTES),
  });
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const png = await readMediaPng("https://example.com/image.png");

    expect(fetch).toHaveBeenCalledOnce();
    expect(readMedia).toHaveBeenCalledWith("https://example.com/image.png");
    expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
  } finally {
    vi.unstubAllGlobals();
  }
});
