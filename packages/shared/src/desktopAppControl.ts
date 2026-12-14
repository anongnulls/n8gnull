import { sha256 } from "@noble/hashes/sha2";

export interface DesktopAppControlAddress {
  readonly address: string;
  readonly directory: string | null;
}

function shortHash(value: string): string {
  return Array.from(sha256(new TextEncoder().encode(value)).slice(0, 12), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Hash state directories to stay within Unix socket path limits. */
export function resolveDesktopAppControlAddress(input: {
  readonly stateDir: string;
  readonly platform: NodeJS.Platform;
  readonly tempDir: string;
  readonly userId: number | undefined;
  readonly joinPath: (...segments: readonly string[]) => string;
  readonly runtimeDir?: string | undefined;
}): DesktopAppControlAddress {
  const stateHash = shortHash(input.stateDir);
  if (input.platform === "win32") {
    return {
      address: `\\\\.\\pipe\\n8gnull-app-${stateHash}`,
      directory: null,
    };
  }

  const userKey =
    input.userId === undefined ? shortHash(input.stateDir).slice(0, 12) : input.userId;
  const socketName = `${stateHash}.sock`;
  const maxPathBytes = input.platform === "linux" ? 107 : 103;
  const fits = (dir: string) =>
    new TextEncoder().encode(input.joinPath(dir, socketName)).byteLength <= maxPathBytes;

  // On Linux, prefer per-user 0700 $XDG_RUNTIME_DIR/n8gnull to avoid shared /tmp squatting.
  const xdgRuntimeDir =
    input.runtimeDir ??
    (input.platform === "linux" && typeof process !== "undefined"
      ? process.env.XDG_RUNTIME_DIR
      : undefined);
  if (input.platform === "linux" && xdgRuntimeDir && xdgRuntimeDir.trim().length > 0) {
    const runtimeCandidate = input.joinPath(xdgRuntimeDir.trim(), "n8gnull");
    if (fits(runtimeCandidate)) {
      return {
        address: input.joinPath(runtimeCandidate, socketName),
        directory: runtimeCandidate,
      };
    }
  }

  // Prefer per-user stateDir/run when it fits inside Unix socket path limits.
  const stateRunCandidate = input.joinPath(input.stateDir, "run");
  if (fits(stateRunCandidate)) {
    return {
      address: input.joinPath(stateRunCandidate, socketName),
      directory: stateRunCandidate,
    };
  }

  let directory = input.joinPath(input.tempDir, `n8gnull-${userKey}`);
  if (!fits(directory)) {
    directory = input.joinPath("/tmp", `n8gnull-${userKey}`);
  }
  return {
    address: input.joinPath(directory, socketName),
    directory,
  };
}
