import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { nativeNotices } from "../apps/desktop/scripts/native-notices.mjs";

import {
  auditInstalledPackageLicenses,
  auditOAuthClientIds,
  evaluateSpdxTier3,
  inspectRepository,
  checkLock,
  maskActions,
  defaultColors,
  localPath,
  validateFiles,
  fontNotice,
  validateFont,
  checkPackageNotices,
  validateNativeNotices,
  validateNoticeCopies,
  validateOfficeNotices,
  validateSdkSources,
  validateSdkLock,
  validateServerChunks,
  validatePackagedSdk,
  validateMetadata,
  validateRecipes,
  validateWorkflow,
} from "./audit-repository.mjs";

NodeTest.test("the checkout and public recipes match the manifests", () => {
  inspectRepository();
});

const metadata = ["gnull-contract", "strip-manifest", "fork-stubs-manifest"].map((name) =>
  JSON.parse(NodeFS.readFileSync(new URL("../" + name + ".json", import.meta.url), "utf8")),
);

NodeTest.test("manifests agree on the upstream and declare complete rules", () => {
  validateMetadata(...metadata);
  for (const change of [
    ([contract]) => {
      contract.baselineCommit = "a".repeat(12);
    },
    ([contract]) => {
      contract.commands.check = "just build";
    },
    ([contract]) => {
      contract.refPolicy.allowSha = "true";
    },
    ([contract]) => {
      contract.other = true;
    },
    ([contract]) => {
      delete contract.historyMode;
    },
    ([, strip]) => {
      strip.historyMode = "upstream-ancestry";
    },
    ([, strip]) => {
      delete strip.allowedSourceOnlyExternalDeps;
    },
    ([, strip]) => {
      strip.allowedWeakCopyleft = strip.allowedWeakCopyleft.filter(
        (p) => p.package !== "@pierre/words",
      );
    },
    ([, strip]) => {
      strip.requiredDistNotices = strip.requiredDistNotices.filter(
        (p) => p !== "apps/web/deps/words/dist/THIRD_PARTY_LICENSES.txt",
      );
    },
    ([, strip]) => {
      strip.allowedSourceOnlyExternalDeps[0].package = "@vendor/unknown";
    },
    ([, strip]) => {
      strip.allowedSourceOnlyExternalDeps[0].noticeRef = "LICENSE";
    },
    ([, strip]) => {
      strip.allowedSourceOnlyExternalDeps[0].strippedOptionalDeps = [];
    },
    ([, strip]) => {
      strip.allowedSourceOnlyExternalDeps[0].externalizedIn = ["README.md"];
    },
    ([, strip]) => {
      strip.upstreamBaselineTag += "-old";
    },
    ([, strip]) => {
      strip.bannedDependencies.js = [];
    },
    ([, strip]) => {
      delete strip.bannedDomains;
    },
    ([, strip]) => {
      delete strip.bannedDependencies.js;
    },
    ([, strip]) => {
      strip.extra = true;
    },
    ([, strip]) => {
      strip.overriddenNoopDependencies = { pkg: false };
    },
    ([, strip]) => {
      strip.deletePaths = strip.deletePaths.filter((p) => p !== ".vscode");
    },
    ([, , stubs]) => {
      stubs.protectedStubs = stubs.protectedStubs.filter((p) => p !== "AGENTS.md");
    },
    ([, , stubs]) => {
      stubs.themeOverrides[0].reason = "  ";
    },
    ([, , stubs]) => {
      delete stubs.themeOverrides[0].scope;
    },
    ([, , stubs]) => {
      stubs.themeOverrides = [];
    },
  ]) {
    const inputs = structuredClone(metadata);
    change(inputs);
    NodeAssert.throws(() => validateMetadata(...inputs), /Repository audit/);
  }
});

NodeTest.test("paths are relative to the source root", () => {
  NodeAssert.equal(localPath("packages/ui/"), "packages/ui");
  for (const file of [
    "",
    "/",
    "/tmp/other",
    "../other",
    "x/y/../../other",
    "D:\\tmp\\other",
    "x//file",
    ".git/config",
  ]) {
    NodeAssert.throws(() => localPath(file), /Repository audit/);
  }
});

