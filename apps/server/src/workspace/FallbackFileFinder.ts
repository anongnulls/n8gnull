// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  DirItem,
  DirSearchOptions,
  DirSearchResult,
  FileItem,
  GrepMatch,
  GrepOptions,
  GrepResult,
  MixedItem,
  MixedSearchResult,
  Result,
  ScanProgress,
  Score,
  SearchOptions,
  SearchResult,
  WatchBatchCallback,
  WatchOptions,
  WatchUnsubscribe,
} from "@ff-labs/fff-node";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import {
  type DirectoryIgnore,
  decideByIgnoreFiles,
  readWorkspaceIgnore,
  workspaceIgnoreUnchanged,
} from "./WorkspaceIgnore.ts";
import { parseGlobQuery } from "./WorkspaceGlob.ts";
import { IgnoreBudget } from "./IgnorePatterns.ts";
import { escapeRegExp, FallbackRegex } from "./FallbackRegex.ts";
import { openVerifiedFile, withVerifiedDirectory } from "./verifiedFiles.ts";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", ".turbo", ".cache", "dist", "build"]);
const CONTENT_LINE_MAX_LENGTH = 512;
const MAX_SCAN_FILES = 25_000;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;

function okResult<T>(value: T): Result<T> {
  return { ok: true, value };
}

function emptyScore(total: number, exactMatch: boolean): Score {
  return {
    total,
    baseScore: total,
    filenameBonus: 0,
    specialFilenameBonus: 0,
    frecencyBoost: 0,
    distancePenalty: 0,
    currentFilePenalty: 0,
    comboMatchBoost: 0,
    exactMatch,
    matchType: exactMatch ? "exact" : "fuzzy",
  };
}

function normalizeRel(rel: string): string {
  return rel.split(NodePath.sep).join("/");
}

// Regex offsets come from the worker in file order. Plain queries are
// escaped literals and cannot introduce backtracking into the matcher.
function* lineRanges(
  line: string,
  literal: RegExp,
  offsets: Uint32Array | undefined,
  index: number,
  position: number,
) {
  if (offsets) {
    for (let i = position; i < offsets.length && offsets[i] === index; i += 3) {
      yield { start: offsets[i + 1]!, end: offsets[i + 2]! };
    }
  } else {
    for (const match of line.matchAll(literal)) {
      yield { start: match.index, end: match.index + match[0].length };
    }
  }
}

