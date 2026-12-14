import {
  type ProviderAuthMethod,
  type ProviderInstanceId,
  ProviderSetupError,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { ensureIsolatedMacOsKeychainSync } from "@t3tools/provider-core/server/instanceEnvironment";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * Sign-in runs the unmodified `claude auth login` and only passes the one-time code from claude.ai
 * to its stdin. n8gnull never reads, stores, or sends Claude's credentials: success is the CLI's
 * exit code plus `claude auth status`.
 */
const isProviderSetupError = Schema.is(ProviderSetupError);

const CLAUDE_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "claudeai",
    name: "Claude subscription",
    description: "Use a Claude Pro, Max, Team, or Enterprise plan.",
    type: "agent",
  },
  {
    id: "console",
    name: "Anthropic Console",
    description: "Use API usage billing from an Anthropic Console account.",
    type: "agent",
  },
  {
    id: "sso",
    name: "Single sign-on",
    description: "Use your organization's SSO.",
    type: "agent",
  },
];

const STATUS_TIMEOUT = "30 seconds";
const CAPTURED_URL_POLL_INTERVAL = "250 millis";
const DEFAULT_OPENED_URL_FALLBACK_DELAY = "3 seconds";
const MAX_URL_LENGTH = 16_384;
const MAX_CODE_LENGTH = 4_096;
const SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u;
const OSC8_HYPERLINK_PATTERN =
  /\u001b\]8;[^;\u0007\u001b]*;([^\u0007\u001b]+)(?:\u0007|\u001b\\)/gu;
const TERMINAL_ESCAPE_PATTERN =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/gu;
const INLINE_HTTPS_URL_PATTERN = /https:\/\/[^\s<>'"`]+/gu;

const AuthStatus = Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean }));
const decodeAuthStatus = Schema.decodeUnknownOption(AuthStatus);