NodeTest.test("detects unlisted workflows, hidden editor config and nested instructions", () => {
  const valid = ["AGENTS.md", ".github/workflows/ci.yml"];
  validateFiles(valid, metadata[1]);
  for (const file of [
    ".github/workflows/other.yaml",
    "src/.vscode/settings.json",
    "deep/path/AGENTS.md",
  ]) {
    NodeAssert.throws(() => validateFiles([...valid, file], metadata[1]), /Repository audit/);
  }
});

const checkout = [
  "      - name: Checkout",
  "        uses: actions/checkout@" + "a".repeat(40),
  "        with:",
  "          persist-credentials: false",
];
const workflow = [
  "jobs:",
  "  verify:",
  "    runs-on: ${{ matrix.os }}",
  "    strategy:",
  "      matrix:",
  "        os: [ubuntu-24.04, macos-15]",
  "    steps:",
  ...checkout,
].join("\n");

NodeTest.test("checks each job, action pin and checkout separately", () => {
  validateWorkflow(workflow, "ci.yml");
  for (const input of [
    workflow.replace("ubuntu-24.04", "ubuntu-latest"),
    workflow.replace("a".repeat(40), "main"),
    workflow.replace("false", "true"),
    workflow + "\n" + checkout.slice(0, 2).join("\n"),
    workflow + "\n      - uses: actions/setup-node@v4",
    workflow + "\n  additional:\n    runs-on: macos-latest",
  ]) {
    NodeAssert.throws(() => validateWorkflow(input, "ci.yml"), /Repository audit/);
  }
});

NodeTest.test("check must run the full build and both verification recipes", () => {
  const recipes = Object.fromEntries(
    Object.values(metadata[0].commands).map((cmd) => [cmd.split(" ")[1], { parameters: [] }]),
  );
  recipes["sync-upstream"].parameters = [{ name: "ref", default: null }];
  recipes.check.dependencies = ["build", "audit-privacy", "test-egress"].map((recipe) => ({
    recipe,
  }));
  const dump = { recipes, aliases: {}, modules: {} };
  validateRecipes(dump);
  NodeAssert.throws(() => validateRecipes({ ...dump, aliases: { quick: {} } }), /Repository audit/);
  recipes.check.dependencies.pop();
  NodeAssert.throws(() => validateRecipes(dump), /Repository audit/);
});

NodeTest.test("development resolutions cannot enter the runtime dependency tree", () => {
  const pkg = "@example/tracker";
  const lock = {
    lockfileVersion: "9.0",
    importers: { ".": { dependencies: { widget: { version: "1.0.0" } } } },
    packages: { "widget@1.0.0": {}, [pkg + "@2.0.0"]: {} },
    snapshots: { "widget@1.0.0": {}, [pkg + "@2.0.0"]: {} },
  };
  const check = () => checkLock(lock, new Set([pkg]), new Set([pkg]), ["."]);
  NodeAssert.equal(check(), 1);
  NodeAssert.throws(() => checkLock(lock, new Set([pkg]), new Set(), ["."]), /invalid resolution/);
  lock.snapshots["widget@1.0.0"].optionalDependencies = { alias: pkg + "@2.0.0" };
  NodeAssert.throws(check, /runtime dependency/);
  NodeAssert.throws(
    () => checkLock(lock, new Set(), new Set(["@example/*"]), ["."]),
    /runtime dependency/,
  );
  delete lock.snapshots["widget@1.0.0"];
  NodeAssert.throws(check, /missing lock snapshot/);
  lock.importers = {};
  NodeAssert.throws(check, /empty importers/);
});

