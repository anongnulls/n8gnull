import { type IgnoreDecision, type IgnoreFile, parseIgnoreFile } from "./IgnorePatterns.ts";
import { openVerifiedFile } from "./verifiedFiles.ts";

export interface DirectoryIgnore {
  readonly directory: string;
  readonly file: IgnoreFile;
}

export async function readWorkspaceIgnore(file: string, allowed: (file: string) => boolean) {
  if (!allowed(file)) return undefined;
  const handle = await openVerifiedFile(file).catch(() => undefined);
  if (!handle) return undefined;
  try {
    if (!(await handle.stat()).isFile()) return undefined;
    return parseIgnoreFile(await handle.readFile("utf8"));
  } catch {
    return undefined;
  } finally {
    await handle.close();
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
): IgnoreDecision | undefined {
  for (const { directory, file } of ignoreFiles) {
    if (directory && !relativePath.startsWith(directory + "/")) continue;
    const relative = directory ? relativePath.slice(directory.length + 1) : relativePath;
    const decision = file.decide(relative, isFolder);
    if (decision) return decision;
  }
  return undefined;
}
