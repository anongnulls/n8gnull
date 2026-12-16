import {
  CommandId,
  type OrchestrationProjectShell,
  PROJECT_TRACKED_FOLDERS_MAX,
  ProjectId,
  type Project,
  type ProjectCloneCleanup,
  type ProjectCleanupStatus,
  type ProjectCreatePayload,
  type ProjectTrackedFolder,
  type ProjectUpdatePayload,
  type ProjectSnapshot,
  type ThreadId,
  type SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import { isWslSharePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { withCommandMetrics } from "../observability/Metrics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import type { ProjectCommandReceiptV2 } from "../orchestration-v2/CommandReceiptStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  decodeProjectCommandRejection,
  encodeProjectCommandRejection,
  planProjectCommand,
  type ProjectCommand,
} from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import * as ServerSettings from "../serverSettings.ts";
import { deletedProjectOverridePatch } from "../provider/ProjectSettingsOverrideSweep.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as ProcessRunner from "../processRunner.ts";
import { cleanupPending, cleanupPendingAtPath, reserveProjectRoot } from "./PendingCloneCleanup.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import { selectsCloneSubdirectory } from "./cloneSubdirectory.ts";
import { makeIsWorktreeContainer } from "./worktreeContainer.ts";
import {
  isMissingOrDisallowedDirectory,
  namedCheckoutMatches,
  namedDirectoryMatches,
  openPinnedDirectory,
} from "../workspace/verifiedFiles.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  discoverFolders,
  mergeProjectFolders,
  projectFolders,
  sameProjectFolders,
} from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

export interface ProjectCreateInput extends ProjectCreatePayload {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

export interface ProjectUpdateInput extends ProjectUpdatePayload {
  readonly expectedMissingWorkspaceRoot?: string;
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  /** Added to, and removed by path from, the list the project has when the update commits. */
  readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
  readonly untrackFolders?: ReadonlyArray<string> | undefined;
}

export interface ProjectBootstrapInput extends ProjectCreateInput {}

export interface ProjectDeleteInput {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly force?: boolean;
}

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} was not found.`;
  }
}

export class ProjectConflictError extends Schema.TaggedError<ProjectConflictError>()(
  "ProjectConflictError",
  {
    projectId: ProjectId,
    workspaceRoot: Schema.String,
    conflictingProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Workspace ${this.workspaceRoot} already belongs to project ${this.conflictingProjectId}.`;
  }
}

export class ProjectNotEmptyError extends Schema.TaggedError<ProjectNotEmptyError>()(
  "ProjectNotEmptyError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} is not empty.`;
  }
}

