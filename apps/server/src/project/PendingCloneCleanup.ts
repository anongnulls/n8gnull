// @effect-diagnostics-next-line nodeBuiltinImport:off -- Preserve full-width device and inode numbers.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Real paths use the host filesystem's separator.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";

type Target = {
  path: string;
  canonical?: string;
  identity?: string;
  ancestors?: Set<string>;
};

type Reservation = Target & {
  kind: "cleanup" | "direct" | "project" | "tracked";
  owner?: object;
  release?: () => void;
  inactive?: boolean;
  replaced?: boolean;
};

// Direct Git, registration and cleanup can run through different service
// instances. Resolve aliases first, then check and install in one JS turn.
const reservations = new Set<Reservation>();

function overlaps(a: Target, b: Target) {
  if (
    (a.identity && (a.identity === b.identity || b.ancestors?.has(a.identity))) ||
    (b.identity && a.ancestors?.has(b.identity))
  )
    return true;
  return [a.path, a.canonical].some(
    (left) =>
      left &&
      [b.path, b.canonical].some(
        (right) =>
          right &&
          (isSameOrInsideProjectPath(left, right) || isSameOrInsideProjectPath(right, left)),
      ),
  );
}

function install(entry: Reservation) {
  reservations.add(entry);
  entry.release = () => {
    reservations.delete(entry);
  };
  return entry.release;
}

function held(target: Target, kind: Reservation["kind"]) {
  for (const entry of reservations) if (entry.kind === kind && overlaps(entry, target)) return true;
  return false;
}

export function cleanupPending(path: string, identity?: string) {
  return held(identity === undefined ? { path } : { path, identity }, "cleanup");
}

// A fresh clone may have missing tail components. Retain the physical
// ancestors so a moved checkout cannot be addressed as a new subdirectory.
// Windows directory pins already deny renames of the original chain.
const resolveTarget = (path: string): Effect.Effect<Target | null> =>
  Effect.tryPromise({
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
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) return null;
          suffix.unshift(NodePath.basename(current));
          current = parent;
        }
      }
      const canonical = NodePath.join(current, ...suffix);
      const target: Target = { path, canonical };
      if (HostProcess.Platform.defaultValue() !== "win32") {
        target.ancestors = new Set();
        for (;;) {
          signal.throwIfAborted();
          const stat = await NodeFSP.stat(current, { bigint: true });
          const identity = `${stat.dev}:${stat.ino}`;
          if (current === canonical) target.identity = identity;
          else target.ancestors.add(identity);
          const parent = NodePath.dirname(current);
          if (parent === current) break;
          current = parent;
        }
      }
      return target;
    },
    catch: () => true as const,
  }).pipe(
    Effect.orElseSucceed(() => null),
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(null) }),
  );

export const cleanupPendingAtPath = (path: string): Effect.Effect<boolean> =>
  Effect.suspend(() => {
    if (!Array.from(reservations).some((entry) => entry.kind === "cleanup"))
      return Effect.succeed(false);
    if (cleanupPending(path)) return Effect.succeed(true);
    return resolveTarget(path).pipe(Effect.map((target) => !target || held(target, "cleanup")));
  });

export const reserveProjectRoot = (path: string) =>
  resolveTarget(path).pipe(
    Effect.map((target) =>
      !target || held(target, "cleanup") ? null : install({ ...target, kind: "project" }),
    ),
  );

function takeCleanup(target: Target, owner?: object) {
  for (const entry of reservations) {
    if (owner && entry.owner === owner) {
      if (entry.replaced) return null;
      continue;
    }
    if (!entry.inactive && overlaps(target, entry)) return null;
  }
  return install({ ...target, kind: "cleanup" });
}

export function ownsCleanup(release: () => void, path: string, identity: string) {
  for (const entry of reservations)
    if (
      entry.kind === "cleanup" &&
      entry.release === release &&
      entry.path === path &&
      entry.identity === identity
    )
      return true;
  return false;
}

export const tryReserveCleanup = (
  path: string,
  identity: string,
  owner?: object,
  cancellable = false,
) =>
  (cancellable ? Effect.interruptible(resolveTarget(path)) : resolveTarget(path)).pipe(
    Effect.map((target) => (target ? takeCleanup({ ...target, identity }, owner) : null)),
  );

export function reserveCleanup(path: string, identity: string) {
  const release = takeCleanup({ path, identity });
  if (!release) throw new Error("Cannot reserve an occupied checkout.");
  return release;
}

export function finishCheckout(owner: object) {
  for (const entry of reservations) if (entry.owner === owner) entry.inactive = true;
}

function allowedClone(entry: Reservation) {
  for (const other of reservations)
    if (other !== entry && !other.inactive && other.kind !== "project" && overlaps(entry, other))
      return false;
  return true;
}

export const reserveCloneDestination = Effect.fnUntraced(function* (path: string, owner?: object) {
  const target = yield* resolveTarget(path);
  if (!target) return null;
  const entry: Reservation = owner
    ? { ...target, kind: "tracked", owner }
    : { ...target, kind: "direct" };
  const release = yield* Effect.acquireRelease(
    Effect.sync(() => (allowedClone(entry) ? install(entry) : null)),
    (release) => Effect.sync(() => release?.()),
  );
  if (!release) return null;
  return {
    bind(identity: string) {
      entry.identity = identity;
      if (!allowedClone(entry)) return false;
      if (owner) return true;
      // The old attempt must never reclaim a successor's files, even if
      // the direct clone exits before the original deletion probe settles.
      for (const other of reservations)
        if (other.inactive && overlaps(entry, other)) other.replaced = true;
      return true;
    },
  };
});
