// @effect-diagnostics nodeBuiltinImport:off - change a directory synchronously while processing its listing
import * as NodeFS from "node:fs";
import * as NodeWorkerThreads from "node:worker_threads";
import { FileFinder, type GrepResult } from "@ff-labs/fff-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { CHECKED_CWD_REFUSED } from "../process/checkedCwd.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { FallbackFileFinder } from "./FallbackFileFinder.ts";
import * as verifiedFiles from "./verifiedFiles.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

const testLayer = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

afterEach(() => {
  vi.restoreAllMocks();
});

it.live("answers content searches with git grep while a slow content index builds", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const repoRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-warmup-" });
    yield* vcsProcess.run({
      operation: "test.gitInit",
      command: "git",
      args: ["init"],
      cwd: repoRoot,
    });
    // User git config must not change git grep's records or make it refuse --untracked.
    for (const setting of ["grep.column", "grep.fullName", "submodule.recurse"]) {
      yield* vcsProcess.run({
        operation: "test.gitConfig",
        command: "git",
        args: ["config", setting, "true"],
        cwd: repoRoot,
      });
    }
    const cwd = path.join(repoRoot, "project");
    yield* fileSystem.makeDirectory(cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(
      path.join(cwd, "src/a.ts"),
      "const Needle = 1;\r\nneedles(a.b);\nnone\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "needle\n");
    // fff leaves out what `.ignore` excludes, so git results must leave it out too.
    yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "out/deep"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, "out/deep/g.txt"), "needle\n");

    let isWarmupComplete = false;
    const grep = vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [],
        totalMatched: 0,
        totalFilesSearched: 0,
        totalFiles: 0,
        filteredFileCount: 0,
        nextCursor: null,
      } satisfies GrepResult,
    }));
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
      getScanProgressAsync: async () => ({
        ok: true as const,
        value: { isScanning: false, isWarmupComplete },
      }),
      watchAsync: async () => ({ ok: true as const, value: () => undefined }),
      grepAsync: grep,
    } as unknown as FileFinder;
    const noPcreFinder = {
      ...finder,
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create")
      .mockReturnValueOnce({ ok: true, value: finder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder });

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
      searchIndex.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
        ...input,
      });

    expect(yield* search({})).toEqual({
      matches: [
        {
          path: "src/a.ts",
          lineNumber: 1,
          lineContent: "const Needle = 1;",
          matchRanges: [{ start: 6, end: 12 }],
        },
        {
          path: "src/a.ts",
          lineNumber: 2,
          lineContent: "needles(a.b);",
          matchRanges: [{ start: 0, end: 6 }],
        },
      ],
      truncated: false,
    });
    expect((yield* search({ caseSensitive: true, wholeWord: true })).matches).toEqual([]);
    expect((yield* search({ query: "a.b" })).matches.map((match) => match.matchRanges)).toEqual([
      [{ start: 8, end: 11 }],
    ]);
    expect(
      (yield* search({ query: "ne+dles?", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([[{ start: 6, end: 12 }], [{ start: 0, end: 7 }]]);
    // Git's match text can end on the `\r` of a CRLF line.
    expect(
      (yield* search({ query: "needle|1;.*", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([
      [
        { start: 6, end: 12 },
        { start: 15, end: 17 },
      ],
      [{ start: 0, end: 6 }],
    ]);
    expect(
      (yield* search({ query: "\\r", useRegex: true })).matches.map((match) => match.matchRanges),
    ).toEqual([[]]);
    expect(
      (yield* search({ query: "[a-z]e", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([
      [{ start: 4, end: 6 }],
      [
        { start: 6, end: 8 },
        { start: 10, end: 12 },
      ],
      [
        { start: 0, end: 2 },
        { start: 4, end: 6 },
      ],
      [{ start: 2, end: 4 }],
    ]);
    const invalid = yield* search({ query: "a.b(", useRegex: true });
    expect(invalid.matches).toEqual([]);
    expect(invalid.regexFallbackError).toBeDefined();
    expect(yield* search({ limit: 1 })).toMatchObject({ truncated: true });
    expect(grep).not.toHaveBeenCalled();

    // When git cannot give regex results or their ranges, fff answers once ready instead.
    const failingGitIndex = (
      failingArgument: string,
      stderr: string,
      output: { readonly exitCode: number; readonly stdout: string } = {
        exitCode: 128,
        stdout: "",
      },
    ) =>
      WorkspaceSearchIndex.make(cwd, "content").pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              input.args.includes(failingArgument)
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(output.exitCode),
                    stdout: output.stdout,
                    stderr,
                    stdoutTruncated: output.exitCode === 0,
                    stderrTruncated: false,
                  })
                : vcsProcess.run(input),
          }),
        ),
      );
    const regexInput = {
      query: "ne+dles?",
      limit: 10,
      caseSensitive: false,
      wholeWord: true,
      useRegex: true,
    };
    const noPcreIndex = yield* failingGitIndex(
      "-P",
      "fatal: cannot use Perl-compatible regexes when not compiled with USE_LIBPCRE\n",
    );
    expect((yield* noPcreIndex.searchContents(regexInput)).regexFallbackError).toBeUndefined();
    expect(grep).toHaveBeenCalledTimes(1);
    const noRangesIndex = yield* failingGitIndex("-o", "fatal: unexpected failure\n");
    yield* noRangesIndex.searchContents(regexInput);
    expect(grep).toHaveBeenCalledTimes(2);
    // Ranges output cut off after line 1: line 2 is left out and the result says so.
    const cutRangesIndex = yield* failingGitIndex("-o", "", {
      exitCode: 0,
      stdout: "src/a.ts\u00001\u00007\u0000Needle\nsrc/a.ts\u00002",
    });
    expect(yield* cutRangesIndex.searchContents(regexInput)).toEqual({
      matches: [
        {
          path: "src/a.ts",
          lineNumber: 1,
          lineContent: "const Needle = 1;",
          matchRanges: [{ start: 6, end: 12 }],
        },
      ],
      truncated: true,
    });
    // A column that does not point at its text (a file edited between the two runs, or invalid
    // UTF-8 before the match) still lands on that text, never on other text.
    const staleRangesIndex = yield* failingGitIndex("-o", "", {
      exitCode: 0,
      stdout: "src/a.ts\u00001\u00001\u0000Needle\n",
    });
    expect(
      (yield* staleRangesIndex.searchContents(regexInput)).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([[{ start: 6, end: 12 }]]);
    yield* fileSystem.writeFile(
      path.join(cwd, "src/latin1.ts"),
      new Uint8Array([...Buffer.from("caf"), 0xe9, ...Buffer.from(" needle needle\n")]),
    );
    expect(
      (yield* search({ query: "needle", wholeWord: true, useRegex: true })).matches.map((match) => [
        match.path,
        match.matchRanges,
      ]),
    ).toEqual([
      ["src/a.ts", [{ start: 6, end: 12 }]],
      [
        "src/latin1.ts",
        [
          { start: 5, end: 11 },
          { start: 12, end: 18 },
        ],
      ],
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/latin1.ts"));
    // Outside a UTF-8 locale, git's `.` matches one byte of `中`.
    yield* fileSystem.writeFileString(path.join(cwd, "src/cjk.ts"), "x中 y\n");
    vi.stubEnv("LC_ALL", "C");
    const partialCharacter = yield* search({ query: "x.", wholeWord: true, useRegex: true }).pipe(
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
    expect(partialCharacter.matches.map((match) => [match.path, match.matchRanges])).toEqual([
      ["src/cjk.ts", [{ start: 0, end: 2 }]],
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/cjk.ts"));

    // Lines longer than the 512-character cap are matched whole, then show only ranges that fit.
    yield* fileSystem.writeFileString(
      path.join(cwd, "src/long.ts"),
      [
        `${" ".repeat(600)}token`,
        `${" ".repeat(507)}tokenized`,
        `é token ${"d".repeat(600)} token`,
        `é tokenized${" ".repeat(600)}token`,
        // The cap falls inside the emoji, so the shown line drops it whole.
        `token ${"a".repeat(505)}😀`,
      ].join("\n"),
    );
    const longLines = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
      search({ query: "token", ...input }).pipe(
        Effect.map((result) =>
          result.matches.map((match) => [
            match.lineNumber,
            match.lineContent.length,
            match.matchRanges,
          ]),
        ),
      );
    const wholeWordLines = [
      [1, 512, []],
      [3, 512, [{ start: 2, end: 7 }]],
      [4, 512, []],
      [5, 511, [{ start: 0, end: 5 }]],
    ];
    expect(yield* longLines({ wholeWord: true })).toEqual(wholeWordLines);
    expect(yield* longLines({ query: "tok+en", wholeWord: true, useRegex: true })).toEqual(
      wholeWordLines,
    );
    expect(yield* longLines({ query: "tok+en\\w*", useRegex: true })).toEqual([
      [1, 512, []],
      [2, 512, []],
      [3, 512, [{ start: 2, end: 7 }]],
      [4, 512, [{ start: 2, end: 11 }]],
      [5, 511, [{ start: 0, end: 5 }]],
    ]);

    // Windows cannot name a file with a newline.
    if (HostProcess.Platform.defaultValue() !== "win32") {
      const newlinePath = "src/one\ntwo.txt";
      yield* fileSystem.writeFileString(path.join(cwd, newlinePath), "unique_lf_needle\n");
      for (const input of [
        { query: "unique_lf_needle" },
        { query: "unique_lf_n.+", useRegex: true },
      ]) {
        expect((yield* search({ ...input, caseSensitive: true })).matches).toEqual([
          {
            path: newlinePath,
            lineNumber: 1,
            lineContent: "unique_lf_needle",
            matchRanges: [{ start: 0, end: 16 }],
          },
        ]);
      }
      yield* fileSystem.remove(path.join(cwd, newlinePath));
    }

    isWarmupComplete = true;
    yield* search({});
    expect(grep).toHaveBeenCalledTimes(3);
    expect(finder.destroy).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

// fff reads HOME on Linux and macOS but the user profile on Windows, so a temp HOME cannot stand in there.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses to index a workspace rooted at the home directory",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-search-home-" }),
        );
        yield* fs.makeDirectory(path.join(home, "OneDrive", "Remix"), { recursive: true });
        yield* fs.writeFileString(path.join(home, "OneDrive", "Remix", "part.stl"), "solid part\n");
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("HOME", home)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        const result = yield* WorkspaceSearchIndex.make(home).pipe(
          Effect.flatMap((searchIndex) => searchIndex.search("stl", 50, undefined, false)),
          Effect.map(({ entries }) => entries),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: (error) => Effect.succeed(error._tag),
          }),
        );

        expect(result).toBe("WorkspaceSearchIndexCreateFailed");
      }),
    ).pipe(Effect.provide(testLayer)),
);

// Real fff: the native whole-word pattern must return what the plain search and the JS word check did.
it.live.each([
  { query: "needle", caseSensitive: true, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
  { query: "NEEDLE", caseSensitive: false, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
])("matches whole words in a real workspace for $query", ({ query, caseSensitive, expected }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-whole-word-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.ts"),
      "needleSuffix\nneedle, needle.\n\u00e9needle\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "notes.md"), "needle *.ts\n");
    yield* fileSystem.writeFileString(path.join(cwd, "fold.txt"), "\u017f\ns\n\u212a\nk\n");
    yield* fileSystem.writeFile(
      path.join(cwd, "unicode.txt"),
      Buffer.concat([
        Buffer.from(`${"wörldé\n".repeat(150)}wörld\nWöRLD “wörld”\nWÖRLD\nwörld²\n²`),
        Buffer.of(0xff, 0x0a, 0xff),
        Buffer.from("wörld"),
        Buffer.of(0xe2, 0x82, 0x0a),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query,
      limit: 500,
      caseSensitive,
      wholeWord: true,
      useRegex: false,
    });

    expect(
      result.matches
        .map(
          (match) =>
            `${match.path}:${match.lineNumber}:${match.matchRanges.map((range) => `${range.start}-${range.end}`).join(",")}`,
        )
        .toSorted(),
    ).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds indexed whole-word hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-long-line-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      [
        `${" ".repeat(600)}needle`,
        `${" ".repeat(600)}needleSuffix`,
        // The preview is cut right after these hits, and inside the é.
        `${" ".repeat(505)}needle\u00e9`,
        `${" ".repeat(506)}needle ${"x".repeat(100)}`,
        // Rust's `\b` takes `²` for a boundary; the JS word check does not.
        `${" ".repeat(600)}needle²`,
        "needleé x",
      ].join("\n"),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { query?: string; wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual([1, 2, 3, 4, 5, 6]);
    expect(yield* search({ wholeWord: true, useRegex: false })).toEqual([1, 4]);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // An empty alternative matches beside any space, which must not confirm a long line.
    expect(yield* search({ query: "needle|^", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    expect(yield* search({ query: "ne+dle", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // The shorter alternative must not hide the whole word that starts with it.
    const alternatives = yield* searchIndex.searchContents({
      query: "needle|needleé",
      limit: 10,
      caseSensitive: true,
      wholeWord: true,
      useRegex: true,
    });
    expect(alternatives.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
      [1, []],
      [3, []],
      [4, [{ start: 506, end: 512 }]],
      [6, [{ start: 0, end: 7 }]],
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds plain whole-word phrase hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-long-phrase-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      `${" ".repeat(600)}user.id\n${" ".repeat(600)}user.idle\n${" ".repeat(600)}User.Id here\n`,
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; caseSensitive: boolean }) =>
      searchIndex
        .searchContents({ query: "user.id", limit: 10, useRegex: false, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, caseSensitive: true })).toEqual([1, 2]);
    expect(yield* search({ wholeWord: true, caseSensitive: true })).toEqual([1]);
    expect(yield* search({ wholeWord: true, caseSensitive: false })).toEqual([1, 3]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds non-ASCII capitals as typed with match case off", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-capitals-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "notes.md"),
      "Über alles\nÜBER\nCafé au lait\nη οδος εδω\n",
    );
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.md"),
      `${"Überall\n".repeat(150)}Über\n`,
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string, wholeWord = false) =>
      searchIndex
        .searchContents({ query, limit: 10, caseSensitive: false, wholeWord, useRegex: false })
        .pipe(
          Effect.map((result) =>
            result.matches
              .filter((match) => wholeWord || match.path === "notes.md")
              .map(({ path, lineNumber, matchRanges }) => [path, lineNumber, matchRanges]),
          ),
        );

    const ueber = [
      ["notes.md", 1, [{ start: 0, end: 4 }]],
      ["notes.md", 2, [{ start: 0, end: 4 }]],
    ];
    expect(yield* search("Über")).toEqual(ueber);
    expect(yield* search("ÜBER")).toEqual(ueber);
    // A lowered capital still finds the lowercase letter, final sigma included, as before.
    expect(yield* search("CAFÉ")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("ΟΔΟΣ")).toEqual([["notes.md", 4, [{ start: 2, end: 6 }]]]);
    // A whole word is still found past 100 lines that hold it inside longer words.
    expect(yield* search("Über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "whole-word regex search finds a word past 100 lines that hold it inside longer words",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-regex-cap-" });
      yield* fileSystem.writeFileString(
        path.join(cwd, "words.ts"),
        `${"getUserName\n".repeat(110)}getUser\n`,
      );

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const result = yield* searchIndex.searchContents({
        query: "get[U]ser",
        limit: 10,
        caseSensitive: true,
        wholeWord: true,
        useRegex: true,
      });
      expect(result.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
        [111, [{ start: 0, end: 7 }]],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("maps fff content match ranges on non-UTF-8 lines", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-non-utf8-" });
    yield* fileSystem.writeFile(
      path.join(cwd, "latin1.ts"),
      Buffer.concat([
        Buffer.from("caf"),
        Buffer.of(0xe9),
        Buffer.from(" needle\r\ncaf"),
        Buffer.of(0xe9, 0xe9),
        Buffer.from(" needle needle\r\n"),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(
          Effect.map((result) =>
            result.matches.map((match) => [match.lineNumber, match.matchRanges]),
          ),
        );
    const expected = [
      [1, [{ start: 5, end: 11 }]],
      [
        2,
        [
          { start: 6, end: 12 },
          { start: 13, end: 19 },
        ],
      ],
    ];
    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual(expected);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "content search reports a file past the per-file match cap as truncated in both backends",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-file-cap-" });
      yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "out"));
      yield* fileSystem.writeFileString(path.join(cwd, "dense.ts"), "overcap\n".repeat(150));
      yield* fileSystem.writeFileString(path.join(cwd, "exact.ts"), "exactcap\n".repeat(100));
      yield* fileSystem.writeFileString(
        path.join(cwd, "whole.ts"),
        `${"wordcap\n".repeat(100)}${"wordcapExtra\n".repeat(20)}`,
      );
      yield* fileSystem.writeFileString(path.join(cwd, "out/dense.ts"), "igncap\n".repeat(150));
      yield* fileSystem.writeFileString(path.join(cwd, "other.ts"), "overcap\nexactcap\nigncap\n");

      const create = vi.spyOn(FileFinder, "create");
      const scanProgress = vi
        .spyOn(FileFinder.prototype, "getScanProgressAsync")
        .mockResolvedValue({
          ok: true,
          value: {
            scannedFilesCount: 0,
            isScanning: true,
            isWatcherReady: false,
            isWarmupComplete: false,
          },
        });
      const grep = vi.spyOn(FileFinder.prototype, "grepAsync");
      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const search = (query: string, wholeWordRegex = false) =>
        searchIndex.searchContents({
          query,
          limit: 500,
          caseSensitive: true,
          wholeWord: wholeWordRegex,
          useRegex: wholeWordRegex,
        });
      const runChecks = Effect.fn(function* () {
        const over = yield* search("overcap");
        expect(over.matches.filter((match) => match.path === "dense.ts")).toHaveLength(100);
        expect(over.matches).toHaveLength(101);
        expect(over.truncated).toBe(true);

        const exact = yield* search("exactcap");
        expect(exact.matches).toHaveLength(101);
        expect(exact.truncated).toBe(false);

        const whole = yield* search("wordcap", true);
        expect(whole.matches).toHaveLength(100);
        expect(whole.truncated).toBe(false);

        const ignored = yield* search("igncap");
        expect(ignored.matches.map((match) => match.path)).toEqual(["other.ts"]);
        expect(ignored.truncated).toBe(false);
      });

      yield* runChecks();
      expect(grep).not.toHaveBeenCalled();
      scanProgress.mockRestore();
      const finder = create.mock.results[0]?.value;
      if (!finder?.ok) return yield* Effect.die("Could not get the native content index");
      expect(yield* Effect.promise(() => finder.value.waitForIndexReady(15_000))).toEqual({
        ok: true,
        value: true,
      });
      yield* runChecks();
      expect(grep).toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("filters images before the fallback result cap and preserves regex and word options", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const hidden = path.join(cwd, "aaa.png");
    yield* fs.writeFileString(hidden, "cat private");
    yield* fs.writeFileString(path.join(cwd, "a.txt"), "scat dogmatic\nCAT\nDog\ncat\n");
    yield* fs.writeFileString(path.join(cwd, "b.txt"), "another visible file");
    yield* fs.writeFileString(path.join(cwd, "z.PNG"), "");
    const policy = { needsFiltering: () => true, isInternal: (file: string) => file === hidden };
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", policy);
    expect(yield* index.search("", 1, "file", true)).toEqual({
      entries: [{ path: "z.PNG", kind: "file" }],
      truncated: false,
    });
    const grep = (limit: number, caseSensitive = false) =>
      index.searchContents({
        query: "cat|dog",
        limit,
        caseSensitive,
        useRegex: true,
        wholeWord: true,
      });
    const partial = yield* grep(2);
    expect(partial.matches.map((match) => match.lineContent)).toEqual(["CAT", "Dog"]);
    expect(partial.truncated).toBe(true);
    expect(partial.regexFallbackError).toBeUndefined();
    const plain = yield* index.searchContents({
      query: "cat",
      limit: 3,
      caseSensitive: false,
      useRegex: false,
      wholeWord: true,
    });
    expect(plain.matches.map((match) => match.lineContent)).toEqual(["CAT", "cat"]);
    const complete = yield* grep(3);
    expect(complete.matches.map((match) => match.lineContent)).toEqual(["CAT", "Dog", "cat"]);
    expect(complete.truncated).toBe(false);
    expect((yield* grep(3, true)).matches.map((match) => match.lineContent)).toEqual(["cat"]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("rechecks empty files immediately and refreshes the unwatched fallback index", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const old = path.join(cwd, "old.txt");
    yield* fs.writeFileString(old, "");
    const policy = { needsFiltering: () => true, isInternal: () => false };
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", policy);
    const search = () =>
      index.searchContents({
        query: "needle",
        limit: 3,
        wholeWord: false,
        useRegex: false,
        caseSensitive: true,
      });
    expect((yield* search()).matches).toEqual([]);
    yield* fs.writeFileString(old, "needle");
    expect((yield* search()).matches.map((match) => match.path)).toEqual(["old.txt"]);
    yield* fs.remove(old);
    yield* fs.writeFileString(path.join(cwd, "new.txt"), "needle");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    const scan = FallbackFileFinder.prototype.scanFilesAsync;
    const spy = vi
      .spyOn(FallbackFileFinder.prototype, "scanFilesAsync")
      .mockImplementation(async function (this: FallbackFileFinder, ...args) {
        started.resolve();
        await release.promise;
        const result = await scan.apply(this, args);
        if (!result.ok || !result.value) return result;
        const publish = result.value.publish;
        vi.spyOn(result.value, "publish").mockImplementation((ignored) => {
          publish(ignored);
          completed.resolve();
        });
        return result;
      });
    yield* TestClock.adjust("2100 millis");
    // Cancel the request that starts a passive scan while it is still running.
    // The scan belongs to the index and must survive the cancellation.
    const reading = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const grep = FallbackFileFinder.prototype.grepAsync;
    vi.spyOn(FallbackFileFinder.prototype, "grepAsync").mockImplementationOnce(async function (
      this: FallbackFileFinder,
      ...args
    ) {
      reading.resolve();
      const result = await grep.apply(this, args);
      await resumed.promise;
      return result;
    });
    const request = yield* Effect.forkChild(search());
    yield* Effect.promise(() => Promise.all([started.promise, reading.promise]));
    yield* Fiber.interrupt(request);
    resumed.resolve();
    // Other requests must finish even while the scoped scan is paused.
    expect((yield* search()).matches).toEqual([]);
    expect((yield* index.search("old", 3, "file")).entries).toEqual([
      { path: "old.txt", kind: "file" },
    ]);
    expect(spy).toHaveBeenCalledTimes(1);
    release.resolve();
    yield* Effect.promise(() => completed.promise);
    expect((yield* search()).matches.map((match) => match.path)).toEqual(["new.txt"]);
    expect((yield* index.list()).entries).toEqual([{ path: "new.txt", kind: "file" }]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

const filteredPolicy = { needsFiltering: () => true, isInternal: () => false };

it.effect("spaces failed passive refreshes while keeping explicit recovery available", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(cwd, "current.txt"), "");
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy);
    expect((yield* index.list()).entries).toHaveLength(1);
    const scans = vi
      .spyOn(FallbackFileFinder.prototype, "scanFilesAsync")
      .mockResolvedValue({ ok: false, error: "temporarily unavailable" });
    yield* TestClock.adjust("2100 millis");
    expect((yield* Effect.exit(index.refresh("passive")))._tag).toBe("Failure");
    yield* index.refresh("passive");
    expect((yield* index.list()).entries).toHaveLength(1);
    expect((yield* index.search("current", 1)).entries).toHaveLength(1);
    expect(scans).toHaveBeenCalledTimes(1);
    yield* TestClock.adjust("2100 millis");
    expect((yield* Effect.exit(index.refresh("passive")))._tag).toBe("Failure");
    expect(scans).toHaveBeenCalledTimes(2);
    scans.mockRestore();
    yield* fs.writeFileString(path.join(cwd, "new.txt"), "");
    yield* index.refresh();
    expect((yield* index.list()).entries).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

// Exercise low-level grep options on the same validated finder used by the index.
const makeTestFinder = Effect.fn("makeTestFinder")(function* (cwd: string) {
  const scans = vi.spyOn(FallbackFileFinder.prototype, "scanFilesAsync");
  yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy);
  const finder = scans.mock.contexts[0];
  scans.mockRestore();
  if (!(finder instanceof FallbackFileFinder)) return yield* Effect.die("Missing fallback finder");
  return finder;
});

it.live("reports an incomplete fallback search if its deadline expires without a match", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(cwd, "a.txt"), "no match\n".repeat(10));
    yield* fs.writeFileString(path.join(cwd, "b.txt"), "no match");
    const finder = yield* makeTestFinder(cwd);
    yield* Effect.promise(async () => {
      await finder.waitForIndexReady();
      expect((await finder.watchAsync(() => {})).ok).toBe(false);
      let tick = 0;
      const timer = vi.spyOn(performance, "now").mockImplementation(() => tick++);
      try {
        const response = await finder.grepAsync("absent", { timeBudgetMs: 6 });
        expect(response).toMatchObject({
          ok: true,
          value: { items: [], incomplete: true, totalFilesSearched: 1 },
        });
      } finally {
        timer.mockRestore();
      }
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([String.raw`foo\-bar`, "[[:digit:]]+"])(
  "keeps supported regex syntax in filtered workspaces for %s",
  (query) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* fs.writeFileString(path.join(cwd, "visible.txt"), "foo-bar 123");
      yield* fs.writeFileString(path.join(cwd, "private.txt"), "foo-bar 456");
      const index = yield* WorkspaceSearchIndex.make(cwd, "content", {
        needsFiltering: () => true,
        isInternal: (file) => file.endsWith("private.txt"),
      });
      const result = yield* index.searchContents({
        query,
        limit: 5,
        useRegex: true,
        caseSensitive: true,
        wholeWord: false,
      });
      expect(result.regexFallbackError).toBeUndefined();
      expect(result.matches.map((match) => match.path)).toEqual(["visible.txt"]);
      expect(result.truncated).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("terminates a stalled regex worker at the search deadline", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(cwd, "example.txt"), "test");
    const finder = yield* makeTestFinder(cwd);
    yield* Effect.promise(async () => {
      await finder.waitForIndexReady();
      const send = vi
        .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
        .mockImplementation(() => {});
      const terminate = vi.spyOn(NodeWorkerThreads.Worker.prototype, "terminate");
      try {
        const response = await finder.grepAsync("test", { mode: "regex", timeBudgetMs: 100 });
        expect(send).toHaveBeenCalledWith("test", []);
        expect(terminate).toHaveBeenCalledTimes(1);
        expect(response).toMatchObject({ ok: true, value: { items: [], incomplete: true } });
      } finally {
        send.mockRestore();
        terminate.mockRestore();
      }
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("bounds grep reads when a verified file grows after stat", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const file = path.join(cwd, "example.txt");
    yield* fs.writeFileString(file, "needle");
    const finder = yield* makeTestFinder(cwd);
    const grep = () => Effect.promise(() => finder.grepAsync("needle", { maxFileSize: 6 }));
    expect(yield* grep()).toMatchObject({
      ok: true,
      value: { items: [{ lineContent: "needle" }] },
    });
    const handle = yield* Effect.promise(() => verifiedFiles.openVerifiedFile(file));
    vi.spyOn(verifiedFiles, "openVerifiedFile").mockResolvedValueOnce(handle);
    const stat = yield* Effect.promise(() => handle.stat());
    vi.spyOn(handle, "stat").mockResolvedValueOnce(stat);
    const read = vi.spyOn(handle, "read");
    const readFile = vi.spyOn(handle, "readFile");
    yield* fs.writeFileString(file, "more".repeat(1024), { flag: "a" });
    expect(yield* grep()).toMatchObject({ ok: true, value: { items: [], totalFilesSearched: 0 } });
    expect(readFile).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(expect.any(Buffer), 0, 7, 0);
    expect(read).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("applies glob constraints before ranking and paging filtered names", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.makeDirectory(path.join(cwd, "src"));
    for (const name of ["0.md", "1.txt", "a.ts", "b.tsx", "private.ts", "src/a.tsx", "z.PNG"]) {
      yield* fs.writeFileString(path.join(cwd, name), "");
    }
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", {
      needsFiltering: () => true,
      isInternal: (file) => file.endsWith("private.ts"),
    });
    const mixed = yield* index.search("*.{ts,tsx}", 3);
    expect(mixed.entries.map((entry) => entry.path).toSorted()).toEqual([
      "a.ts",
      "b.tsx",
      "src/a.tsx",
    ]);
    expect(mixed.truncated).toBe(false);
    expect(yield* index.search("a *.{ts,tsx}", 1, "file")).toEqual({
      entries: [{ path: "a.ts", kind: "file" }],
      truncated: true,
    });
    expect(yield* index.search("*.ts *.tsx !/src/", 2, "file")).toEqual({
      entries: [
        { path: "a.ts", kind: "file" },
        { path: "b.tsx", kind: "file" },
      ],
      truncated: false,
    });
    expect((yield* index.search("src/{a}.tsx", 1, "file")).entries).toEqual([
      { path: "src/a.tsx", kind: "file" },
    ]);
    expect((yield* index.search("{src,lib}", 1, "directory")).entries).toEqual([
      { path: "src", kind: "directory" },
    ]);
    expect((yield* index.search("*.{ts,PNG}", 1, "file", true)).entries).toEqual([
      { path: "z.PNG", kind: "file" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps literal matches for a failed regex and translates mixed POSIX classes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(cwd, "one.txt"), "[\n7\na]");
    yield* fs.writeFileString(path.join(cwd, "two.txt"), "a[\na");
    yield* fs.writeFileString(path.join(cwd, "private.txt"), "[\n3");
    const index = yield* WorkspaceSearchIndex.make(cwd, "content", {
      needsFiltering: () => true,
      isInternal: (file) => file.endsWith("private.txt"),
    });
    const search = (query: string) =>
      index.searchContents({
        query,
        limit: 5,
        useRegex: true,
        caseSensitive: true,
        wholeWord: false,
      });
    const invalid = yield* search("[");
    expect(invalid.regexFallbackError).toBeDefined();
    expect(invalid.matches.map((item) => item.path).toSorted()).toEqual(["one.txt", "two.txt"]);
    expect(invalid.truncated).toBe(false);
    const valid = yield* search("^[a[:digit:]]$");
    expect(valid.regexFallbackError).toBeUndefined();
    expect(valid.matches.map((item) => item.lineContent).toSorted()).toEqual(["7", "a"]);
    expect((yield* search("[a[:unknown:]]")).regexFallbackError).toBeDefined();
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("omits partial highlights while preserving matches at the preview edge", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(
      path.join(cwd, "example.txt"),
      [
        "x".repeat(510) + "needle",
        "é".repeat(506) + "needle",
        "needle" + "é".repeat(505) + "needle",
        "x".repeat(511) + "🚀needle",
      ].join("\n"),
    );
    const index = yield* WorkspaceSearchIndex.make(cwd, "content", {
      needsFiltering: () => true,
      isInternal: () => false,
    });
    for (const useRegex of [false, true]) {
      const result = yield* index.searchContents({
        query: "needle",
        limit: 5,
        useRegex,
        caseSensitive: true,
        wholeWord: false,
      });
      expect(result.matches.map((item) => item.matchRanges)).toEqual([
        [],
        [{ start: 506, end: 512 }],
        [{ start: 0, end: 6 }],
        [],
      ]);
      expect(result.matches[3]?.lineContent).toEqual("x".repeat(511));
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([true, false])(
  "prunes root and nested .ignore matches before paging or reading filtered files (Git: %s)",
  (git) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      if (git) {
        const vcs = yield* VcsProcess.VcsProcess;
        yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
        yield* fs.writeFileString(path.join(cwd, ".gitignore"), "git.txt\nsrc/keep.txt\n");
      }
      yield* fs.makeDirectory(path.join(cwd, "src"));
      yield* fs.makeDirectory(path.join(cwd, "excluded"));
      const write = (name: string, contents: string) =>
        fs.writeFileString(path.join(cwd, name), contents);
      yield* write(
        ".ignore",
        "hidden.txt\nkeep.txt\nexcluded/\n*.png\n!public.png\n!private.txt\n",
      );
      yield* write("src/.ignore", "!keep.txt\n/nested.txt\n");
      const hidden = [
        "hidden.txt",
        "src/hidden.txt",
        "src/nested.txt",
        "excluded/child.txt",
        "private.txt",
        "a.png",
        ...(git ? ["git.txt"] : []),
      ];
      for (const name of [...hidden, "src/keep.txt", "public.png"]) yield* write(name, "needle");
      const opened = vi.spyOn(verifiedFiles, "openVerifiedFile");
      const policy = {
        needsFiltering: () => true,
        isInternal: (file: string) => file === path.join(cwd, "private.txt"),
      };
      const index = yield* WorkspaceSearchIndex.make(cwd, "paths", policy);
      const content = yield* WorkspaceSearchIndex.make(cwd, "content", policy);
      const search = (useRegex: boolean) =>
        content.searchContents({
          query: "needle",
          limit: 2,
          useRegex,
          caseSensitive: true,
          wholeWord: false,
        });
      const plain = yield* search(false);
      for (const name of hidden) expect(opened).not.toHaveBeenCalledWith(path.join(cwd, name));
      for (const result of [plain, yield* search(true)]) {
        expect(result.matches.map((entry) => entry.path).toSorted()).toEqual([
          "public.png",
          "src/keep.txt",
        ]);
        expect(result.truncated).toBe(false);
      }
      expect(yield* index.search("*.txt", 1)).toEqual({
        entries: [{ path: "src/keep.txt", kind: "file" }],
        truncated: false,
      });
      expect(yield* index.search("", 1, "file", true)).toEqual({
        entries: [{ path: "public.png", kind: "file" }],
        truncated: false,
      });
      expect((yield* index.search("excluded", 1, "directory")).entries).toEqual([]);
      const listed = (yield* index.list()).entries.map((entry) => entry.path);
      for (const name of [...hidden, "excluded"]) expect(listed).not.toContain(name);
      yield* write("src/.ignore", "keep.txt\n!nested.txt\n");
      yield* index.refresh();
      yield* content.refresh();
      expect((yield* index.search("*.txt", 1, "file")).entries).toEqual([
        { path: "src/nested.txt", kind: "file" },
      ]);
      expect((yield* search(false)).matches.map((entry) => entry.path).toSorted()).toEqual([
        "public.png",
        "src/nested.txt",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("retries regex alternatives at Unicode whole-word edges in filtered searches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(
      path.join(cwd, "example.txt"),
      "foobar! foo\nfooé!\néfoo\na)|(b\nfoo-bar\nfoo-baré!",
    );
    const index = yield* WorkspaceSearchIndex.make(cwd, "content", filteredPolicy);
    const search = (query: string) =>
      index.searchContents({
        query,
        limit: 6,
        useRegex: true,
        caseSensitive: true,
        wholeWord: true,
      });
    const result = yield* search("foo|foobar!|fooé!");
    expect(result.matches.map((item) => item.matchRanges)).toEqual([
      [
        { start: 0, end: 7 },
        { start: 8, end: 11 },
      ],
      [{ start: 0, end: 5 }],
      [{ start: 0, end: 3 }],
      [{ start: 0, end: 3 }],
    ]);
    const invalid = yield* search("a)|(b");
    expect(invalid.regexFallbackError).toBeDefined();
    expect(invalid.matches.map((item) => item.lineContent)).toEqual(["a)|(b"]);
    expect(
      (yield* search("foo\\-bar|foo\\-baré!")).matches.map((item) => item.lineContent),
    ).toEqual(["foo-bar", "foo-baré!"]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("preserves fallback rules if the verified ignore handle fails to close", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const file = path.join(cwd, ".ignore");
    yield* fs.writeFileString(file, "hidden.txt");
    yield* fs.writeFileString(path.join(cwd, "hidden.txt"), "needle");
    const handle = yield* Effect.promise(() => verifiedFiles.openVerifiedFile(file));
    const close = handle.close.bind(handle);
    vi.spyOn(handle, "close").mockImplementationOnce(async () => {
      await close();
      throw new Error("close failed");
    });
    vi.spyOn(verifiedFiles, "openVerifiedFile").mockResolvedValueOnce(handle);
    const finder = yield* makeTestFinder(cwd);
    expect(yield* Effect.promise(() => finder.waitForIndexReady())).toEqual({
      ok: true,
      value: true,
    });
    expect(yield* Effect.promise(() => finder.fileSearchAsync("hidden"))).toMatchObject({
      ok: true,
      value: { items: [] },
    });
    expect(yield* Effect.promise(() => finder.getScanProgressAsync())).toMatchObject({
      ok: true,
      value: { isScanning: false },
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("caps .ignore reads even when the verified file grows after stat", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const file = path.join(cwd, ".ignore");
    yield* fs.writeFileString(file, "#comment");
    const handle = yield* Effect.promise(() => verifiedFiles.openVerifiedFile(file));
    const stat = yield* Effect.promise(() => handle.stat());
    vi.spyOn(handle, "stat").mockResolvedValueOnce(stat);
    vi.spyOn(verifiedFiles, "openVerifiedFile").mockResolvedValueOnce(handle);
    const read = vi.spyOn(handle, "read");
    const readFile = vi.spyOn(handle, "readFile");
    yield* fs.writeFileString(file, "x".repeat(70_000), { flag: "a" });
    yield* fs.writeFileString(path.join(cwd, "secret.txt"), "needle");
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy);
    expect(readFile).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(expect.any(Buffer), 0, 65537, 0);
    expect(yield* index.search("secret", 1)).toEqual({ entries: [], truncated: true });
    expect(yield* index.list()).toEqual({ entries: [], truncated: true });
    expect(
      yield* index.searchContents({
        query: "needle",
        limit: 1,
        wholeWord: false,
        caseSensitive: true,
        useRegex: false,
      }),
    ).toEqual({ matches: [], truncated: true });
    yield* index.refresh();
    expect(yield* index.search("secret", 1)).toEqual({ entries: [], truncated: true });
    yield* fs.writeFileString(file, "#" + "x".repeat(65535));
    yield* index.refresh();
    expect(yield* index.search("secret", 1)).toEqual({
      entries: [{ path: "secret.txt", kind: "file" }],
      truncated: false,
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("marks filtered paths and content incomplete when cumulative rule matching runs out", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(cwd, ".ignore"), "secret*\n" + "/nope\n".repeat(10000));
    for (let n = 0; n < 12; n++)
      yield* fs.writeFileString(path.join(cwd, "secret" + n + "x".repeat(200)), "needle");
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy);
    expect(yield* index.search("secret", 1)).toEqual({ entries: [], truncated: true });
    expect((yield* index.list()).truncated).toBe(true);
    expect(
      yield* index.searchContents({
        query: "needle",
        limit: 1,
        wholeWord: false,
        caseSensitive: true,
        useRegex: false,
      }),
    ).toEqual({ matches: [], truncated: true });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps a file hidden while a fallback refresh transfers its rule to Git", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const vcs = yield* VcsProcess.VcsProcess;
    yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
    const write = (name: string, contents: string) =>
      fs.writeFileString(path.join(cwd, name), contents);
    yield* write(".ignore", "notes.txt");
    yield* write("notes.txt", "needle");
    let hold = false;
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy).pipe(
      Effect.provideService(
        VcsProcess.VcsProcess,
        VcsProcess.VcsProcess.of({
          run: (input) =>
            hold && input.args.includes("ls-files")
              ? Effect.promise(() => {
                  blocked.resolve();
                  return release.promise;
                }).pipe(Effect.andThen(vcs.run(input)))
              : vcs.run(input),
        }),
      ),
    );
    expect((yield* index.search("notes", 1)).entries).toEqual([]);
    yield* write(".gitignore", "notes.txt");
    yield* write(".ignore", "");
    hold = true;
    const refresh = yield* Effect.forkChild(index.refresh());
    yield* Effect.promise(() => blocked.promise);
    const during = yield* index.search("notes", 1);
    const content = yield* index.searchContents({
      query: "needle",
      limit: 1,
      wholeWord: false,
      caseSensitive: true,
      useRegex: false,
    });
    release.resolve();
    yield* Fiber.join(refresh);
    expect(during.entries).toEqual([]);
    expect(content.matches).toEqual([]);
    expect((yield* index.search("notes", 1)).entries).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps legacy regex body semantics when asserting Unicode word edges", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(cwd, "example.txt"), "🚀\nab\nx𐐷!\n𐐷x\nx\u0301!\nx1");
    const index = yield* WorkspaceSearchIndex.make(cwd, "content", filteredPolicy);
    const search = (query: string, wholeWord: boolean) =>
      index.searchContents({
        query,
        limit: 6,
        useRegex: true,
        caseSensitive: true,
        wholeWord,
      });
    const plain = yield* search("^..$", false);
    expect(plain.matches.map((item) => item.lineContent)).toEqual(["🚀", "ab", "x1"]);
    expect(yield* search("^..$", true)).toEqual(plain);
    const word = yield* search("x|x𐐷!|x\u0301!", true);
    expect(word.matches.map((item) => item.lineContent)).toEqual(["x𐐷!", "x\u0301!"]);
    expect(word.matches.map((item) => item.matchRanges)).toEqual([
      [{ start: 0, end: 4 }],
      [{ start: 0, end: 3 }],
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["git", "local", "unstable", "truncated"])(
  "validates fallback rules changed during refresh (%s)",
  (change) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* VcsProcess.VcsProcess;
      yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      const write = (name: string, contents: string) =>
        fs.writeFileString(path.join(cwd, name), contents).pipe(Effect.orDie);
      yield* fs.makeDirectory(path.join(cwd, "src"));
      if (change === "truncated") yield* write(".gitignore", "src/notes.txt");
      else yield* write("src/.ignore", "notes.txt");
      yield* write("src/notes.txt", "needle");
      let refreshing = false;
      let reads = 0;
      const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy).pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              vcs.run(input).pipe(
                Effect.map((out) =>
                  refreshing && change === "truncated" && input.args.includes("ls-files")
                    ? { ...out, stdoutTruncated: true }
                    : out,
                ),
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if (!refreshing || !input.args.includes("ls-files")) return;
                    reads++;
                    if (reads === 1 && change === "git") {
                      yield* write(".gitignore", "src/notes.txt");
                      yield* write("src/.ignore", "");
                    }
                    if (reads === 2 && change === "local") yield* write("src/.ignore", "notes.txt");
                    if (change === "unstable")
                      yield* write("src/.ignore", reads % 2 ? "" : "notes.txt");
                  }),
                ),
              ),
          }),
        ),
      );
      expect((yield* index.search("notes", 1)).entries).toEqual([]);
      if (change === "local") yield* fs.remove(path.join(cwd, "src/.ignore"));
      yield* write("fresh.txt", "safe");
      refreshing = true;
      const result = yield* Effect.exit(index.refresh());
      refreshing = false;
      expect((yield* index.search("notes", 1)).entries).toEqual([]);
      const content = yield* index.searchContents({
        query: "needle",
        limit: 1,
        wholeWord: false,
        caseSensitive: true,
        useRegex: false,
      });
      expect(content.matches).toEqual([]);
      expect((yield* index.list()).entries.map((item) => item.path)).not.toContain("src/notes.txt");
      expect(reads).toBeGreaterThan(2);
      const rejected = change === "unstable" || change === "truncated";
      expect(result._tag).toBe(rejected ? "Failure" : "Success");
      expect((yield* index.search("fresh", 1)).entries.length).toBe(rejected ? 0 : 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["paths", "content"] as const)(
  "validates the initial filtered %s scan across a transfer to Git",
  (variant) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* VcsProcess.VcsProcess;
      yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      const ignore = path.join(cwd, ".ignore");
      yield* fs.writeFileString(ignore, "notes.txt");
      yield* fs.writeFileString(path.join(cwd, "notes.txt"), "needle");
      yield* fs.writeFileString(path.join(cwd, "public.txt"), "public");
      const transferred = Promise.withResolvers<void>();
      const open = verifiedFiles.openVerifiedFile;
      const accesses = vi
        .spyOn(verifiedFiles, "openVerifiedFile")
        .mockImplementation(async (file) => {
          if (file === ignore) await transferred.promise;
          return open(file);
        });
      let reads = 0;
      const index = yield* WorkspaceSearchIndex.make(cwd, variant, filteredPolicy).pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              vcs.run(input).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if (!input.args.includes("ls-files") || ++reads !== 1) return;
                    yield* fs.writeFileString(path.join(cwd, ".gitignore"), "notes.txt");
                    yield* fs.writeFileString(ignore, "");
                    transferred.resolve();
                  }).pipe(Effect.orDie),
                ),
              ),
          }),
        ),
      );
      const result = yield* index.searchContents({
        query: "needle",
        limit: 1,
        wholeWord: false,
        caseSensitive: true,
        useRegex: false,
      });
      expect(result).toEqual({ matches: [], truncated: false });
      expect((yield* index.search("*.txt", 2)).entries).toEqual([
        { path: "public.txt", kind: "file" },
      ]);
      expect((yield* index.list()).entries.map((item) => item.path)).not.toContain("notes.txt");
      expect(accesses).not.toHaveBeenCalledWith(path.join(cwd, "notes.txt"));
      expect(reads).toBeGreaterThan(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["open", "stat", "read"] as const)(
  "suppresses an unreadable nested ignore subtree on %s failure and recovers when rules are removed",
  (operation) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const ignore = path.join(cwd, "src/.ignore");
      const secret = path.join(cwd, "src/hidden.txt");
      yield* fs.makeDirectory(path.join(cwd, "src"));
      yield* fs.writeFileString(ignore, "hidden.txt");
      yield* fs.writeFileString(secret, "needle");
      yield* fs.writeFileString(path.join(cwd, "public.txt"), "public");
      const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy);
      const open = verifiedFiles.openVerifiedFile;
      const failure = Object.assign(new Error("unavailable"), {
        code: operation === "open" ? "EACCES" : "EIO",
      });
      const accesses = vi
        .spyOn(verifiedFiles, "openVerifiedFile")
        .mockImplementation(async (file) => {
          if (file !== ignore) return open(file);
          if (operation === "open") throw failure;
          const handle = await open(file);
          if (operation === "stat") vi.spyOn(handle, "stat").mockRejectedValue(failure);
          else vi.spyOn(handle, "read").mockRejectedValue(failure);
          return handle;
        });
      yield* index.refresh();
      expect(yield* index.search("*.txt", 2)).toEqual({
        entries: [{ path: "public.txt", kind: "file" }],
        truncated: true,
      });
      const search = () =>
        index.searchContents({
          query: "needle",
          limit: 1,
          wholeWord: false,
          caseSensitive: true,
          useRegex: false,
        });
      expect(yield* search()).toEqual({ matches: [], truncated: true });
      expect(accesses).not.toHaveBeenCalledWith(secret);
      accesses.mockRestore();
      yield* fs.remove(ignore);
      yield* index.refresh();
      expect((yield* search()).matches.map((item) => item.path)).toEqual(["src/hidden.txt"]);
      expect((yield* index.search("*.txt", 2)).truncated).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["failed", "truncated"] as const)(
  "withholds a cold Git index after %s rule checks and recovers on refresh",
  (failure) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* VcsProcess.VcsProcess;
      yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fs.writeFileString(path.join(cwd, ".gitignore"), "secret.txt");
      yield* fs.writeFileString(path.join(cwd, "secret.txt"), "needle");
      yield* fs.writeFileString(path.join(cwd, "public.txt"), "needle");
      const accesses = vi.spyOn(verifiedFiles, "openVerifiedFile");
      let failing = true;
      const index = yield* WorkspaceSearchIndex.make(cwd, "content", filteredPolicy).pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              vcs.run(input).pipe(
                Effect.map((out) => {
                  if (!failing || !input.args.includes("ls-files")) return out;
                  return failure === "truncated"
                    ? { ...out, stdoutTruncated: true }
                    : { ...out, exitCode: ChildProcessSpawner.ExitCode(1) };
                }),
              ),
          }),
        ),
      );
      const search = () =>
        index.searchContents({
          query: "needle",
          limit: 5,
          wholeWord: false,
          caseSensitive: true,
          useRegex: false,
        });
      expect((yield* Effect.exit(search()))._tag).toBe("Failure");
      expect((yield* Effect.exit(index.list()))._tag).toBe("Failure");
      failing = false;
      yield* index.refresh();
      expect((yield* search()).matches.map((item) => item.path)).toEqual(["public.txt"]);
      expect(accesses).not.toHaveBeenCalledWith(path.join(cwd, "secret.txt"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps the previous validated snapshot when the root cannot be listed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(cwd, "visible.txt"), "needle");
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy);
    const directory = vi
      .spyOn(verifiedFiles, "withVerifiedDirectory")
      .mockRejectedValueOnce(new Error("root unavailable"));
    expect((yield* Effect.exit(index.refresh()))._tag).toBe("Failure");
    directory.mockRestore();
    expect((yield* index.search("visible", 1)).entries).toEqual([
      { path: "visible.txt", kind: "file" },
    ]);
    yield* fs.writeFileString(path.join(cwd, ".ignore"), "visible.txt");
    yield* index.refresh();
    expect((yield* index.search("visible", 1)).entries).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("removes timed-out readiness waiters and drains pending calls on failure or disposal", () =>
  Effect.promise(async () => {
    const finder = new FallbackFileFinder("unused");
    try {
      const waiting = finder.waitForIndexReady();
      const elapsed = await Promise.all([finder.waitForIndexReady(1), finder.waitForIndexReady(1)]);
      expect(elapsed).toEqual([
        { ok: true, value: false },
        { ok: true, value: false },
      ]);
      expect(finder["waiters"].size).toBe(1);
      finder.failInitialScan("unavailable");
      expect(await waiting).toEqual({ ok: false, error: "unavailable" });
      expect(await finder.waitForIndexReady()).toEqual({ ok: false, error: "unavailable" });
      expect(finder["waiters"].size).toBe(0);
    } finally {
      finder.destroy();
    }
    const closing = new FallbackFileFinder("unused");
    const pending = closing.waitForIndexReady();
    closing.destroy();
    expect((await pending).ok).toBe(false);
    expect(closing["waiters"].size).toBe(0);
  }),
);

it.live("escapes a standalone literal without changing a regex query", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(cwd, "example.txt"), "a.b\naxb\nc+d[");
    const finder = yield* makeTestFinder(cwd);
    yield* Effect.promise(async () => {
      const plain = await finder.grepAsync("a.b");
      const regex = await finder.grepAsync("a.b", { mode: "regex", timeBudgetMs: 5000 });
      const invalid = await finder.grepAsync("c+d[", { mode: "regex", timeBudgetMs: 5000 });
      expect(plain).toMatchObject({ ok: true, value: { items: [{ lineContent: "a.b" }] } });
      expect(regex).toMatchObject({
        ok: true,
        value: { items: [{ lineContent: "a.b" }, { lineContent: "axb" }] },
      });
      expect(invalid).toMatchObject({
        ok: true,
        value: { items: [{ lineContent: "c+d[" }], regexFallbackError: expect.any(String) },
      });
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("retries a listing if a nested Git marker appears before recording the rules", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const root = path.join(temp, "root");
    const inner = path.join(root, "inner");
    yield* fs.makeDirectory(inner, { recursive: true });
    const vcs = yield* VcsProcess.VcsProcess;
    yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd: inner });
    const marker = path.join(inner, ".git");
    const staged = path.join(temp, "staged");
    yield* fs.rename(marker, staged);
    const rule = path.join(inner, ".gitignore");
    yield* fs.writeFileString(rule, "hidden.txt");
    yield* fs.writeFileString(path.join(inner, "hidden.txt"), "needle");
    let swapped = false;
    const index = yield* WorkspaceSearchIndex.make(root, "paths", {
      ...filteredPolicy,
      isInternal: (file) => {
        // This hook runs while the scanner processes its just-listed rule files.
        if (file === rule && !swapped) {
          NodeFS.renameSync(staged, marker);
          swapped = true;
        }
        return false;
      },
    });
    expect((yield* index.search("hidden", 1)).entries).toEqual([]);
    expect(swapped).toBe(true);
    expect((yield* index.list()).truncated).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("withholds a stale nested worktree while cold searches still serve healthy siblings", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const vcs = yield* VcsProcess.VcsProcess;
    yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
    yield* fs.makeDirectory(path.join(cwd, "stale"));
    yield* fs.writeFileString(path.join(cwd, "stale", ".git"), "gitdir: ../missing\n");
    const hidden = path.join(cwd, "stale", "hidden.txt");
    yield* fs.writeFileString(hidden, "needle");
    yield* fs.writeFileString(path.join(cwd, "visible.txt"), "needle");
    const opened = vi.spyOn(verifiedFiles, "openVerifiedFile");
    const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy);
    const expected = { entries: [{ path: "visible.txt", kind: "file" }], truncated: true };
    expect(yield* index.search("*.txt", 3, "file")).toMatchObject(expected);
    expect(yield* index.list()).toMatchObject(expected);
    expect(
      yield* index.searchContents({
        query: "needle",
        limit: 3,
        wholeWord: false,
        caseSensitive: true,
        useRegex: false,
      }),
    ).toMatchObject({ matches: [{ path: "visible.txt" }], truncated: true });
    expect(opened).not.toHaveBeenCalledWith(hidden);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "withholds a nested checkout if the macOS child rejects its directory identity",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const cwd = path.join(root, "inner");
      yield* fs.makeDirectory(cwd);
      const vcs = yield* VcsProcess.VcsProcess;
      yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fs.writeFileString(path.join(cwd, "hidden.txt"), "needle");
      yield* fs.writeFileString(path.join(root, "visible.txt"), "needle");
      const commands: string[] = [];
      const index = yield* WorkspaceSearchIndex.make(root, "paths", filteredPolicy).pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) => {
              if (input.cwd !== cwd) return vcs.run(input);
              commands.push(input.operation);
              expect(input.cwdIdentity).toMatch(/^\d+:\d+$/);
              return vcs.run({ ...input, cwdIdentity: "0:0" }).pipe(
                Effect.tap((result) =>
                  Effect.sync(() => {
                    expect(result.exitCode).toBe(CHECKED_CWD_REFUSED);
                  }),
                ),
              );
            },
          }),
        ),
      );
      expect(yield* index.list()).toMatchObject({
        entries: [{ path: "visible.txt", kind: "file" }],
        truncated: true,
      });
      expect(commands).toEqual(["WorkspaceSearchIndex.listGitIgnoredPaths"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([true, false])(
  "isolates nested Git exclusions before paging and content reads (outer Git: %s)",
  (outerGit) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* VcsProcess.VcsProcess;
      const write = (name: string, contents: string) =>
        fs.writeFileString(path.join(root, name), contents);
      for (const dir of ["", "inner", "inner/deep", "sibling"]) {
        const cwd = path.join(root, dir);
        if (dir) yield* fs.makeDirectory(cwd);
        if (dir || outerGit)
          yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
        yield* fs.writeFileString(path.join(cwd, "sample.txt"), "needle");
      }
      yield* fs.makeDirectory(path.join(root, "inner", "hidden"));
      yield* write("inner/hidden/child.txt", "needle");
      yield* write("inner/.gitignore", "sample.txt\nhidden/\nreinclude.txt\n");
      yield* write("inner/.ignore", "!reinclude.txt\n");
      yield* write("inner/reinclude.txt", "needle");
      yield* write("inner/deep/.gitignore", "sample.txt\n");
      const opened = vi.spyOn(verifiedFiles, "openVerifiedFile");
      let fail = false;
      const index = yield* WorkspaceSearchIndex.make(root, "paths", filteredPolicy).pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              vcs
                .run(input)
                .pipe(
                  Effect.map((out) =>
                    fail &&
                    input.args.includes("ls-files") &&
                    input.cwd === path.join(root, "inner")
                      ? { ...out, stdoutTruncated: true }
                      : out,
                  ),
                ),
          }),
        ),
      );
      const expected = ["inner/reinclude.txt", "sample.txt", "sibling/sample.txt"];
      const search = () =>
        index.searchContents({
          query: "needle",
          limit: 3,
          wholeWord: false,
          caseSensitive: true,
          useRegex: false,
        });
      const result = yield* search();
      expect(result.matches.map((item) => item.path).toSorted()).toEqual(expected);
      expect(result.truncated).toBe(false);
      const names = yield* index.search("*.txt", 3, "file");
      expect(names.entries.map((item) => item.path).toSorted()).toEqual(expected);
      expect(names.truncated).toBe(false);
      const listed = (yield* index.list()).entries.map((item) => item.path);
      for (const hidden of [
        "inner/sample.txt",
        "inner/deep/sample.txt",
        "inner/hidden/child.txt",
      ]) {
        expect(listed).not.toContain(hidden);
        expect(opened).not.toHaveBeenCalledWith(path.join(root, hidden));
      }
      fail = true;
      opened.mockClear();
      yield* index.refresh();
      const partial = yield* search();
      expect(partial.matches.map((item) => item.path).toSorted()).toEqual([
        "sample.txt",
        "sibling/sample.txt",
      ]);
      expect(partial.truncated).toBe(true);
      expect(opened).not.toHaveBeenCalledWith(path.join(root, "inner/reinclude.txt"));
      fail = false;
      yield* write("inner/.gitignore", "hidden/\nreinclude.txt\n");
      yield* index.refresh();
      expect(
        (yield* index.search("sample.txt", 4, "file")).entries.map((item) => item.path).toSorted(),
      ).toEqual(["inner/sample.txt", "sample.txt", "sibling/sample.txt"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([true, false])(
  "requires evidence of non-Git status after a failed Git listing (Git parent: %s)",
  (gitParent) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* VcsProcess.VcsProcess;
      const cwd = path.join(root, "work");
      yield* fs.makeDirectory(cwd);
      if (gitParent)
        yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd: root });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "hidden.txt\n");
      yield* fs.writeFileString(path.join(cwd, "hidden.txt"), "needle");
      const index = yield* WorkspaceSearchIndex.make(cwd, "content", filteredPolicy).pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              vcs
                .run(input)
                .pipe(
                  Effect.map((out) =>
                    input.args.includes("ls-files")
                      ? { ...out, exitCode: ChildProcessSpawner.ExitCode(1), stderr: "" }
                      : out,
                  ),
                ),
          }),
        ),
      );
      const search = index.searchContents({
        query: "needle",
        limit: 1,
        wholeWord: false,
        caseSensitive: true,
        useRegex: false,
      });
      if (gitParent) {
        expect((yield* Effect.exit(search))._tag).toBe("Failure");
      } else {
        expect((yield* search).matches.map((item) => item.path)).toEqual(["hidden.txt"]);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([true, false])(
  "rejects mixed observations during a rule round trip (delete: %s)",
  (remove) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* VcsProcess.VcsProcess;
      yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      const write = (name: string, contents: string) =>
        fs.writeFileString(path.join(cwd, name), contents).pipe(Effect.orDie);
      const toGit = Effect.gen(function* () {
        yield* write(".gitignore", "notes.txt");
        if (remove) yield* fs.remove(path.join(cwd, ".ignore")).pipe(Effect.orDie);
        else yield* write(".ignore", "");
      });
      yield* write(".ignore", "notes.txt");
      yield* write("notes.txt", "needle");
      let changing = false;
      let reads = 0;
      const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy).pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              Effect.gen(function* () {
                if (!changing || !input.args.includes("ls-files")) return yield* vcs.run(input);
                reads++;
                if (reads === 2) {
                  yield* write(".ignore", "notes.txt");
                  yield* write(".gitignore", "");
                }
                const out = yield* vcs.run(input);
                if (reads <= 2) yield* toGit;
                return out;
              }),
          }),
        ),
      );
      changing = true;
      yield* index.refresh();
      expect((yield* index.search("notes", 1)).entries).toEqual([]);
      expect(
        (yield* index.searchContents({
          query: "needle",
          limit: 1,
          wholeWord: false,
          caseSensitive: true,
          useRegex: false,
        })).matches,
      ).toEqual([]);
      expect(reads).toBeGreaterThan(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["ignored", "unavailable"] as const)(
  "preserves the fallback walk budget for eligible siblings beside an %s subtree",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* VcsProcess.VcsProcess;
      yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      const write = (file: string, contents: string) =>
        fs.writeFileString(path.join(cwd, file), contents);
      yield* fs.makeDirectory(path.join(cwd, "generated"));
      yield* fs.makeDirectory(path.join(cwd, "healthy"));
      yield* write(
        ".gitignore",
        mode === "ignored" ? "generated/\nkeep.txt\nhidden.txt" : "keep.txt\nhidden.txt",
      );
      yield* write(".ignore", "!keep.txt");
      yield* write("keep.txt", "needle");
      yield* write("hidden.txt", "needle");
      yield* write("healthy/sibling.txt", "needle");
      yield* write("generated/data.txt", "needle");
      if (mode === "unavailable") yield* write("generated/.git", "gitdir: ../missing\n");
      // A single unreachable directory can consume the whole pattern budget.
      // It should never be read when its Git exclusion is already known.
      yield* fs.makeDirectory(path.join(cwd, "generated", "deep"));
      yield* write("generated/deep/.ignore", "x".repeat(65_537));
      const scans = vi.spyOn(FallbackFileFinder.prototype, "scanFilesAsync");
      const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy);
      const finder = scans.mock.contexts[0];
      if (!(finder instanceof FallbackFileFinder))
        return yield* Effect.die("Missing fallback finder");
      const opened = vi.spyOn(verifiedFiles, "openVerifiedFile");
      yield* index.refresh();
      const progress = yield* Effect.promise(() => finder.getScanProgressAsync());
      // .ignore, .gitignore, keep.txt and healthy/sibling.txt only.
      expect(progress).toMatchObject({ ok: true, value: { scannedFilesCount: 4 } });
      expect(opened).not.toHaveBeenCalledWith(path.join(cwd, "generated", "deep", ".ignore"));
      const expected = ["healthy/sibling.txt", "keep.txt"];
      const search = yield* index.search("*.txt", 3, "file");
      expect(search.entries.map((entry) => entry.path).toSorted()).toEqual(expected);
      expect(search.truncated).toBe(mode === "unavailable");
      const list = yield* index.list();
      expect(list.entries.some((entry) => entry.path.startsWith("generated"))).toBe(false);
      expect(list.truncated).toBe(mode === "unavailable");
      const grep = yield* index.searchContents({
        query: "needle",
        limit: 3,
        wholeWord: false,
        caseSensitive: true,
        useRegex: false,
      });
      expect(grep.matches.map((entry) => entry.path).toSorted()).toEqual(expected);
      expect(grep.truncated).toBe(mode === "unavailable");
      yield* fs.remove(path.join(cwd, "generated", "deep"), { recursive: true });
      if (mode === "unavailable") yield* fs.remove(path.join(cwd, "generated", ".git"));
      else yield* write(".gitignore", "keep.txt\nhidden.txt");
      yield* index.refresh();
      expect(yield* index.search("data.txt", 1, "file")).toEqual({
        entries: [{ path: "generated/data.txt", kind: "file" }],
        truncated: false,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "withholds unverified links, reports a partial listing and recovers on refresh",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* VcsProcess.VcsProcess;
      yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fs.writeFileString(path.join(cwd, "target.txt"), "needle");
      yield* fs.symlink("target.txt", path.join(cwd, "link.txt"));
      let refuse = true;
      const index = yield* WorkspaceSearchIndex.make(cwd, "paths", filteredPolicy).pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              vcs
                .run(input)
                .pipe(
                  Effect.map((out) =>
                    refuse && input.args.includes("check-ignore")
                      ? { ...out, exitCode: ChildProcessSpawner.ExitCode(CHECKED_CWD_REFUSED) }
                      : out,
                  ),
                ),
          }),
        ),
      );
      expect(yield* index.list()).toEqual({
        entries: [{ path: "target.txt", kind: "file" }],
        truncated: true,
      });
      expect(yield* index.search("link", 1, "file")).toEqual({ entries: [], truncated: true });
      refuse = false;
      yield* index.refresh();
      // A slow rescan can serve the previous partial result until it completes.
      const recovered = yield* index
        .search("link", 1, "file")
        .pipe(Effect.repeat({ while: (result) => result.truncated, times: 100 }));
      expect(recovered).toEqual({
        entries: [{ path: "link.txt", kind: "file" }],
        truncated: false,
      });
      expect((yield* index.list()).truncated).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
