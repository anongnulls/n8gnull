import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  type Project,
  ProjectId,
  type ProjectTrackedFolder,
  ProviderInstanceId,
  ServerSettingsError,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as verifiedFiles from "../workspace/verifiedFiles.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { reserveCleanup, tryReserveCleanup } from "./PendingCloneCleanup.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import { registerCloneProject } from "./ProjectMutation.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const pinCheckout = (directory: string) =>
  Effect.acquireRelease(
    Effect.promise(() => verifiedFiles.openPinnedDirectory(directory)),
    (pin) => Effect.promise(() => pin.close()),
  );

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (workspaceRoot) =>
      Effect.succeed({
        canonicalKey: `github.com/t3tools/${workspaceRoot.split("/").at(-1)}`,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@github.com:t3tools/${workspaceRoot.split("/").at(-1)}.git`,
        },
        rootPath: workspaceRoot,
      }),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
  }),
);

class EnrichmentCompletions extends Context.Service<EnrichmentCompletions, Queue.Queue<void>>()(
  "t3/project/ProjectService.test/EnrichmentCompletions",
) {}

const layerEnrichmentCompletions = Layer.effectContext(
  Effect.gen(function* () {
    const completions = yield* Queue.unbounded<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (
            span.name === "ProjectEnrichmentService.resolveRepositoryIdentity" ||
            span.name === "ProjectEnrichmentService.resolveFavicon"
          ) {
            Queue.offerUnsafe(completions, undefined);
          }
        };
        return span;
      },
    });
    return Context.make(EnrichmentCompletions, completions).pipe(
      Context.add(Tracer.Tracer, tracer),
    );
  }),
);

const layerTestFor = (
  projectMetadataLayer: Layer.Layer<
    | ProjectFaviconResolver.ProjectFaviconResolver
    | RepositoryIdentityResolver.RepositoryIdentityResolver
  >,
) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(projectMetadataLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerEnrichmentCompletions),
  );

const layerTest = layerTestFor(layerMetadata);

it.effect("resolves only the requested active project page in creation order", () =>
  Effect.gen(function* () {
    const inspected = yield* Ref.make<ReadonlySet<string>>(new Set());
    const note = (workspaceRoot: string) =>
      Ref.update(inspected, (roots) => new Set([...roots, workspaceRoot]));
    const metadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          note(workspaceRoot).pipe(
            Effect.as({
              canonicalKey: `example.test${workspaceRoot}`,
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: `https://example.test${workspaceRoot}.git`,
              },
              rootPath: workspaceRoot,
            }),
          ),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) => note(workspaceRoot).pipe(Effect.as(null)),
      }),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ProjectService.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const changes = yield* enrichment.subscribeChanges;
      const rows = Arr.makeBy(6, (index) => ({
        project_id: `page:${index}`,
        title: `Project ${index}`,
        workspace_root: `/work/page-${index}`,
        scripts_json: "[]",
        created_at: "2026-10-01T00:00:00.000Z",
        updated_at: "2026-10-01T00:00:00.000Z",
        deleted_at: index === 1 ? "2026-10-02T00:00:00.000Z" : null,
        auto_pull: 0,
      }));
      yield* sql`INSERT INTO projection_projects ${sql.insert(rows)}`;
      const first = yield* service.listPage({ cursor: 0, limit: 2 });
      assert.deepEqual(
        first.projects.map((project) => project.id),
        ["page:0", "page:2"],
      );
      assert.equal(first.nextCursor, 2);
      assert.deepEqual(
        first.projects.map((project) => project.repositoryIdentity?.canonicalKey),
        ["example.test/work/page-0", "example.test/work/page-2"],
      );
      // A sentinel queued after the page lets the enrichment workers finish
      // earlier requests before checking which workspaces were inspected.
      yield* enrichment.request("/work/page-sentinel");
      for (;;) {
        if ((yield* PubSub.take(changes)).workspaceRoot === "/work/page-sentinel") break;
      }
      assert.deepEqual(
        new Set(yield* Ref.get(inspected)),
        new Set(["/work/page-0", "/work/page-2", "/work/page-sentinel"]),
      );
      const second = yield* service.listPage({ cursor: first.nextCursor!, limit: 2 });
      assert.deepEqual(
        second.projects.map((project) => project.id),
        ["page:3", "page:4"],
      );
      assert.equal(second.nextCursor, 4);
      const last = yield* service.listPage({ cursor: second.nextCursor!, limit: 2 });
      assert.deepEqual(
        last.projects.map((project) => project.id),
        ["page:5"],
      );
      assert.isNull(last.nextCursor);
      assert.isFalse((yield* Ref.get(inspected)).has("/work/page-1"));
      assert.deepEqual(yield* service.listPage({ cursor: 99, limit: 2 }), {
        projects: [],
        nextCursor: null,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTestFor(metadata)));
  }),
);

const layerProjectServiceDependencies = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink))),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(layerWorkspacePaths),
  Layer.provideMerge(layerMetadata),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-race-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("a retry finishes saving project actions after a settings write failure", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    let failWrite = true;
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        saveProjectDefaults: (...args) =>
          Effect.suspend(() => {
            if (failWrite) {
              failWrite = false;
              return Effect.fail(
                new ServerSettingsError({
                  settingsPath: "/synthetic/settings.json",
                  operation: "write-file",
                  cause: new Error("Temporary settings write failure"),
                }),
              );
            }
            return settings.saveProjectDefaults(...args);
          }),
      }),
    );
    const projectId = ProjectId.make("project:settings-retry");
    yield* service.create({
      commandId: CommandId.make("command:settings-retry:create"),
      projectId,
      title: "Settings retry",
      workspaceRoot: "/work/settings-retry",
    });
    const scripts = [
      {
        id: "setup",
        name: "Setup",
        command: "pnpm install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
    ];
    const input = {
      commandId: CommandId.make("command:settings-retry:update"),
      projectId,
      scripts,
    };
    const error = yield* service.update(input).pipe(Effect.flip);
    assert.equal(error._tag, "ProjectOperationError");
    const retried = yield* service.update(input);
    assert.deepEqual(resolveProjectScripts(yield* settings.getSettings, retried), scripts);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layerProjectServiceDependencies,
        ServerSettings.layerTest({ projectSettingsFolded: true }),
      ),
    ),
  ),
);

const waitForProject = Effect.fn("ProjectServiceTest.waitForProject")(function* (
  service: ProjectService.ProjectService["Service"],
  projectId: ProjectId,
  predicate: (project: Project) => boolean,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const completions = yield* EnrichmentCompletions;
      for (;;) {
        const project = Option.getOrThrow(yield* service.getById(projectId));
        if (predicate(project)) return project;
        yield* Queue.take(completions);
      }
    }),
  );
});

