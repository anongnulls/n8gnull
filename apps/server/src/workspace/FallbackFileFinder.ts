// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  DirItem,
  DirSearchOptions,
  DirSearchResult,
  FileFinder as FileFinderType,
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
import { scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import { openVerifiedFile, withVerifiedDirectory } from "./verifiedFiles.ts";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", ".turbo", ".cache", "dist", "build"]);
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

function parseGlobConstraint(query: string): { text: string; ext?: string } {
  const trimmed = query.trim();
  const extMatch = trimmed.match(/^\*\.([a-zA-Z0-9_-]+)$/);
  if (extMatch) return { text: "", ext: `.${extMatch[1]!.toLowerCase()}` };
  return { text: trimmed };
}

class FallbackFileFinder {
  private readonly basePath: string;
  private files: FileItem[] = [];
  private dirs: DirItem[] = [];
  private scanning = false;
  private scanned = false;
  private scanPromise: Promise<void> | null = null;
  private destroyed = false;

  private readonly excluded: ((canonicalPath: string) => boolean) | undefined;

  constructor(basePath: string, excluded?: (canonicalPath: string) => boolean) {
    this.excluded = excluded;
    this.basePath = basePath;
    this.scanPromise = this.runScan();
  }

  private async runScan(): Promise<void> {
    if (this.destroyed) return;
    this.scanning = true;
    const files: FileItem[] = [];
    const dirs: DirItem[] = [];
    const stack: string[] = [""];

    while (stack.length > 0 && files.length < MAX_SCAN_FILES && !this.destroyed) {
      const relDir = stack.pop()!;
      const absDir = relDir === "" ? this.basePath : NodePath.join(this.basePath, relDir);
      let entries: NodeFS.Dirent[];
      try {
        if (this.excluded?.(absDir)) continue;
        entries = await withVerifiedDirectory(absDir, (directory) =>
          NodeFSP.readdir(directory, { withFileTypes: true }),
        );
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (files.length >= MAX_SCAN_FILES) break;
        const name = entry.name;
        if (this.excluded?.(NodePath.join(absDir, name))) continue;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(name)) continue;
          const rel = relDir === "" ? name : `${relDir}/${name}`;
          const dirRel = `${rel}/`;
          dirs.push({ relativePath: dirRel, dirName: `${name}/`, maxAccessFrecency: 0 });
          stack.push(rel);
        } else if (entry.isFile()) {
          const rel = relDir === "" ? name : `${relDir}/${name}`;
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

    if (!this.destroyed) {
      this.files = files;
      this.dirs = dirs;
      this.scanned = true;
    }
    this.scanning = false;
  }

  async waitForIndexReady(timeoutMs = 15_000): Promise<Result<boolean>> {
    if (this.scanned) return okResult(true);
    const pending = this.scanPromise ?? this.runScan();
    this.scanPromise = pending;
    const done = await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), timeoutMs).unref();
      }),
    ]);
    return okResult(done);
  }

  async getScanProgressAsync(): Promise<Result<ScanProgress>> {
    return okResult({
      scannedFilesCount: this.files.length,
      isScanning: this.scanning,
      isWatcherReady: false,
      isWarmupComplete: this.scanned,
    });
  }

  async scanFilesAsync(): Promise<Result<void>> {
    this.scanPromise = this.runScan();
    await this.scanPromise;
    return okResult(undefined);
  }

  async watchAsync(
    _callback: WatchBatchCallback,
    _options?: WatchOptions,
  ): Promise<Result<WatchUnsubscribe>> {
    return okResult(() => {});
  }

  async fileSearchAsync(query: string, options?: SearchOptions): Promise<Result<SearchResult>> {
    await this.waitForIndexReady();
    const pageSize = options?.pageSize ?? 100;
    const { text, ext } = parseGlobConstraint(query);
    const q = text.toLowerCase();
    const scored: Array<{ item: FileItem; score: number }> = [];

    for (const item of this.files) {
      if (ext && !item.relativePath.toLowerCase().endsWith(ext)) continue;
      if (q === "") {
        scored.push({ item, score: 1 });
        continue;
      }
      const s = scoreSubsequenceMatch(item.relativePath.toLowerCase(), q);
      if (s !== null) scored.push({ item, score: s });
    }

    if (q !== "") scored.sort((a, b) => b.score - a.score);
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
    await this.waitForIndexReady();
    const pageSize = options?.pageSize ?? 100;
    const q = query.trim().toLowerCase();
    const scored: Array<{ item: DirItem; score: number }> = [];

    for (const item of this.dirs) {
      if (q === "") {
        scored.push({ item, score: 1 });
        continue;
      }
      const s = scoreSubsequenceMatch(item.relativePath.toLowerCase(), q);
      if (s !== null) scored.push({ item, score: s });
    }

    if (q !== "") scored.sort((a, b) => b.score - a.score);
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
    await this.waitForIndexReady();
    const pageSize = options?.pageSize ?? 100;
    const q = query.trim().toLowerCase();
    const scored: Array<{ entry: MixedItem; score: number; path: string }> = [];

    for (const item of this.files) {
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
      if (q === "") {
        scored.push({ entry: { type: "directory", item }, score: 1, path: item.relativePath });
      } else {
        const s = scoreSubsequenceMatch(item.relativePath.toLowerCase(), q);
        if (s !== null) {
          scored.push({ entry: { type: "directory", item }, score: s, path: item.relativePath });
        }
      }
    }

    if (q !== "") scored.sort((a, b) => b.score - a.score);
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

  async grepAsync(query: string, options?: GrepOptions): Promise<Result<GrepResult>> {
    await this.waitForIndexReady();
    const pageSize = options?.pageSize ?? 50;
    const maxFileSize = options?.maxFileSize ?? MAX_GREP_FILE_BYTES;
    const maxPerFile = options?.maxMatchesPerFile ?? 200;
    const mode = options?.mode ?? "plain";
    const smartCase = options?.smartCase ?? true;
    const caseSensitive = smartCase ? /[A-Z]/.test(query) : true;

    let regex: RegExp | null = null;
    let regexFallbackError: string | undefined;
    if (mode === "regex") {
      try {
        regex = new RegExp(query, caseSensitive ? "g" : "gi");
      } catch (error) {
        regexFallbackError = error instanceof Error ? error.message : String(error);
      }
    }

    const needle = caseSensitive ? query : query.toLowerCase();
    const items: GrepMatch[] = [];
    let totalFilesSearched = 0;

    for (const file of this.files) {
      if (items.length >= pageSize) break;
      if (file.size <= 0 || file.size > maxFileSize) continue;
      let buf: Buffer;
      try {
        const name = NodePath.join(this.basePath, file.relativePath);
        if (this.excluded?.(name)) continue;
        const handle = await openVerifiedFile(name);
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size > maxFileSize) continue;
          buf = await handle.readFile();
        } finally {
          await handle.close();
        }
      } catch {
        continue;
      }
      if (buf.subarray(0, 8192).includes(0)) continue;
      totalFilesSearched += 1;

      const text = buf.toString("utf8");
      const lines = text.split(/\r?\n/);
      let fileMatches = 0;
      let byteOffset = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const lineByteLen = Buffer.byteLength(line, "utf8") + 1;
        if (fileMatches >= maxPerFile || items.length >= pageSize) break;

        const ranges: [number, number][] = [];
        if (regex !== null) {
          regex.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = regex.exec(line)) !== null) {
            if (m[0].length === 0) {
              regex.lastIndex += 1;
              continue;
            }
            const startByte = Buffer.byteLength(line.slice(0, m.index), "utf8");
            const endByte = startByte + Buffer.byteLength(m[0], "utf8");
            ranges.push([startByte, endByte]);
          }
        } else if (needle.length > 0) {
          const hay = caseSensitive ? line : line.toLowerCase();
          let pos = 0;
          while ((pos = hay.indexOf(needle, pos)) !== -1) {
            const startByte = Buffer.byteLength(line.slice(0, pos), "utf8");
            const endByte =
              startByte + Buffer.byteLength(line.slice(pos, pos + needle.length), "utf8");
            ranges.push([startByte, endByte]);
            pos += needle.length;
          }
        }

        if (ranges.length > 0) {
          fileMatches += 1;
          items.push({
            relativePath: file.relativePath,
            fileName: file.fileName,
            gitStatus: file.gitStatus,
            size: file.size,
            modified: file.modified,
            isBinary: false,
            totalFrecencyScore: 0,
            accessFrecencyScore: 0,
            modificationFrecencyScore: 0,
            lineNumber: i + 1,
            col: ranges[0]![0],
            byteOffset,
            lineContent: line.slice(0, 512),
            matchRanges: ranges,
          });
        }
        byteOffset += lineByteLen;
      }
    }

    return okResult({
      items,
      totalMatched: items.length,
      totalFilesSearched,
      totalFiles: this.files.length,
      filteredFileCount: totalFilesSearched,
      nextCursor: null,
      ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.files = [];
    this.dirs = [];
  }
}

export function createFallbackFileFinder(
  basePath: string,
  excluded?: (canonicalPath: string) => boolean,
): Result<FileFinderType> {
  return okResult(new FallbackFileFinder(basePath, excluded) as unknown as FileFinderType);
}