/** A change the project's rules refuse, such as an invalid script ID: the caller's input is wrong, nothing failed. */
export class ProjectInvalidError extends Schema.TaggedError<ProjectInvalidError>()(
  "ProjectInvalidError",
  {
    projectId: ProjectId,
    detail: Schema.String,
    reason: Schema.optionalKey(Schema.Literal("clone-attempt-changed")),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ProjectOperationError extends Schema.TaggedError<ProjectOperationError>()(
  "ProjectOperationError",
  {
    operation: Schema.Literals([
      "normalize-workspace",
      "read-project",
      "list-projects",
      "list-threads",
      "delete-thread",
      "dispatch-project-command",
    ]),
    projectId: Schema.optional(ProjectId),
    workspaceRoot: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project operation '${this.operation}' failed${this.projectId === undefined ? "" : ` for ${this.projectId}`}.`;
  }
}

export type ProjectServiceError =
  | ProjectNotFoundError
  | ProjectConflictError
  | ProjectNotEmptyError
  | ProjectInvalidError
  | ProjectOperationError;

export class ProjectService extends Context.Service<
  ProjectService,
  {
    readonly create: (input: ProjectCreateInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly bootstrap: (
      input: ProjectBootstrapInput,
    ) => Effect.Effect<
      { readonly project: Project; readonly created: boolean },
      ProjectServiceError
    >;
    readonly update: (input: ProjectUpdateInput) => Effect.Effect<Project, ProjectServiceError>;
    /**
     * Settles a freshly cloned project on its folder: `subdirectory` when the checkout has it,
     * the checkout itself otherwise. Returns the root accepted by the new commit.
     */
    readonly finishClone: (
      input: {
        readonly projectId: ProjectId;
        readonly attemptId: string;
        readonly workspaceRoot: string;
        readonly destinationIdentity: string;
        readonly subdirectory: string | null;
      },
      verifyDestination: Effect.Effect<void, SourceControlRepositoryError>,
    ) => Effect.Effect<string, ProjectServiceError | SourceControlRepositoryError>;
    /** Return a previous deletion result without planning or committing a command. */
    readonly readDeletionReceipt: (
      input: ProjectDeleteInput,
    ) => Effect.Effect<Option.Option<Project>, ProjectServiceError>;
    readonly delete: (input: ProjectDeleteInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly getCleanupStatus: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectCleanupStatus, ProjectOperationError>;
    /** Only a newly committed deletion may cancel a live clone. */
    readonly deleteWithStatus: (
      input: ProjectDeleteInput,
      cloneCleanupDestination?: string,
    ) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly readProject: Effect.Effect<Project, ProjectServiceError>;
        readonly committed: boolean;
        readonly settleCleanup?: (
          status: ProjectCloneCleanup["status"] | null,
        ) => Effect.Effect<void>;
      },
      ProjectServiceError
    >;
    readonly getById: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    readonly getByWorkspaceRoot: (
      workspaceRoot: string,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    /**
     * Where to scan `cwd`'s workspace inventory. A thread's removed managed worktree scans its
     * project, which turn start recreates the worktree from; anything else, or a failure, is `cwd`.
     */
    readonly workspaceScanDirectory: (cwd: string) => Effect.Effect<string>;
    readonly snapshot: Effect.Effect<ProjectSnapshot, ProjectOperationError>;
    /**
     * A page of active projects in creation order, each with its repository
     * identity resolved, so a caller can match projects by repository.
     */
    readonly listPage: (input: {
      readonly cursor: number;
      readonly limit: number;
    }) => Effect.Effect<
      { readonly projects: ReadonlyArray<Project>; readonly nextCursor: number | null },
      ProjectOperationError
    >;
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectOperationError>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectOperationError>;
    /** Monotonic counter bumped whenever projects or their workspace/tracked folders change. */
    readonly topologyRevision: Effect.Effect<number>;
  }
>()("t3/project/ProjectService") {}

const FOLDER_SYNC_INTERVAL_MS = 30_000;

export const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const threadProjections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const legacyImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
    Effect.provide(ProcessRunner.layer),
  );
  const scope = yield* Effect.scope;
  const projectLocks = yield* KeyedLock.make<ProjectId>();
  const workspaceLocks = yield* KeyedLock.make<string>();
  let topologyRevision = 0;

  const toProject = (
    row: ProjectStore.ProjectRow,
    enrichment: ProjectEnrichmentService.ProjectEnrichment | null,
  ): Project => ({
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: enrichment?.repositoryIdentity ?? null,
    faviconPath: row.faviconPath ?? enrichment?.faviconPath ?? null,
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    trackedFolders: row.trackedFolders,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  });

  // Clients read `trackedFolders` off the project, so the stored list is brought back in step
  // with the disk when a project is read, at most this often. Server work reads the disk itself.
  const folderSyncDue = new Map<ProjectId, number>();
  const scanningRoots = new Set<string>();
  // Listing forks one sync per project: unbounded, a large catalog starves every other request.
  const folderScans = yield* Semaphore.make(1);
  const syncFolders = Effect.fn("ProjectService.syncFolders")(function* (
    row: ProjectStore.ProjectRow,
  ) {
    const now = yield* Clock.currentTimeMillis;
    // A pending filesystem read can outlive the refresh interval and still hold a libuv worker.
    if ((folderSyncDue.get(row.projectId) ?? 0) > now || scanningRoots.has(row.workspaceRoot))
      return;
    scanningRoots.add(row.workspaceRoot);
    folderSyncDue.set(row.projectId, now + FOLDER_SYNC_INTERVAL_MS);
    const discovered = yield* discoverFolders(row.workspaceRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      folderScans.withPermits(1),
      Effect.ensuring(Effect.sync(() => scanningRoots.delete(row.workspaceRoot))),
    );
    if (sameProjectFolders(mergeProjectFolders(discovered, row.trackedFolders), row.trackedFolders))
      return;
    const command = {
      type: "project.meta.update",
      commandId: CommandId.make(`project-folders:${row.projectId}:${now}`),
      projectId: row.projectId,
    } as const;
    // `row` was read before the scan: an update since then may have added or removed a folder.
    yield* commit(command, (current) => {
      if (current?.deletedAt !== null || current.workspaceRoot !== row.workspaceRoot)
        return Effect.succeed(null);
      const trackedFolders = mergeProjectFolders(discovered, current.trackedFolders);
      return Effect.succeed(
        sameProjectFolders(trackedFolders, current.trackedFolders)
          ? null
          : { ...command, trackedFolders },
      );
    });
  });

  const hydrate = Effect.fn("ProjectService.hydrate")(function* (row: ProjectStore.ProjectRow) {
    if (row.deletedAt === null) {
      yield* syncFolders(row).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
    }
    const enrichment =
      row.deletedAt === null
        ? yield* projectEnrichment.getAvailable(row.workspaceRoot)
        : yield* projectEnrichment.peek(row.workspaceRoot);
    return toProject(row, enrichment);
  });

  const readRow = (projectId: ProjectId, options?: { readonly includeDeleted?: boolean }) =>
    projects
      .get(projectId, options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
        ),
      );

  const normalizeWorkspaceRoot = (input: {
    readonly projectId?: ProjectId;
    readonly workspaceRoot: string;
    readonly createIfMissing?: boolean;
  }) =>
    workspacePaths
      .normalizeWorkspaceRoot(input.workspaceRoot, {
        createIfMissing: input.createIfMissing ?? false,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectOperationError({
              operation: "normalize-workspace",
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              workspaceRoot: input.workspaceRoot,
              cause,
            }),
        ),
      );

  const rejectWorktreeContainer = Effect.fn("ProjectService.rejectWorktreeContainer")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!(yield* isWorktreeContainer(workspaceRoot))) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot} holds a repository's worktrees but is not a checkout itself. Add one of its worktrees as the project instead.`,
    });
  });
  // A folder may be missing from disk: it shows as missing until it is restored or removed.
  const withDiscovered = (workspaceRoot: string, added: ReadonlyArray<ProjectTrackedFolder>) =>
    projectFolders({ workspaceRoot, trackedFolders: added }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const normalizeTrackedFolders = Effect.fn("ProjectService.normalizeTrackedFolders")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    folders: ReadonlyArray<ProjectTrackedFolder>,
    known: ReadonlyArray<ProjectTrackedFolder> = [],
  ) {
    const invalid = (detail: string) => Effect.fail(new ProjectInvalidError({ projectId, detail }));
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    // Compared by what a symlink points at, so an alias cannot pass for another folder.
    const realRoot = yield* realPath(workspaceRoot);
    const normalized: Array<ProjectTrackedFolder> = [];
    const seen = new Set<string>();
    // The server finds the repositories inside the project folder itself; callers add the rest.
    for (const folder of folders.filter((entry) => entry.discovered !== true)) {
      if (!path.isAbsolute(folder.path)) {
        return yield* invalid(`Tracked folder '${folder.path}' must be an absolute path.`);
      }
      const folderPath = path.resolve(folder.path);
      const real = yield* realPath(folderPath);
      if (isWithinRoot(path, workspaceRoot, folderPath) || isWithinRoot(path, realRoot, real)) {
        return yield* invalid(
          folderPath === workspaceRoot || real === realRoot
            ? "The project's own folder is always part of it; track other folders."
            : `Tracked folder '${folderPath}' contains the project's own folder.`,
        );
      }
      if (seen.has(real)) {
        return yield* invalid(`Tracked folder '${folderPath}' is listed twice.`);
      }
      seen.add(real);
      normalized.push({ path: folderPath, name: folder.name });
    }
    if (normalized.length > PROJECT_TRACKED_FOLDERS_MAX) {
      return yield* invalid(
        `A project tracks at most ${PROJECT_TRACKED_FOLDERS_MAX} added folders; ${normalized.length} were given.`,
      );
    }
    // Only a folder being added has to be there: one already tracked may have gone missing since.
    return yield* Effect.forEach(
      normalized.filter((folder) => !known.some((existing) => existing.path === folder.path)),
      (folder) =>
        fileSystem.stat(folder.path).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
          Effect.flatMap((isFolder) =>
            isFolder ? Effect.void : invalid(`'${folder.path}' is not a folder on this machine.`),
          ),
        ),
      { discard: true },
    ).pipe(Effect.andThen(withDiscovered(workspaceRoot, normalized)));
  });

  // Git for Windows can't trust an index written inside the distro and rereads every file across the
  // share, so git status can hit its timeout. Checked before normalizing, which already stats the share.
  const rejectWslSharePath = Effect.fn("ProjectService.rejectWslSharePath")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!isWslSharePath(workspaceRoot) || !(yield* HostProcess.isWindows)) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot.trim()} is inside WSL. Add it to the WSL backend instead of the Windows one.`,
    });
  });

  const commit = Effect.fn("ProjectService.commit")(function* (
    initial: ProjectCommand,
    // Decides the command from the row as it is under the project's lock; null commits nothing.
    // It must keep the command's type and workspace root, which pick the locks.
    refine?: (
      current: ProjectStore.ProjectRow | undefined,
    ) => Effect.Effect<ProjectCommand | null, ProjectServiceError>,
    options: {
      // Runs under the same lock before the command first commits. A failure commits nothing,
      // so a retry runs it again, while a retry of a committed command skips it.
      readonly beforeCommit?:
        | Effect.Effect<void, ProjectOperationError | SourceControlRepositoryError, Scope.Scope>
        | undefined;
      readonly verifyWorkspaceRoot?: Effect.Effect<void, ProjectServiceError> | undefined;
      readonly cloneCleanupDestination?: string | undefined;
      readonly deletionCascade?: EventSink.ProjectDeletionCascade;
    } = {},
  ) {
    const { projectId } = initial;
    const { cloneCleanupDestination, deletionCascade } = options;
    const dispatchError = (cause: unknown) =>
      new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause });
    const workspaceRoot = initial.type === "project.delete" ? undefined : initial.workspaceRoot;
    // Replays skip both callbacks. For a new command reserve the physical root
    // before writing settings and hold it until the sink finishes the transaction.
    let refusal: ProjectInvalidError | undefined;
    const requireAvailable = (pending: boolean) => {
      if (!pending) return Effect.void;
      refusal = new ProjectInvalidError({
        projectId,
        detail:
          "This folder overlaps a clone being removed. Wait for cleanup to finish and try again.",
      });
      return Effect.fail(refusal);
    };
    const available =
      workspaceRoot === undefined
        ? undefined
        : cleanupPendingAtPath(workspaceRoot).pipe(Effect.flatMap(requireAvailable));
    const beforeCommit =
      workspaceRoot === undefined
        ? options.beforeCommit
        : Effect.acquireRelease(reserveProjectRoot(workspaceRoot), (release) =>
            release === null ? Effect.void : Effect.sync(release),
          ).pipe(
            Effect.flatMap((release) => requireAvailable(release === null)),
            Effect.andThen(options.beforeCommit ?? Effect.void),
          );
    // Resolve aliases first. No additional filesystem waits may follow the
    // clone validator's final checks of the pinned checkout and selected root.
    const verifyWorkspaceRoot =
      available === undefined || workspaceRoot === undefined
        ? options.verifyWorkspaceRoot
        : available.pipe(
            Effect.andThen(options.verifyWorkspaceRoot ?? Effect.void),
            Effect.andThen(() => requireAvailable(cleanupPending(workspaceRoot))),
          );
    const planAndCommit = Effect.gen(function* () {
      const project = Option.getOrUndefined(yield* readRow(projectId, { includeDeleted: true }));
      let command = initial;
      if (refine !== undefined) {
        const refined = yield* Effect.exit(refine(project));
        if (Exit.isFailure(refined)) return { refused: refined.cause };
        if (refined.value === null) return null;
        command = refined.value;
      }
      const workspaceOwner =
        workspaceRoot === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* projects
                .findActiveByWorkspaceRoot(workspaceRoot)
                .pipe(Effect.mapError(dispatchError)),
            );
      const now = yield* DateTime.now;
      const eventId = yield* idAllocator.allocate
        .event({ commandId: command.commandId })
        .pipe(Effect.mapError(dispatchError));
      const planned = planProjectCommand({
        command,
        state: { project, workspaceOwner },
        eventId,
        now,
      });
      if (Result.isSuccess(planned)) {
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const committedCommand = yield* eventSink.commitProjectCommand({
              commandId: command.commandId,
              projectId,
              commandType: command.type,
              acceptedAt: now,
              event: planned.success,
              ...(beforeCommit === undefined ? {} : { beforeCommit }),
              ...(cloneCleanupDestination === undefined ? {} : { cloneCleanupDestination }),
              ...(deletionCascade === undefined ? {} : { deletionCascade }),
              ...(verifyWorkspaceRoot === undefined ? {} : { verifyWorkspaceRoot }),
            });
            if (
              committedCommand.committed &&
              (planned.success.type === "project.created" ||
                planned.success.type === "project.deleted" ||
                planned.success.payload.workspaceRoot !== undefined ||
                planned.success.payload.trackedFolders !== undefined)
            ) {
              topologyRevision += 1;
            }
            return committedCommand;
          }),
        );
      }
      const receipt = yield* eventSink.commitRejectedProjectCommand({
        commandId: command.commandId,
        projectId,
        commandType: command.type,
        rejectedAt: now,
        error: encodeProjectCommandRejection(planned.failure),
      });
      return { receipt, committed: false };
    });
    const outcome = yield* projectLocks
      .withLock(
        projectId,
        workspaceRoot === undefined
          ? planAndCommit
          : workspaceLocks.withLock(
              normalizeProjectPathForComparison(workspaceRoot),
              planAndCommit,
            ),
      )
      .pipe(
        Effect.mapError((cause) =>
          refusal !== undefined && cause._tag === "EventSinkWriteError" && cause.cause === refusal
            ? refusal
            : dispatchError(cause),
        ),
      );
    if (outcome === null) return false;
    if ("refused" in outcome) return yield* Effect.failCause(outcome.refused);
    yield* validateReceipt(outcome.receipt, projectId, initial.type);
    return outcome.committed;
  }, withCommandMetrics);

  const validateReceipt = Effect.fnUntraced(function* (
    receipt: ProjectCommandReceiptV2,
    projectId: ProjectId,
    commandType: ProjectCommand["type"],
  ) {
    const dispatchError = (cause: unknown) =>
      new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause });
    if (receipt.projectId !== projectId || receipt.commandType !== commandType) {
      return yield* dispatchError(
        `Command ${receipt.commandId} was already used by ${receipt.commandType} for ${receipt.projectId}.`,
      );
    }
    // Retries re-plan against their own effects; the first receipt determines the outcome.
    if (receipt.status === "accepted") return;
    const rejection = Option.getOrUndefined(decodeProjectCommandRejection(receipt.error));
    switch (rejection?._tag) {
      case "ProjectWorkspaceConflictError":
        return yield* new ProjectConflictError({
          projectId,
          workspaceRoot: rejection.workspaceRoot,
          conflictingProjectId: rejection.conflictingProjectId,
        });
      case "ProjectCommandMissingProjectError":
        return yield* new ProjectNotFoundError({ projectId });
      case "ProjectCommandInvariantError":
        return yield* new ProjectInvalidError({ projectId, detail: rejection.detail });
      default:
        return yield* dispatchError(
          rejection ?? receipt.error ?? "The command was previously rejected.",
        );
    }
  });

  const readCommitted = Effect.fn("ProjectService.readCommitted")(function* (projectId: ProjectId) {
    const row = yield* readRow(projectId, { includeDeleted: true });
    if (Option.isNone(row)) {
      return yield* new ProjectOperationError({
        operation: "read-project",
        projectId,
        cause: "The accepted project command did not produce a project row.",
      });
    }
    return yield* hydrate(row.value);
  });

  const getById: ProjectService["Service"]["getById"] = Effect.fn("ProjectService.getById")(
    function* (projectId, options) {
      const row = yield* readRow(projectId, options);
      return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
    },
  );

  const workspaceScanDirectory = Effect.fn("ProjectService.workspaceScanDirectory")(
    function* (cwd: string) {
      if (yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true))) return cwd;
      if (!(yield* isManagedWorktreePath(cwd))) return cwd;
      const snapshot = yield* Effect.flatten(
        threadProjections.readShellSnapshot({ worktreePath: cwd }),
      );
      const thread = [...snapshot.threads, ...snapshot.archivedThreads].find(
        (candidate) => candidate.branch !== null,
      );
      if (thread === undefined) return cwd;
      return Option.getOrUndefined(yield* readRow(thread.projectId))?.workspaceRoot ?? cwd;
    },
    (effect, cwd) => Effect.orElseSucceed(effect, () => cwd),
  );

  const getByWorkspaceRoot: ProjectService["Service"]["getByWorkspaceRoot"] = Effect.fn(
    "ProjectService.getByWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const normalized = yield* normalizeWorkspaceRoot({ workspaceRoot });
    const row = yield* (
      options?.includeDeleted === true
        ? projects
            .list({ includeDeleted: true })
            .pipe(
              Effect.map((rows) =>
                Option.fromUndefinedOr(
                  rows.find((row) => row.workspaceRoot === normalized) ??
                    rows.find(
                      (row) =>
                        normalizeProjectPathForComparison(row.workspaceRoot) ===
                        normalizeProjectPathForComparison(normalized),
                    ),
                ),
              ),
            )
        : projects.findActiveByWorkspaceRoot(normalized)
    ).pipe(
      Effect.mapError((cause) => new ProjectOperationError({ operation: "list-projects", cause })),
    );
    return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
  });

  // Once project settings are folded, project defaults resolve from Settings only, where the app's editor saves them.
  const saveProjectSettings = (
    projectId: ProjectId,
    input: Pick<
      ProjectUpdateInput,
      "scripts" | "defaultModelSelection" | "defaultThreadEnvMode" | "autoPull"
    >,
  ) =>
    input.scripts === undefined &&
    input.defaultModelSelection === undefined &&
    input.defaultThreadEnvMode === undefined &&
    input.autoPull === undefined
      ? Effect.void
      : serverSettings.getSettings.pipe(
          // A patch replaces the project's whole entry, so its other overrides are carried over.
          Effect.flatMap(({ projectSettingsOverrides }) => {
            const entry = {
              ...projectSettingsOverrides[projectId],
              ...(input.scripts === undefined ? {} : { defaultProjectScripts: input.scripts }),
              ...(input.defaultModelSelection == null
                ? {}
                : { defaultModelSelection: input.defaultModelSelection }),
              ...(input.defaultThreadEnvMode == null
                ? {}
                : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
              ...(input.autoPull === undefined ? {} : { defaultAutoPull: input.autoPull }),
            };
            // A cleared project default inherits the machine's setting again.
            if (input.defaultModelSelection === null) delete entry.defaultModelSelection;
            if (input.defaultThreadEnvMode === null) delete entry.defaultThreadEnvMode;
            // The reservation excludes new cleanups, but an existing one can
            // move onto the selected path while settings are being written.
            return Effect.acquireRelease(
              serverSettings.updateSettings({
                projectSettingsOverrides: { [projectId]: entry },
              }),
              (saved, exit) =>
                Exit.isSuccess(exit)
                  ? Effect.void
                  : serverSettings
                      .updateSettings(
                        {
                          projectSettingsOverrides: {
                            [projectId]: projectSettingsOverrides[projectId] ?? null,
                          },
                        },
                        { projectId, written: saved.projectSettingsOverrides[projectId] },
                      )
                      .pipe(
                        Effect.catch(() =>
                          Effect.logWarning(
                            "Could not restore project defaults after a failed command.",
                          ),
                        ),
                      ),
            );
          }),
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new ProjectOperationError({
                operation: "dispatch-project-command",
                projectId,
                cause,
              }),
          ),
        );

  const create: ProjectService["Service"]["create"] = Effect.fn("ProjectService.create")(
    function* (input) {
      yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
      // Normalizing a missing root can create directories. Resolve any
      // existing command receipt before allowing that filesystem change.
      if (input.createWorkspaceRootIfMissing) {
        const previous = yield* eventSink.checkProjectCommandReceipt(input.commandId).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectOperationError({
                operation: "read-project",
                projectId: input.projectId,
                cause,
              }),
          ),
        );
        if (Option.isSome(previous)) {
          yield* validateReceipt(previous.value, input.projectId, "project.create");
          return yield* readCommitted(input.projectId);
        }
      }
      const workspaceRoot = yield* normalizeWorkspaceRoot({
        projectId: input.projectId,
        workspaceRoot: input.workspaceRoot,
        createIfMissing: input.createWorkspaceRootIfMissing ?? false,
      });
      yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
      const trackedFolders = yield* normalizeTrackedFolders(
        input.projectId,
        workspaceRoot,
        input.trackedFolders ?? [],
      );
      yield* commit(
        {
          type: "project.create",
          commandId: input.commandId,
          projectId: input.projectId,
          title: input.title,
          workspaceRoot,
          ...(input.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: input.defaultModelSelection }),
          ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
          trackedFolders,
        },
        undefined,
        {
          beforeCommit: saveProjectSettings(input.projectId, {
            scripts: input.scripts,
            defaultModelSelection: input.defaultModelSelection,
          }),
        },
      );
      yield* projectEnrichment.invalidate([workspaceRoot]);
      return yield* readCommitted(input.projectId);
    },
  );

  type UpdateWithCloneChecks = (
    input: ProjectUpdateInput,
    clone?: {
      readonly checkout: string;
      readonly verifyDestination: Effect.Effect<
        void,
        SourceControlRepositoryError | ProjectOperationError
      >;
      readonly verifyWorkspaceRoot: Effect.Effect<void, ProjectServiceError>;
    },
  ) => Effect.Effect<string, ProjectServiceError>;

  const commitUpdate: UpdateWithCloneChecks = Effect.fn("ProjectService.commitUpdate")(
    function* (input, clone) {
      const existing = yield* readRow(input.projectId);
      if (Option.isNone(existing)) {
        return yield* new ProjectNotFoundError({ projectId: input.projectId });
      }
      const previousRoot = existing.value.workspaceRoot;
      if (input.workspaceRoot !== undefined && input.workspaceRoot !== previousRoot) {
        yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
      }
      const workspaceRoot =
        input.workspaceRoot === undefined
          ? previousRoot
          : yield* normalizeWorkspaceRoot({
              projectId: input.projectId,
              workspaceRoot: input.workspaceRoot,
            });
      if (workspaceRoot !== previousRoot) {
        yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
      }
      const command = {
        type: "project.meta.update",
        commandId: input.commandId,
        projectId: input.projectId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(workspaceRoot === previousRoot ? {} : { workspaceRoot }),
        ...(input.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: input.defaultModelSelection }),
        ...(input.autoPull === undefined ? {} : { autoPull: input.autoPull }),
        ...(input.projectIcon === undefined ? {} : { projectIcon: input.projectIcon }),
        ...(input.faviconPath === undefined ? {} : { faviconPath: input.faviconPath }),
        ...(input.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.archived === undefined ? {} : { archived: input.archived }),
      } as const;
      // Checked against the row under the lock: an update that ran meanwhile may have moved the
      // project's folder or changed what it tracks.
      const committed = yield* commit(
        command,
        Effect.fnUntraced(function* (current) {
          if (
            clone &&
            (current?.deletedAt !== null ||
              previousRoot !== clone.checkout ||
              current.workspaceRoot !== clone.checkout ||
              workspaceRoot !== input.workspaceRoot)
          ) {
            return yield* new ProjectInvalidError({
              projectId: input.projectId,
              detail: "The project's folder changed during cloning.",
            });
          }
          if (current === undefined || current.deletedAt !== null) return command;
          if (input.expectedMissingWorkspaceRoot !== undefined) {
            const root = yield* fileSystem.stat(current.workspaceRoot).pipe(
              Effect.map((stat) => (stat.type === "Directory" ? "present" : "missing")),
              Effect.catch((error) =>
                Effect.succeed(error.reason._tag === "NotFound" ? "missing" : "unreadable"),
              ),
            );
            if (root === "unreadable") {
              return yield* new ProjectInvalidError({
                projectId: input.projectId,
                detail: `Could not check the project directory: ${current.workspaceRoot}`,
              });
            }
            if (
              current.workspaceRoot !== input.expectedMissingWorkspaceRoot ||
              root === "present"
            ) {
              return yield* new ProjectInvalidError({
                projectId: input.projectId,
                detail: "The project directory is available. Reopen the thread and try again.",
              });
            }
          }
          const root = command.workspaceRoot ?? current.workspaceRoot;
          // Moving the project's folder re-checks the folders it keeps tracking.
          const untracked = new Set(
            (input.untrackFolders ?? []).map((entry) => path.resolve(entry)),
          );
          const tracking = input.trackFolders ?? [];
          if (
            input.trackedFolders === undefined &&
            untracked.size === 0 &&
            tracking.length === 0 &&
            root === current.workspaceRoot
          )
            return command;
          const listed: ReadonlyArray<ProjectTrackedFolder> =
            input.trackedFolders ?? current.trackedFolders;
          const kept = listed.filter(
            (folder) => folder.discovered !== true && !untracked.has(path.resolve(folder.path)),
          );
          const trackedFolders = yield* normalizeTrackedFolders(
            input.projectId,
            root,
            [
              ...kept,
              ...tracking.filter(
                (folder) =>
                  !kept.some((entry) => path.resolve(entry.path) === path.resolve(folder.path)),
              ),
            ],
            current.trackedFolders,
          );
          return { ...command, trackedFolders };
        }),
        {
          beforeCommit: clone?.verifyDestination ?? saveProjectSettings(input.projectId, input),
          verifyWorkspaceRoot: clone?.verifyWorkspaceRoot,
        },
      );
      // Replaying an accepted command skips both clone checks and may refer
      // to a different root. Only a fresh write accepts this checkout.
      if (clone && !committed) {
        return yield* new ProjectInvalidError({
          projectId: input.projectId,
          detail: "The clone finalization command was already used.",
        });
      }
      if (workspaceRoot !== previousRoot || input.faviconPath !== undefined) {
        yield* projectEnrichment.invalidate([previousRoot, workspaceRoot]);
      }
      return workspaceRoot;
    },
  );

  const update: ProjectService["Service"]["update"] = Effect.fn("ProjectService.update")(
    function* (input) {
      yield* commitUpdate(input);
      return yield* readCommitted(input.projectId);
    },
  );

  const finishClone: ProjectService["Service"]["finishClone"] = Effect.fn(
    "ProjectService.finishClone",
  )(function* (input, verifyDestination) {
    const { projectId, workspaceRoot: checkout, destinationIdentity, subdirectory } = input;
    const changed = () =>
      new ProjectInvalidError({
        projectId,
        detail: "The checkout or its project folder changed during cloning.",
      });
    const inspectionError = (directory: string) => (cause: unknown) =>
      new ProjectOperationError({
        operation: "normalize-workspace",
        projectId,
        workspaceRoot: directory,
        cause,
      });
    const open = (directory: string) =>
      Effect.tryPromise({
        try: () => openPinnedDirectory(directory),
        catch: inspectionError(directory),
      });
    // A native close may release its descriptor before reporting failure.
    // Never retry it or propagate a native error that can expose a pathname.
    const close = (handle: Awaited<ReturnType<typeof openPinnedDirectory>>) =>
      Effect.tryPromise({
        try: () => handle.close(),
        catch: () =>
          new ProjectOperationError({
            operation: "normalize-workspace",
            projectId,
            cause: "Could not confirm clone directory handle release.",
          }),
      });
    const retain = (directory: string) =>
      Effect.acquireRelease(open(directory), (handle) =>
        close(handle).pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not release a retained clone directory handle."),
          ),
        ),
      );
    const verify = (directory: string, matches: () => Promise<boolean>) =>
      Effect.tryPromise({ try: matches, catch: inspectionError(directory) }).pipe(
        Effect.flatMap((same) => (same ? Effect.void : Effect.fail(changed()))),
      );

    yield* Effect.interruptible(verifyDestination);
    const inspect = Effect.gen(function* () {
      const original = yield* retain(checkout);
      if (original.identity !== destinationIdentity) return yield* changed();
      // A requested folder can be a symlink in the checkout. Only select a
      // real directory below the repository, excluding Git's own metadata.
      const nested =
        selectsCloneSubdirectory(subdirectory, yield* HostProcess.Platform) &&
        !path.isAbsolute(subdirectory)
          ? path.resolve(checkout, subdirectory)
          : null;
      const selected =
        nested !== null && nested !== checkout && isWithinRoot(path, nested, checkout)
          ? yield* retain(nested).pipe(
              Effect.map((handle) => ({ workspaceRoot: nested, handle })),
              Effect.catchIf(
                (error) => isMissingOrDisallowedDirectory(error.cause),
                () => Effect.succeed(null),
              ),
            )
          : null;
      const workspaceRoot = selected?.workspaceRoot ?? checkout;
      const verifyNames = Effect.gen(function* () {
        yield* verify(checkout, () => namedDirectoryMatches(checkout, destinationIdentity));
        // Matching both inodes independently can accept a child that moved
        // back to its old pathname under a replacement checkout.
        if (selected) {
          yield* verify(workspaceRoot, () =>
            namedCheckoutMatches(original, checkout, workspaceRoot, selected.handle),
          );
        }
      });
      // A pending filesystem promise may still be using the checkout
      // descriptor after the caller stops waiting.
      yield* Effect.uninterruptible(verifyNames);
      return { workspaceRoot, verifyNames };
    });
    // The tracker masks cancellation after Git succeeds. Let it stop waiting
    // on inspection, but keep both pins alive until the last read finishes.
    // Only the waiting caller may enter the protected write transaction.
    const pins = yield* Scope.make("parallel");
    const readers = yield* Scope.make("parallel");
    const worker = yield* Effect.acquireRelease(
      inspect.pipe(Scope.provide(pins), Effect.forkIn(readers)),
      (_, exit) =>
        Scope.close(readers, exit).pipe(
          Effect.ensuring(Scope.close(pins, exit)),
          Effect.forkDetach({ startImmediately: true, uninterruptible: true }),
          Effect.asVoid,
        ),
    );
    const { workspaceRoot, verifyNames } = yield* Fiber.join(worker).pipe(
      Effect.tap(({ workspaceRoot }) => projectEnrichment.refreshRepositoryIdentity(workspaceRoot)),
      Effect.interruptible,
    );
    // Bound the wait across both protected checks. A timed-out filesystem
    // read may still own a descriptor. The readers scope waits for it off the
    // publication lane before releasing the retained directory handles.
    let deadline: bigint | undefined;
    const bounded = Effect.fnUntraced(function* <E>(check: Effect.Effect<void, E>) {
      const now = yield* Clock.monotonicTimeNanos;
      deadline ??= now + 5_000_000_000n;
      const timeout = () =>
        Effect.fail(
          inspectionError(workspaceRoot)(new Error("Clone destination verification timed out.")),
        );
      if (now >= deadline) return yield* timeout();
      const reader = yield* Effect.forkIn(check, readers, { uninterruptible: true });
      yield* Fiber.join(reader).pipe(
        Effect.timeoutOrElse({ duration: deadline - now, orElse: timeout }),
      );
      if ((yield* Clock.monotonicTimeNanos) >= deadline) return yield* timeout();
    });
    // Finish the temporary traversal and close before entering the write
    // transaction. Inside it, recheck both names and their relationship.
    const traverse = Effect.gen(function* () {
      // The bounded reader runs uninterruptibly from open through close.
      // Report a failed close before admitting the write.
      const pin = yield* open(checkout);
      yield* close(pin);
      if (pin.identity !== destinationIdentity) return yield* inspectionError(checkout)(changed());
    });
    // A response read can fail after commit. The clone worker needs only
    // the root it verified and committed, never a rehydrated project.
    const committedRoot = yield* commitUpdate(
      {
        // Keep replay protection per attempt. A later clone may legitimately
        // reuse this project and choose a different subdirectory.
        commandId: CommandId.make(`project-clone-done:${projectId}:${input.attemptId}`),
        projectId,
        workspaceRoot,
      },
      {
        checkout,
        verifyDestination: bounded(verifyDestination).pipe(Effect.andThen(bounded(traverse))),
        verifyWorkspaceRoot: bounded(verifyNames),
      },
    );
    // The folder was empty when the project was created, so the cached
    // enrichment says "no repository" and clients cannot group it yet.
    yield* projectEnrichment.invalidate([workspaceRoot]);
    yield* projectEnrichment.request(workspaceRoot);
    return committedRoot;
  }, Effect.scoped);

  const bootstrap: ProjectService["Service"]["bootstrap"] = Effect.fn("ProjectService.bootstrap")(
    function* (input) {
      const existing = yield* getByWorkspaceRoot(input.workspaceRoot);
      if (Option.isSome(existing)) return { project: existing.value, created: false };
      return { project: yield* create(input), created: true };
    },
  );

  const deleteChildThread = Effect.fn("ProjectService.deleteChildThread")(function* (
    input: ProjectDeleteInput,
    threadId: ThreadId,
  ) {
    const projection = yield* threadProjections.getThreadRecords(
      threadId,
      ["runs", "attempts", "nodes", "runtimeRequests", "subagents", "providerSessions"],
      // The plan cancels only active runs' work, so finished runs' history stays unread.
      { recentCommandRuns: { keepRunIds: [] }, runtimeRequestStatuses: ["pending"] },
    );
    if (projection.thread.deletedAt !== null || projection.thread.projectId !== input.projectId) {
      return;
    }
    const command = {
      type: "thread.delete" as const,
      commandId: CommandId.make(`${input.commandId}:delete-thread:${threadId}`),
      threadId,
    };
    const now = yield* DateTime.now;
    const plan = yield* planThreadDeletion({
      command,
      projection,
      attachmentIds: yield* threadProjections.getThreadAttachmentIds(threadId),
      now,
      idAllocator,
    });
    const committed = yield* eventSink.commitCommand({
      commandId: command.commandId,
      commandType: command.type,
      threadId,
      acceptedAt: now,
      events: plan.events,
      effects: plan.effects,
    });
    if (
      committed.receipt.threadId !== command.threadId ||
      committed.receipt.commandType !== command.type
    ) {
      return yield* Effect.fail("The thread deletion command ID belongs to a different command.");
    }
    if (committed.receipt.status === "rejected") {
      return yield* Effect.fail(
        committed.receipt.error ?? "Thread deletion was previously rejected.",
      );
    }
  });

  const listDeletionTargets = Effect.fn("ProjectService.listDeletionTargets")(function* (
    input: ProjectDeleteInput,
  ) {
    const { projectId } = input;
    const snapshot = yield* threadProjections
      .getShellSnapshot({ projectId })
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
        ),
      );
    // Newest first: a source deleted while its fork lives keeps the pages that fork shows.
    const projectThreads = [...snapshot.threads, ...snapshot.archivedThreads].sort(
      (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
    );
    if (projectThreads.length > 0 && input.force !== true) {
      return yield* new ProjectNotEmptyError({ projectId });
    }
    return [...new Set(projectThreads.map(({ id }) => id))];
  });

  const commitDeletion = Effect.fn("ProjectService.commitDeletion")(function* (
    input: ProjectDeleteInput,
    threadIds: ReadonlyArray<ThreadId>,
    cloneCleanupDestination?: string,
  ) {
    const { projectId, commandId } = input;
    const command = { type: "project.delete" as const, projectId, commandId };
    const prepare = (id: ThreadId) => legacyImporter.ensureTranscript(id);
    const childError = (cause: unknown) =>
      new ProjectOperationError({ operation: "delete-thread", projectId, cause });
    if (cloneCleanupDestination === undefined || threadIds.length === 0) {
      // Preserve separately retryable child commands for ordinary deletions.
      yield* Effect.forEach(
        threadIds,
        (id) =>
          threadCommands
            .withDeletionLock(
              threadCommands.withLock(
                id,
                prepare(id).pipe(Effect.andThen(deleteChildThread(input, id))),
              ),
            )
            .pipe(Effect.mapError(childError)),
        { concurrency: 1, discard: true },
      );
      return yield* commit(command, undefined, { cloneCleanupDestination });
    }

    // Acquire locks and hydrate legacy threads before opening the transaction.
    // The sink runs the cascade only after reserving a fresh parent receipt.
    const deletion = Effect.forEach(threadIds, prepare, { concurrency: 1, discard: true }).pipe(
      Effect.mapError(childError),
      Effect.andThen(
        commit(command, undefined, {
          cloneCleanupDestination,
          deletionCascade: {
            threadIds,
            run: Effect.forEach(threadIds, (id) => deleteChildThread(input, id), {
              concurrency: 1,
              discard: true,
            }),
          },
        }),
      ),
    );
    return yield* threadCommands.withDeletionLock(
      [...threadIds].sort().reduceRight((work, id) => threadCommands.withLock(id, work), deletion),
    );
  });

  // Best-effort cleanup releases disabled instances kept alive by overrides; crashes have no replay to revisit deletion.
  const clearProjectSettingsOverrides = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.flatMap(({ projectSettingsOverrides }) =>
        serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: deletedProjectOverridePatch(projectSettingsOverrides[projectId]),
          },
        }),
      ),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Failed to clear settings overrides for deleted project ${projectId}.`,
          cause,
        ),
      ),
    );

  const getCleanupStatus = (projectId: ProjectId, commandId?: CommandId) =>
    projects
      .getCleanupStatus(projectId, commandId)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
        ),
      );

  const deletionResult = Effect.fn("ProjectService.deletionResult")(function* (
    input: ProjectDeleteInput,
  ) {
    const project = yield* readCommitted(input.projectId);
    const { cloneCleanup } = yield* getCleanupStatus(input.projectId, input.commandId);
    return cloneCleanup === null ? project : { ...project, cloneCleanup };
  });

  const readDeletionReceipt: ProjectService["Service"]["readDeletionReceipt"] = Effect.fn(
    "ProjectService.readDeletionReceipt",
  )(function* (input) {
    const receipt = yield* eventSink.readProjectReceipt(input.commandId).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectOperationError({
            operation: "read-project",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    if (
      Option.isNone(receipt) ||
      receipt.value.status !== "accepted" ||
      receipt.value.commandType !== "project.delete" ||
      receipt.value.projectId !== input.projectId
    )
      return Option.none();
    const project = yield* deletionResult(input);
    return project.deletedAt === null ? Option.none() : Option.some(project);
  });

  const deleteWithStatus: ProjectService["Service"]["deleteWithStatus"] = Effect.fn(
    "ProjectService.deleteWithStatus",
  )(function* (input, cloneCleanupDestination) {
    const { projectId } = input;
    // Read deleted rows so retries replay receipts and other command ids fail as not found.
    const existing = yield* readRow(projectId, { includeDeleted: true });
    if (Option.isNone(existing)) {
      return yield* new ProjectNotFoundError({ projectId });
    }

    const threadIds = existing.value.deletedAt === null ? yield* listDeletionTargets(input) : [];
    const committed = yield* commitDeletion(input, threadIds, cloneCleanupDestination);
    if (committed) {
      yield* clearProjectSettingsOverrides(projectId);
    }
    yield* projectEnrichment.invalidate([existing.value.workspaceRoot]);
    // Deliver the receipt before the fallible response read. A committed deletion
    // must release the original clone even when the caller has to retry the read.
    const readProject = committed ? readCommitted(projectId) : deletionResult(input);
    if (!committed || cloneCleanupDestination === undefined)
      return { projectId, readProject, committed };
    return {
      projectId,
      readProject,
      committed,
      // If settlement fails, the transaction's unknown outcome still asks the
      // operator to inspect the checkout without ever granting a second discard.
      settleCleanup: (status: ProjectCloneCleanup["status"] | null) =>
        Effect.suspend(() => projects.settleCloneCleanup(projectId, input.commandId, status)).pipe(
          // Retry only the idempotent write for this original receipt.
          // Neither replay nor a status read can run filesystem cleanup again.
          Effect.tapError(() => Effect.yieldNow),
          Effect.retry({ times: 2 }),
          Effect.catch(() =>
            Effect.logWarning("Could not confirm partial clone cleanup.", { projectId }),
          ),
        ),
    };
  });

  const enrichShell = (shell: OrchestrationProjectShell) =>
    projectEnrichment.getAvailable(shell.workspaceRoot).pipe(
      Effect.map((enrichment) => ({
        ...shell,
        repositoryIdentity: enrichment.repositoryIdentity,
      })),
    );

  const getShell: ProjectService["Service"]["getShell"] = Effect.fn("ProjectService.getShell")(
    function* (projectId) {
      const shell = yield* projects
        .getShell(projectId)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
          ),
        );
      return Option.isNone(shell) ? shell : Option.some(yield* enrichShell(shell.value));
    },
  );

  const listShells: ProjectService["Service"]["listShells"] = Effect.fn(
    "ProjectService.listShells",
  )(function* (options) {
    const shells = yield* projects
      .listShells(options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );
    return yield* Effect.forEach(shells, enrichShell, { concurrency: 16 });
  });

  const listRows = projects
    .list()
    .pipe(
      Effect.mapError((cause) => new ProjectOperationError({ operation: "list-projects", cause })),
    );

  const snapshot = Effect.gen(function* () {
    const rows = yield* listRows;
    const hydrated = yield* Effect.forEach(rows, hydrate, { concurrency: 8 });
    return {
      projects: hydrated,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies ProjectSnapshot;
  });

  const listPage: ProjectService["Service"]["listPage"] = Effect.fn("ProjectService.listPage")(
    function* ({ cursor, limit }) {
      const rows = (yield* listRows).filter((project) => project.deletedAt === null);
      const projects = yield* Effect.forEach(
        rows.slice(cursor, cursor + limit),
        (row) =>
          hydrate(row).pipe(
            Effect.filterOrElse(
              (project) => project.repositoryIdentity !== null,
              (project) =>
                projectEnrichment
                  .readRepositoryIdentity(project.workspaceRoot)
                  .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
            ),
          ),
        { concurrency: 8 },
      );
      return { projects, nextCursor: cursor + limit < rows.length ? cursor + limit : null };
    },
  );

  return ProjectService.of({
    create,
    bootstrap,
    update,
    finishClone,
    delete: Effect.fn("ProjectService.delete")(function* (input) {
      return yield* (yield* deleteWithStatus(input)).readProject;
    }),
    deleteWithStatus,
    readDeletionReceipt,
    getCleanupStatus,
    getById,
    getByWorkspaceRoot,
    workspaceScanDirectory,
    snapshot,
    listPage,
    getShell,
    listShells,
    topologyRevision: Effect.sync(() => topologyRevision),
  });
});

export const layer = Layer.effect(ProjectService, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);
