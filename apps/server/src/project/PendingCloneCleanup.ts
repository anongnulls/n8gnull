// @effect-diagnostics-next-line nodeBuiltinImport:off -- Preserve full-width device and inode numbers.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Real paths use the host filesystem's separator.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";

// Clone actions, direct Git requests and ordinary project registration can
// address the same filesystem through different service instances. Keep a
// reservation until the worker actually exits, even after its caller times out.
const pending = new Set<{ path: string; identity: string }>();

export const hasPendingCleanup = () => pending.size !== 0;

export function reserveCleanup(path: string, identity: string) {
  const reservation = { path, identity };
  pending.add(reservation);
  return () => {
    pending.delete(reservation);
  };
}

export function cleanupPending(path: string, identity?: string) {
  for (const entry of pending) {
    if (
      entry.identity === identity ||
      isSameOrInsideProjectPath(entry.path, path) ||
      isSameOrInsideProjectPath(path, entry.path)
    )
      return true;
  }
  return false;
}

// Check the physical ancestors, including a moved checkout now addressed
// through another path. A fresh clone may have missing tail components.
// Windows pins already deny renames of the original directory chain.
export const cleanupPendingAtPath = (path: string): Effect.Effect<boolean> =>
  Effect.suspend(() => {
    if (!hasPendingCleanup()) return Effect.succeed(false);
    if (cleanupPending(path)) return Effect.succeed(true);
    return Effect.tryPromise({
      try: async (signal) => {
        let current = NodePath.resolve(path);
        const suffix: string[] = [];
        for (;;) {
          signal.throwIfAborted();
          try {
            current = await NodeFSP.realpath(current);
            break;
          } catch (error) {
            const parent = NodePath.dirname(current);
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current)
              return true;
            suffix.unshift(NodePath.basename(current));
            current = parent;
          }
        }
        const canonical = NodePath.join(current, ...suffix);
        if (cleanupPending(canonical)) return true;
        if (HostProcess.Platform.defaultValue() !== "win32") {
          for (;;) {
            signal.throwIfAborted();
            const stat = await NodeFSP.stat(current, { bigint: true });
            for (const entry of pending)
              if (entry.identity === `${stat.dev}:${stat.ino}`) return true;
            const parent = NodePath.dirname(current);
            if (parent === current) break;
            current = parent;
          }
        }
        return cleanupPending(path) || cleanupPending(canonical);
      },
      catch: () => true as const,
    }).pipe(
      Effect.orElseSucceed(() => true),
      Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(true) }),
    );
  });