NodeTest.test("explicit actions match a complete quoted URL and the owning file", () => {
  const url = "https://metrics.example.invalid/usage";
  const actions = [{ path: "src/usage.ts", url }];
  const code = JSON.stringify(url);
  NodeAssert.equal(maskActions(code, "src/usage.ts", actions), '""');
  NodeAssert.equal(maskActions(code, "src/other.ts", actions), code);
  const extra = JSON.stringify(url + "/other");
  NodeAssert.equal(maskActions(extra, "src/usage.ts", actions), extra);
  const quota = [{ path: "apps/server/src/usage/cliproxyApi.ts", url }];
  const compiled = "dist/cliproxyApi-AB_cd-13.mjs";
  NodeAssert.equal(maskActions(code, compiled, quota, true), '""');
  NodeAssert.equal(maskActions(extra, compiled, quota, true), extra);
  NodeAssert.equal(maskActions(code, compiled, actions, true), code);
  NodeAssert.equal(maskActions(code, "dist/runtimeLayer-AB_cd-13.mjs", quota, true), code);
  NodeAssert.equal(maskActions(code, "server-compile-cache/abcd1234", quota, true), code);
});

NodeTest.test(
  "terminal color checks preserve the optional palette and inspect the active one",
  () => {
    const path = "src/ThreadTerminalDrawer.tsx";
    const code = [
      'const TERMINAL_PALETTES = { light: ["#ff0000"]',
      "};",
      'const MONOCHROME_TERMINAL_PALETTES = { light: ["#0000ff"] };',
      'if (isMonochromeTheme()) { return { palette: MONOCHROME_TERMINAL_PALETTES["light"] }; }',
    ].join("\n");
    const checked = defaultColors(path, code);
    NodeAssert.ok(!checked.includes("#ff0000"));
    NodeAssert.ok(checked.includes("#0000ff"));
    NodeAssert.throws(() => defaultColors(path, code.replace("isMonochromeTheme()", "false")));
    NodeAssert.throws(() => defaultColors("src/ThemeWireframe.tsx", "data-theme-preview", ""));
  },
);

NodeTest.test("compiled install actions stay scoped to the expected chunk and template", () => {
  const url = "https://downloads.example.invalid/manifests";
  const actions = [{ path: "src/antigravityCliRelease.ts", url }];
  const code = "\x60" + url + "/\x24{platform}.json\x60";
  const file = "dist/server-123.mjs";
  NodeAssert.equal(maskActions(code, file, actions, true), "/\x24{platform}.json\x60");
  NodeAssert.equal(maskActions(code, "dist/other.mjs", actions, true), code);
  const other = code.replace(".json", ".zip");
  NodeAssert.equal(maskActions(other, file, actions, true), other);
});

NodeTest.test(
  "a recording overlay may retain its alternate palette only on the inactive branch",
  () => {
    const path = "src/recordingCompositor.ts";
    const color = '"rgb(1,2,3)"';
    const fallback = "this.theme.monochrome ? this.theme.primary : " + color;
    NodeAssert.ok(!defaultColors(path, fallback).includes(color));
    const active = "this.theme.monochrome ? " + color + " : this.theme.primary";
    NodeAssert.ok(defaultColors(path, active).includes(color));
  },
);

NodeTest.test("multi-tone chrome SVGs require data-chrome-icon and grayscale CSS rule", () => {
  const css = "[data-chrome-icon] { filter: grayscale(1) !important; }";
  const okSvg = '<svg data-chrome-icon viewBox="0 0 64 64"><path fill="#087CFA" /></svg>';
  const badSvg = '<svg viewBox="0 0 64 64"><path fill="#087CFA" /></svg>';
  NodeAssert.ok(
    !defaultColors("apps/web/src/components/JetBrainsIcons.tsx", okSvg, css).includes("#087CFA"),
  );
  NodeAssert.throws(
    () => defaultColors("apps/web/src/components/JetBrainsIcons.tsx", badSvg, css),
    /data-chrome-icon/,
  );
  NodeAssert.throws(
    () => defaultColors("apps/web/src/components/JetBrainsIcons.tsx", okSvg, ""),
    /data-chrome-icon/,
  );
  NodeAssert.ok(
    !defaultColors("apps/web/src/components/Icons.tsx", okSvg, css).includes("#087CFA"),
  );
});

