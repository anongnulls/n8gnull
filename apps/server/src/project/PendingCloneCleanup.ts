// @effect-diagnostics-next-line nodeBuiltinImport:off -- Preserve full-width device and inode numbers.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Real paths use the host filesystem's separator.
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";

import { namedCloneChainMatches } from "../workspace/verifiedFiles.ts";

type Target = {
  path: string;
  canonical?: string;
  identity?: string;
  ancestors?: Set<string>;
};

type Reservation = Target & {
  kind: "cleanup" | "direct" | "project" | "tracked";
  owner?: object;
  boundParents?: readonly string[];
  pendingOwner?: object;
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

// Only the original worker may continue while its project deletion is
// uncommitted. A path, project ID or receipt cannot confer this exemption.
export const CurrentCloneOwner = Context.Reference<object | null>("t3/project/CurrentCloneOwner", {
  defaultValue: () => null,
});

function held(target: Target, kind: Reservation["kind"], owner: object | null = null) {
  for (const entry of reservations)
    if (entry.kind === kind && entry.pendingOwner !== owner && overlaps(entry, target)) return true;
  return false;
}

export function cleanupPending(path: string, identity?: string) {
  return held(identity === undefined ? { path } : { path, identity }, "cleanup");
}

export const cleanupPendingNow = (path: string, identity?: string) =>
  Effect.map(CurrentCloneOwner, (owner) =>
    held(identity === undefined ? { path } : { path, identity }, "cleanup", owner),
  );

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
  Effect.flatMap(CurrentCloneOwner, (owner) => {
    if (
      !Array.from(reservations).some(
        (entry) => entry.kind === "cleanup" && entry.pendingOwner !== owner,
      )
    )
      return Effect.succeed(false);
    if (held({ path }, "cleanup", owner)) return Effect.succeed(true);
    return resolveTarget(path).pipe(
      Effect.map((target) => !target || held(target, "cleanup", owner)),
    );
  });

export const reserveProjectRoot = Effect.fnUntraced(function* (path: string) {
  const owner = yield* CurrentCloneOwner;
  const target = yield* resolveTarget(path);
  return !target || held(target, "cleanup", owner) ? null : install({ ...target, kind: "project" });
});

function takeCleanup(target: Target, owner?: object, pendingDelete = false) {
  for (const entry of reservations) {
    if (owner && entry.owner === owner) {
      if (entry.replaced) return null;
      continue;
    }
    if (!entry.inactive && overlaps(target, entry)) return null;
  }
  return install({
    ...target,
    kind: "cleanup",
    ...(pendingDelete && owner ? { pendingOwner: owner } : {}),
  });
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
  pendingDelete = false,
) =>
  (pendingDelete ? Effect.interruptible(resolveTarget(path)) : resolveTarget(path)).pipe(
    Effect.map((target) =>
      target ? takeCleanup({ ...target, identity }, owner, pendingDelete) : null,
    ),
  );

export function reserveCleanup(path: string, identity: string) {
  const release = takeCleanup({ path, identity });
  if (!release) throw new Error("Cannot reserve an occupied checkout.");
  return release;
}

export function finishCheckout(owner: object) {
  for (const entry of reservations) {
    if (entry.owner === owner) entry.inactive = true;
    if (entry.pendingOwner === owner) delete entry.pendingOwner;
  }
}

function allowedClone(entry: Reservation, candidate: Target = entry) {
  for (const other of reservations)
    if (
      other !== entry &&
      !other.inactive &&
      other.kind !== "project" &&
      !(entry.owner && other.pendingOwner === entry.owner) &&
      overlaps(candidate, other)
    )
      return false;
  return true;
}

// Each open (including a fallback transport) has a separate traversal.
// Check each pinned parent before creating a missing child. At admission
// publish the leaf and its chain together, without an intervening await.
function cloneTraversal(entry: Reservation) {
  const ancestors = new Set<string>();
  const parents: string[] = [];
  return {
    parents,
    onParent(identity: string) {
      if (entry.boundParents && entry.boundParents[parents.length] !== identity)
        throw new Error("Clone destination moved.");
      parents.push(identity);
      ancestors.add(identity);
      if (!allowedClone(entry, { ...entry, ancestors }))
        throw new Error("Clone destination is in use.");
    },
    bind: Effect.fnUntraced(function* (identity: string) {
      if (entry.boundParents && entry.boundParents.length !== parents.length) return false;
      const matches = yield* Effect.tryPromise({
        try: (signal) => namedCloneChainMatches(entry.path, identity, parents, signal),
        catch: () => false as const,
      }).pipe(Effect.orElseSucceed(() => false));
      if (
        !matches ||
        !reservations.has(entry) ||
        entry.inactive ||
        !allowedClone(entry, { ...entry, identity, ancestors })
      )
        return false;
      entry.identity = identity;
      entry.boundParents = parents;
      entry.ancestors = ancestors;
      if (entry.owner) return true;
      // The old attempt must never reclaim a successor's files, even if
      // the direct clone exits before the original deletion probe settles.
      for (const other of reservations)
        if (other.inactive && overlaps(entry, other)) other.replaced = true;
      return true;
    }),
  };
}

export function reopenCloneDestination(path: string, identity: string, owner: object | null) {
  for (const entry of reservations)
    if (
      !entry.inactive &&
      entry.path === path &&
      entry.identity === identity &&
      (owner ? entry.kind === "tracked" && entry.owner === owner : entry.kind === "direct")
    )
      return cloneTraversal(entry);
  return null;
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
  return release ? cloneTraversal(entry) : null;
});