it.layer(layerTest)("ProjectService", (it) => {
  it.effect("creates, updates, resolves, snapshots, and soft-deletes projects", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:service-test");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex_custom"),
        model: "gpt-5.1-codex",
      } as const;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));

      const created = yield* service.create({
        commandId: CommandId.make("command:project:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/project/",
        defaultModelSelection: modelSelection,
        scripts: [
          {
            id: "setup",
            name: "Setup",
            command: "vp install",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ],
      });
      assert.equal(created.workspaceRoot, "/work/project");
      assert.deepEqual(created.defaultModelSelection, modelSelection);
      assert.deepEqual(
        (yield* (yield* ServerSettings.ServerSettingsService).getSettings).projectSettingsOverrides[
          projectId
        ]?.defaultModelSelection,
        modelSelection,
      );
      assert.isNull(created.repositoryIdentity);
      assert.isNull(created.faviconPath);

      const hydratedCreated = yield* waitForProject(
        service,
        projectId,
        (project) => project.repositoryIdentity !== null && project.faviconPath !== null,
      );
      assert.equal(hydratedCreated?.repositoryIdentity?.canonicalKey, "github.com/t3tools/project");
      assert.equal(hydratedCreated?.faviconPath, "/work/project/favicon.svg");

      const updated = yield* service.update({
        commandId: CommandId.make("command:project:update"),
        projectId,
        title: "Renamed",
        autoPull: true,
        projectIcon: { kind: "emoji", emoji: "🦊" },
        faviconPath: "/work/project/custom.svg",
        defaultThreadEnvMode: "worktree",
      });
      assert.equal(updated.title, "Renamed");
      assert.equal(updated.createdAt, created.createdAt);
      assert.isTrue(updated.autoPull);
      assert.deepEqual(updated.projectIcon, { kind: "emoji", emoji: "🦊" });
      assert.equal(updated.faviconPath, "/work/project/custom.svg");
      assert.equal(updated.defaultThreadEnvMode, "worktree");

      const byId = yield* service.getById(projectId);
      const byWorkspace = yield* service.getByWorkspaceRoot("/work/project/");
      assert.isTrue(Option.isSome(byId));
      assert.isTrue(Option.isSome(byWorkspace));
      assert.equal(Option.getOrThrow(byWorkspace).id, projectId);
      assert.isTrue(Option.getOrThrow(byId).autoPull);
      assert.deepEqual(Option.getOrThrow(byId).projectIcon, updated.projectIcon);
      assert.equal(Option.getOrThrow(byId).faviconPath, updated.faviconPath);
      assert.equal(Option.getOrThrow(byId).defaultThreadEnvMode, "worktree");
      const reset = yield* service.update({
        commandId: CommandId.make("command:project:reset-appearance"),
        projectId,
        autoPull: false,
        projectIcon: null,
        faviconPath: null,
        defaultThreadEnvMode: null,
      });
      assert.isFalse(reset.autoPull);
      assert.isNull(reset.projectIcon);
      assert.equal(
        (yield* waitForProject(
          service,
          projectId,
          (project) => project.faviconPath === hydratedCreated.faviconPath,
        )).faviconPath,
        hydratedCreated.faviconPath,
      );
      assert.isNull(reset.defaultThreadEnvMode);
      assert.deepEqual(
        (yield* service.snapshot).projects.map((project) => project.id),
        [projectId],
      );

      const deleted = yield* service.delete({
        commandId: CommandId.make("command:project:delete"),
        projectId,
      });
      assert.isNotNull(deleted.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.isTrue(Option.isSome(yield* service.getById(projectId, { includeDeleted: true })));
      assert.deepEqual((yield* service.snapshot).projects, []);

      const sql = yield* SqlClient.SqlClient;
      const changes = yield* sql<{ readonly event_type: string }>`
        SELECT event_type
        FROM orchestration_events
        WHERE aggregate_kind = 'project' AND stream_id = ${projectId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        changes.map((change) => change.event_type),
        ["project.created", "project.meta-updated", "project.meta-updated", "project.deleted"],
      );
    }),
  );

  it.effect("keeps a valid tracked folder list and refuses the others", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:tracked-folders");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-tracked-" }),
      );
      yield* fileSystem.makeDirectory(`${work}/app/packages/web`, { recursive: true });
      yield* fileSystem.makeDirectory(`${work}/api`);
      yield* fileSystem.writeFileString(`${work}/notes.txt`, "not a folder\n");
      const folder = (folderPath: string) => ({ path: folderPath, name: "Folder" });
      const invalid = [
        ["relative", [folder("sibling")]],
        ["own-folder", [folder(`${work}/app/`)]],
        ["parent", [folder(work)]],
        ["duplicate", [folder(`${work}/api`), folder(`${work}/api/`)]],
        ["too-many", Array.from({ length: 129 }, (_, index) => folder(`/work/other/${index}`))],
        ["missing", [folder(`${work}/gone`)]],
        ["file", [folder(`${work}/notes.txt`)]],
      ] as const;
      const create = (key: string, trackedFolders: ReadonlyArray<ProjectTrackedFolder>) =>
        service.create({
          commandId: CommandId.make(`command:tracked:create:${key}`),
          projectId,
          title: "Tracked",
          workspaceRoot: `${work}/app`,
          trackedFolders,
        });
      const update = (key: string, change: Partial<ProjectService.ProjectUpdateInput>) =>
        service.update({
          commandId: CommandId.make(`command:tracked:update:${key}`),
          projectId,
          ...change,
        });

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* create(key, trackedFolders).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      const tracked = [folder(path.join(work, "api")), folder(path.join(work, "app/packages/web"))];
      const created = yield* create("valid", [folder(`${work}/api/`), tracked[1]!]);
      assert.deepEqual(created.trackedFolders, tracked);

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* update(key, { trackedFolders }).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      // The kept list is checked against the new folder, and stays as it was when refused.
      assert.equal(
        (yield* update("move-onto", { workspaceRoot: `${work}/api` }).pipe(Effect.flip))._tag,
        "ProjectInvalidError",
      );
      assert.deepEqual((yield* update("rename", { title: "Renamed" })).trackedFolders, tracked);
      assert.deepEqual(
        Option.getOrThrow(yield* service.getById(projectId)).trackedFolders,
        tracked,
      );
      // One folder out or in applies to the list the project has, not to one a client read.
      assert.deepEqual(
        (yield* update("untrack", { untrackFolders: [`${work}/api/`] })).trackedFolders,
        tracked.slice(1),
      );
      assert.deepEqual(
        (yield* update("track", { trackFolders: tracked })).trackedFolders,
        tracked.toReversed(),
      );
      yield* update("reorder", { trackedFolders: tracked });
      // A folder already tracked may go missing; only one being added has to be there.
      yield* fileSystem.remove(`${work}/api`, { recursive: true });
      assert.deepEqual(
        (yield* update("gone", { trackedFolders: tracked })).trackedFolders,
        tracked,
      );
      assert.deepEqual((yield* update("clear", { trackedFolders: [] })).trackedFolders, []);

      // A moved project lists the repositories of the folder it moved to, without being told.
      const moved = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-moved-" }),
      );
      yield* fileSystem.makeDirectory(`${moved}/web/.git`, { recursive: true });
      assert.deepEqual((yield* update("move", { workspaceRoot: moved })).trackedFolders, [
        { path: path.join(moved, "web"), name: "web", discovered: true },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("distinguishes replayed deletes and rejects stale clone registrations", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:clone-replay");
      const registration = {
        projectId,
        title: "Clone",
        workspaceRoot: "/work/clone-replay",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      yield* registerCloneProject(service, registration);
      yield* registerCloneProject(service, registration);
      const conflicting = { ...registration, projectId: ProjectId.make("project:conflict-replay") };
      assert.equal(
        (yield* Effect.flip(registerCloneProject(service, conflicting)))._tag,
        "ProjectConflictError",
      );
      const deletion = { projectId, commandId: CommandId.make("command:delete:clone-replay") };
      const original = yield* service.deleteWithStatus(deletion);
      assert.isTrue(original.committed);
      const replay = yield* service.deleteWithStatus(deletion);
      assert.equal((yield* replay.readProject).id, projectId);
      assert.isFalse(replay.committed);
      for (const attempt of [registration, conflicting]) {
        const error = yield* Effect.flip(registerCloneProject(service, attempt));
        assert.equal(error._tag, "OrchestrationDispatchCommandError");
      }
    }),
  );

  it.effect("a finished clone opens at its subfolder when the checkout has it", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-clone-" }),
      );
      yield* fileSystem.makeDirectory(`${checkout}/apps/web`, { recursive: true });
      const pin = yield* pinCheckout(checkout);
      const finish = (key: string, subdirectory: string | null) =>
        Effect.gen(function* () {
          const projectId = ProjectId.make(`project:clone-${key}`);
          yield* service.create({
            commandId: CommandId.make(`command:clone:create:${key}`),
            projectId,
            title: "Clone",
            workspaceRoot: checkout,
          });
          const committedRoot = yield* service.finishClone(
            {
              projectId,
              workspaceRoot: checkout,
              attemptId: key,
              destinationIdentity: pin.identity,
              subdirectory,
            },
            Effect.void,
          );
          yield* service.delete({
            commandId: CommandId.make(`command:clone:delete:${key}`),
            projectId,
          });
          return committedRoot;
        });

      assert.equal(yield* finish("nested", "apps/web"), path.join(checkout, "apps/web"));
      assert.equal(yield* finish("root", "."), checkout);
      assert.equal(yield* finish("root-slash", "./"), checkout);
      assert.equal(yield* finish("missing", "apps/gone"), checkout);
      yield* fileSystem.writeFileString(path.join(checkout, "README"), "ordinary file");
      assert.equal(yield* finish("file", "README"), checkout);
      assert.equal(yield* finish("escape", "../"), checkout);
      yield* fileSystem.makeDirectory(path.join(checkout, ".git"));
      assert.equal(yield* finish("metadata", ".git"), checkout);
      if (!(yield* HostProcess.isWindows)) {
        const ordinary = path.join(checkout, "git~1");
        yield* fileSystem.makeDirectory(ordinary);
        assert.equal(yield* finish("ordinary", "git~1"), ordinary);
        const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-outside-" });
        yield* fileSystem.symlink(outside, path.join(checkout, "alias"));
        assert.equal(yield* finish("link", "alias"), checkout);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the registered root when clone access is revoked or the project moved", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "project-clone-access-" }),
      );
      const checkout = path.join(parent, "checkout");
      const other = path.join(parent, "other");
      yield* fs.makeDirectory(path.join(checkout, "app"), { recursive: true });
      yield* fs.makeDirectory(other);
      const projectId = ProjectId.make("project:clone-access");
      yield* service.create({
        commandId: CommandId.make("command:clone-access:create"),
        projectId,
        title: "Clone",
        workspaceRoot: checkout,
      });
      const clone = {
        projectId,
        workspaceRoot: checkout,
        attemptId: "access",
        destinationIdentity: (yield* pinCheckout(checkout)).identity,
        subdirectory: "app",
      };
      let permitted = true;
      const verifyDestination = Effect.suspend(() => {
        if (!permitted)
          return Effect.fail(
            new SourceControlRepositoryError({
              provider: SourceControlProviderKind.make("unknown"),
              operation: "cloneRepository",
              detail: "Access revoked",
            }),
          );
        permitted = false;
        return Effect.void;
      });
      assert.isTrue(yield* Effect.isFailure(service.finishClone(clone, verifyDestination)));
      assert.equal(Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot, checkout);
      yield* service.update({
        commandId: CommandId.make("command:clone-access:move"),
        projectId,
        workspaceRoot: other,
      });
      assert.isTrue(yield* Effect.isFailure(service.finishClone(clone, Effect.void)));
      assert.equal(Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot, other);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-bootstraps a workspace exactly once", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));
      const input = {
        commandId: CommandId.make("command:bootstrap:first"),
        projectId: ProjectId.make("project:bootstrap"),
        title: "Bootstrap",
        workspaceRoot: "/work/bootstrap/",
      };
      const first = yield* service.bootstrap(input);
      const second = yield* service.bootstrap({
        ...input,
        commandId: CommandId.make("command:bootstrap:second"),
        projectId: ProjectId.make("project:bootstrap:unused"),
      });
      assert.isTrue(first.created);
      assert.isFalse(second.created);
      assert.equal(second.project.id, first.project.id);
    }),
  );

  it.effect("commits the event, the row and the receipt together, once per command id", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:retry");
      const input = {
        commandId: CommandId.make("command:retry:create"),
        projectId,
        title: "Retry",
        workspaceRoot: "/work/retry",
      };
      const first = yield* service.create(input);
      const retried = yield* service.create(input);
      assert.deepEqual(retried, first);
      const updateInput = {
        commandId: CommandId.make("command:retry:update"),
        projectId,
        autoPull: true,
      };
      yield* service.update(updateInput);
      yield* service.update(updateInput);

      const committed = yield* sql<{
        readonly sequence: number;
        readonly event_type: string;
        readonly receipt_sequence: number;
        readonly status: string;
        readonly aggregate_kind: string;
      }>`
        SELECT events.sequence, events.event_type,
          receipts.result_sequence AS receipt_sequence, receipts.status, receipts.aggregate_kind
        FROM orchestration_events AS events
        JOIN orchestration_command_receipts AS receipts ON receipts.command_id = events.command_id
        WHERE events.stream_id = ${projectId}
        ORDER BY events.sequence
      `;
      assert.deepEqual(
        committed.map((row) => [row.event_type, row.status, row.aggregate_kind]),
        [
          ["project.created", "accepted", "project"],
          ["project.meta-updated", "accepted", "project"],
        ],
      );
      for (const row of committed) assert.equal(row.receipt_sequence, row.sequence);
      assert.isTrue(Option.getOrThrow(yield* service.getById(projectId)).autoPull);
    }),
  );

  it.effect("replays a rejected receipt instead of re-planning the command", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:rejected");
      yield* service.create({
        commandId: CommandId.make("command:rejected:create"),
        projectId,
        title: "Rejected",
        workspaceRoot: "/work/rejected",
      });
      const invalid = {
        commandId: CommandId.make("command:rejected:script"),
        projectId,
        scripts: [
          {
            id: "Not.Valid",
            name: "Invalid",
            command: "true",
            icon: "play" as const,
            runOnWorktreeCreate: false,
          },
        ],
      };
      const first = yield* service.update(invalid).pipe(Effect.flip);
      assert.equal(first._tag, "ProjectInvalidError");
      assert.include(first.message, "Script IDs must be 1-24 lowercase letters");
      const replayed = yield* service
        .update({ ...invalid, scripts: [{ ...invalid.scripts[0]!, id: "valid" }] })
        .pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      const receipts = yield* sql<{ readonly status: string; readonly aggregate_id: string }>`
        SELECT status, aggregate_id FROM orchestration_command_receipts
        WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(receipts, [{ status: "rejected", aggregate_id: projectId }]);
      const events = yield* sql`
        SELECT sequence FROM orchestration_events WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(events, []);
      assert.deepEqual(Option.getOrThrow(yield* service.getById(projectId)).scripts, []);
    }),
  );

  it.effect("saves a project's actions where Settings reads them", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("project:actions");
      const script = {
        id: "likec4-start",
        name: "LikeC4 podgląd",
        command: "npx -y likec4@latest start",
        icon: "play" as const,
        runOnWorktreeCreate: false,
      };
      yield* service.create({
        commandId: CommandId.make("command:actions:create"),
        projectId,
        title: "Actions",
        workspaceRoot: "/work/actions",
        scripts: [script],
      });
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultProjectScripts,
        [script],
      );
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { defaultProjectScripts: [script], defaultThreadEnvMode: "worktree" },
        },
      });
      yield* service.update({
        commandId: CommandId.make("command:actions:update"),
        projectId,
        scripts: [],
      });
      assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], {
        defaultProjectScripts: [],
        defaultThreadEnvMode: "worktree",
      });
      // A retried command must not put its old actions back over a later edit.
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [script] } },
      });
      yield* service.update({
        commandId: CommandId.make("command:actions:update"),
        projectId,
        scripts: [],
      });
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultProjectScripts,
        [script],
      );
    }),
  );

  it.effect("saves a project's default model in its Settings overrides", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("project:default-model");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "medium" }],
      };
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "worktree" } },
      });
      yield* service.create({
        commandId: CommandId.make("command:default-model:create"),
        projectId,
        title: "Default model",
        workspaceRoot: "/work/default-model",
      });
      yield* service.update({
        commandId: CommandId.make("command:default-model:update"),
        projectId,
        defaultModelSelection: modelSelection,
      });
      assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], {
        defaultThreadEnvMode: "worktree",
        defaultModelSelection: modelSelection,
      });
    }),
  );

  it.effect("rejects a workspace another active project holds", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const other = ProjectId.make("project:conflict:mover");
      yield* service.create({
        commandId: CommandId.make("command:conflict:holder"),
        projectId: ProjectId.make("project:conflict:holder"),
        title: "Holder",
        workspaceRoot: "/work/conflict",
      });
      yield* service.create({
        commandId: CommandId.make("command:conflict:mover"),
        projectId: other,
        title: "Mover",
        workspaceRoot: "/work/conflict-mover",
      });
      const move = yield* service
        .update({
          commandId: CommandId.make("command:conflict:move"),
          projectId: other,
          workspaceRoot: "/work/conflict",
        })
        .pipe(Effect.flip);
      assert.equal(move._tag, "ProjectConflictError");
      assert.equal(
        Option.getOrThrow(yield* service.getById(other)).workspaceRoot,
        "/work/conflict-mover",
      );
    }),
  );

  it.effect("treats a deleted project as missing for updates and new deletes", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:deleted-target");
      yield* service.create({
        commandId: CommandId.make("command:deleted-target:create"),
        projectId,
        title: "Deleted target",
        workspaceRoot: "/work/deleted-target",
      });
      yield* service.delete({
        commandId: CommandId.make("command:deleted-target:delete"),
        projectId,
      });
      const again = yield* service
        .delete({ commandId: CommandId.make("command:deleted-target:delete-again"), projectId })
        .pipe(Effect.flip);
      assert.instanceOf(again, ProjectService.ProjectNotFoundError);
      const events = yield* sql<{ readonly event_type: string }>`
        SELECT event_type FROM orchestration_events
        WHERE stream_id = ${projectId} ORDER BY sequence ASC
      `;
      assert.deepEqual(
        events.map((event) => event.event_type),
        ["project.created", "project.deleted"],
      );
    }),
  );

  it.effect("rolls back the event and receipt when the row write fails", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:atomic");
      yield* sql`
        CREATE TRIGGER fail_project_row BEFORE INSERT ON projection_projects
        WHEN NEW.project_id = 'project:atomic'
        BEGIN SELECT RAISE(ABORT, 'injected row failure'); END
      `;
      const input = {
        commandId: CommandId.make("command:atomic:create"),
        projectId,
        title: "Atomic",
        workspaceRoot: "/work/atomic",
      };
      const failure = yield* service.create(input).pipe(Effect.flip);
      assert.equal(failure._tag, "ProjectOperationError");
      const leftovers = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM orchestration_command_receipts WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM projection_projects WHERE project_id = ${projectId}) AS count
      `;
      assert.equal(leftovers[0]?.count, 0);
      yield* sql`DROP TRIGGER fail_project_row`;
      assert.equal((yield* service.create(input)).id, projectId);
    }),
  );
});

