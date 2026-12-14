import type { DesktopPreviewRecordingInput } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createRecordingCompositor } from "./recordingCompositor";

const paintSource = (canvas: HTMLCanvasElement, color: string) => {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Source canvas is unavailable.");
  context.fillStyle = color;
  context.fillRect(0, 0, canvas.width, canvas.height);
};

const samplePixel = (video: HTMLVideoElement, x: number, y: number) => {
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Sample canvas is unavailable.");
  context.drawImage(video, 0, 0);
  return Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3));
};

describe("recording compositor", () => {
  it("repaints held keys and clicks with the live palette while retaining source colors", async () => {
    using cleanup = new DisposableStack();
    const root = document.documentElement;
    const previousTheme = root.dataset.themeId;
    const wasDark = root.classList.contains("dark");
    cleanup.defer(() => {
      if (previousTheme === undefined) delete root.dataset.themeId;
      else root.dataset.themeId = previousTheme;
      root.classList.toggle("dark", wasDark);
    });
    const palette = document.head.appendChild(document.createElement("style"));
    palette.textContent = `
      :root { --gnull-fg-strong: black; --gnull-bg: white; --primary: var(--gnull-fg-strong); --primary-foreground: var(--gnull-bg); }
      :root.dark { --gnull-fg-strong: white; --gnull-bg: black; }
      :root[data-theme-id="ocean"] { --primary: blue; }
    `;
    cleanup.defer(() => palette.remove());
    delete root.dataset.themeId;
    root.classList.remove("dark");
    const source = document.createElement("canvas");
    source.width = 320;
    source.height = 180;
    paintSource(source, "red");
    const sourceStream = source.captureStream(30);
    cleanup.defer(() => sourceStream.getTracks().forEach((track) => track.stop()));
    let emit: (input: DesktopPreviewRecordingInput) => void = () => {};
    const compositor = await createRecordingCompositor(
      sourceStream,
      { showKeyPresses: true, showMousePresses: true, frameRate: 30 },
      (listener) => {
        emit = listener;
        return () => {};
      },
    );
    cleanup.defer(compositor.dispose);
    const [track] = compositor.stream.getVideoTracks();
    if (!(track instanceof CanvasCaptureMediaStreamTrack)) throw new Error("Missing video canvas");
    const context = track.canvas.getContext("2d");
    if (!context) throw new Error("Missing video context");
    const pixel = (x: number, y: number) =>
      Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3));
    emit({ type: "key", label: "M", held: true, width: 320 });
    emit({ type: "pointer", phase: "down", x: 40, y: 40, width: 320, height: 180 });
    const expectNeutral = (value: number) =>
      vi.waitFor(() => {
        expect(pixel(160, 108)).toEqual([value, value, value]);
        expect(pixel(40, 20)).toEqual([value, value, value]);
        expect(pixel(10, 10)).toEqual([255, 0, 0]);
        expect(
          context
            .getImageData(145, 118, 30, 24)
            .data.some((channel, index) => index % 4 === 0 && Math.abs(channel - value) > 200),
        ).toBe(true);
      });
    await expectNeutral(0);
    root.classList.add("dark");
    await expectNeutral(255);
    root.dataset.themeId = "ocean";
    await vi.waitFor(() => {
      expect(pixel(40, 20)[2]).toBeGreaterThan(180);
      expect(pixel(160, 108)).toEqual([0, 0, 255]);
    });
    delete root.dataset.themeId;
    await expectNeutral(255);
    emit({ type: "clear" });
    await vi.waitFor(() => expect(pixel(160, 108)).toEqual([255, 0, 0]));
  });

  it("keeps the starting size and letterboxes a resized source", async () => {
    const source = document.createElement("canvas");
    source.width = 320;
    source.height = 180;
    paintSource(source, "#f00");
    const sourceStream = source.captureStream(30);
    const compositor = await createRecordingCompositor(
      sourceStream,
      { showKeyPresses: false, showMousePresses: false, frameRate: 30 },
      () => () => {},
    );
    const output = document.createElement("video");
    output.muted = true;
    output.srcObject = compositor.stream;
    try {
      await output.play();
      await vi.waitFor(() => {
        expect([output.videoWidth, output.videoHeight]).toEqual([320, 180]);
        expect(samplePixel(output, 160, 90)).toEqual([255, 0, 0]);
      });

      source.width = 90;
      source.height = 160;
      paintSource(source, "#0f0");

      await vi.waitFor(() => {
        paintSource(source, "#0f0");
        expect(samplePixel(output, 160, 90)).toEqual([0, 255, 0]);
      });
      expect([output.videoWidth, output.videoHeight]).toEqual([320, 180]);
      expect(samplePixel(output, 10, 90)).toEqual([0, 0, 0]);
    } finally {
      output.srcObject = null;
      compositor.dispose();
      for (const track of sourceStream.getTracks()) track.stop();
    }
  });
});