NodeTest.test(
  "SPDX Tier-3 evaluator blocks strong copyleft, source-available, and Commons-Clause while respecting OR and BSL-1.0",
  () => {
    // Permissive, Boost BSL-1.0, LGPL, and permissive-OR dual licenses pass.
    for (const ok of [
      "MIT",
      "Apache-2.0",
      "Apache-2.0 WITH LLVM-exception",
      "BSL-1.0",
      "LGPL-2.1-or-later",
      "(MIT OR GPL-3.0-or-later)",
      "(MPL-2.0 OR Apache-2.0)",
      "(Apache-2.0 AND OFL-1.1)",
    ]) {
      NodeAssert.equal(evaluateSpdxTier3(ok).status, "ok", `expected ok for ${ok}`);
    }
    // Tier-3 tokens are hard-blocked (including AND with MIT, OR of two Tier-3 licenses, and Commons-Clause).
    for (const blocked of [
      "GPL-3.0-only",
      "GPL-2.0-or-later",
      "AGPL-3.0-only",
      "SSPL-1.0",
      "BSL-1.1",
      "BUSL-1.1",
      "FSL-1.1-MIT",
      "CC-BY-NC-4.0",
      "PolyForm-Noncommercial-1.0.0",
      "UNLICENSED",
      "NOASSERTION",
      "MIT WITH",
      "Apache-2.0 WITH unapproved-exception",
      "MIT and GPL-3.0-only",
      "MIT AND NO-PERMISSION",
      "Apache-2.0 WITH Commons-Clause",
      "(MIT AND GPL-3.0-only)",
      "(GPL-2.0-only OR AGPL-3.0-only)",
    ]) {
      NodeAssert.equal(
        evaluateSpdxTier3(blocked).status,
        "hard-tier3",
        `expected hard-tier3 for ${blocked}`,
      );
    }
    // Malformed SPDX expressions (trailing OR/AND, unexpected EOF, empty/unbalanced parens) MUST fail closed.
    for (const malformed of [
      "GPL-3.0-only OR",
      "MIT OR",
      "(GPL-3.0-only OR )",
      "(GPL-3.0-only OR)",
      "GPL-3.0-only OR ()",
      "OR MIT",
      "MIT AND",
      "(MIT",
      "MIT )",
      "()",
      "MIT (GPL-3.0-only)",
      "MIT OR OR Apache-2.0",
    ]) {
      NodeAssert.equal(
        evaluateSpdxTier3(malformed).status,
        "hard-tier3",
        `expected fail-closed hard-tier3 for malformed expression: ${malformed}`,
      );
    }
    NodeAssert.equal(evaluateSpdxTier3("SEE LICENSE IN README.md").status, "source-only-exception");
  },
);

