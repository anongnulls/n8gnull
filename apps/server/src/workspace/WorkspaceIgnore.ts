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
// An oversized rule set cannot safely be applied in part. Suppress the
// affected subtree and let callers report a truncated search.
const unavailable: IgnoreFile = { unavailable: true, decide: () => "ignored" };

export async function readWorkspaceIgnore(
  file: string,
  allowed: (file: string) => boolean,
): Promise<IgnoreFile | undefined> {
  if (!allowed(file)) return undefined;
  const handle = await openVerifiedFile(file).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    if (stat.size > MAX_IGNORE_BYTES) return unavailable;
    const buffer = Buffer.allocUnsafe(MAX_IGNORE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_IGNORE_BYTES) return unavailable;
    return parseIgnoreFile(buffer.toString("utf8", 0, offset));
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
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