/** A sign-in page link the CLI printed or opened; anything else is ignored. */
export function claudeSignInUrl(value: string): string | undefined {
  const text = value.trim();
  if (text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const url = URL.parse(text);
  return url?.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    SIGN_IN_HOSTS.test(url.hostname)
    ? text
    : undefined;
}

/** Extracts an Anthropic sign-in URL from a stdout line, stripping ANSI and OSC-8 escape sequences. */
export function extractClaudeSignInUrl(line: string): string | undefined {
  for (const match of line.matchAll(OSC8_HYPERLINK_PATTERN)) {
    const candidate = claudeSignInUrl(match[1] ?? "");
    if (candidate !== undefined) return candidate;
  }
  const stripped = line.replace(TERMINAL_ESCAPE_PATTERN, "").trim();
  if (stripped.length === 0) return undefined;
  const direct = claudeSignInUrl(stripped);
  if (direct !== undefined) return direct;
  for (const match of stripped.matchAll(INLINE_HTTPS_URL_PATTERN)) {
    const candidate = claudeSignInUrl(match[0]);
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export const makeClaudeAuth = Effect.fn("ClaudeAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** Instances that share one Claude config directory share one sign-in. */
  readonly credentialKey: string;
  readonly binaryPath: string;
  /** The instance's Claude environment, including CLAUDE_CONFIG_DIR when it has its own home. */
  readonly environment: NodeJS.ProcessEnv;
  /** Re-probes the provider after its sign-in changed. */
  readonly onChanged: Effect.Effect<void>;
  /** Wait budget after a printed sign-in link before falling back when $BROWSER never fires. */
  readonly openedUrlFallbackDelay?: Duration.Input | undefined;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const spawnClaude = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
    cwd: string,
  ) {
    const isolatedHome = env.HOME?.trim();
    if (
      platform === "darwin" &&
      isolatedHome &&
      isolatedHome !== HostProcess.HomeDirectory.defaultValue()
    ) {
      if (
        !ensureIsolatedMacOsKeychainSync(isolatedHome, {
          platform,
          forceUnlock: true,
          createHomeDir: true,
        })
      ) {
        return yield* failure(
          "auth",
          "Failed to initialize and unlock the isolated macOS keychain for Claude Code.",
        );
      }
    }
    const command = yield* resolveSpawnCommand(options.binaryPath, args, { env });
    return yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        env,
        extendEnv: false,
        shell: command.shell,
        cwd,
        // Closing the scope (cancel, timeout, shutdown) stops the CLI's whole process group.
        forceKillAfter: "3 seconds",
      }),
    );
  });

  /** Runs a short `claude auth` command to the end and returns its exit code and stdout. */
  const runAuthCommand = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    return yield* Effect.gen(function* () {
      const child = yield* spawnClaude(args, options.environment, home);
      const [stdout, , exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
          Stream.runDrain(child.stderr),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout: stdout.text };
    }).pipe(Effect.scoped, Effect.timeoutOption(STATUS_TIMEOUT), Effect.map(Option.getOrUndefined));
  });

  const isSignedIn = runAuthCommand(["auth", "status", "--json"]).pipe(
    Effect.map(
      (result) =>
        result !== undefined &&
        result.exitCode === 0 &&
        Option.exists(decodeAuthStatus(result.stdout), (status) => status.loggedIn),
    ),
    Effect.orElseSucceed(() => false),
  );

  const authenticate = Effect.fn("ClaudeAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    // "server": the client's browser runs on this machine, so the CLI's localhost callback works.
    // Anything else gets claude.ai's code page, and the client pastes the code back.
    const sameMachine = context.callbackMode === "server";
    // A helper stands in for the browser on same-machine POSIX flows so no browser opens on the
    // server behind the user's back. Remote/Windows flows set BROWSER=true so the CLI prints its
    // code-paste link cleanly without assuming a local browser opened.
    const capturesBrowser = sameMachine && platform !== "win32";
    const isolatedConfigDir = options.environment.CLAUDE_CONFIG_DIR?.trim();
    if (isolatedConfigDir) {
      yield* fileSystem.makeDirectory(isolatedConfigDir, { recursive: true }).pipe(Effect.ignore);
    }
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-claude-login-" })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not prepare Claude Code sign-in.", cause),
        ),
      );
    const capturedPath = path.join(directory, "url");
    const env: NodeJS.ProcessEnv = { ...options.environment };
    const openedUrl = yield* Deferred.make<string>();
    const readCaptured = fileSystem.readFileString(capturedPath).pipe(
      Effect.map((text) => claudeSignInUrl(text)),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((url) =>
        url === undefined ? Effect.void : Deferred.succeed(openedUrl, url).pipe(Effect.asVoid),
      ),
    );
    // Cleared when the folder watch fails, so the flow uses the link the CLI prints.
    let capturing = capturesBrowser;
    if (capturesBrowser) {
      const helper = path.join(directory, "browser");
      const partial = path.join(directory, "url.partial");
      yield* fileSystem
        .writeFileString(
          helper,
          `#!/bin/sh\nprintf '%s\\n' "$1" > ${quoteShellArgument(partial)} && mv ${quoteShellArgument(partial)} ${quoteShellArgument(capturedPath)}\n`,
          { mode: 0o700 },
        )
        .pipe(
          Effect.mapError((cause) =>
            failure("start", "Could not prepare Claude Code sign-in.", cause),
          ),
        );
      env.BROWSER = helper;
      const watching = yield* Deferred.make<void>();
      const markWatching = () => Deferred.doneUnsafe(watching, Exit.void);
      yield* fileSystem.watch(directory, { onReady: markWatching }).pipe(
        Stream.runForEach(() => readCaptured),
        Effect.catch(() =>
          Effect.sync(() => {
            capturing = false;
          }),
        ),
        Effect.ensuring(Effect.sync(markWatching)),
        Effect.forkScoped,
      );
      yield* Deferred.await(watching);
      // Lightweight fallback poll in case the OS watcher misses the atomic rename into capturedPath.
      yield* readCaptured.pipe(
        Effect.repeat({
          schedule: Schedule.spaced(CAPTURED_URL_POLL_INTERVAL),
          until: () => Deferred.isDone(openedUrl),
        }),
        Effect.ignore,
        Effect.forkScoped,
      );
    } else {
      // The CLI reads BROWSER=true as "no browser" and only prints its link.
      env.BROWSER = "true";
    }

    // Set once the CLI runs: it can save an account even when the flow is cancelled.
    let changePending = false;
    const reportChange = Effect.suspend(() => {
      if (!changePending) return Effect.void;
      changePending = false;
      return options.onChanged;
    });
    // Added before the spawn, so closing the scope stops the CLI first.
    yield* Effect.addFinalizer(() => reportChange);
    const child = yield* spawnClaude(["auth", "login", `--${methodId}`], env, directory).pipe(
      Effect.mapError((cause) =>
        isProviderSetupError(cause)
          ? cause
          : failure("start", "Could not start Claude Code sign-in.", cause),
      ),
    );
    changePending = true;
    const exited = yield* child.exitCode.pipe(
      Effect.map(Number),
      Effect.mapError((cause) =>
        failure("start", "Claude Code sign-in stopped unexpectedly.", cause),
      ),
      Effect.forkScoped,
    );
    const stdin = yield* Queue.unbounded<string>();
    yield* Stream.fromQueue(stdin).pipe(
      Stream.encodeText,
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    const printedUrl = yield* Deferred.make<string>();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const url = extractClaudeSignInUrl(line);
        return url === undefined
          ? Effect.void
          : Deferred.succeed(printedUrl, url).pipe(Effect.asVoid);
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);

    const stoppedEarly = Fiber.join(exited).pipe(
      Effect.andThen(
        Effect.fail(failure("start", "Claude Code stopped before it showed a sign-in link.")),
      ),
    );
    const openedUrlFallbackDelay =
      options.openedUrlFallbackDelay ?? DEFAULT_OPENED_URL_FALLBACK_DELAY;
    const waitForUrl =
      sameMachine && capturing
        ? Effect.raceFirst(
            Deferred.await(openedUrl).pipe(Effect.map((url) => ({ url, acceptsCallback: false }))),
            Deferred.await(printedUrl).pipe(
              Effect.flatMap((url) =>
                Deferred.await(openedUrl).pipe(
                  Effect.timeoutOption(openedUrlFallbackDelay),
                  Effect.flatMap((opened) =>
                    Option.isSome(opened)
                      ? Effect.succeed({ url: opened.value, acceptsCallback: false })
                      : readCaptured.pipe(
                          Effect.andThen(Deferred.poll(openedUrl)),
                          Effect.flatMap(
                            Option.match({
                              onNone: () => Effect.succeed({ url, acceptsCallback: true }),
                              onSome: (captured) =>
                                captured.pipe(
                                  Effect.map((capturedUrl) => ({
                                    url: capturedUrl,
                                    acceptsCallback: false,
                                  })),
                                ),
                            }),
                          ),
                        ),
                  ),
                ),
              ),
            ),
          )
        : Deferred.await(printedUrl).pipe(Effect.map((url) => ({ url, acceptsCallback: true })));
    const { url, acceptsCallback } = yield* Effect.raceFirst(waitForUrl, stoppedEarly);
    let submitted = false;
    yield* context.setInteraction(
      {
        type: "browser",
        id: context.flowId,
        url,
        requiresConsent: false,
        // The localhost link needs no code. claude.ai's code page shows one to paste back.
        acceptsCallback,
      },
      undefined,
      acceptsCallback
        ? // Untraced, and never logged: the argument is the one-time code.
          Effect.fnUntraced(function* (pasted: string) {
            const code = pasted.trim();
            if (submitted) {
              return yield* failure(
                "complete",
                "A code was already sent. Start sign-in again to retry.",
              );
            }
            if (code.length === 0 || code.length > MAX_CODE_LENGTH || /\s/u.test(code)) {
              return yield* failure(
                "complete",
                "Paste the code that claude.ai shows, then try again.",
              );
            }
            submitted = true;
            yield* Queue.offer(stdin, `${code}\n`);
            yield* context.verifying;
          })
        : undefined,
    );

    const exitCode = yield* Fiber.join(exited);
    yield* context.verifying;
    // The CLI may have changed the sign-in even when a check below fails.
    yield* reportChange;
    if (exitCode !== 0) {
      return yield* failure("start", "Claude Code could not finish sign-in. Start sign-in again.");
    }
    if (!(yield* isSignedIn)) {
      return yield* failure(
        "start",
        "Claude Code did not report a signed-in account. Start sign-in again.",
      );
    }
  });

  const logout = Effect.gen(function* () {
    const result = yield* runAuthCommand(["auth", "logout"]).pipe(
      Effect.mapError((cause) => failure("logout", "Could not sign out of Claude Code.", cause)),
    );
    yield* options.onChanged;
    if (result?.exitCode !== 0) {
      return yield* failure("logout", "Could not sign out of Claude Code.");
    }
    return "Signed out of Claude Code.";
  });

  const controller: ProviderAuthController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods: Effect.succeed(CLAUDE_AUTH_METHODS),
    defaultMethodId: "claudeai",
    authenticate,
    logout,
  });
  return controller;
});
