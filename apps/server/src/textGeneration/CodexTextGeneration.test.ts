import { ProjectId } from "@t3tools/contracts";
import { writerLayer } from "./testing/writerLayer.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createModelSelection } from "@t3tools/shared/model";
import { expect } from "vite-plus/test";

import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DEFAULT_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-5.4-mini",
);

const layerCodexTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "writer-codex-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

interface FakeCodexInput {
  output: string;
  lifecycle?: { port: number; command: "exec" | "mcp list" };
  exitCode?: number;
  stderr?: string;
  requireImage?: boolean;
  requireServiceTier?: string;
  requireReasoningEffort?: string;
  forbidReasoningEffort?: boolean;
  requireArg?: string;
  forbidArg?: string;
  stdinMustContain?: string;
  stdinMustNotContain?: string;
  mcpServers?: ReadonlyArray<{ name: string; enabled: boolean }> | number;
  forbiddenCwd?: string;
  requireInstructions?: string;
  requireMcpServersOff?: ReadonlyArray<string>;
  requireOriginator?: string;
  requireCanonicalOutputPath?: boolean;
  requireDaybreakOff?: boolean;
  cliProbeVersion?: string | null | undefined;
}

function makeFakeCodexBinary(dir: string, input: FakeCodexInput) {
  const check = JSON.stringify({
    requireImage: input.requireImage ?? false,
    requireServiceTier: input.requireServiceTier ?? null,
    requireReasoningEffort: input.requireReasoningEffort ?? null,
    forbidReasoningEffort: input.forbidReasoningEffort ?? false,
    requireArg: input.requireArg ?? null,
    forbidArg: input.forbidArg ?? null,
    stdinMustContain: input.stdinMustContain ?? null,
    stdinMustNotContain: input.stdinMustNotContain ?? null,
    mcpServers: input.mcpServers ?? [],
    forbiddenCwd: input.forbiddenCwd ?? null,
    requireInstructions: input.requireInstructions ?? null,
    requireMcpServersOff: input.requireMcpServersOff ?? [],
    requireOriginator: input.requireOriginator ?? null,
    requireCanonicalOutputPath: input.requireCanonicalOutputPath ?? false,
    requireDaybreakOff: input.requireDaybreakOff ?? false,
    cliProbeVersion: input.cliProbeVersion === undefined ? "0.174.0" : input.cliProbeVersion,
    stderr: input.stderr ?? null,
    output: input.output,
    exitCode: input.exitCode ?? 0,
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    return writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        `const check = ${check};`,
        "const args = process.argv.slice(2);",
        'if (args.includes("--version")) {',
        '  console.log(check.cliProbeVersion === null ? "unknown" : `codex-cli ${check.cliProbeVersion}`);',
        "  process.exit(0);",
        "}",
        'const isMcpList = args.includes("mcp") && args.includes("list");',
        ...(input.lifecycle === undefined
          ? []
          : [
              `if (isMcpList === ${input.lifecycle.command === "mcp list"}) {`,
              'process.on("SIGTERM", () => {});',
              processProbeSource(input.lifecycle.port),
              "await new Promise(() => {});",
              "}",
            ]),
        "if (isMcpList) {",
        '  if (typeof check.mcpServers === "number") process.exit(check.mcpServers);',
        "  process.stdout.write(JSON.stringify(check.mcpServers));",
        "  process.exit(0);",
        "}",
        'const originalArgs = ` ${args.join(" ")} `;',
        "let outputPath = null;",
        "let seenImage = false;",
        'let seenServiceTier = "";',
        'let seenReasoningEffort = "";',
        "let daybreak = true;",
        'let instructions = "";',
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] === "--image") {',
        "    index += 1;",
        "    if (args[index]) seenImage = true;",
        '  } else if (args[index] === "--config") {',
        "    index += 1;",
        '    const value = args[index] ?? "";',
        '    if (value.startsWith("daybreak=")) daybreak = JSON.parse(value.slice("daybreak=".length));',
        '    if (value.startsWith("developer_instructions=")) instructions = JSON.parse(value.slice("developer_instructions=".length));',
        '    if (value.startsWith("service_tier=")) seenServiceTier = value;',
        '    if (value.startsWith("model_reasoning_effort=")) seenReasoningEffort = value;',
        '  } else if (args[index] === "--output-last-message") {',
        "    index += 1;",
        "    outputPath = args[index] ?? null;",
        "  }",
        "}",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        'const stdinContent = Buffer.concat(chunks).toString("utf8");',
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "// Like Codex: a later mcp_servers={...} override replaces servers earlier -c flags defined.",
        "const servers = new Map();",
        "const offServers = new Set();",
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] !== "-c" && args[index] !== "--config") continue;',
        '  const value = args[index + 1] ?? "";',
        '  if (value.startsWith("mcp_servers={")) {',
        '    const named = [...value.matchAll(/"([^"]+)"=\\{enabled=false\\}/g)].map((match) => match[1]);',
        "    for (const name of named) offServers.add(name);",
        "    for (const name of [...servers.keys()]) {",
        "      if (named.includes(name)) servers.set(name, false);",
        "      else servers.delete(name);",
        "    }",
        '  } else if (value.startsWith("mcp_servers.")) {',
        '    const [name, key] = value.slice("mcp_servers.".length).split(/[.=]/);',
        "    if (value === `mcp_servers.${name}.enabled=false`) offServers.add(name);",
        "    // An enabled flag alone toggles a server another layer (config.toml) defines.",
        '    if (key === "enabled" && !servers.has(name)) continue;',
        '    servers.set(name, servers.get(name) === true || key === "url" || key === "command");',
        "  }",
        "}",
        "for (const [name, hasTransport] of servers) {",
        '  if (!hasTransport) fail("Error loading config.toml: invalid transport in `mcp_servers." + name + "`", 12);',
        "}",
        "for (const name of check.requireMcpServersOff) {",
        '  if (!offServers.has(name)) fail("MCP server left on: " + name, 13);',
        "}",
        'if (check.requireDaybreakOff && daybreak) fail("Daybreak is unavailable for this model", 15);',
        "if (check.requireOriginator !== null && process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE !== check.requireOriginator) {",
        '  fail("unexpected originator: " + process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, 14);',
        "}",
        'if (check.forbiddenCwd !== null && process.cwd() === check.forbiddenCwd) fail("unexpected project access", 10);',
        "if (check.requireCanonicalOutputPath && outputPath !== null && NodeFS.realpathSync(outputPath) !== outputPath) {",
        '  fail("output path is not canonical: " + outputPath, 16);',
        "}",
        'if (check.requireInstructions !== null && !instructions.includes(check.requireInstructions)) fail("missing writer task", 11);',
        "if (check.requireArg !== null && !originalArgs.includes(` ${check.requireArg} `)) {",
        '  fail("missing arg: " + check.requireArg, 8);',
        "}",
        "if (check.forbidArg !== null && originalArgs.includes(` ${check.forbidArg} `)) {",
        '  fail("forbidden arg: " + check.forbidArg, 9);',
        "}",
        'if (check.requireImage && !seenImage) fail("missing --image input", 2);',
        "if (",
        "  check.requireServiceTier !== null &&",
        '  seenServiceTier !== `service_tier="${check.requireServiceTier}"`',
        ") {",
        '  fail("unexpected service tier config: " + seenServiceTier, 5);',
        "}",
        "if (",
        "  check.requireReasoningEffort !== null &&",
        '  seenReasoningEffort !== `model_reasoning_effort="${check.requireReasoningEffort}"`',
        ") {",
        '  fail("unexpected reasoning effort config: " + seenReasoningEffort, 6);',
        "}",
        "if (check.forbidReasoningEffort && seenReasoningEffort.length > 0) {",
        '  fail("reasoning effort config should be omitted: " + seenReasoningEffort, 7);',
        "}",
        "if (check.stdinMustContain !== null && !stdinContent.includes(check.stdinMustContain)) {",
        '  fail("stdin missing expected content", 3);',
        "}",
        "if (check.stdinMustNotContain !== null && stdinContent.includes(check.stdinMustNotContain)) {",
        '  fail("stdin contained forbidden content", 4);',
        "}",
        'if (check.stderr !== null) process.stderr.write(check.stderr + "\\n");',
        'if (outputPath !== null) NodeFS.writeFileSync(outputPath, check.output + "\\n");',
        "process.exitCode = check.exitCode;",
        "",
      ].join("\n"),
    });
  });
}

