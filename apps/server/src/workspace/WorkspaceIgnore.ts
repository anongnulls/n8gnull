// @effect-diagnostics nodeBuiltinImport:off - Synchronous SHA-256 over bounded, verified file bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  type IgnoreBudget,
  type IgnoreDecision,
  type IgnoreFile,
  parseIgnoreFile,
} from "./IgnorePatterns.ts";
import { openVerifiedFile } from "./verifiedFiles.ts";

export interface DirectoryIgnore {
  readonly directory: string;
  readonly file: IgnoreFile;
}

const MAX_IGNORE_BYTES = 64 * 1024;
// Unreadable and oversized rule sets cannot safely be applied in part. Suppress the
// affected subtree and let callers report a truncated search.
const unavailable: IgnoreFile = { unavailable: true, decide: () => "ignored" };

type RuleBytes = Buffer | "oversized" | "unreadable" | undefined;

async function readRules(file: string, allowed: (file: string) => boolean): Promise<RuleBytes> {
  if (!allowed(file)) return undefined;
  // Only an absent directory entry means there are no rules. An ENOENT
  // during verified open can also mean the path changed after lookup.
  try {
    const entry = await NodeFSP.lstat(file);
    if (!entry.isFile()) return "unreadable";
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
  }
  const handle = await openVerifiedFile(file).catch(() => undefined);
  if (!handle) return "unreadable";
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return "unreadable";
    if (stat.size > MAX_IGNORE_BYTES) return "oversized";
    const buffer = Buffer.allocUnsafe(MAX_IGNORE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_IGNORE_BYTES) return "oversized";
    if (offset < stat.size) return "unreadable";
    return buffer.subarray(0, offset);
  } catch {
    return "unreadable";
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// Keep only a fixed-size digest per rule file for refresh validation.
// Absence is an observation too: a new nested .ignore changes visibility.
function fingerprint(bytes: RuleBytes) {
  return Buffer.isBuffer(bytes)
    ? NodeCrypto.createHash("sha256").update(bytes).digest("hex")
    : bytes;
}

export async function readWorkspaceIgnore(file: string, allowed: (file: string) => boolean) {
  const bytes = await readRules(file, allowed);
  if (bytes === undefined) return undefined;
  const rules = Buffer.isBuffer(bytes) ? parseIgnoreFile(bytes.toString("utf8")) : unavailable;
  return { ...rules, fingerprint: fingerprint(bytes) };
}

export async function workspaceIgnoreUnchanged(
  file: string,
  previous: string | undefined,
  allowed: (file: string) => boolean,
) {
  return fingerprint(await readRules(file, allowed)) === previous;
}

/**
 * fff reads `.ignore` files alongside Git's rules. The nearest one that matches
 * decides, ahead of any `.gitignore`. Pass directories deepest first.
 */
export function decideByIgnoreFiles(
  relativePath: string,
  isFolder: boolean,
  ignoreFiles: ReadonlyArray<DirectoryIgnore>,
  budget?: IgnoreBudget,
): IgnoreDecision | undefined {
  for (const { directory, file } of ignoreFiles) {
    if (directory && !relativePath.startsWith(directory + "/")) continue;
    const relative = directory ? relativePath.slice(directory.length + 1) : relativePath;
    const decision = file.decide(relative, isFolder, budget);
    if (decision) return decision;
  }
  return undefined;
}