NodeTest.test(
  "installed package license audit rejects Tier-3 and unapproved custom licenses",
  () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-lic-audit-"));
    try {
      const gplDir = NodePath.join(
        tmp,
        "node_modules",
        ".pnpm",
        "evil@1.0.0",
        "node_modules",
        "evil",
      );
      const customDir = NodePath.join(
        tmp,
        "node_modules",
        ".pnpm",
        "sdk@1.0.0",
        "node_modules",
        "@vendor",
        "sdk",
      );
      const dualDir = NodePath.join(
        tmp,
        "node_modules",
        ".pnpm",
        "dual@1.0.0",
        "node_modules",
        "dual",
      );
      NodeFS.mkdirSync(gplDir, { recursive: true });
      NodeFS.mkdirSync(customDir, { recursive: true });
      NodeFS.mkdirSync(dualDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(gplDir, "package.json"),
        JSON.stringify({ name: "evil", version: "1.0.0", license: "GPL-3.0-only" }),
      );
      NodeFS.writeFileSync(
        NodePath.join(customDir, "package.json"),
        JSON.stringify({
          name: "@vendor/sdk",
          version: "1.0.0",
          license: "SEE LICENSE IN README.md",
        }),
      );
      NodeFS.writeFileSync(
        NodePath.join(dualDir, "package.json"),
        JSON.stringify({ name: "dual", version: "1.0.0", license: "(MIT OR GPL-3.0-or-later)" }),
      );

      // Without allowlist, both evil (hard Tier-3) and @vendor/sdk (unapproved custom) fail; dual passes.
      const unapproved = auditInstalledPackageLicenses(
        tmp,
        { allowedSourceOnlyExternalDeps: [] },
        [],
      );
      NodeAssert.equal(unapproved.violations.length, 2);
      // Even if evil is added to allowedSourceOnlyExternalDeps, hard Tier-3 is NEVER exempted; @vendor/sdk is exempted.
      const approved = auditInstalledPackageLicenses(
        tmp,
        { allowedSourceOnlyExternalDeps: [{ package: "@vendor/sdk" }, { package: "evil" }] },
        [],
      );
      NodeAssert.equal(approved.violations.length, 1);
      NodeAssert.match(approved.violations[0].detail, /evil@1\.0\.0/);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "Group-1 OAuth client IDs are unconditionally rejected and embedded IDs require strip-manifest allowlist",
  () => {
    const googleClientId =
      "123456789012-abcdefghijklmnopqrstuvwxyz123456.apps.googleusercontent.com";
    const githubClientId = "Iv1.0123456789abcdef";
    const embeddedId = "oaiapp_exampleclient123";

    NodeAssert.equal(
      auditOAuthClientIds(`const id = "${googleClientId}";`, [googleClientId]).length,
      1,
    );
    NodeAssert.equal(
      auditOAuthClientIds(`const id = "${githubClientId}";`, [githubClientId]).length,
      1,
    );
    NodeAssert.equal(auditOAuthClientIds(`const ua = "GitHubCopilotChat/1.0";`, []).length, 1);
    NodeAssert.equal(auditOAuthClientIds(`const id = "${embeddedId}";`, []).length, 1);
    NodeAssert.equal(auditOAuthClientIds(`const id = "${embeddedId}";`, [embeddedId]).length, 0);

    // validateMetadata rejects Group-1 OAuth IDs in allowedOAuthClientIds and hard Tier-3 in allowedSourceOnlyExternalDeps.
    const badOAuth = structuredClone(metadata);
    badOAuth[1].allowedOAuthClientIds = [googleClientId];
    NodeAssert.throws(() => validateMetadata(...badOAuth), /Group-1/);

    const badTier3 = structuredClone(metadata);
    badTier3[1].allowedSourceOnlyExternalDeps[0].license = "GPL-3.0-only";
    NodeAssert.throws(() => validateMetadata(...badTier3), /Tier-3/);
  },
);

NodeTest.test(
  "binary inventory includes native code, models, documents, fonts and other media",
  () => {
    for (const ext of ["wasm", "node", "SO", "pdf", "woff2", "onnx", "mp3", "mp4", "dmg", "png"]) {
      NodeAssert.throws(
        () => validateFiles(["AGENTS.md", "data/new." + ext], metadata[1]),
        /unpinned binary/,
      );
    }
    for (const name of ["gsap", "nvidia-tools", "@photon-ai/slack"]) {
      const lock = {
        lockfileVersion: "9.0",
        importers: { ".": {} },
        packages: { [name + "@1"]: {} },
        snapshots: { [name + "@1"]: {} },
      };
      NodeAssert.throws(
        () => checkLock(lock, new Set(), new Set([name]), ["."]),
        /disallowed lockfile package/,
      );
    }
  },
);

NodeTest.test("a generic license or a stale copy cannot satisfy a font notice", () => {
  const font = "src/SymbolsNerdFontMono-Regular.woff2";
  const notice = fontNotice(font);
  NodeAssert.equal(notice, "src/SymbolsNerdFontMono-OFL.txt");
  NodeAssert.throws(() => validateFont(notice, "MIT License"), /incomplete font notice/);
  const ofl = JSON.parse(
    NodeFS.readFileSync(
      new URL("../third-party-licenses/spdx/v3.28.0/OFL-1.1.json", import.meta.url),
    ),
  ).licenseText;
  validateFont("src/Example-OFL.txt", ofl);
  NodeAssert.throws(
    () => validateFont("src/Example-OFL.txt", ofl.replace("redistributed", "")),
    /incomplete font notice/,
  );
  NodeAssert.throws(() => validateFont(notice, ofl), /missing symbol font/);
  const copy = (file) => (file.startsWith("out/") ? "notice\r\n" : "notice\n");
  validateNoticeCopies([font], "out", copy);
  NodeAssert.throws(
    () =>
      validateNoticeCopies([font], "out", (file) =>
        file === "out/SymbolsNerdFontMono-OFL.txt" ? "obsolete" : copy(file),
      ),
    /stale or empty/,
  );
});

NodeTest.test(
  "compressed faces require matching bytes and individual notices, even with an aggregate",
  (t) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "face-notices-"));
    t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const original = NodePath.join(dir, "original.bin");
    const asset = NodePath.join(dir, "Example-Bold.ttf-test.zst");
    NodeFS.writeFileSync(original, "fixture");
    NodeFS.copyFileSync(original, asset);

    const ofl = JSON.parse(
      NodeFS.readFileSync(
        new URL("../third-party-licenses/spdx/v3.28.0/OFL-1.1.json", import.meta.url),
      ),
    ).licenseText;
    const notice = "Copyright Example\n" + ofl;
    const catalog = new Map([
      ["Example-Bold", { extension: "ttf", asset: original, notices: [notice], text: notice }],
    ]);
    const sidecar = dir + "/Example-Bold-OFL.txt";
    const renderer = {
      name: "@pierre/words",
      license: metadata[1].allowedWeakCopyleft.find((p) => p.package === "@pierre/words").license,
    };
    const load = (file) =>
      file.endsWith(".json")
        ? JSON.stringify({ entries: [renderer] })
        : file === "THIRD_PARTY_LICENSES.txt"
          ? notice
          : NodeFS.readFileSync(file, "utf8");
    const validate = (required = [sidecar]) =>
      validateOfficeNotices([dir], required, catalog, load);
    NodeAssert.throws(() => validate(), /ENOENT/);
    NodeFS.writeFileSync(sidecar, notice.replace("Example", "Another"));
    NodeAssert.throws(() => validate(), /stale or empty Office notice/);
    NodeFS.writeFileSync(sidecar, notice);
    validate();
    NodeAssert.throws(() => validate([]), /missing notice requirement/);
    const originalLicense = renderer.license;
    renderer.license = "Apache-2.0";
    NodeAssert.throws(() => validate(), /missing renderer data licenses/);
    renderer.license = originalLicense;
    NodeFS.writeFileSync(asset, "substitute");
    NodeAssert.throws(() => validate(), /differs from installed package/);
    NodeFS.unlinkSync(asset);
    NodeAssert.throws(() => validate(), /Missing Office font/);
    NodeFS.writeFileSync(NodePath.join(dir, "Unknown-Regular.otf-hash.zst"), "fixture");
    NodeAssert.throws(() => validate(), /Unexpected compressed asset/);
  },
);

