import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ProviderAuthState, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { claudeSignInUrl, extractClaudeSignInUrl, makeClaudeAuth } from "./ClaudeAuth.ts";
import { withClaudeConfigDirectory } from "./Drivers/ClaudeConfigDirectory.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const owner = "session-1";
const PRINTED_URL = "https://claude.ai/oauth/authorize?abc123";
const OPENED_URL =
  "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A40123%2Fcallback&state=s";

// Mirrors `claude auth` 2.1.337 over pipes: a link, a prompt, then the code on stdin.
// In "browser" mode it opens $BROWSER and waits for the localhost callback, a FIFO here.
const fakeClaude = (dir: string) => `#!/bin/sh
dir='${dir}'
case "$1 $2" in
"auth login")
  echo "$3" > "$dir/method"
  echo $$ > "$dir/pid"
  echo "Opening browser to sign in…"
  if [ -n "$BROWSER" ] && [ "$BROWSER" != true ]; then "$BROWSER" '${OPENED_URL}'; fi
  echo "If the browser didn't open, visit:"
  echo '${PRINTED_URL}'
  printf 'Paste code here if prompted > '
  if [ -e "$dir/callback" ]; then
    read -r done < "$dir/callback"
  else
    IFS= read -r code || { echo "Input ended before a code was pasted."; exit 1; }
    printf '%s' "$code" > "$dir/received"
    [ "$code" = good-code ] || exit 1
  fi
  touch "$dir/signed-in"
  echo "Login successful."
  ;;
"auth status")
  if [ -e "$dir/signed-in" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
  echo '{"loggedIn":false,"authMethod":"none"}'; exit 1
  ;;
"auth logout") rm -f "$dir/signed-in" ;;
esac
`;

