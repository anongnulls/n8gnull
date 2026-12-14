import {
  TERMINAL_FRAME_FLAG,
  TERMINAL_FRAME_TYPE,
  decodeTerminalBinaryFrame,
  encodeTerminalBinaryFrame,
  encodeTerminalResizeFrame,
} from "@t3tools/shared/terminalBinaryFrame";

export interface BinaryTerminalTransportCallbacks {
  readonly onOutputBytes: (bytes: Uint8Array, offset: number, isSnapshot: boolean) => void;
  readonly onExited?: (exitCode: number) => void;
  readonly onControl?: (event: Record<string, unknown>) => void;
  readonly onClose?: () => void;
}

export interface BinaryTerminalTransportHandle {
  readonly sendInput: (data: string | Uint8Array) => void;
  readonly sendResize: (cols: number, rows: number) => void;
  readonly close: () => void;
}

export interface BinaryTerminalSurfaceTarget {
  readonly write: (data: string | Uint8Array) => void;
  readonly resetAndWrite: (data: string | Uint8Array) => void;
}

export function buildBinaryTerminalUrl(input: {
  readonly wsBaseUrl: string;
  readonly threadId: string;
  readonly terminalId: string;
  readonly cwd?: string;
  readonly cols?: number;
  readonly rows?: number;
}): string {
  const url = new URL("/ws/terminal", input.wsBaseUrl);
  url.searchParams.set("threadId", input.threadId);
  url.searchParams.set("terminalId", input.terminalId);
  if (input.cwd) url.searchParams.set("cwd", input.cwd);
  if (input.cols !== undefined) url.searchParams.set("cols", String(Math.floor(input.cols)));
  if (input.rows !== undefined) url.searchParams.set("rows", String(Math.floor(input.rows)));
  return url.toString();
}

/**
 * Connects directly to `/ws/terminal` binary PTY WebSocket, delivering raw UTF-8 `Uint8Array`
 * chunks to `GhosttyTerminalCore.write(bytes)` with zero JSON escape overhead or UTF-16 transcoding.
 */
export function connectBinaryTerminalStream(
  url: string,
  callbacks: BinaryTerminalTransportCallbacks,
): BinaryTerminalTransportHandle {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const decoder = new TextDecoder();

  ws.onmessage = (event) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    const frame = decodeTerminalBinaryFrame(new Uint8Array(event.data));
    if (!frame) return;
    if (frame.type === TERMINAL_FRAME_TYPE.output) {
      callbacks.onOutputBytes(
        frame.payload,
        frame.offset,
        (frame.flags & TERMINAL_FRAME_FLAG.snapshot) !== 0,
      );
    } else if (frame.type === TERMINAL_FRAME_TYPE.exited && frame.payload.byteLength >= 4) {
      const code = new DataView(
        frame.payload.buffer,
        frame.payload.byteOffset,
        frame.payload.byteLength,
      ).getInt32(0, false);
      callbacks.onExited?.(code);
    } else if (frame.type === TERMINAL_FRAME_TYPE.control) {
      try {
        callbacks.onControl?.(JSON.parse(decoder.decode(frame.payload)) as Record<string, unknown>);
      } catch {
        // Ignore malformed control metadata.
      }
    }
  };
  ws.onclose = () => callbacks.onClose?.();

  return {
    sendInput: (data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        encodeTerminalBinaryFrame({
          type: TERMINAL_FRAME_TYPE.input,
          payload: data,
        }),
      );
    },
    sendResize: (cols, rows) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(encodeTerminalResizeFrame(cols, rows));
    },
    close: () => {
      ws.close();
    },
  };
}

/** Binds a live `/ws/terminal` binary WebSocket directly to a Ghostty surface target. */
export function attachBinaryTerminalToSurface(
  url: string,
  surface: BinaryTerminalSurfaceTarget,
  callbacks?: Omit<BinaryTerminalTransportCallbacks, "onOutputBytes">,
): BinaryTerminalTransportHandle {
  return connectBinaryTerminalStream(url, {
    ...callbacks,
    onOutputBytes: (bytes, _offset, isSnapshot) => {
      if (isSnapshot) {
        surface.resetAndWrite(bytes);
      } else {
        surface.write(bytes);
      }
    },
  });
}