NodeTest.test("the SDK must remain external and disclosed in all public notices", () => {
  const entry = metadata[1].allowedSourceOnlyExternalDeps[0];
  const read = (file) => NodeFS.readFileSync(new URL("../" + file, import.meta.url), "utf8");
  validateSdkSources(entry, [], read);
  for (const file of [...entry.externalizedIn, "NOTICE", "README.md", "THIRD_PARTY_LICENSES.txt"]) {
    NodeAssert.throws(
      () =>
        validateSdkSources(entry, [], (path) =>
          path === file
            ? read(path).replaceAll(entry.package, "unused").replaceAll("neverBundle:", "ignored:")
            : read(path),
        ),
      /must keep|missing local build/,
    );
  }
  NodeAssert.throws(
    () => validateSdkSources(entry, ["patches/@anthropic-ai__claude-agent-sdk.patch"], read),
    /patched SDK/,
  );
});

NodeTest.test("the lock and workspace must remove every optional SDK binary", () => {
  const entry = metadata[1].allowedSourceOnlyExternalDeps[0];
  const sdk = entry.package;
  const optionalDependencies = Object.fromEntries(
    entry.strippedOptionalDeps.map((name) => [name, "1"]),
  );
  const overrides = Object.fromEntries(
    entry.strippedOptionalDeps.map((name) => [sdk + ">" + name, "-"]),
  );
  const installed = {
    name: sdk,
    version: "1",
    license: "SEE LICENSE IN README.md",
    optionalDependencies,
  };
  const lock = { packages: { [sdk + "@1"]: {} }, snapshots: {}, overrides };
  const check = () => validateSdkLock(entry, { overrides }, lock, installed);
  check();
  lock.patchedDependencies = { [sdk + "@1"]: {} };
  NodeAssert.throws(check, /patched SDK/);
  delete lock.patchedDependencies;
  const [name] = entry.strippedOptionalDeps;
  lock.snapshots[name + "@1"] = {};
  NodeAssert.throws(check, /platform binary resolved/);
  delete lock.snapshots[name + "@1"];
  delete overrides[sdk + ">" + name];
  NodeAssert.throws(check, /missing platform binary exclusion/);
});

