/** Binary PTY WebSocket frame codec (`/ws/terminal`): 12-byte big-endian header + raw UTF-8 payload. */

export const TERMINAL_BINARY_HEADER_BYTES = 12;

export const TERMINAL_FRAME_TYPE = {
  output: 0x01,
  input: 0x02,
  resize: 0x03,
  control: 0x04,
  exited: 0x05,
} as const;

export type TerminalBinaryFrameType =
  (typeof TERMINAL_FRAME_TYPE)[keyof typeof TERMINAL_FRAME_TYPE];

export const TERMINAL_FRAME_FLAG = {
  live: 0x00,
  snapshot: 0x01,
} as const;

export interface TerminalBinaryFrame {
  readonly type: TerminalBinaryFrameType;
  readonly flags: number;
  readonly offset: number;
  readonly payload: Uint8Array;
}

const utf8Encoder = new TextEncoder();

export function encodeTerminalBinaryFrame(input: {
  readonly type: TerminalBinaryFrameType;
  readonly flags?: number;
  readonly offset?: number;
  readonly payload: Uint8Array | string;
}): Uint8Array<ArrayBuffer> {
  const payloadBytes =
    typeof input.payload === "string" ? utf8Encoder.encode(input.payload) : input.payload;
  const out = new Uint8Array(TERMINAL_BINARY_HEADER_BYTES + payloadBytes.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = input.type;
  out[1] = (input.flags ?? 0) & 0xff;
  const safeOffset = Math.max(0, Math.floor(input.offset ?? 0));
  view.setBigUint64(2, BigInt(safeOffset), false);
  view.setUint16(10, 0, false);
  out.set(payloadBytes, TERMINAL_BINARY_HEADER_BYTES);
  return out;
}

export function encodeTerminalResizeFrame(cols: number, rows: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(4);
  const view = new DataView(payload.buffer);
  view.setUint16(0, Math.max(1, Math.min(0xffff, Math.floor(cols))), false);
  view.setUint16(2, Math.max(1, Math.min(0xffff, Math.floor(rows))), false);
  return encodeTerminalBinaryFrame({
    type: TERMINAL_FRAME_TYPE.resize,
    payload,
  });
}

export const MAX_TERMINAL_BINARY_COLS = 500;
export const MAX_TERMINAL_BINARY_ROWS = 200;

export function decodeTerminalResizePayload(
  payload: Uint8Array,
): { readonly cols: number; readonly rows: number } | null {
  if (payload.byteLength !== 4) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const cols = view.getUint16(0, false);
  const rows = view.getUint16(2, false);
  if (cols < 1 || cols > MAX_TERMINAL_BINARY_COLS || rows < 1 || rows > MAX_TERMINAL_BINARY_ROWS) {
    return null;
  }
  return { cols, rows };
}

export function encodeTerminalExitedFrame(exitCode: number | null): Uint8Array {
  const payload = new Uint8Array(4);
  const view = new DataView(payload.buffer);
  view.setInt32(0, exitCode ?? -1, false);
  return encodeTerminalBinaryFrame({
    type: TERMINAL_FRAME_TYPE.exited,
    payload,
  });
}

export function decodeTerminalBinaryFrame(bytes: Uint8Array): TerminalBinaryFrame | null {
  if (bytes.byteLength < TERMINAL_BINARY_HEADER_BYTES) return null;
  const typeByte = bytes[0]!;
  if (
    typeByte !== TERMINAL_FRAME_TYPE.output &&
    typeByte !== TERMINAL_FRAME_TYPE.input &&
    typeByte !== TERMINAL_FRAME_TYPE.resize &&
    typeByte !== TERMINAL_FRAME_TYPE.control &&
    typeByte !== TERMINAL_FRAME_TYPE.exited
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[1]!;
  const offset = Number(view.getBigUint64(2, false));
  const payload = bytes.subarray(TERMINAL_BINARY_HEADER_BYTES);
  return { type: typeByte, flags, offset, payload };
}