const makeHarness = Effect.fn("ClaudeAuth.test.makeHarness")(function* (
  options: {
    readonly statusSaysSignedOut?: boolean;
    readonly scriptTransform?: (script: string) => string;
    readonly suppressWatchEvents?: boolean;
    readonly openedUrlFallbackDelay?: Duration.Input;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-auth-" });
  const binaryPath = `${dir}/claude`;
  const baseScript = fakeClaude(dir);
  const statusScript = options.statusSaysSignedOut
    ? baseScript.replace('touch "$dir/signed-in"', ":")
    : baseScript;
  const script = options.scriptTransform ? options.scriptTransform(statusScript) : statusScript;
  yield* fs.writeFileString(binaryPath, script, { mode: 0o755 });
  const host = {
    N8GNULL_HOME: dir,
  };
  const base = { PATH: "/usr/bin:/bin", HOME: dir };
  let changes = 0;
  const watchedFs: FileSystem.FileSystem = options.suppressWatchEvents
    ? {
        ...fs,
        watch: (_path, watchOptions) =>
          Stream.unwrap(
            Effect.sync(() => {
              watchOptions?.onReady?.();
              return Stream.never;
            }),
          ),
      }
    : fs;
  const controller = yield* makeClaudeAuth({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    credentialKey: `claude:home:${dir}`,
    binaryPath,
    environment: yield* withClaudeConfigDirectory({ homePath: "" }, base).pipe(
      Effect.provideService(HostProcess.Environment, host),
    ),
    onChanged: Effect.sync(() => {
      changes++;
    }),
    ...(options.openedUrlFallbackDelay !== undefined
      ? { openedUrlFallbackDelay: options.openedUrlFallbackDelay }
      : {}),
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, watchedFs),
    Effect.provideService(HostProcess.HomeDirectory, dir),
    Effect.provideService(HostProcess.Environment, host),
  );
  const waitFor = (predicate: (state: ProviderAuthState) => boolean) =>
    controller
      .subscribe(owner)
      .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
  const finished = waitFor(
    (state) =>
      state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled",
  );
  const waiting = waitFor((state) => state.phase === "waiting");
  return { fs, dir, controller, waiting, finished, changes: () => changes };
});

// The fixtures are /bin/sh scripts.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude Code sign-in", () => {
  it.live("passes the pasted code to the CLI and checks auth status", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, finished, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "console", undefined, "client");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, {
        type: "browser",
        url: PRINTED_URL,
        acceptsCallback: true,
      });
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: " good-code " });
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual(yield* fs.readFileString(`${dir}/received`), "good-code");
      assert.strictEqual((yield* fs.readFileString(`${dir}/method`)).trim(), "--console");
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("runs isolated login and status commands with CLAUDE_CONFIG_DIR set", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
      assert.strictEqual((yield* finished).phase, "succeeded");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("finishes through the localhost callback when the browser runs on this machine", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, dir, controller, waiting, finished } = yield* makeHarness();
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${dir}/callback`]));
      yield* controller.start(owner, Effect.void, undefined, undefined, "server");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, { url: OPENED_URL, acceptsCallback: false });
      // The browser follows the link and claude.ai redirects to the CLI's own listener.
      yield* fs.writeFileString(`${dir}/callback`, "done\n");
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual((yield* fs.readFileString(`${dir}/method`)).trim(), "--claudeai");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails without echoing a rejected code", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      const malformed = yield* Effect.flip(
        controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "secret code-123" }),
      );
      assert.notInclude(malformed.detail, "secret");
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "secret-code-123" });
      const done = yield* finished;
      assert.strictEqual(done.phase, "failed");
      assert.notInclude(JSON.stringify(done), "secret-code-123");
      // The CLI ran to the end, so the provider re-probes even though sign-in failed.
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails when the CLI exits 0 but auth status is signed out", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished } = yield* makeHarness({ statusSaysSignedOut: true });
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
      const done = yield* finished;
      assert.strictEqual(done.phase, "failed");
      assert.include(done.message, "did not report a signed-in account");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancel stops the CLI", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      const pid = Number((yield* fs.readFileString(`${dir}/pid`)).trim());
      assert.strictEqual((yield* controller.cancel(owner, prompt.flowId!)).phase, "cancelled");
      assert.throws(() => process.kill(pid, 0));
      // The stopped CLI may have saved an account, so the provider re-probes.
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("logout runs the CLI's own logout", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, changes } = yield* makeHarness();
      yield* fs.writeFileString(`${dir}/signed-in`, "");
      const state = yield* controller.logout(Effect.void);
      assert.strictEqual(state.message, "Signed out of Claude Code.");
      assert.isFalse(yield* fs.exists(`${dir}/signed-in`));
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it("accepts only Anthropic sign-in links", () => {
    assert.strictEqual(claudeSignInUrl(PRINTED_URL), PRINTED_URL);
    assert.strictEqual(claudeSignInUrl(OPENED_URL), OPENED_URL);
    for (const url of [
      "http://claude.ai/oauth/authorize",
      "https://claude.ai.evil.test/oauth",
      "https://user:pass@claude.ai/oauth",
      "javascript:alert(1)",
    ]) {
      assert.isUndefined(claudeSignInUrl(url));
    }
  });

  it("extracts Anthropic sign-in links wrapped in ANSI SGR and OSC-8 hyperlinks", () => {
    assert.strictEqual(
      extractClaudeSignInUrl(`\u001b[36m\u001b[4m${PRINTED_URL}\u001b[0m`),
      PRINTED_URL,
    );
    assert.strictEqual(
      extractClaudeSignInUrl(`\u001b]8;;${PRINTED_URL}\u0007${PRINTED_URL}\u001b]8;;\u0007`),
      PRINTED_URL,
    );
    assert.strictEqual(
      extractClaudeSignInUrl(
        `\u001b]8;id=auth;${OPENED_URL}\u001b\\Open Claude sign-in\u001b]8;;\u001b\\`,
      ),
      OPENED_URL,
    );
    assert.strictEqual(
      extractClaudeSignInUrl(`Visit: \u001b[1m${PRINTED_URL}\u001b[0m`),
      PRINTED_URL,
    );
    assert.isUndefined(
      extractClaudeSignInUrl(
        `\u001b]8;;https://claude.ai.evil.test/oauth\u0007Sign in\u001b]8;;\u0007`,
      ),
    );
  });

  it.live("falls back to an ANSI/OSC-8 printed link when $BROWSER never fires in server mode", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished } = yield* makeHarness({
        openedUrlFallbackDelay: "100 millis",
        scriptTransform: (script) =>
          script
            .replace(
              `if [ -n "$BROWSER" ] && [ "$BROWSER" != true ]; then "$BROWSER" '${OPENED_URL}'; fi`,
              ":",
            )
            .replace(
              `echo '${PRINTED_URL}'`,
              `printf '\\033]8;;${PRINTED_URL}\\007\\033[36m${PRINTED_URL}\\033[0m\\033]8;;\\007\\n'`,
            ),
      });
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "server");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, {
        type: "browser",
        url: PRINTED_URL,
        acceptsCallback: true,
      });
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
      assert.strictEqual((yield* finished).phase, "succeeded");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("captures the browser helper link via polling even if fs.watch drops events", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, dir, controller, waiting, finished } = yield* makeHarness({
        suppressWatchEvents: true,
        openedUrlFallbackDelay: "2 seconds",
      });
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${dir}/callback`]));
      yield* controller.start(owner, Effect.void, undefined, undefined, "server");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, { url: OPENED_URL, acceptsCallback: false });
      yield* fs.writeFileString(`${dir}/callback`, "done\n");
      assert.strictEqual((yield* finished).phase, "succeeded");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "sets BROWSER=true in remote client callback mode instead of capturing a browser helper",
    () =>
      Effect.gen(function* () {
        const { fs, dir, controller, waiting, finished } = yield* makeHarness({
          scriptTransform: (script) =>
            script.replace(
              'echo "$3" > "$dir/method"',
              'echo "$3" > "$dir/method"\n  printf \'%s\' "$BROWSER" > "$dir/browser-env"',
            ),
        });
        yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
        const prompt = yield* waiting;
        assert.deepInclude(prompt.interaction, { url: PRINTED_URL, acceptsCallback: true });
        yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
        assert.strictEqual((yield* finished).phase, "succeeded");
        assert.strictEqual(yield* fs.readFileString(`${dir}/browser-env`), "true");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "provisions an isolated macOS keychain so Claude CLI security -i add/find/delete succeeds without touching host Keychain",
    () =>
      Effect.gen(function* () {
        const service = "Claude Code-credentials-cafef00d";
        const payloadHex = Buffer.from('{"claudeAiOauth":{"accessToken":"isolated-ok"}}', "utf8").toString("hex");
        const { fs, dir, controller, waiting, finished } = yield* makeHarness({
          scriptTransform: (script) =>
            script
              .replace(
                'touch "$dir/signed-in"',
                [
                  `printf 'add-generic-password -U -a "testuser" -s "${service}" -X "${payloadHex}"\\n' | /usr/bin/security -i || exit 41`,
                  `/usr/bin/security find-generic-password -a "testuser" -s "${service}" -w > "$dir/kc-read" || exit 42`,
                  'touch "$dir/signed-in"',
                ].join("\n  "),
              )
              .replace(
                'rm -f "$dir/signed-in"',
                `/usr/bin/security delete-generic-password -a "testuser" -s "${service}" >/dev/null || exit 43; rm -f "$dir/signed-in"`,
              ),
        });
        yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
        const prompt = yield* waiting;
        yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
        assert.strictEqual((yield* finished).phase, "succeeded");
        assert.strictEqual(
          (yield* fs.readFileString(`${dir}/kc-read`)).trim(),
          '{"claudeAiOauth":{"accessToken":"isolated-ok"}}',
        );
        assert.isTrue(yield* fs.exists(`${dir}/Library/Keychains/isolated.keychain-db`));
        assert.isTrue(yield* fs.exists(`${dir}/Library/Preferences/com.apple.security.plist`));
        yield* controller.logout(Effect.void);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "fails closed on darwin without spawning claude when isolated HOME keychain path is symlink-poisoned",
    () =>
      Effect.gen(function* () {
        const { fs, dir, controller, finished } = yield* makeHarness({
          scriptTransform: (script) =>
            script.replace("#!/bin/sh\n", '#!/bin/sh\ntouch "$dir/should-not-spawn"\n'),
        });
        yield* fs.makeDirectory(`${dir}/Library`, { recursive: true });
        yield* fs.symlink("/tmp", `${dir}/Library/Preferences`);
        yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
        const result = yield* finished;
        assert.strictEqual(result.phase, "failed");
        assert.include(result.message ?? "", "isolated macOS keychain");
        assert.isFalse(yield* fs.exists(`${dir}/should-not-spawn`));
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