NodeTest.test(
  "the emitted server must actually import the SDK and never inline SDK modules",
  () => {
    const sdk = metadata[1].allowedSourceOnlyExternalDeps[0].package;
    const map = (source) => ["runtime.mjs.map", JSON.stringify({ sources: [source] })];
    const chunk = ["runtime.mjs", 'import {query} from "' + sdk + '";'];
    validateServerChunks([chunk, map("../src/runtime.ts")]);
    NodeAssert.throws(
      () => validateServerChunks([chunk, map("../node_modules/" + sdk + "/sdk.mjs")]),
      /bundled SDK/,
    );
    NodeAssert.throws(
      () =>
        validateServerChunks([["runtime.mjs", JSON.stringify({ sdk })], map("../src/runtime.ts")]),
      /external SDK import/,
    );
  },
);

NodeTest.test("the local app must retain the SDK code and license verbatim", (t) => {
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sdk-check-"));
  t.after(() => NodeFS.rmSync(tmp, { recursive: true, force: true }));
  const [source, packaged] = ["source", "packaged"].map((name) => NodePath.join(tmp, name));
  for (const path of [source, packaged]) {
    NodeFS.mkdirSync(path);
    NodeFS.writeFileSync(NodePath.join(path, "package.json"), JSON.stringify({ main: "sdk.mjs" }));
    NodeFS.writeFileSync(NodePath.join(path, "sdk.mjs"), "export {};");
    NodeFS.writeFileSync(NodePath.join(path, "LICENSE.md"), "sample");
  }
  validatePackagedSdk(source, packaged);
  NodeFS.writeFileSync(NodePath.join(packaged, "sdk.mjs"), "export const test = true;");
  NodeAssert.throws(() => validatePackagedSdk(source, packaged), /modified SDK file/);
  NodeFS.writeFileSync(NodePath.join(packaged, "sdk.mjs"), "export {};");
  NodeFS.writeFileSync(NodePath.join(packaged, "LICENSE.md"), "");
  NodeAssert.throws(() => validatePackagedSdk(source, packaged), /modified SDK file/);
});

NodeTest.test(
  "legacy license arrays, undeclared weak licenses and missing metadata fail closed",
  (t) => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "license-check-"));
    t.after(() => NodeFS.rmSync(tmp, { recursive: true, force: true }));
    const dep = NodePath.join(tmp, "node_modules", "widget");
    NodeFS.mkdirSync(dep, { recursive: true });
    const audit = (metadata, strip = {}) => {
      NodeFS.writeFileSync(
        NodePath.join(dep, "package.json"),
        JSON.stringify({ name: "widget", version: "1", ...metadata }),
      );
      return auditInstalledPackageLicenses(tmp, strip).violations.length;
    };
    NodeAssert.equal(audit({ licenses: ["MIT", "GPL-3.0-only"] }), 1);
    NodeAssert.equal(audit({}), 1);
    NodeAssert.equal(audit({ license: "MPL-2.0" }), 1);
    NodeAssert.equal(audit({ license: "MPL-2.0 OR Apache-2.0" }), 0);
    NodeAssert.equal(
      audit({ license: "MPL-2.0" }, { allowedWeakCopyleft: [{ package: "widget" }] }),
      0,
    );
  },
);