function setTempDirectory(directory: string): () => void {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = directory;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  };
}

function withFakeCodexEnv<A, E, R>(
  input: FakeCodexInput & {
    launchArgs?: string;
    environment?: NodeJS.ProcessEnv;
    models?: ReadonlyArray<string>;
    defaultModel?: string;
    customModels?: ReadonlyArray<string>;
    managedRuntime?: boolean;
    cliVersion?: string | null;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "writer-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    const config = decodeCodexSettings({
      binaryPath: codexPath,
      launchArgs: input.launchArgs,
      customModels: input.customModels,
    });
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      input.environment === undefined ? undefined : { ...process.env, ...input.environment },
      Effect.succeed({
        version: input.cliVersion ?? null,
        models: (input.models ?? []).map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          ...(slug === input.defaultModel ? { isDefault: true } : {}),
          capabilities: null,
        })),
      }),
      input.managedRuntime
        ? Effect.succeed({
            config,
            environment: input.environment ?? process.env,
            revision: "test",
          })
        : undefined,
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration", (it) => {
  it.effect.each(["exec"] as const)(
    "kills a stalled %s CLI when its request is interrupted",
    (command) =>
      Effect.gen(function* () {
        const probe = yield* makeProcessProbe;
        yield* withFakeCodexEnv(
          { output: "", lifecycle: { port: probe.port, command } },
          (textGeneration) =>
            Effect.gen(function* () {
              const fiber = yield* textGeneration
                .generateThreadTitle({
                  cwd: process.cwd(),
                  message: "Name this thread",
                  modelSelection: DEFAULT_TEST_MODEL_SELECTION,
                })
                .pipe(Effect.forkScoped);
              yield* probe.started;

              const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
              yield* probe.exited;
              yield* Fiber.join(interrupted);
              const exit = yield* Fiber.await(fiber);
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
            }),
        );
      }),
  );

  it.effect.each([
    {
      selectedModel: "gpt-6-luna",
      models: ["gpt-5.6-luna", "gpt-6-astra"],
      defaultModel: "gpt-6-astra",
      expected: "gpt-6-astra",
    },
    { selectedModel: "gpt-6-luna", models: [], expected: "gpt-6-luna" },
  ])(
    "dispatches $expected for $selectedModel from $models",
    ({ selectedModel, models, defaultModel, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Live title" }),
          models,
          ...(defaultModel ? { defaultModel } : {}),
          requireArg: `--model ${expected}`,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), selectedModel),
            });
            expect(result.title).toBe("Live title");
          }),
      ),
  );

  it.effect("preserves custom PR instructions and isolates the writer from the checkout", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes", body: "Removes default shapes." }),
        launchArgs: "--config 'developer_instructions=\"Use TEAM: as the PR title prefix\"'",
        forbiddenCwd: process.cwd(),
        requireInstructions: "Use TEAM: as the PR title prefix",
        forbidArg: "--dangerously-bypass-approvals-and-sandbox",
        mcpServers: [
          { name: "augmenter", enabled: true },
          { name: "my.server", enabled: true },
          { name: "already-off", enabled: false },
        ],
        requireArg:
          'exec --config mcp_servers={"augmenter"={enabled=false},"my.server"={enabled=false}} --config developer_instructions="Use',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "remove-default-shapes",
            commitSummary: "Remove default shapes",
            diffSummary: "shapes.ts | 2 --",
            diffPatch: "-addDefaultShapes();",
            threadContext: "user: in a few minutes PR will be up then $babysit-pr",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: "0.166.0", expected: true },
    { cliVersion: "0.149.0", expected: false },
  ])(
    "marks text generation threads as not user threads ($cliVersion)",
    ({ cliVersion, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Remove default shapes" }),
          cliVersion,
          ...(expected
            ? { requireArg: "--thread-source thread_title" }
            : { forbidArg: "--thread-source" }),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Remove default shapes");
          }),
      ),
  );

  it.effect("does not generate when Codex cannot list its MCP servers", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ branch: "remove-default-shapes" }),
        mcpServers: 2,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.flip);
          expect(error.detail).toContain("could not list its MCP servers");
        }),
    ),
  );

  it.effect("keeps user hooks off over launch args that turn them on", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Hookless title" }),
        launchArgs: "--config features.hooks=true --enable hooks",
        requireArg: "--config features.codex_hooks=false --config features.hooks=false",
        forbidArg: "--enable",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Hookless title");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: null, strict: false, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: "0.160.0", strict: true, expected: false },
    { cliVersion: "0.161.0", cliProbeVersion: "0.161.0", strict: true, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: null, strict: true, expected: false },
  ])("turns off inherited Daybreak when the CLI accepts it ($cliVersion, strict=$strict)", (row) =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Background title" }),
        cliVersion: row.cliVersion,
        cliProbeVersion: row.cliProbeVersion,
        launchArgs: `${row.strict ? "--strict-config " : ""}${row.expected ? "--config daybreak=true" : ""}`,
        requireDaybreakOff: row.expected,
        ...(row.expected ? {} : { forbidArg: "--config daybreak=false" }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Background title");
        }),
    ),
  );

  it.effect("passes exec-safe launch args into codex exec", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--strict-config --oss --local-provider ollama --listen off",
        requireArg: "--strict-config --oss --local-provider ollama",
        forbidArg: "--listen",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("generates branch names even when the ambient scope is already closed", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "feat/background-generation",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          // Background fibers can outlive request scopes; temp files scoped there would be reaped on creation.
          const closedScope = yield* Scope.make();
          yield* Scope.close(closedScope, Exit.void);

          const generated = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Please update session handling.",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.provideService(Scope.Scope, closedScope));

          expect(generated.branch).toBe("feat/background-generation");
        }),
    ),
  );

  it.effect("passes Codex a canonical output path when the temp directory is a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realTemp = yield* fs.makeTempDirectoryScoped({ prefix: "writer-codex-real-" });
      const linkParent = yield* fs.makeTempDirectoryScoped({ prefix: "writer-codex-link-" });
      const linkedTemp = path.join(linkParent, "tmp");
      yield* fs.symlink(realTemp, linkedTemp);
      const restoreTempDirectory = setTempDirectory(linkedTemp);
      yield* Effect.addFinalizer(() => Effect.sync(restoreTempDirectory));
      yield* withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Canonical title" }),
          requireCanonicalOutputPath: true,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Canonical title");
          }),
      );
    }),
  );
});

