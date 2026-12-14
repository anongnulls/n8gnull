// @effect-diagnostics nodeBuiltinImport:off -- Reads referenced local script files for SHA-256 content-hash invalidation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { ProjectId, TaskFolderError, type WorktreeLayoutCommandKind } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

const MAX_SCRIPT_HASH_BYTES = 64 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

/**
 * Splits a shell command into candidate tokens, respecting basic single/double quoting
 * and shell operators so referenced local script files (e.g. `./scripts/setup.sh`,
 * `node scripts/layout.mjs`, `bash "./hack/create worktree.sh"`, `bash -c "./scripts/setup.sh --flag"`)
 * are discovered reliably.
 */
function tokenizeCommand(command: string): ReadonlyArray<string> {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  const flush = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1]!;
      i += 1;
    } else if (/[\s;&|()<>`]/.test(ch)) {
      flush();
    } else {
      current += ch;
    }
  }
  flush();
  return tokens;
}

/**
 * Expands top-level tokens plus nested sub-command payloads (e.g. `bash -c "./scripts/a.sh --flag"`)
 * up to bounded recursion depth so quoted sub-commands cannot bypass script-content hashing.
 */
function collectCandidateTokens(command: string, depth = 0): ReadonlyArray<string> {
  const tokens = tokenizeCommand(command);
  if (depth >= 3) return tokens;
  const expanded: string[] = [];
  for (const token of tokens) {
    expanded.push(token);
    if (/[\s;&|()<>`']/.test(token)) {
      for (const nested of collectCandidateTokens(token, depth + 1)) {
        if (nested !== token) expanded.push(nested);
      }
    }
  }
  return expanded;
}

function sha256FileStreaming(filePath: string): string {
  const hash = NodeCrypto.createHash("sha256");
  const fd = NodeFS.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const read = NodeFS.readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      total += read;
      if (total > MAX_SCRIPT_HASH_BYTES) {
        throw new Error(`Referenced layout script exceeds max hashable size: ${filePath}`);
      }
      hash.update(buf.subarray(0, read));
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  return hash.digest("hex");
}

const SCRIPT_EXTENSIONS = new Set([
  ".sh",
  ".bash",
  ".zsh",
  ".ksh",
  ".fish",
  ".py",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".rb",
  ".pl",
  ".ps1",
  ".bat",
  ".cmd",
]);

/**
 * Extracts deterministic, project-contained local script files referenced by a layout command.
 * Never follows paths escaping `projectRoot`.
 */
export function extractReferencedLocalScriptPaths(
  command: string,
  projectRoot: string,
): ReadonlyArray<string> {
  const resolvedRoot = NodePath.resolve(projectRoot);
  const realRoot = NodeFS.existsSync(resolvedRoot)
    ? NodeFS.realpathSync(resolvedRoot)
    : resolvedRoot;
  const found = new Set<string>();

  for (const rawToken of collectCandidateTokens(command)) {
    // Strip leading env-assignment prefixes like `FOO=./scripts/bar.sh`
    const eqIdx = rawToken.indexOf("=");
    const candidate =
      eqIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawToken.slice(0, eqIdx))
        ? rawToken.slice(eqIdx + 1)
        : rawToken;
    if (!candidate || candidate.startsWith("-")) continue;

    const looksLikeLocalPath =
      candidate.startsWith("./") ||
      candidate.startsWith("../") ||
      candidate.includes("/") ||
      candidate.includes("\\") ||
      SCRIPT_EXTENSIONS.has(NodePath.extname(candidate).toLowerCase());
    if (!looksLikeLocalPath) continue;

    const resolved = NodePath.resolve(resolvedRoot, candidate);
    const rel = NodePath.relative(resolvedRoot, resolved);
    if (!rel || rel.startsWith("..") || NodePath.isAbsolute(rel)) continue;

    try {
      const stat = NodeFS.statSync(resolved);
      if (!stat.isFile()) continue;
      const realFile = NodeFS.realpathSync(resolved);
      const realRel = NodePath.relative(realRoot, realFile);
      if (!realRel || realRel.startsWith("..") || NodePath.isAbsolute(realRel)) continue;
      found.add(realRel.replaceAll("\\", "/"));
    } catch {
      // Non-existent path tokens (flags, branch names, URLs) are ignored here.
    }
  }

  return [...found].sort();
}

function buildCanonicalHashInput(command: string, projectRoot?: string): string {
  if (!projectRoot) return command;
  const scriptPaths = extractReferencedLocalScriptPaths(command, projectRoot);
  if (scriptPaths.length === 0) return command;
  const resolvedRoot = NodePath.resolve(projectRoot);
  const parts = [command];
  for (const relPath of scriptPaths) {
    const absPath = NodePath.resolve(resolvedRoot, relPath);
    const fileDigest = sha256FileStreaming(absPath);
    parts.push(`${relPath}=${fileDigest}`);
  }
  return parts.join("\0");
}

/** Reads approved `worktreeLayout` commands by SHA-256 of command text + referenced local scripts. */
export class LayoutCommandApprovals extends Context.Service<
  LayoutCommandApprovals,
  {
    readonly isApproved: (input: {
      readonly projectId: ProjectId;
      readonly kind: WorktreeLayoutCommandKind;
      readonly command: string;
      readonly projectRoot?: string;
    }) => Effect.Effect<boolean, TaskFolderError>;
  }
>()("t3/workspace/LayoutCommandApprovals") {}

export const failed = (cause: unknown) =>
  new TaskFolderError({
    operation: "approve",
    detail: "Could not read the worktree layout command approvals.",
    cause,
  });

/**
 * What an approval is of: the command text plus the SHA-256 contents of any referenced local
 * script files under `projectRoot`, so mutating `./scripts/setup.sh` invalidates prior approval.
 */
export const commandHash = (
  digest: Digest.Digest["Service"],
  command: string,
  projectRoot?: string,
) =>
  Effect.try({
    try: () => buildCanonicalHashInput(command, projectRoot),
    catch: failed,
  }).pipe(
    Effect.flatMap((canonical) =>
      digest
        .digest(Digest.sha256, new TextEncoder().encode(canonical))
        .pipe(Effect.map(Hex.encode), Effect.mapError(failed)),
    ),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;

  const findHash = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: ProjectId, kind: Schema.String }),
    Result: Schema.Struct({ commandHash: Schema.String }),
    execute: ({ projectId, kind }) => sql`
      SELECT command_hash AS "commandHash" FROM layout_command_approvals
      WHERE project_id = ${projectId} AND kind = ${kind}
    `,
  });

  return LayoutCommandApprovals.of({
    isApproved: Effect.fn("LayoutCommandApprovals.isApproved")(function* (input) {
      const approved = yield* findHash(input).pipe(Effect.mapError(failed));
      if (approved._tag === "None") return false;
      return (
        approved.value.commandHash ===
        (yield* commandHash(digest, input.command, input.projectRoot))
      );
    }),
  });
});

export const layer = Layer.effect(LayoutCommandApprovals, make);