NodeTest.test(
  "the consolidated license file must identify every installed package and version",
  () => {
    const check = checkPackageNotices("@scope/pkg@1.2.3 [MIT]\nBundles: server\n");
    const file = "app/node_modules/host/node_modules/@scope/pkg/package.json";
    check(file, JSON.stringify({ name: "@scope/pkg", version: "1.2.3" }));
    NodeAssert.throws(
      () => check(file, JSON.stringify({ name: "@scope/pkg", version: "1.2.4" })),
      /missing package notice/,
    );
    NodeAssert.throws(
      () => check("app/node_modules/native/package.json", "{}"),
      /missing package notice/,
    );
    check("app/node_modules/host/examples/package.json", "{}");
  },
);

NodeTest.test(
  "the native license inventory follows the copied libraries without disclosing paths",
  (t) => {
    const standalone = nativeNotices(new Map(), "v26.15.0");
    validateNativeNotices(standalone, ["node"]);
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "notice-"));
    t.after(() => NodeFS.rmSync(temp, { recursive: true, force: true }));
    const root = NodePath.join(temp, "Cellar", "demo", "1.2.3_1");
    NodeFS.mkdirSync(NodePath.join(root, "lib"), { recursive: true });
    const libraries = new Map(
      ["liba.dylib", "libb.dylib"].map((file) => [file, NodePath.join(root, "lib", file)]),
    );
    NodeAssert.throws(() => nativeNotices(libraries, "v26.15.0"), /Missing library license/);
    NodeFS.writeFileSync(NodePath.join(root, "LICENSE"), "Example license");
    const notices = nativeNotices(libraries, "v26.15.0");
    NodeAssert.match(notices, /demo@1\.2\.3_1/);
    NodeAssert.equal(notices.includes(temp), false);
    NodeAssert.equal(notices.match(/Example license/g).length, 1);
    validateNativeNotices(notices, ["libb.dylib", "liba.dylib"]);
    NodeAssert.throws(() => validateNativeNotices(notices, ["liba.dylib"]), /inventory differs/);
    NodeAssert.throws(() => validateNativeNotices(standalone, ["liba.dylib"]), /inventory differs/);
  },
);

NodeTest.test("a clean checkout verifies dependency inputs and rejects partial builds", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "audit-source-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const root = NodePath.resolve(import.meta.dirname, "..");
  NodeChildProcess.execFileSync("git", ["clone", "-q", "--local", "--no-tags", root, dir]);
  const run = (...args) =>
    NodeChildProcess.spawnSync(process.execPath, ["scripts/audit-privacy.ts", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
  const clean = run("--allow-missing-dist");
  NodeAssert.equal(clean.status, 0, clean.stderr);
  NodeAssert.match(clean.stdout, /Verified pinned dependency inputs/);
  const refuses = (pattern, ...args) => {
    const result = run(...args);
    NodeAssert.notEqual(result.status, 0);
    NodeAssert.match(result.stderr, pattern);
  };
  refuses(/Missing installation/);
  for (const partial of ["apps/server/node_modules", "apps/web/dist"]) {
    const path = NodePath.join(dir, partial);
    NodeFS.mkdirSync(path);
    refuses(/Partial installation or build/, "--allow-missing-dist");
    NodeFS.rmdirSync(path);
  }
  NodeFS.appendFileSync(NodePath.join(dir, "pnpm-lock.yaml"), "\n# changed\n");
  refuses(/Dependency inputs changed/, "--allow-missing-dist");
});
