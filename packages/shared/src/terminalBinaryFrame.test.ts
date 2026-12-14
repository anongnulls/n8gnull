import { describe, expect, it } from "vite-plus/test";
import {
  TERMINAL_BINARY_HEADER_BYTES,
  TERMINAL_FRAME_FLAG,
  TERMINAL_FRAME_TYPE,
  decodeTerminalBinaryFrame,
  decodeTerminalResizePayload,
  encodeTerminalBinaryFrame,
  encodeTerminalExitedFrame,
  encodeTerminalResizeFrame,
} from "./terminalBinaryFrame.ts";

describe("terminalBinaryFrame", () => {
  it("round-trips binary PTY output without JSON escaping overhead", () => {
    const ansiFlood = "\x1b[38;2;217;83;60m\x1b[1mUrushi\x1b[0m ".repeat(64);
    const rawUtf8 = new TextEncoder().encode(ansiFlood);
    const jsonEscapedBytes = new TextEncoder().encode(
      JSON.stringify({ data: ansiFlood }),
    ).byteLength;

    const frame = encodeTerminalBinaryFrame({
      type: TERMINAL_FRAME_TYPE.output,
      flags: TERMINAL_FRAME_FLAG.live,
      offset: 123456,
      payload: rawUtf8,
    });

    // Binary framing avoids 6x \u001b JSON expansion on ANSI escape-heavy output.
    expect(frame.byteLength).toBe(TERMINAL_BINARY_HEADER_BYTES + rawUtf8.byteLength);
    expect(frame.byteLength).toBeLessThan(jsonEscapedBytes);

    const decoded = decodeTerminalBinaryFrame(frame);
    expect(decoded).not.toBeNull();
    expect(decoded!.type).toBe(TERMINAL_FRAME_TYPE.output);
    expect(decoded!.flags).toBe(TERMINAL_FRAME_FLAG.live);
    expect(decoded!.offset).toBe(123456);
    expect(new TextDecoder().decode(decoded!.payload)).toBe(ansiFlood);
  });

  it("encodes and decodes resize and exit control frames cleanly", () => {
    const resizeFrame = encodeTerminalResizeFrame(250, 80);
    const decodedResize = decodeTerminalBinaryFrame(resizeFrame);
    expect(decodedResize?.type).toBe(TERMINAL_FRAME_TYPE.resize);
    expect(decodeTerminalResizePayload(decodedResize!.payload)).toEqual({ cols: 250, rows: 80 });

    const exitFrame = encodeTerminalExitedFrame(0);
    const decodedExit = decodeTerminalBinaryFrame(exitFrame);
    expect(decodedExit?.type).toBe(TERMINAL_FRAME_TYPE.exited);
    expect(
      new DataView(
        decodedExit!.payload.buffer,
        decodedExit!.payload.byteOffset,
        decodedExit!.payload.byteLength,
      ).getInt32(0, false),
    ).toBe(0);
  });

  it("rejects truncated, unknown-type, or out-of-bounds resize frames", () => {
    expect(decodeTerminalBinaryFrame(new Uint8Array(4))).toBeNull();
    const bad = new Uint8Array(TERMINAL_BINARY_HEADER_BYTES);
    bad[0] = 0x99;
    expect(decodeTerminalBinaryFrame(bad)).toBeNull();
    expect(decodeTerminalResizePayload(new Uint8Array([0, 0, 0, 24]))).toBeNull();
    expect(decodeTerminalResizePayload(new Uint8Array([0xff, 0xff, 0, 24]))).toBeNull();
    expect(decodeTerminalResizePayload(new Uint8Array([0, 80, 0, 24, 1]))).toBeNull();
  });
});