it.layer(layerCodexTextGenerationTest)("TextGeneration with a native writer", (it) => {
  const common = { cwd: process.cwd(), modelSelection: DEFAULT_TEST_MODEL_SELECTION };
  const input = {
    ...common,
    message: "Fix login timeout",
    projectTitle: "Private project label",
    previousTitle: "Seed title",
  };

  it.effect("keeps the first title and ordinary branch naming local", () =>
    withFakeCodexEnv({ output: "", exitCode: 8 }, (writer) =>
      Effect.gen(function* () {
        const service = yield* TextGeneration.TextGeneration;
        const initial = { ...common, message: input.message };
        expect(yield* service.generateThreadTitle(initial)).toEqual({ title: input.message });
        expect(
          yield* service.generateBranchName({
            ...initial,
            naming: { mode: "static", prefix: "work", instructions: "" },
          }),
        ).toEqual({ branch: "work/login-timeout" });
        expect(
          yield* service.generateBranchName({
            ...initial,
            naming: { mode: "semantic", prefix: "", instructions: "" },
          }),
        ).toEqual({ branch: "fix/login-timeout" });
        expect(
          yield* service
            .generateThreadTitle({
              ...input,
              projectId: ProjectId.make("disabled"),
            })
            .pipe(
              Effect.flip,
              Effect.map((failure) => failure.detail),
            ),
        ).toContain("unavailable");
      }).pipe(Effect.provide(writerLayer(writer))),
    ),
  );

  it.effect("regenerates titles only on request, without sharing the project name", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Login timeout" }),
        stdinMustContain: input.message,
        stdinMustNotContain: input.projectTitle,
      },
      (writer) =>
        Effect.gen(function* () {
          const service = yield* TextGeneration.TextGeneration;
          expect(yield* service.generateThreadTitle(input)).toEqual({ title: "Login timeout" });
        }).pipe(Effect.provide(writerLayer(writer))),
    ),
  );

  it.effect("uses the selected CLI for staged commits and PR descriptions", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Handle timeout",
          title: "Handle timeout",
          body: "Retry login",
        }),
        stdinMustContain: "+retryLogin()",
        requireArg: "--config features.shell_tool=false",
      },
      (writer) =>
        Effect.gen(function* () {
          const service = yield* TextGeneration.TextGeneration;
          const commit = yield* service.generateCommitMessage({
            ...common,
            branch: "work",
            stagedPatch: "+retryLogin()",
            stagedSummary: "login.ts",
          });
          expect(commit.subject).toBe("Handle timeout");
          const pr = yield* service.generatePrContent({
            ...common,
            baseBranch: "main",
            headBranch: "work",
            commitSummary: commit.subject,
            diffSummary: "login.ts",
            diffPatch: "+retryLogin()",
          });
          expect(pr).toEqual({ title: "Handle timeout", body: "Retry login" });
        }).pipe(Effect.provide(writerLayer(writer))),
    ),
  );

  it.effect.each([
    { enabled: false },
    { supportsTextGeneration: false },
    { installed: false, status: "error" as const },
    { auth: { status: "unauthenticated" as const }, status: "error" as const },
  ])("rejects unavailable writers without changing accounts %j", (overrides) =>
    withFakeCodexEnv({ output: "", exitCode: 8 }, (writer) =>
      Effect.gen(function* () {
        const service = yield* TextGeneration.TextGeneration;
        const failure = yield* service.generateThreadTitle(input).pipe(Effect.flip);
        expect(failure.detail).toContain("unavailable");
      }).pipe(Effect.provide(writerLayer(writer, overrides))),
    ),
  );
});