it.effect("keeps project snapshots available when optional metadata enrichment fails", () =>
  Effect.gen(function* () {
    const layerFailingMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) =>
          Effect.fail(
            new ProjectFaviconResolver.ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot,
              cause: "permission denied",
            }),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:failed-enrichment");
      yield* service.create({
        commandId: CommandId.make("command:failed-enrichment:create"),
        projectId,
        title: "Still visible",
        workspaceRoot: "/work/failed-enrichment",
      });

      const snapshot = yield* service.snapshot;
      assert.equal(snapshot.projects.length, 1);
      assert.equal(snapshot.projects[0]?.id, projectId);
      assert.equal(snapshot.projects[0]?.title, "Still visible");
      assert.isNull(snapshot.projects[0]?.repositoryIdentity ?? null);
      assert.isNull(snapshot.projects[0]?.faviconPath ?? null);
    }).pipe(Effect.provide(layerTestFor(layerFailingMetadata)));
  }),
);

const registeredClone = Effect.fnUntraced(function* (
  service: ProjectService.ProjectService["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspaceRoot = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "clone-publish-" }),
  );
  const projectId = ProjectId.make("project:clone-publish");
  yield* service.create({
    commandId: CommandId.make("command:clone-publish:create"),
    projectId,
    title: "Clone",
    workspaceRoot,
  });
  const app = path.join(workspaceRoot, "app");
  yield* fs.makeDirectory(app);
  const clone = {
    projectId,
    workspaceRoot,
    attemptId: "publish",
    destinationIdentity: (yield* pinCheckout(workspaceRoot)).identity,
    subdirectory: "app",
  };
  return { app, clone, finish: service.finishClone(clone, Effect.void) };
});