// Git and .ignore may exchange a rule and return to their original contents
// between reads. Track the directory too, so creating then removing a rule
// file changes the observation even when both endpoint reads see absence.
const identity = (stat: NodeFS.BigIntStats) =>
  [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");

async function directoryRevision(directory: string) {
  return identity(await NodeFSP.stat(directory, { bigint: true }));
}

async function ruleRevision(directory: string, rules: readonly string[], listing?: string) {
  const parts = [listing ?? (await directoryRevision(directory))];
  for (const name of rules) {
    const stat = await NodeFSP.lstat(NodePath.join(directory, name), { bigint: true }).catch(
      () => undefined,
    );
    parts.push(stat ? identity(stat) : "unavailable");
  }
  return parts.join("/");
}

interface ObservedDirectory {
  readonly directory: string;
  readonly rules: readonly string[];
  readonly revision: string;
  readonly fingerprint: string | undefined;
}

interface ScanExclusions {
  readonly ignored: ReadonlySet<string>;
  readonly unavailable: ReadonlySet<string>;
}

interface FallbackScan {
  readonly hasGitMarker: boolean;
  readonly nestedRepositories: readonly string[];
  readonly unchanged: (signal: AbortSignal) => Promise<boolean>;
  readonly publish: (ignored: (relativePath: string) => boolean) => void;
}

export class FallbackFileFinder {
  private readonly basePath: string;
  private files: FileItem[] = [];
  private dirs: DirItem[] = [];
  private scanning = false;
  private partial = false;
  private gitIgnored?: (relativePath: string) => boolean;

  private scanned = false;
  private readonly waiters = new Set<(result: Result<boolean>) => void>();
  private initialFailure: string | undefined;
  private destroyed = false;

  private readonly excluded: ((canonicalPath: string) => boolean) | undefined;

  constructor(basePath: string, excluded?: (canonicalPath: string) => boolean) {
    this.excluded = excluded;
    this.basePath = basePath;
  }

  get scanIncomplete() {
    return !this.scanned || this.partial;
  }

  get hasSnapshot() {
    return this.scanned;
  }

  private settleReady(result: Result<boolean>) {
    this.initialFailure = result.ok ? undefined : result.error;
    for (const complete of this.waiters) complete(result);
    this.waiters.clear();
  }

  failInitialScan(reason: string) {
    this.settleReady({ ok: false, error: reason });
  }

  // Every scan is staged. Only the index can validate Git exclusions
  // and install them alongside the matching paths.
  private async runScan(exclusions?: ScanExclusions): Promise<FallbackScan | undefined> {
    const budget = new IgnoreBudget();
    const observations: ObservedDirectory[] = [];
    const nestedRepositories: string[] = [];
    const allowed = (file: string) => !this.excluded?.(file);
    let incomplete = false;
    let hasGitMarker = false;
    const files: FileItem[] = [];
    const dirs: DirItem[] = [];
    const stack: Array<{ directory: string; inherited: ReadonlyArray<DirectoryIgnore> }> = [
      { directory: "", inherited: [] },
    ];

    scan: while (stack.length > 0 && files.length < MAX_SCAN_FILES && !this.destroyed) {
      const { directory: relDir, inherited } = stack.pop()!;
      const absDir = relDir === "" ? this.basePath : NodePath.join(this.basePath, relDir);
      let entries: NodeFS.Dirent[];
      let rules: string[];
      let revision: string;
      try {
        if (this.excluded?.(absDir)) continue;
        const listing = await withVerifiedDirectory(absDir, async (directory) => {
          const before = await directoryRevision(directory);
          const children = await NodeFSP.readdir(directory, { withFileTypes: true });
          // A marker may have appeared after readdir. Retry the whole stage
          // instead of pairing old names with a newer directory revision.
          if (before !== (await directoryRevision(directory))) return undefined;
          const names = children
            .filter(
              (child) =>
                (child.name === ".ignore" ||
                  child.name === ".gitignore" ||
                  (child.name === ".git" && child.isFile())) &&
                allowed(NodePath.join(absDir, child.name)),
            )
            .map((child) => child.name);
          return {
            entries: children,
            rules: names,
            revision: await ruleRevision(directory, names, before),
          };
        });
        if (!listing) return undefined;
        ({ entries, rules, revision } = listing);
      } catch (cause) {
        // A failed root listing cannot establish whether Git or .ignore
        // controls the snapshot. Never replace a known-good scan with it.
        if (relDir === "") throw cause;
        incomplete = true;
        continue;
      }
      const marker = entries.find((entry) => entry.name === ".git");
      if (marker) {
        if (!allowed(NodePath.join(absDir, marker.name)) || marker.isSymbolicLink()) {
          incomplete = true;
          continue;
        }
        if (relDir) nestedRepositories.push(relDir);
        else hasGitMarker = true;
      }
      // Read rules before processing siblings, regardless of readdir order.
      // Pruning here keeps ignored files out of both paging and content reads.
      const ignorePath = NodePath.join(absDir, ".ignore");
      const local = entries.some((entry) => entry.name === ".ignore")
        ? await readWorkspaceIgnore(ignorePath, allowed)
        : undefined;
      observations.push({ directory: absDir, rules, revision, fingerprint: local?.fingerprint });
      // An unavailable checkout is visited only to re-observe its marker.
      // Its descendants must not consume the file or pattern budget.
      if (exclusions?.ignored.has(relDir)) continue;
      if (local?.unavailable) {
        incomplete = true;
        continue;
      }
      const ignoreFiles = local ? [{ directory: relDir, file: local }, ...inherited] : inherited;
      for (const entry of entries) {
        const name = entry.name;
        if (name === ".git" || this.excluded?.(NodePath.join(absDir, name))) continue;
        const rel = relDir === "" ? name : `${relDir}/${name}`;
        // The pre-scan set already accounts for .ignore re-inclusions. Prune
        // before pattern matching, stat or counting any of these paths.
        if (exclusions?.ignored.has(rel)) {
          if (entry.isDirectory() && exclusions.unavailable.has(rel)) {
            stack.push({ directory: rel, inherited: [] });
          }
          continue;
        }
        const decision = decideByIgnoreFiles(rel, entry.isDirectory(), ignoreFiles, budget);
        if (budget.incomplete) break scan;
        if (decision === "ignored") continue;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(name)) continue;
          const dirRel = `${rel}/`;
          dirs.push({ relativePath: dirRel, dirName: `${name}/`, maxAccessFrecency: 0 });
          stack.push({ directory: rel, inherited: ignoreFiles });
        } else if (entry.isFile()) {
          if (files.length >= MAX_SCAN_FILES) {
            incomplete = true;
            break scan;
          }
          let size = 0;
          let modified = 0;
          try {
            const st = await NodeFSP.lstat(NodePath.join(this.basePath, rel));
            if (!st.isFile() || st.nlink !== 1) continue;
            size = st.size;
            modified = Math.floor(st.mtimeMs / 1000);
          } catch {
            continue;
          }
          files.push({
            relativePath: normalizeRel(rel),
            fileName: name,
            size,
            modified,
            accessFrecencyScore: 0,
            modificationFrecencyScore: 0,
            totalFrecencyScore: 0,
            gitStatus: "clean",
          });
        }
      }
    }

    return {
      hasGitMarker,
      nestedRepositories: nestedRepositories.sort(),
      publish: (ignored) => {
        if (this.destroyed) return;
        this.gitIgnored = ignored;
        this.partial = incomplete || budget.incomplete || stack.length > 0;
        this.files = files;
        this.dirs = dirs;
        this.scanned = true;
        this.settleReady(okResult(true));
      },
      unchanged: async (signal) => {
        for (const { directory, rules, revision, fingerprint } of observations) {
          if (signal.aborted || this.destroyed || !allowed(directory)) return false;
          const file = NodePath.join(directory, ".ignore");
          if (!(await workspaceIgnoreUnchanged(file, fingerprint, allowed))) return false;
          const current = await withVerifiedDirectory(directory, (pinned) =>
            ruleRevision(pinned, rules),
          ).catch(() => undefined);
          if (current !== revision) return false;
        }
        return true;
      },
    };
  }

  async waitForIndexReady(timeoutMs = 15_000): Promise<Result<boolean>> {
    if (this.scanned) return okResult(true);
    if (this.initialFailure !== undefined) return { ok: false, error: this.initialFailure };
    return new Promise<Result<boolean>>((resolve) => {
      const complete = (result: Result<boolean>) => {
        clearTimeout(timeout);
        resolve(result);
      };
      const timeout = setTimeout(() => {
        this.waiters.delete(complete);
        resolve(okResult(false));
      }, timeoutMs).unref();
      this.waiters.add(complete);
    });
  }

  async getScanProgressAsync(): Promise<Result<ScanProgress>> {
    return okResult({
      scannedFilesCount: this.files.length,
      isScanning: this.scanning,
      isWatcherReady: false,
      isWarmupComplete: this.scanned,
    });
  }

  async scanFilesAsync(exclusions?: ScanExclusions): Promise<Result<FallbackScan | undefined>> {
    this.scanning = true;
    try {
      return okResult(await this.runScan(exclusions));
    } finally {
      this.scanning = false;
    }
  }

  async watchAsync(
    _callback: WatchBatchCallback,
    _options?: WatchOptions,
  ): Promise<Result<WatchUnsubscribe>> {
    return { ok: false, error: "File watching is unavailable." };
  }

  async fileSearchAsync(
    query: string,
    options?: SearchOptions & { readonly imageOnly?: boolean },
  ): Promise<Result<SearchResult>> {
    const ready = await this.waitForIndexReady();
    if (!ready.ok) return ready;
    const pageSize = options?.pageSize ?? 100;
    const { fuzzy: q, matches } = parseGlobQuery(query);
    const scored: Array<{ item: FileItem; score: number }> = [];

    for (const item of this.files) {
      if (this.gitIgnored?.(item.relativePath)) continue;
      if (options?.imageOnly && !isProjectFaviconPath(item.relativePath)) continue;
      if (!matches(item.relativePath)) continue;
      if (q === "") {
        scored.push({ item, score: 1 });
        continue;
      }
      const s = scoreSubsequenceMatch(item.relativePath.toLowerCase(), q);
      if (s !== null) scored.push({ item, score: s });
    }

    if (q !== "") scored.sort((a, b) => a.score - b.score);
    const slice = scored.slice(0, pageSize);
    return okResult({
      items: slice.map((entry) => entry.item),
      scores:
        slice.length > 200
          ? []
          : slice.map((e) => emptyScore(e.score, e.item.relativePath.toLowerCase() === q)),
      totalMatched: scored.length,
      totalFiles: this.files.length,
    });
  }

  async directorySearchAsync(
    query: string,
    options?: DirSearchOptions,
  ): Promise<Result<DirSearchResult>> {
    const ready = await this.waitForIndexReady();
    if (!ready.ok) return ready;
    const pageSize = options?.pageSize ?? 100;
    const { fuzzy: q, matches } = parseGlobQuery(query);
    const scored: Array<{ item: DirItem; score: number }> = [];

    for (const item of this.dirs) {
      if (this.gitIgnored?.(item.relativePath)) continue;
      if (!matches(item.relativePath.slice(0, -1))) continue;
      if (q === "") {
        scored.push({ item, score: 1 });
        continue;
      }
      const s = scoreSubsequenceMatch(item.relativePath.toLowerCase(), q);
      if (s !== null) scored.push({ item, score: s });
    }

    if (q !== "") scored.sort((a, b) => a.score - b.score);
    const offset = options?.pageIndex ?? 0;
    const slice = scored.slice(offset, offset + pageSize);
    return okResult({
      items: slice.map((entry) => entry.item),
      scores:
        slice.length > 200
          ? []
          : slice.map((e) => emptyScore(e.score, e.item.relativePath.toLowerCase() === q)),
      totalMatched: scored.length,
      totalDirs: this.dirs.length,
    });
  }

  async mixedSearchAsync(
    query: string,
    options?: SearchOptions,
  ): Promise<Result<MixedSearchResult>> {
    const ready = await this.waitForIndexReady();
    if (!ready.ok) return ready;
    const pageSize = options?.pageSize ?? 100;
    const { fuzzy: q, matches } = parseGlobQuery(query);
    const scored: Array<{ entry: MixedItem; score: number; path: string }> = [];

    for (const item of this.files) {
      if (this.gitIgnored?.(item.relativePath)) continue;
      if (!matches(item.relativePath)) continue;
      if (q === "") {
        scored.push({ entry: { type: "file", item }, score: 1, path: item.relativePath });
      } else {
        const s = scoreSubsequenceMatch(item.relativePath.toLowerCase(), q);
        if (s !== null) {
          scored.push({ entry: { type: "file", item }, score: s, path: item.relativePath });
        }
      }
    }
    for (const item of this.dirs) {
      if (this.gitIgnored?.(item.relativePath)) continue;
      if (!matches(item.relativePath.slice(0, -1))) continue;
      if (q === "") {
        scored.push({ entry: { type: "directory", item }, score: 1, path: item.relativePath });
      } else {
        const s = scoreSubsequenceMatch(item.relativePath.toLowerCase(), q);
        if (s !== null) {
          scored.push({ entry: { type: "directory", item }, score: s, path: item.relativePath });
        }
      }
    }

    if (q !== "") scored.sort((a, b) => a.score - b.score);
    const slice = scored.slice(0, pageSize);
    return okResult({
      items: slice.map((e) => e.entry),
      scores:
        slice.length > 200 ? [] : slice.map((e) => emptyScore(e.score, e.path.toLowerCase() === q)),
      totalMatched: scored.length,
      totalFiles: this.files.length,
      totalDirs: this.dirs.length,
    });
  }

  async grepAsync(
    query: string,
    options?: GrepOptions & {
      readonly caseSensitive?: boolean;
      readonly wholeWord?: (line: string, range: { start: number; end: number }) => boolean;
    },
  ): Promise<Result<GrepResult & { incomplete: boolean }>> {
    const budget = options?.timeBudgetMs ?? 0;
    const deadline = budget > 0 ? performance.now() + budget : Infinity;
    const expired = () => performance.now() >= deadline;
    const ready = await this.waitForIndexReady();
    if (!ready.ok) return ready;
    const pageSize = options?.pageSize ?? 50;
    const maxFileSize = options?.maxFileSize ?? MAX_GREP_FILE_BYTES;
    let readBuffer: Buffer | undefined;
    const maxPerFile = options?.maxMatchesPerFile ?? 200;
    const caseSensitive =
      options?.caseSensitive ?? (options?.smartCase === false || /[A-Z]/.test(query));
    const literal = new RegExp(escapeRegExp(query), caseSensitive ? "gu" : "giu");
    const worker =
      options?.mode === "regex"
        ? FallbackRegex.create(query, caseSensitive, !!options.wholeWord)
        : undefined;
    let regexFallbackError: string | undefined;
    try {
      const items: GrepMatch[] = [];
      let totalFilesSearched = 0;
      const unavailable = options?.mode === "regex" && !worker;
      let incomplete = unavailable || this.scanIncomplete;
      // Keep this search on one snapshot even if a refresh finishes during an await.
      const ignored = this.gitIgnored;
      const files = this.files;

      files: for (const file of unavailable ? [] : files) {
        if (expired()) {
          incomplete = true;
          break;
        }
        if (ignored?.(file.relativePath)) continue;
        let buf: Buffer;
        try {
          const name = NodePath.join(this.basePath, file.relativePath);
          if (this.excluded?.(name)) continue;
          const handle = await openVerifiedFile(name);
          try {
            // A cached zero-size file may have grown since the last scan.
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size === 0 || stat.size > maxFileSize) continue;
            if (expired()) {
              incomplete = true;
              break;
            }
            // Reuse a single bounded buffer. Even after stat, a writer can grow
            // the file. One extra byte distinguishes an exact fit from overflow.
            readBuffer ??= Buffer.allocUnsafe(maxFileSize + 1);
            let offset = 0;
            while (offset < readBuffer.length) {
              const { bytesRead } = await handle.read(
                readBuffer,
                offset,
                readBuffer.length - offset,
                offset,
              );
              if (bytesRead === 0) break;
              offset += bytesRead;
              if (expired()) {
                incomplete = true;
                break files;
              }
            }
            buf = readBuffer.subarray(0, offset);
          } finally {
            await handle.close();
          }
        } catch {
          continue;
        }
        if (buf.length > maxFileSize || buf.subarray(0, 8192).includes(0)) continue;
        totalFilesSearched += 1;

        const text = buf.toString("utf8");
        let offsets: Uint32Array | undefined;
        if (worker && regexFallbackError === undefined) {
          const response = await worker.match(text, deadline);
          if (!response || expired()) {
            incomplete = true;
            break;
          }
          if ("error" in response) {
            regexFallbackError = response.error;
            worker.close();
          } else {
            offsets = response.offsets;
            if (offsets.length === 0) continue;
          }
        }
        let position = 0;
        const lines = text.split("\n");
        let fileMatches = 0;
        let byteOffset = 0;

        for (const [i, raw] of lines.entries()) {
          if (expired()) {
            incomplete = true;
            break files;
          }
          const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
          const ranges: [number, number][] = [];
          if (offsets) {
            while (position < offsets.length && offsets[position]! < i) position += 3;
          }
          for (const { start, end } of lineRanges(line, literal, offsets, i, position)) {
            if (expired()) {
              incomplete = true;
              break files;
            }
            if (start === end || (options?.wholeWord && !options.wholeWord(line, { start, end })))
              continue;
            // Only a further eligible hit proves that an exact-size page is incomplete.
            if (items.length >= pageSize || fileMatches >= maxPerFile) {
              incomplete = true;
              if (items.length >= pageSize) break files;
              continue files;
            }
            const startByte = Buffer.byteLength(line.slice(0, start), "utf8");
            ranges.push([startByte, startByte + Buffer.byteLength(line.slice(start, end), "utf8")]);
            // Hits beyond the preview qualify the line but do not require extra ranges.
            if (end >= CONTENT_LINE_MAX_LENGTH) break;
          }
          if (ranges.length > 0) {
            fileMatches += 1;
            const lineContent = line.slice(
              0,
              splitsSurrogatePair(line, CONTENT_LINE_MAX_LENGTH)
                ? CONTENT_LINE_MAX_LENGTH - 1
                : CONTENT_LINE_MAX_LENGTH,
            );
            const previewBytes = Buffer.byteLength(lineContent);
            items.push({
              ...file,
              size: buf.length,
              isBinary: false,
              lineNumber: i + 1,
              col: ranges[0]![0],
              byteOffset,
              lineContent,
              matchRanges: ranges.filter(([, end]) => end <= previewBytes),
            });
          }
          byteOffset += Buffer.byteLength(raw, "utf8") + 1;
        }
      }

      return okResult({
        items,
        incomplete,
        totalMatched: items.length,
        totalFilesSearched,
        totalFiles: files.length,
        filteredFileCount: totalFilesSearched,
        nextCursor: null,
        ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
      });
    } finally {
      worker?.close();
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.scanned = false;
    this.failInitialScan("Index destroyed.");
    this.files = [];
    this.dirs = [];
  }
}

export function createFallbackFileFinder(
  basePath: string,
  excluded?: (canonicalPath: string) => boolean,
): Result<FallbackFileFinder> {
  return okResult(new FallbackFileFinder(basePath, excluded));
}
