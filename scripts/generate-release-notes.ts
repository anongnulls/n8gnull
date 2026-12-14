#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * Curated source-only release notes generator for n8gnull.
 * Produces deterministic Markdown with source build/install steps and SHA256SUMS.
 */

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface CliArgs {
  readonly tag: string;
  readonly repo: string;
  readonly checksumsPath?: string;
  readonly output?: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let tag = process.env.GITHUB_REF_NAME || "";
  let repo = process.env.GITHUB_REPOSITORY || "tenignull/n8gnull";
  let checksumsPath: string | undefined;
  let output: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--tag") tag = argv[++i] ?? tag;
    else if (arg === "--repo") repo = argv[++i] ?? repo;
    else if (arg === "--checksums") checksumsPath = argv[++i];
    else if (arg === "--output") output = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/generate-release-notes.ts --tag <vX.Y.Z-n8gnull.N> [--repo owner/repo] [--checksums SHA256SUMS.txt] [--output RELEASE_NOTES.md]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!tag) {
    throw new Error("--tag <tag> is required");
  }

  return {
    tag,
    repo,
    ...(checksumsPath !== undefined ? { checksumsPath } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  let checksumBlock = "_See local `SHA256SUMS.txt`._";
  if (args.checksumsPath && NodeFS.existsSync(args.checksumsPath)) {
    const raw = NodeFS.readFileSync(args.checksumsPath, "utf8").trim();
    if (raw.length > 0) {
      checksumBlock = ["```text", raw, "```"].join("\n");
    }
  }

  const lines = [
    `# n8gnull \`${args.tag}\``,
    "",
    "Source-only, zero-egress native macOS & server fork of `jasonkneen/n3code`.",
    "",
    "> **Source-only distribution:** Clone the repository, inspect the diff, run `just check`, and build locally with `just install`.",
    "",
    "## Build & Verify From Source",
    "",
    "```bash",
    `git clone https://github.com/${args.repo} && cd n8gnull`,
    `git checkout ${args.tag}`,
    "just install",
    "just check",
    "```",
    "",
    "## macOS Ad-Hoc Code Signature Verification",
    "",
    "`n8gnull.app` is built locally with ad-hoc signing and `N8GNULL_DISABLE_BROWSER_IMPORT=1` by default (zero browser-cookie/Keychain access):",
    "",
    "```bash",
    "codesign --verify --deep --strict /Applications/n8gnull.app",
    "```",
    "",
    "## SHA-256 Checksums (`SHA256SUMS.txt`)",
    "",
    checksumBlock,
    "",
    `**Full Commit History:** https://github.com/${args.repo}/commits/${args.tag}`,
    "",
  ];

  const markdown = lines.join("\n");
  if (args.output) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(args.output)), { recursive: true });
    NodeFS.writeFileSync(args.output, markdown, "utf8");
    console.log(`[generate-release-notes] Wrote ${args.output} (${markdown.length} bytes).`);
  } else {
    process.stdout.write(markdown);
  }
}

main();