it.effect("preserves an operational subdirectory open failure without committing the parent", () =>
  Effect.gen(function* () {
    const service = yield* ProjectService.make;
    const { app, clone, finish } = yield* registeredClone(service);
    const cause = Object.assign(new Error("Too many open files"), { code: "EMFILE" });
    const original = verifiedFiles.openPinnedDirectory;
    const open = vi
      .spyOn(verifiedFiles, "openPinnedDirectory")
      .mockImplementation((...args) =>
        args[0] === app ? Promise.reject(cause) : original(...args),
      );
    const error = yield* Effect.flip(finish).pipe(
      Effect.ensuring(Effect.sync(() => open.mockRestore())),
    );
    assert.strictEqual(error._tag, "ProjectOperationError");
    if (error._tag === "ProjectOperationError") {
      assert.strictEqual(error.cause, cause);
      assert.strictEqual(error.workspaceRoot, app);
    }
    assert.equal(
      Option.getOrThrow(yield* service.getById(clone.projectId)).workspaceRoot,
      clone.workspaceRoot,
    );
    assert.equal(yield* finish, app);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("accepts the verified clone root independently of a transient read after commit", () =>
  Effect.gen(function* () {
    const store = yield* ProjectStore.ProjectStoreV2;
    let failRoot: string | undefined;
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        ...store,
        get: (id, options) =>
          store.get(id, options).pipe(
            Effect.flatMap((row) => {
              if (Option.isSome(row) && row.value.workspaceRoot === failRoot) {
                failRoot = undefined;
                return Effect.fail(
                  new ProjectStore.ProjectStoreV2Error({
                    operation: "get",
                    cause: new Error("Transient project read failure"),
                  }),
                );
              }
              return Effect.succeed(row);
            }),
          ),
      }),
    );
    const { clone, app, finish } = yield* registeredClone(service);
    failRoot = app;
    assert.equal(yield* finish, app);
    const read = service.getById(clone.projectId);
    assert.isTrue(yield* Effect.isFailure(read));
    assert.equal(Option.getOrThrow(yield* read).workspaceRoot, app);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "accepts a fresh finalization on the same checkout without replaying the old attempt",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const fs = yield* FileSystem.FileSystem;
      const { app, clone } = yield* registeredClone(service);
      const first = { ...clone, attemptId: "first", subdirectory: null };
      assert.equal(yield* service.finishClone(first, Effect.void), clone.workspaceRoot);
      assert.isTrue(yield* Effect.isFailure(service.finishClone(first, Effect.void)));

      // Emptying the owned folder permits a fresh clone into the same directory.
      yield* fs.remove(app);
      assert.deepEqual(yield* fs.readDirectory(clone.workspaceRoot), []);
      yield* fs.makeDirectory(app);
      const replay = service.finishClone({ ...clone, attemptId: first.attemptId }, Effect.void);
      assert.isTrue(yield* Effect.isFailure(replay));
      const readRoot = service
        .getById(clone.projectId)
        .pipe(Effect.map((project) => Option.getOrThrow(project).workspaceRoot));
      assert.equal(yield* readRoot, clone.workspaceRoot);
      const fresh = service.finishClone({ ...clone, attemptId: "second" }, Effect.void);
      assert.equal(yield* fresh, app);
      assert.equal(yield* readRoot, app);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("refuses a replayed receipt for a different project update during finalization", () =>
  Effect.gen(function* () {
    const service = yield* ProjectService.make;
    const { clone, finish } = yield* registeredClone(service);
    yield* service.update({
      projectId: clone.projectId,
      commandId: CommandId.make(`project-clone-done:${clone.projectId}:${clone.attemptId}`),
      title: "Previous operation",
    });
    assert.isTrue(yield* Effect.isFailure(finish));
    assert.equal(
      Option.getOrThrow(yield* service.getById(clone.projectId)).workspaceRoot,
      clone.workspaceRoot,
    );
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["authorization", "checkout", "subfolder", "relationship", "refresh"] as const)(
  "can cancel clone finalization while waiting on %s before the protected write",
  (phase) =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const block = async () => {
        entered.resolve();
        await gate.promise;
      };
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ProjectEnrichmentService.ProjectEnrichmentService, {
          ...enrichment,
          refreshRepositoryIdentity: () =>
            phase === "refresh" ? Effect.promise(block) : Effect.void,
        }),
      );
      const { app, clone } = yield* registeredClone(service);
      const open = verifiedFiles.openPinnedDirectory;
      const matches = verifiedFiles.namedCheckoutMatches;
      const released: string[] = [];
      const openSpy = vi
        .spyOn(verifiedFiles, "openPinnedDirectory")
        .mockImplementation(async (...args) => {
          const directory = args[0];
          const pin = await open(...args);
          if (
            (phase === "checkout" && directory === clone.workspaceRoot) ||
            (phase === "subfolder" && directory === app)
          )
            await block();
          return {
            ...pin,
            close: async () => {
              await pin.close();
              released.push(directory);
              if (released.length === (phase === "checkout" ? 1 : 2)) closed.resolve();
            },
          };
        });
      const matchSpy = vi
        .spyOn(verifiedFiles, "namedCheckoutMatches")
        .mockImplementation(async (...args) => {
          if (phase === "relationship") await block();
          return matches(...args);
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          gate.resolve();
          openSpy.mockRestore();
          matchSpy.mockRestore();
        }),
      );
      // The tracker masks cancellation after Git succeeds.
      const running = yield* service
        .finishClone(clone, phase === "authorization" ? Effect.promise(block) : Effect.void)
        .pipe(Effect.uninterruptible, Effect.forkChild);
      yield* Effect.promise(() => entered.promise);
      const cancellation = yield* Fiber.interrupt(running).pipe(Effect.forkChild);
      const settled = yield* Fiber.await(cancellation).pipe(
        Effect.timeoutOption("500 millis"),
        TestClock.withLive,
      );
      const early = released.slice();
      gate.resolve();
      yield* Fiber.join(cancellation);
      assert.isTrue(Option.isSome(settled));
      if (phase !== "refresh") assert.deepEqual(early, []);
      if (phase !== "authorization") yield* Effect.promise(() => closed.promise);
      const expected =
        phase === "authorization"
          ? []
          : phase === "checkout"
            ? [clone.workspaceRoot]
            : [clone.workspaceRoot, app];
      assert.sameMembers(released, expected);
      assert.equal(
        Option.getOrThrow(yield* service.getById(clone.projectId)).workspaceRoot,
        clone.workspaceRoot,
      );
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("lets a protected clone write settle if cancellation arrives after inspection", () =>
  Effect.gen(function* () {
    const service = yield* ProjectService.make;
    const { app, clone } = yield* registeredClone(service);
    const entered = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    let checks = 0;
    const verify = Effect.gen(function* () {
      // The second access check belongs to the protected write.
      if (++checks === 2) {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(gate);
      }
    });
    const running = yield* service
      .finishClone(clone, verify)
      .pipe(Effect.uninterruptible, Effect.forkChild);
    yield* Deferred.await(entered);
    const cancel = yield* Fiber.interrupt(running).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(cancel);
    assert.equal(Option.getOrThrow(yield* service.getById(clone.projectId)).workspaceRoot, app);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each([
  "authorization",
  "open",
  "close",
  "checkout name",
  "relationship",
  "descriptor",
] as const)(
  "expires a stalled clone %s check without blocking other projects or closing live pins",
  (phase) =>
    Effect.gen(function* () {
      if (phase === "descriptor" && (yield* HostProcess.isWindows)) return;
      const service = yield* ProjectService.make;
      const { app, clone } = yield* registeredClone(service);
      const checkout = clone.workspaceRoot;
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const block = async () => {
        entered.resolve();
        await gate.promise;
      };
      const open = verifiedFiles.openPinnedDirectory;
      const matches = verifiedFiles.namedDirectoryMatches;
      const linked = verifiedFiles.namedCheckoutMatches;
      let opened = 0;
      let names = 0;
      let relationships = 0;
      let accesses = 0;
      const released: string[] = [];
      const openSpy = vi
        .spyOn(verifiedFiles, "openPinnedDirectory")
        .mockImplementation(async (...args) => {
          const pin = await open(...args);
          const temporary = args[0] === checkout && ++opened === 2;
          if (temporary && phase === "open") await block();
          const close = async () => {
            if (temporary && phase === "close") await block();
            await pin.close();
            if (!temporary) {
              released.push(args[0]);
              if (released.length === 2) closed.resolve();
            }
          };
          if (phase !== "descriptor" || opened > 1 || !pin.hasName) return { ...pin, close };
          // One rejected descriptor lookup must not release the sibling
          // handle until its own pending name check finishes.
          let checks = 0;
          const matchesName = pin.hasName;
          return {
            ...pin,
            close,
            hasName: async (name: string) => {
              if (++checks === 2) {
                if (name === app) throw new Error("Missing child name");
                await block();
              }
              return matchesName(name);
            },
          };
        });
      const nameSpy = vi
        .spyOn(verifiedFiles, "namedDirectoryMatches")
        .mockImplementation(async (...args) => {
          if (phase === "checkout name" && ++names === 2) await block();
          return matches(...args);
        });
      const linkedSpy = vi
        .spyOn(verifiedFiles, "namedCheckoutMatches")
        .mockImplementation(async (...args) => {
          if (phase === "relationship" && ++relationships === 2) await block();
          return linked(...args);
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          gate.resolve();
          openSpy.mockRestore();
          nameSpy.mockRestore();
          linkedSpy.mockRestore();
        }),
      );
      const started = yield* Deferred.make<void>();
      const authorize = Effect.gen(function* () {
        if (++accesses !== 2) return;
        if (phase === "authorization") yield* Effect.promise(block);
        // Time already spent authorizing the write must not reset inside the transaction.
        if (phase === "relationship") {
          yield* Deferred.succeed(started, undefined);
          yield* Effect.sleep("3 seconds");
        }
      });
      const finish = service.finishClone(clone, authorize);
      const running = yield* finish.pipe(Effect.uninterruptible, Effect.forkChild);
      if (phase === "relationship") {
        yield* Deferred.await(started);
        yield* TestClock.adjust("3 seconds");
      }
      yield* Effect.promise(() => entered.promise);
      yield* TestClock.adjust(phase === "relationship" ? "2 seconds" : "5 seconds");
      const settled = yield* Fiber.await(running).pipe(
        Effect.timeoutOption("500 millis"),
        TestClock.withLive,
      );
      const early = released.slice();
      const unrelated = yield* service
        .create({
          projectId: ProjectId.make("unrelated-project"),
          commandId: CommandId.make("unrelated-create"),
          title: "Unrelated",
          workspaceRoot: "/unrelated",
        })
        .pipe(Effect.forkChild);
      const published = yield* Fiber.await(unrelated).pipe(
        Effect.timeoutOption("500 millis"),
        TestClock.withLive,
      );
      gate.resolve();
      yield* Fiber.await(running);
      yield* Fiber.join(unrelated);
      assert.isTrue(Option.isSome(settled) && Exit.isFailure(settled.value));
      assert.isTrue(Option.isSome(published) && Exit.isSuccess(published.value));
      assert.deepEqual(early, []);
      yield* Effect.promise(() => closed.promise);
      assert.sameMembers(released, [checkout, app]);
      assert.equal(
        Option.getOrThrow(yield* service.getById(clone.projectId)).workspaceRoot,
        checkout,
      );
      // A late validation cannot claim the receipt or finish the rolled-back write.
      assert.equal(yield* finish, app);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("rejects a checkout moved during the final relative child lookup", () =>
  Effect.gen(function* () {
    if (yield* HostProcess.isWindows) return;
    const service = yield* ProjectService.make;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { app, clone, finish } = yield* registeredClone(service);
    const checkout = clone.workspaceRoot;
    const moved = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "move-parent-" }),
      "checkout",
    );
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const open = verifiedFiles.openPinnedDirectory;
    const matches = verifiedFiles.namedDirectoryMatches;
    let names = 0;
    let relativeChecks = 0;
    const nameSpy = vi
      .spyOn(verifiedFiles, "namedDirectoryMatches")
      .mockImplementation(async (...args) => {
        if (args[0] === checkout) names++;
        return matches(...args);
      });
    const openSpy = vi
      .spyOn(verifiedFiles, "openPinnedDirectory")
      .mockImplementation(async (...args) => {
        const pin = await open(...args);
        if (args[0] !== checkout || !pin.matchesChild) return pin;
        const matchesChild = pin.matchesChild;
        return {
          ...pin,
          matchesChild: async (relative: string, identity: string) => {
            const linked = await matchesChild(relative, identity);
            if (names === 2 && ++relativeChecks === 2) {
              entered.resolve();
              await gate.promise;
            }
            return linked;
          },
        };
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        gate.resolve();
        openSpy.mockRestore();
        nameSpy.mockRestore();
      }),
    );
    const running = yield* finish.pipe(Effect.forkChild);
    yield* Effect.promise(() => entered.promise);
    yield* fs.rename(checkout, moved).pipe(Effect.ensuring(Effect.sync(() => gate.resolve())));
    assert.isTrue(yield* Effect.isFailure(Fiber.join(running)));
    assert.equal(
      Option.getOrThrow(yield* service.getById(clone.projectId)).workspaceRoot,
      checkout,
    );
    yield* fs.rename(moved, checkout);
    assert.equal(yield* finish, app);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["temporary checkout", "retained checkout", "retained subfolder"] as const)(
  "reports a rejected clone %s close once without exposing the native error",
  (phase) =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const { app, clone, finish } = yield* registeredClone(service);
      const checkout = clone.workspaceRoot;
      const marker = "sensitive-native-close-detail";
      const logs: string[] = [];
      const warned = Promise.withResolvers<void>();
      const logger = Logger.make(({ message, logLevel, cause }) => {
        if (logLevel !== "Warn") return;
        logs.push(String(message) + Cause.pretty(cause));
        warned.resolve();
      });
      const open = verifiedFiles.openPinnedDirectory;
      let checkoutOpens = 0;
      let attempts = 0;
      const spy = vi
        .spyOn(verifiedFiles, "openPinnedDirectory")
        .mockImplementation(async (...args) => {
          const pin = await open(...args);
          const kind =
            args[0] === app
              ? "retained subfolder"
              : ++checkoutOpens === 1
                ? "retained checkout"
                : "temporary checkout";
          if (kind !== phase) return pin;
          return {
            ...pin,
            close: async () => {
              attempts++;
              await pin.close();
              throw new Error(`${marker} at ${args[0]}`);
            },
          };
        });
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
      const result = yield* finish.pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        Effect.exit,
      );
      const readRoot = service
        .getById(clone.projectId)
        .pipe(Effect.map((project) => Option.getOrThrow(project).workspaceRoot));
      if (phase === "temporary checkout") {
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) {
          assert.isFalse(Cause.hasDies(result.cause));
          assert.isTrue(Cause.hasFails(result.cause));
          const error = Cause.squash(result.cause);
          assert.propertyVal(error, "_tag", "ProjectOperationError");
          const diagnostic = Cause.pretty(result.cause) + JSON.stringify(error);
          assert.notInclude(diagnostic, marker);
          assert.notInclude(diagnostic, checkout);
        }
        assert.equal(yield* readRoot, checkout);
        spy.mockRestore();
        // The rejected verification must not consume this attempt's receipt.
        assert.equal(yield* finish, app);
      } else {
        assert.deepEqual(result, Exit.succeed(app));
        yield* Effect.promise(() => warned.promise).pipe(
          Effect.timeoutOption("500 millis"),
          TestClock.withLive,
        );
        assert.lengthOf(logs, 1);
        assert.include(logs[0]!, "Could not release a retained clone directory handle.");
        assert.notInclude(logs[0]!, marker);
        assert.notInclude(logs[0]!, checkout);
        assert.equal(yield* readRoot, app);
      }
      assert.equal(attempts, 1);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

const holdPinClose = Effect.fnUntraced(function* (directory: string, skip: number) {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const open = verifiedFiles.openPinnedDirectory;
  const spy = vi.spyOn(verifiedFiles, "openPinnedDirectory").mockImplementation(async (...args) => {
    const pin = await open(...args);
    if (args[0] !== directory || skip-- !== 0) return pin;
    return {
      ...pin,
      close: async () => {
        entered.resolve();
        await gate.promise;
        await pin.close();
        closed.resolve();
      },
    };
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      gate.resolve();
      spy.mockRestore();
    }),
  );
  return {
    entered: Effect.promise(() => entered.promise),
    release: gate.resolve,
    closed: Effect.promise(() => closed.promise),
  };
});

it.effect("rolls back when the selected folder moves during the final checkout check", () =>
  Effect.gen(function* () {
    if (yield* HostProcess.isWindows) return;
    const service = yield* ProjectService.make;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { app, clone, finish } = yield* registeredClone(service);
    const moved = path.join(clone.workspaceRoot, "moved");
    // Skip the retained pin and pause the temporary close just before the transaction.
    const check = yield* holdPinClose(clone.workspaceRoot, 1);
    const running = yield* finish.pipe(Effect.forkChild);
    yield* check.entered;
    yield* fs.rename(app, moved);
    yield* fs.makeDirectory(app);
    check.release();
    assert.isTrue(yield* Effect.isFailure(Fiber.join(running)));
    assert.equal(
      Option.getOrThrow(yield* service.getById(clone.projectId)).workspaceRoot,
      clone.workspaceRoot,
    );
    yield* fs.remove(app);
    yield* fs.rename(moved, app);
    assert.equal(yield* finish, app);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("rolls back when the same selected folder returns under a replacement checkout", () =>
  Effect.gen(function* () {
    // The Windows pins prevent renames of the entire directory chain.
    if (yield* HostProcess.isWindows) return;
    const service = yield* ProjectService.make;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { app, clone, finish } = yield* registeredClone(service);
    const checkout = clone.workspaceRoot;
    const holding = yield* fs.makeTempDirectoryScoped({ prefix: "clone-relocated-" });
    const moved = path.join(holding, "checkout");
    const movedApp = path.join(moved, "app");
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const matches = verifiedFiles.namedDirectoryMatches;
    let checks = 0;
    const spy = vi
      .spyOn(verifiedFiles, "namedDirectoryMatches")
      .mockImplementation(async (...args) => {
        const result = await matches(...args);
        // Pause after the original checkout passed the transaction's name check.
        if (args[0] === checkout && ++checks === 2) {
          entered.resolve();
          await gate.promise;
        }
        return result;
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        gate.resolve();
        spy.mockRestore();
      }),
    );

    const running = yield* finish.pipe(Effect.forkChild);
    yield* Effect.promise(() => entered.promise);
    yield* Effect.gen(function* () {
      yield* fs.rename(checkout, moved);
      yield* fs.makeDirectory(checkout);
      yield* fs.rename(movedApp, app);
    }).pipe(Effect.ensuring(Effect.sync(() => gate.resolve())));
    assert.isTrue(yield* Effect.isFailure(Fiber.join(running)));
    assert.equal(
      Option.getOrThrow(yield* service.getById(clone.projectId)).workspaceRoot,
      checkout,
    );

    // Restore the original relationship. A rollback must also free the command receipt.
    yield* fs.rename(app, movedApp);
    yield* fs.remove(checkout);
    yield* fs.rename(moved, checkout);
    assert.equal(yield* finish, app);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["checkout", "subdirectory"])(
  "publishes the accepted root without waiting on a stalled %s pin release",
  (target) =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const { app, clone, finish } = yield* registeredClone(service);
      const pin = yield* holdPinClose(target === "checkout" ? clone.workspaceRoot : app, 0);
      const running = yield* finish.pipe(Effect.forkChild);
      yield* pin.entered;
      yield* Effect.yieldNow;
      const settled = running.pollUnsafe();
      pin.release();
      yield* pin.closed;
      assert.equal(yield* Fiber.join(running), app);
      assert.isDefined(settled);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["checkout", "subdirectory"])(
  "rolls back the project update and receipt when the %s changes at commit",
  (replacement) =>
    Effect.gen(function* () {
      // Windows prevents the rename for the lifetime of the directory pin.
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "project-clone-swap-" }),
      );
      const checkout = path.join(parent, "checkout");
      const app = path.join(checkout, "app");
      const moved = path.join(parent, "moved");
      const target = replacement === "checkout" ? checkout : app;
      yield* fs.makeDirectory(app, { recursive: true });
      const pin = yield* pinCheckout(checkout);
      const projectId = ProjectId.make("project:swap");
      const eventSink = yield* EventSink.EventSinkV2;
      let swapped = false;
      const gatedSink = EventSink.EventSinkV2.of({
        ...eventSink,
        commitProjectCommand: (input) =>
          input.commandId === `project-clone-done:${projectId}:swap` && !swapped
            ? eventSink.commitProjectCommand({
                ...input,
                beforeCommit: Effect.gen(function* () {
                  // Replace the no-op access check with a swap just before the transaction.
                  yield* fs.rename(target, moved);
                  yield* fs.makeDirectory(app, { recursive: true });
                  swapped = true;
                }),
              })
            : eventSink.commitProjectCommand(input),
      });
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(EventSink.EventSinkV2, gatedSink),
      );
      yield* service.create({
        commandId: CommandId.make("command:swap:create"),
        projectId,
        title: "Clone",
        workspaceRoot: checkout,
      });
      const finish = service.finishClone(
        {
          projectId,
          workspaceRoot: checkout,
          attemptId: "swap",
          destinationIdentity: pin.identity,
          subdirectory: "app",
        },
        Effect.void,
      );
      assert.isTrue(yield* Effect.isFailure(finish));
      assert.isTrue(swapped);
      assert.equal(Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot, checkout);
      yield* fs.remove(target, { recursive: true });
      yield* fs.rename(moved, target);
      assert.equal(yield* finish, app);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["/pending", "/pending/checkout", "/pending/checkout/app"])(
  "blocks registration of %s during pending clone cleanup without rejecting receipt replays",
  (workspaceRoot) =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const projectId = ProjectId.make("pending-registration");
      const create = service.create({
        projectId,
        workspaceRoot,
        title: "Pending",
        commandId: CommandId.make("pending-create"),
      });
      const move = service.update({
        projectId,
        workspaceRoot,
        commandId: CommandId.make("pending-move"),
      });
      const reserve = Effect.acquireRelease(
        Effect.sync(() => reserveCleanup("/pending/checkout", "held")),
        (release) => Effect.sync(release),
      );
      const release = yield* reserve;
      assert.equal((yield* Effect.flip(create))._tag, "ProjectInvalidError");
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      release();
      assert.equal((yield* create).workspaceRoot, workspaceRoot);

      const away = (id: string) =>
        service.update({
          projectId,
          workspaceRoot: "/pending/checkout-other",
          commandId: CommandId.make(id),
        });
      yield* away("move-away");
      const resume = yield* reserve;
      assert.equal((yield* Effect.flip(move))._tag, "ProjectInvalidError");
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot,
        "/pending/checkout-other",
      );
      resume();
      assert.equal((yield* move).workspaceRoot, workspaceRoot);

      yield* away("move-again");
      yield* reserve;
      assert.equal((yield* create).workspaceRoot, "/pending/checkout-other");
      assert.equal((yield* move).workspaceRoot, "/pending/checkout-other");
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["at registration", "before commit", "through an aliased child"])(
  "blocks a moved checkout under pending cleanup %s",
  (phase) =>
    Effect.gen(function* () {
      // The Windows handle prevents this move for the lifetime of the reservation.
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "registration-alias-" }),
      );
      const checkout = path.join(parent, "checkout");
      const moved = path.join(parent, "moved");
      yield* fs.makeDirectory(checkout);
      const pin = yield* pinCheckout(checkout);
      const release = reserveCleanup(checkout, pin.identity);
      yield* Effect.addFinalizer(() => Effect.sync(release));
      const sink = yield* EventSink.EventSinkV2;
      let renamed = false;
      const move = Effect.gen(function* () {
        if (renamed) return;
        yield* fs.rename(checkout, moved);
        renamed = true;
      });
      if (phase !== "before commit") yield* move;
      let workspaceRoot = moved;
      if (phase === "through an aliased child") {
        const child = path.join(moved, "app");
        yield* fs.makeDirectory(child);
        workspaceRoot = path.join(parent, "alias");
        yield* fs.symlink(child, workspaceRoot);
      }
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(EventSink.EventSinkV2, {
          ...sink,
          commitProjectCommand: (input) =>
            sink.commitProjectCommand(
              phase === "before commit" ? { ...input, beforeCommit: move } : input,
            ),
        }),
      );
      const projectId = ProjectId.make("held-checkout");
      const register = service.create({
        projectId,
        commandId: CommandId.make("register-moved-checkout"),
        title: "Moved checkout",
        workspaceRoot,
      });
      assert.equal((yield* Effect.flip(register))._tag, "ProjectInvalidError");
      assert.isTrue(renamed);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      release();
      assert.equal((yield* register).workspaceRoot, workspaceRoot);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["create", "update"] as const)(
  "keeps settings and the project row together when cleanup races %s",
  (operation) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const checkout = path.join(parent, "checkout");
      yield* fs.makeDirectory(checkout);
      const pin = yield* pinCheckout(checkout);
      const workspaceRoot = (yield* HostProcess.isWindows) ? checkout : path.join(parent, "alias");
      if (workspaceRoot !== checkout) yield* fs.symlink(checkout, workspaceRoot);
      const sink = yield* EventSink.EventSinkV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("settings-race");
      const commandId = CommandId.make("settings-race");
      const script = {
        id: "action",
        name: "Action",
        command: "echo action",
        icon: "play" as const,
        runOnWorktreeCreate: false,
      };
      const previousRoot = path.join(parent, "previous");
      const reserve = tryReserveCleanup(checkout, pin.identity);
      if (operation === "update") {
        yield* (yield* ProjectService.make).create({
          commandId: CommandId.make("initial-create"),
          projectId,
          title: "Previous",
          workspaceRoot: previousRoot,
          scripts: [{ ...script, command: "echo previous" }],
        });
      }
      let attempted = false;
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          // Simulate cleanup starting after the settings write but before SQL.
          saveProjectDefaults: (...args) =>
            settings.saveProjectDefaults(...args).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  attempted = true;
                  const release = yield* reserve;
                  release?.();
                  assert.isNull(release);
                }),
              ),
            ),
        }),
      );
      const previous = (yield* settings.getSettings).projectSettingsOverrides[projectId];
      const input = { projectId, title: "New", workspaceRoot, commandId, scripts: [script] };
      const apply = operation === "create" ? service.create(input) : service.update(input);
      const release = yield* Effect.acquireRelease(reserve, (release) =>
        Effect.sync(() => release?.()),
      );
      assert.isNotNull(release);
      assert.equal((yield* Effect.flip(apply))._tag, "ProjectInvalidError");
      assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], previous);
      assert.equal(
        Option.getOrUndefined(yield* service.getById(projectId))?.workspaceRoot,
        operation === "create" ? undefined : previousRoot,
      );
      assert.isTrue(Option.isNone(yield* sink.readProjectReceipt(commandId)));
      release?.();

      assert.equal((yield* apply).workspaceRoot, workspaceRoot);
      assert.isTrue(attempted);
      const saved = (yield* settings.getSettings).projectSettingsOverrides[projectId];
      assert.deepEqual(saved?.defaultProjectScripts, [script]);
      assert.isTrue(Option.isSome(yield* sink.readProjectReceipt(commandId)));
      const after = yield* reserve;
      assert.isNotNull(after);
      after?.();
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["create", "update"] as const)(
  "undoes a tentative %s when a different project wins the same command receipt",
  (action) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("tentative");
      const winner = ProjectId.make("other");
      const commandId = CommandId.make("shared");
      const sink = yield* EventSink.EventSinkV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const previous = { defaultThreadEnvMode: "local" as const };
      if (action === "update") {
        yield* (yield* ProjectService.make).create({
          projectId,
          title: "Previous",
          workspaceRoot: "/previous",
          commandId: CommandId.make("initial-create"),
        });
        yield* settings.updateSettings({ projectSettingsOverrides: { [projectId]: previous } });
      }
      let writes = 0;
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          saveProjectDefaults: (...args) =>
            settings.saveProjectDefaults(...args).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  writes++;
                  yield* sink
                    .commitRejectedProjectCommand({
                      projectId: winner,
                      commandId,
                      commandType: "project.create",
                      rejectedAt: yield* DateTime.now,
                      error: "conflict",
                    })
                    .pipe(Effect.orDie);
                }),
              ),
            ),
        }),
      );
      const input = {
        projectId,
        commandId,
        title: "Tentative",
        workspaceRoot: "/tentative",
        scripts: [],
      };
      const apply =
        action === "create"
          ? service.create(input)
          : service.update({ ...input, defaultThreadEnvMode: null });
      for (let i = 0; i < 2; i++) {
        assert.equal((yield* Effect.flip(apply))._tag, "ProjectOperationError");
        assert.deepEqual(
          (yield* settings.getSettings).projectSettingsOverrides[projectId],
          action === "create" ? undefined : previous,
        );
        assert.equal(
          Option.getOrUndefined(yield* service.getById(projectId))?.workspaceRoot,
          action === "create" ? undefined : "/previous",
        );
        assert.equal(
          Option.getOrThrow(yield* sink.readProjectReceipt(commandId)).projectId,
          winner,
        );
      }
      assert.equal(writes, 1);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["same-value", "away and back"] as const)(
  "keeps an intervening %s settings save when the project transaction fails",
  (scenario) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("tentative-defaults");
      const save = (defaultAutoPull: boolean) =>
        settings.updateSettings({
          projectSettingsOverrides: { [projectId]: { defaultAutoPull } },
        });
      yield* (yield* ProjectService.make).create({
        projectId,
        title: "Initial",
        workspaceRoot: "/initial",
        commandId: CommandId.make("create"),
      });
      yield* save(false);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER reject_update BEFORE UPDATE ON projection_projects
        WHEN NEW.project_id = 'tentative-defaults'
        BEGIN SELECT RAISE(ABORT, 'rejected'); END`;
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          saveProjectDefaults: (...args) =>
            settings.saveProjectDefaults(...args).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (scenario === "away and back") yield* save(false);
                  yield* save(true);
                }),
              ),
            ),
        }),
      );
      const commandId = CommandId.make("update");
      const apply = service.update({ projectId, commandId, title: "Rejected", autoPull: true });
      assert.isTrue(yield* Effect.isFailure(apply));
      assert.equal(Option.getOrThrow(yield* service.getById(projectId)).title, "Initial");
      assert.isTrue(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultAutoPull,
      );
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["commit", "reject"] as const)(
  "uses the latest project overrides when a concurrent edit precedes the settings write on %s",
  (outcome) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("write-order");
      yield* (yield* ProjectService.make).create({
        commandId: CommandId.make("initial"),
        projectId,
        title: "Project",
        workspaceRoot: "/previous",
      });
      const sql = yield* SqlClient.SqlClient;
      if (outcome === "reject") {
        yield* sql`CREATE TRIGGER reject_update BEFORE UPDATE ON projection_projects
        WHEN NEW.project_id = 'write-order'
        BEGIN SELECT RAISE(ABORT, 'rejected'); END`;
      }
      const current = { defaultAutoPull: true, defaultThreadEnvMode: "worktree" as const };
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          saveProjectDefaults: (...args) =>
            settings
              .updateSettings({ projectSettingsOverrides: { [projectId]: current } })
              .pipe(Effect.andThen(settings.saveProjectDefaults(...args))),
        }),
      );
      const move = service.update({
        commandId: CommandId.make("move"),
        projectId,
        workspaceRoot: "/changed",
        scripts: [],
        defaultThreadEnvMode: null,
      });
      if (outcome === "reject") assert.isTrue(yield* Effect.isFailure(move));
      else assert.equal((yield* move).workspaceRoot, "/changed");
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId],
        outcome === "reject" ? current : { defaultAutoPull: true, defaultProjectScripts: [] },
      );
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["create", "update", "later edit"] as const)(
  "preserves settings on a late %s refusal when a pending checkout moves",
  (scenario) =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const checkout = path.join(parent, "checkout");
      const workspaceRoot = path.join(parent, "moved");
      yield* fs.makeDirectory(checkout);
      const pin = yield* pinCheckout(checkout);
      const release = reserveCleanup(checkout, pin.identity);
      yield* Effect.addFinalizer(() => Effect.sync(release));
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("late-refusal");
      const previous = { defaultThreadEnvMode: "worktree" as const };
      if (scenario !== "create") {
        yield* (yield* ProjectService.make).create({
          projectId,
          title: "Previous",
          workspaceRoot: path.join(parent, "previous"),
          commandId: CommandId.make("previous"),
        });
        yield* settings.updateSettings({ projectSettingsOverrides: { [projectId]: previous } });
      }
      const later = { defaultAutoPull: true };
      let moved = false;
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          saveProjectDefaults: (...args) =>
            settings.saveProjectDefaults(...args).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (moved) return;
                  yield* fs.rename(checkout, workspaceRoot).pipe(Effect.orDie);
                  moved = true;
                  if (scenario === "later edit") {
                    yield* settings.updateSettings({
                      projectSettingsOverrides: { [projectId]: later },
                    });
                  }
                }),
              ),
            ),
        }),
      );
      const input = {
        projectId,
        workspaceRoot,
        title: "New",
        commandId: CommandId.make("move"),
        scripts: [
          {
            id: "action",
            name: "Action",
            command: "echo new",
            icon: "play" as const,
            runOnWorktreeCreate: false,
          },
        ],
      };
      const apply = scenario === "create" ? service.create(input) : service.update(input);
      assert.equal((yield* Effect.flip(apply))._tag, "ProjectInvalidError");
      assert.isTrue(moved);
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId],
        scenario === "create" ? undefined : scenario === "later edit" ? later : previous,
      );
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("rolls back a registration if pending clone cleanup starts during beforeCommit", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projectId = ProjectId.make("cleanup-race");
    const workspaceRoot = "/cleanup-race";
    let release: (() => void) | undefined;
    yield* Effect.addFinalizer(() => Effect.sync(() => release?.()));
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, {
        ...sink,
        commitProjectCommand: (input) =>
          sink.commitProjectCommand({
            ...input,
            // Simulate cleanup starting between the first guard and the transaction.
            beforeCommit: Effect.sync(() => {
              release ??= reserveCleanup(workspaceRoot, "late");
            }),
          }),
      }),
    );
    const register = service.create({
      projectId,
      title: "Registration",
      workspaceRoot,
      commandId: CommandId.make("registration-race"),
    });
    assert.equal((yield* Effect.flip(register))._tag, "ProjectInvalidError");
    assert.isTrue(Option.isNone(yield* service.getById(projectId)));
    release?.();
    assert.equal((yield* register).workspaceRoot, workspaceRoot);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("serializes two projects claiming the same workspace root", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const firstReachedCommit = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.projectId === "project:race:first"
          ? Deferred.succeed(firstReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirst)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const claim = (name: string) =>
      service.create({
        commandId: CommandId.make(`command:race:${name}`),
        projectId: ProjectId.make(`project:race:${name}`),
        title: name,
        workspaceRoot: "/work/race",
      });
    const first = yield* claim("first").pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(firstReachedCommit);
    const second = yield* claim("second").pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    assert.isUndefined(second.pollUnsafe());
    yield* Deferred.succeed(releaseFirst, undefined);
    assert.equal((yield* Fiber.join(first)).id, "project:race:first");
    assert.equal((yield* Fiber.join(second))._tag, "ProjectConflictError");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("bumps topologyRevision even when interrupted after a durable project commit", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const committed = yield* Deferred.make<void>();
    const releaseCommit = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        Effect.gen(function* () {
          const result = yield* eventSink.commitProjectCommand(input);
          yield* Deferred.succeed(committed, undefined);
          yield* Deferred.await(releaseCommit);
          return result;
        }),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const projectId = ProjectId.make("project:interrupt-topology");
    const commandId = CommandId.make("command:interrupt-topology:create");
    assert.equal(yield* service.topologyRevision, 0);

    const creation = yield* service
      .create({
        commandId,
        projectId,
        title: "Interrupted create",
        workspaceRoot: "/work/interrupted-create",
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(committed);
    const interrupting = yield* Fiber.interrupt(creation).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(releaseCommit, undefined);
    yield* Fiber.join(interrupting);

    const exit = yield* Fiber.await(creation);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isTrue(Option.isSome(yield* service.getById(projectId)));
    assert.equal(yield* service.topologyRevision, 1);

    // Retrying the same command id replays the receipt without bumping topologyRevision twice.
    yield* service.create({
      commandId,
      projectId,
      title: "Interrupted create",
      workspaceRoot: "/work/interrupted-create",
    });
    assert.equal(yield* service.topologyRevision, 1);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "advances topologyRevision only after real commits, never during beforeCommit or on failed writes",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const eventSink = yield* EventSink.EventSinkV2;
      let failSettingsWrite = true;
      let failCommit = false;
      const observedDuringBeforeCommit: Array<number> = [];
      let serviceRef: Context.Service.Shape<typeof ProjectService.ProjectService> | null = null;

      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          saveProjectDefaults: (...args) =>
            Effect.gen(function* () {
              if (serviceRef !== null) {
                observedDuringBeforeCommit.push(yield* serviceRef.topologyRevision);
              }
              if (failSettingsWrite) {
                failSettingsWrite = false;
                return yield* new ServerSettingsError({
                  settingsPath: "/synthetic/settings.json",
                  operation: "write-file",
                  cause: new Error("Temporary settings write failure"),
                });
              }
              return yield* settings.saveProjectDefaults(...args);
            }),
        }),
        Effect.provideService(EventSink.EventSinkV2, {
          ...eventSink,
          commitProjectCommand: (input) =>
            failCommit
              ? Effect.suspend(() => {
                  failCommit = false;
                  return new EventSink.EventSinkWriteError({
                    eventCount: 1,
                    commandId: input.commandId,
                    cause: new Error("Simulated commit rollback"),
                  });
                })
              : eventSink.commitProjectCommand(input),
        }),
      );
      serviceRef = service;

      const projectId = ProjectId.make("project:before-commit-topology");
      assert.equal(yield* service.topologyRevision, 0);

      yield* service.create({
        commandId: CommandId.make("command:before-commit-topology:create"),
        projectId,
        title: "Before commit topology",
        workspaceRoot: "/work/before-commit-a",
      });
      assert.equal(yield* service.topologyRevision, 1);

      // Rename without topology changes keeps topologyRevision unchanged.
      yield* service.update({
        commandId: CommandId.make("command:before-commit-topology:rename"),
        projectId,
        title: "Renamed",
      });
      assert.equal(yield* service.topologyRevision, 1);

      const scripts = [
        {
          id: "setup",
          name: "Setup",
          command: "pnpm install",
          icon: "configure" as const,
          runOnWorktreeCreate: true,
        },
      ];
      const moveWithScripts = {
        commandId: CommandId.make("command:before-commit-topology:move"),
        projectId,
        workspaceRoot: "/work/before-commit-b",
        scripts,
      };

      // 1) Failing beforeCommit (settings write failure) must commit nothing and not bump revision.
      const beforeCommitErr = yield* service.update(moveWithScripts).pipe(Effect.flip);
      assert.equal(beforeCommitErr._tag, "ProjectOperationError");
      assert.deepEqual(observedDuringBeforeCommit, [1]);
      assert.equal(yield* service.topologyRevision, 1);
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot,
        "/work/before-commit-a",
      );

      // 2) A failed/rolled-back commit must also leave topologyRevision unchanged.
      failCommit = true;
      const commitErr = yield* service.update(moveWithScripts).pipe(Effect.flip);
      assert.equal(commitErr._tag, "ProjectOperationError");
      assert.deepEqual(observedDuringBeforeCommit, [1]);
      assert.equal(yield* service.topologyRevision, 1);

      // 3) Retrying the same commandId succeeds: beforeCommit still observes 1, then post-commit bumps to 2.
      const moved = yield* service.update(moveWithScripts);
      assert.equal(moved.workspaceRoot, "/work/before-commit-b");
      assert.deepEqual(resolveProjectScripts(yield* settings.getSettings, moved), scripts);
      assert.deepEqual(observedDuringBeforeCommit, [1, 1]);
      assert.equal(yield* service.topologyRevision, 2);

      // 4) Replaying the already-committed commandId skips beforeCommit and keeps topologyRevision at 2.
      yield* service.update(moveWithScripts);
      assert.deepEqual(observedDuringBeforeCommit, [1, 1]);
      assert.equal(yield* service.topologyRevision, 2);

      // 5) Deleting the project bumps topologyRevision to 3.
      yield* service.delete({
        commandId: CommandId.make("command:before-commit-topology:delete"),
        projectId,
      });
      assert.equal(yield* service.topologyRevision, 3);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("never creates a planned project root inside pending cleanup, even on replay", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const checkout = path.join(parent, "checkout");
    yield* fs.makeDirectory(checkout);
    const pin = yield* pinCheckout(checkout);
    const reserve = Effect.acquireRelease(
      Effect.sync(() => reserveCleanup(checkout, pin.identity)),
      (release) => Effect.sync(release),
    );
    const service = yield* ProjectService.make.pipe(Effect.provide(WorkspacePaths.layer));
    const create = (name: string, root: string) =>
      service.create({
        projectId: ProjectId.make(name),
        title: name,
        commandId: CommandId.make("create-" + name),
        workspaceRoot: root,
        createWorkspaceRootIfMissing: true,
      });
    const nested = path.join(checkout, "nested");
    const fresh = create("fresh", nested);
    const release = yield* reserve;
    assert.isTrue(yield* Effect.isFailure(fresh));
    assert.isFalse(yield* fs.exists(nested));
    const sibling = path.join(parent, "sibling");
    assert.equal((yield* create("sibling", sibling)).workspaceRoot, sibling);
    release();
    assert.equal((yield* fresh).workspaceRoot, nested);
    yield* fs.remove(nested, { recursive: true });
    yield* reserve;
    assert.equal((yield* fresh).workspaceRoot, nested);
    assert.isFalse(yield* fs.exists(nested));
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect.each(["moved", "redirected", "rejected", "other project", "update", "thread"] as const)(
  "checks the original receipt before creating any directory on %s replay",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const service = yield* ProjectService.make.pipe(Effect.provide(WorkspacePaths.layer));
      const input = {
        projectId: ProjectId.make("original"),
        commandId: CommandId.make("create-original"),
        title: "Original",
        workspaceRoot: path.join(parent, "original"),
        createWorkspaceRootIfMissing: true,
      };
      yield* service.create(input);
      const other = ProjectId.make("other");
      const missing = path.join(parent, "missing");
      if (scenario === "moved") {
        const moved = path.join(parent, "moved");
        yield* fs.rename(input.workspaceRoot, moved);
        assert.equal((yield* service.create(input)).id, input.projectId);
        assert.isFalse(yield* fs.exists(input.workspaceRoot));
        assert.isTrue(yield* fs.exists(moved));
        return;
      }
      const replay = { ...input, workspaceRoot: missing };
      if (scenario === "redirected") {
        assert.equal((yield* service.create(replay)).workspaceRoot, input.workspaceRoot);
      } else if (scenario === "rejected") {
        const conflict = { ...input, projectId: other, commandId: CommandId.make("conflict") };
        const first = yield* Effect.flip(service.create(conflict));
        assert.equal(first._tag, "ProjectConflictError");
        assert.deepEqual(
          yield* Effect.flip(service.create({ ...conflict, workspaceRoot: missing })),
          first,
        );
      } else if (scenario === "other project") {
        assert.equal(
          (yield* Effect.flip(service.create({ ...replay, projectId: other })))._tag,
          "ProjectOperationError",
        );
      } else if (scenario === "thread") {
        const commandId = CommandId.make("thread-archive");
        yield* (yield* EventSink.EventSinkV2).commitRejectedCommand({
          commandId,
          threadId: ThreadId.make("thread"),
          commandType: "thread.archive",
          rejectedAt: yield* DateTime.now,
          error: "rejected",
        });
        assert.equal(
          (yield* Effect.flip(service.create({ ...replay, projectId: other, commandId })))._tag,
          "ProjectOperationError",
        );
      } else {
        const commandId = CommandId.make("update-original");
        yield* service.update({ projectId: input.projectId, commandId, title: "Updated" });
        assert.equal(
          (yield* Effect.flip(service.create({ ...replay, commandId })))._tag,
          "ProjectOperationError",
        );
      }
      assert.isFalse(yield* fs.exists(missing));
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);
