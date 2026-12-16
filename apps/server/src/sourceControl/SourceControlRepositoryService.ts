import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CHECKED_CWD_REFUSED, checkedCwdCommand } from "../process/checkedCwd.ts";

import {
  AuthFilesystemWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  GitCommandError,
  SourceControlProviderError,
  SourceControlRepositoryError,
  type GitCommandFailureReason,
  type SourceControlCloneRepositoryInput,
  type SourceControlCloneRepositoryResult,
  type SourceControlCloneProtocol,
  SourceControlProviderKind,
  type SourceControlPublishRepositoryInput,
  type SourceControlPublishRepositoryResult,
  type SourceControlRepositoryCloneUrls,
  type SourceControlRepositoryInfo,
  type SourceControlRepositoryLookupInput,
} from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import {
  CurrentCloneOwner,
  cleanupPendingNow,
  cleanupPendingAtPath,
  ownsCleanup,
  reopenCloneDestination,
  reserveCloneDestination,
  tryReserveCleanup,
} from "../project/PendingCloneCleanup.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  gitLfsDownloadProgressLine,
  isGitFilterProgressLine,
  parseGitCloneProgressLine,
  type GitCloneProgressLine,
} from "../project/gitCloneProgress.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { cloneUrlForProtocol, cloneUrlProtocol } from "@t3tools/shared/cloneUrl";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  namedDirectoryMatches,
  namedDirectoryRevision,
  openPinnedDirectory,
} from "../workspace/verifiedFiles.ts";

type CloneGrant = "full" | ReadonlyArray<string>;

// The RPC payload never supplies these roots. Background clones inherit the
// initiating grant, and retries must qualify under the retrying session.
export const CloneFilesystemAccess = Context.Reference<Effect.Effect<CloneGrant>>(
  "t3/sourceControl/CloneFilesystemAccess",
  { defaultValue: () => Effect.succeed([]) },
);

export const cloneFilesystemGrant = <E>(
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  projects: Effect.Effect<ReadonlyArray<{ readonly workspaceRoot: string }>, E>,
): Effect.Effect<CloneGrant> => {
  if (!scopes.includes(AuthFilesystemWriteScope)) return Effect.succeed([]);
  if (scopes.includes(AuthTerminalOperateScope)) return Effect.succeed("full");
  return projects.pipe(
    Effect.map((rows) => rows.map((row) => row.workspaceRoot)),
    Effect.orElseSucceed(() => []),
  );
};

const allowedCloneUrl = (remote: string) => {
  if (/[\\\r\n\0]/u.test(remote)) return false;
  if (/^(https|ssh):\/\//.test(remote)) {
    try {
      const url = new URL(remote);
      return !!url.hostname && !url.hostname.startsWith("-");
    } catch {
      return false;
    }
  }
  // Git's scp-style SSH syntax. Exclude helper::, drive letters and local paths.
  if (/^[a-zA-Z0-9]:/.test(remote)) return false;
  return /^(?:[a-zA-Z0-9_][\w.-]*@)?(?:[a-zA-Z0-9][a-zA-Z0-9.-]*|\[[a-fA-F0-9:]+\]):(?!:|\/\/).+$/u.test(
    remote,
  );
};

const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);
const isSourceControlProviderError = Schema.is(SourceControlProviderError);
const isGitCommandError = Schema.is(GitCommandError);

/** A missing or replaced path says nothing about files in the original checkout. */
export class CloneDestinationUnconfirmed extends SourceControlRepositoryError {
  readonly destinationUnconfirmed = true;
}

/** The remover failed, but the original directory was independently verified empty. */
class CloneCleanupEmpty extends SourceControlRepositoryError {
  readonly destinationEmpty = true;
}

export const cleanupVerifiedEmpty = (error: SourceControlRepositoryError) =>
  "destinationEmpty" in error && error.destinationEmpty === true;

export const cleanupFailureStatus = <Fallback extends "failed" | "refused">(
  error: SourceControlRepositoryError,
  fallback: Fallback,
) =>
  "destinationUnconfirmed" in error && error.destinationUnconfirmed === true ? "unknown" : fallback;

export class SourceControlRepositoryService extends Context.Service<
  SourceControlRepositoryService,
  {
    readonly lookupRepository: (
      input: SourceControlRepositoryLookupInput,
    ) => Effect.Effect<SourceControlRepositoryInfo, SourceControlRepositoryError>;
    /** The caller owns the directory pin through all retries and cleanup. */
    readonly prepareClone: (
      input: SourceControlCloneRepositoryInput,
      claimOwner?: Scope.Closeable,
    ) => Effect.Effect<SourceControlPreparedClone, SourceControlRepositoryError, Scope.Scope>;
    readonly cloneRepository: (
      input: SourceControlCloneRepositoryInput,
      options?: SourceControlCloneOptions,
    ) => Effect.Effect<SourceControlCloneRepositoryResult, SourceControlRepositoryError>;
    readonly verifyCloneDestination: (
      destinationPath: string,
      destinationIdentity: string,
    ) => Effect.Effect<void, SourceControlRepositoryError>;
    readonly discardClone: (
      destinationPath: string,
      destinationIdentity: string,
      signal?: AbortSignal,
      reservation?: () => void,
    ) => Effect.Effect<void, SourceControlRepositoryError>;
    readonly publishRepository: (
      input: SourceControlPublishRepositoryInput,
    ) => Effect.Effect<SourceControlPublishRepositoryResult, SourceControlRepositoryError>;
  }
>()("t3/sourceControl/SourceControlRepositoryService") {}

export interface SourceControlPreparedClone {
  readonly destinationIdentity: string;
  readonly destinationPath: string;
  readonly remoteUrl: string;
  readonly cloneUrl: string;
  readonly repository: SourceControlRepositoryInfo | null;
}

export interface SourceControlCloneOptions {
  readonly destinationIdentity?: string;
  /** Protect a completed checkout even when publishing its pathname later fails. */
  readonly onCheckoutComplete?: Effect.Effect<void>;
  /** The command never started and the original checkout is still empty. */
  readonly onCheckoutNotStarted?: Effect.Effect<void>;
  /** Preparation or the process outcome failed to establish a partial clone. */
  readonly onCheckoutUnconfirmed?: Effect.Effect<void>;
  readonly onProgress?: (line: GitCloneProgressLine) => Effect.Effect<void>;
  /** Overrides the default clone budget; `null` disables the deadline. */
  readonly timeoutMs?: number | null;
}

// Older/mobile synchronous RPCs need deadlines; tracked clones use progress and Cancel instead.
const CLONE_TIMEOUT_MS = 120_000;
const CLONE_ENV = {
  // Force piped progress immediately; refuse credential prompts that would hang without a tty.
  GIT_PROGRESS_DELAY: "0",
  // Git also applies this allowlist after rewriting remote URLs.
  GIT_ALLOW_PROTOCOL: "https:ssh",
  GIT_TERMINAL_PROMPT: "0",
  // English progress without overriding LC_CTYPE, which a global post-checkout hook inherits.
  LANGUAGE: "C",
} satisfies NodeJS.ProcessEnv;
const SSH_FALLBACK_ENV = {
  ...CLONE_ENV,
  // Refuse GUI askpass prompts during an automatic SSH fallback; ssh-agent still answers.
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv;
// Well inside the tracker's stall window, at about the pace git itself reports.
const LFS_DOWNLOAD_POLL_INTERVAL = Duration.seconds(2);

function mapRepositoryError(operation: string, provider: SourceControlProviderKind) {
  return Effect.mapError((cause: unknown) =>
    isSourceControlRepositoryError(cause)
      ? cause
      : new SourceControlRepositoryError({
          operation,
          provider,
          detail:
            (isSourceControlProviderError(cause)
              ? SourceControlProvider.userFacingSourceControlDetail(cause.cause)
              : undefined) ?? "The source control operation could not be completed.",
          cause,
        }),
  );
}

function toRepositoryInfo(
  provider: SourceControlProviderKind,
  urls: SourceControlRepositoryCloneUrls,
): SourceControlRepositoryInfo {
  return {
    provider,
    nameWithOwner: urls.nameWithOwner,
    url: urls.url,
    sshUrl: urls.sshUrl,
  };
}

// Redact credentials from client clone snapshots; git still receives the credentials.
function redactRemoteUrl(remoteUrl: string): string {
  try {
    const url = new URL(remoteUrl);
    // Clone URLs have no legitimate query; when one is present it is a token.
    if (url.username.length === 0 && url.password.length === 0 && url.search.length === 0) {
      return remoteUrl;
    }
    url.username = "";
    url.password = "";
    url.search = "";
    return url.toString();
  } catch {
    return remoteUrl;
  }
}

// Userinfo can contain @; remove through the last one before the host boundary.
const URL_WITH_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi;
// Git leaves quotes inside query tokens unescaped; consume through the closing quote.
const QUOTED_URL_QUERY = /(['"])([a-z][a-z0-9+.-]*:\/\/[^\s?]*)\?.*\1(?=[\s:]|$)/gi;
const URL_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s?]*)\?[^\s]*/gi;

function redactUrlCredentials(text: string): string {
  return text
    .replace(QUOTED_URL_QUERY, "$1$2$1")
    .replace(URL_QUERY, "$1")
    .replace(URL_WITH_USERINFO, "$1");
}

// The remote already exists after push failure; advise fixing access and pushing.
// Use fixed text and provider URLs because git stderr can expose credentials.
function publishPushFailureDetail(input: {
  readonly urls: SourceControlRepositoryCloneUrls;
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly reason: GitCommandFailureReason | undefined;
}): string {
  const created = `Created ${input.urls.nameWithOwner} and added it as remote "${input.remoteName}", but the push failed`;
  const switchToHttps = `git remote set-url ${input.remoteName} ${input.urls.url}`;
  const usesSsh = input.remoteUrl === input.urls.sshUrl;
  switch (input.reason) {
    case "authentication_failed":
      return usesSsh
        ? `${created} because SSH authentication was rejected. Add an SSH key to your account, or switch the remote to HTTPS with "${switchToHttps}", then push again.`
        : `${created} because Git could not authenticate. Check your Git credentials, then push again.`;
    case "host_key_unverified":
      return `${created} because the host's SSH key is not trusted yet. Verify it by connecting once with ssh, or switch the remote to HTTPS with "${switchToHttps}", then push again.`;
    default:
      return `${created}. Fix the problem, then push again.`;
  }
}

type CloneFallback =
  | { readonly protocol: "https"; readonly url: string }
  | { readonly protocol: "ssh"; readonly url: string };

/**
 * SSH rejection can be retried over HTTPS when the host's credential helper is available,
 * and a GitHub HTTPS authentication failure can be retried over SSH. Explicit protocol
 * requests and embedded URL credentials must not fall back; unknown URL shapes must not be guessed.
 */
function fallbackClone(
  input: SourceControlCloneRepositoryInput,
  prepared: SourceControlPreparedClone,
): CloneFallback | null {
  const protocol = cloneUrlProtocol(prepared.cloneUrl);
  if (protocol === "ssh") {
    if (input.protocol === "ssh") return null;
    const url =
      prepared.repository?.sshUrl === prepared.cloneUrl
        ? prepared.repository.url
        : cloneUrlForProtocol(prepared.cloneUrl, "https");
    return url === null || url === prepared.cloneUrl ? null : { protocol: "https", url };
  }
  if (
    protocol === "https" &&
    input.protocol !== "https" &&
    /^https:\/\//i.test(prepared.cloneUrl) &&
    prepared.remoteUrl === prepared.cloneUrl &&
    new URL(prepared.cloneUrl).host === "github.com"
  ) {
    const url = cloneUrlForProtocol(prepared.cloneUrl, "ssh");
    return url === null || url === prepared.cloneUrl ? null : { protocol: "ssh", url };
  }
  return null;
}

const isSshRejection = (error: SourceControlRepositoryError) =>
  isGitCommandError(error.cause) &&
  (error.cause.reason === "authentication_failed" || error.cause.reason === "host_key_unverified");

const isHttpsAuthRejection = (error: SourceControlRepositoryError) =>
  isGitCommandError(error.cause) && error.cause.reason === "authentication_failed";

function isRetryableFallbackError(
  fallback: CloneFallback,
  error: SourceControlRepositoryError,
): boolean {
  if (!isGitCommandError(error.cause) || !error.cause.exitCode) return false;
  return fallback.protocol === "https" ? isSshRejection(error) : isHttpsAuthRejection(error);
}

function fallbackFailureDetail(
  fallback: CloneFallback,
  primaryError: SourceControlRepositoryError,
  fallbackError: SourceControlRepositoryError,
): string {
  if (fallback.protocol === "https") {
    return `${primaryError.detail} Cloning over HTTPS instead also failed: ${fallbackError.detail}`;
  }
  const primaryDetail = /[.!?]$/.test(primaryError.detail)
    ? primaryError.detail
    : `${primaryError.detail}.`;
  const sshDetail = /[.!?]$/.test(fallbackError.detail)
    ? fallbackError.detail
    : `${fallbackError.detail}.`;
  return `${primaryDetail} Cloning over SSH instead also failed: ${sshDetail} Run \`gh auth setup-git\` on the server or add an SSH key to your GitHub account, then retry.`;
}

function selectRemoteUrl(
  urls: SourceControlRepositoryCloneUrls,
  protocol: SourceControlCloneProtocol | undefined,
): string {
  switch (protocol ?? "auto") {
    case "https":
      return urls.url;
    case "ssh":
    case "auto":
      return urls.sshUrl;
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const path = yield* Path.Path;
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;

  const ensureConcreteProvider = (input: {
    readonly operation: string;
    readonly provider: SourceControlProviderKind;
  }) => {
    if (input.provider !== "unknown") {
      return Effect.succeed(input.provider);
    }

    return Effect.fail(
      new SourceControlRepositoryError({
        operation: input.operation,
        provider: input.provider,
        detail: "Choose a source control provider before continuing.",
      }),
    );
  };

  const lookupRepository = Effect.fn("SourceControlRepositoryService.lookupRepository")(
    function* (input: SourceControlRepositoryLookupInput) {
      const providerKind = yield* ensureConcreteProvider({
        operation: "lookupRepository",
        provider: input.provider,
      });
      const provider = yield* providers.get(providerKind);
      const urls = yield* provider.getRepositoryCloneUrls({
        cwd: input.cwd ?? config.cwd,
        repository: input.repository.trim(),
      });
      return toRepositoryInfo(providerKind, urls);
    },
    // Someone adding or cloning a repository is waiting, so a background rate-limit pause must not
    // refuse the lookup.
    Effect.provideService(SourceControlRateLimit.Interactive, true),
  );

  // Resolve only the standard Darwin aliases, never an arbitrary user-owned
  // symlink below them. The verified directory open still checks every component.
  const physicalClonePath = Effect.fnUntraced(function* (value: string) {
    const absolute = path.resolve(value);
    // Follow the native filesystem, independently of the command launcher.
    const alias =
      HostProcess.Platform.defaultValue() === "darwin"
        ? /^\/(?:tmp|var|etc)(?=\/|$)/u.exec(absolute)?.[0]
        : undefined;
    if (!alias) return absolute;
    const target = yield* fileSystem.realPath(alias).pipe(Effect.orElseSucceed(() => null));
    if (target !== "/private" + alias) {
      return yield* new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider: SourceControlProviderKind.make("unknown"),
        detail: "The clone destination uses an unverified system alias.",
      });
    }
    return "/private" + absolute;
  });

  const normalizeDestinationPath = Effect.fn("SourceControlRepositoryService.normalizeDestination")(
    function* (destinationPath: string) {
      const trimmed = destinationPath.trim();
      if (trimmed.length === 0) {
        return yield* new SourceControlRepositoryError({
          operation: "cloneRepository",
          provider: SourceControlProviderKind.make("unknown"),
          detail: "Choose a destination path before cloning.",
        });
      }

      const expanded = expandHomePath(trimmed, yield* HostProcess.HomeDirectory);
      const normalized = yield* physicalClonePath(expanded);
      const base = yield* physicalClonePath(config.baseDir);
      const access = yield* CloneFilesystemAccess;
      const grant = yield* access;
      let permitted = path.dirname(normalized) === path.join(base, "projects");
      if (!permitted && !isWithinRoot(path, normalized, base)) {
        if (grant === "full") permitted = true;
        else {
          for (const root of grant) {
            if (!path.isAbsolute(root)) continue;
            const physical = yield* physicalClonePath(root);
            if (path.dirname(physical) !== physical && isWithinRoot(path, normalized, physical)) {
              permitted = true;
              break;
            }
          }
        }
      }
      const windows = platform === "win32";
      const parts = [trimmed, expanded].flatMap((value) =>
        windows ? value.split(/[\\/]/u) : value.split(path.sep),
      );
      if (
        !path.isAbsolute(expanded) ||
        (windows && !/^[a-z]:[\\/]/iu.test(expanded)) ||
        parts.includes("..") ||
        parts.some(
          (part) => part.toLowerCase() === ".git" || (windows && /^git~\d+$/iu.test(part)),
        ) ||
        normalized === path.dirname(normalized) ||
        !permitted
      ) {
        return yield* new SourceControlRepositoryError({
          operation: "cloneRepository",
          provider: SourceControlProviderKind.make("unknown"),
          detail: "Choose a managed project folder or a destination with filesystem write access.",
        });
      }
      return normalized;
    },
  );

  const inspectionError = (operation: "cloneRepository" | "discardClone") => (cause: unknown) =>
    new CloneDestinationUnconfirmed({
      operation,
      provider: SourceControlProviderKind.make("unknown"),
      detail: "The clone destination could not be inspected.",
      cause,
    });

  const acquireDestination = Effect.fnUntraced(function* (
    destination: string,
    operation: "cloneRepository" | "discardClone",
    expected: string | undefined,
    waitForClose?: "background" | ((close: Effect.Effect<void>) => Effect.Effect<void>),
    onParent?: (identity: string) => void,
  ) {
    // Register ownership of the open before waiting for it. If Cancel wins,
    // a finalizer reaps the late result; only the waiting caller can run Git.
    // Bind creation to the caller's scope. After cancellation the opener
    // may only reap an in-flight handle.
    const creation =
      operation === "cloneRepository" && expected === undefined
        ? yield* Effect.abortSignal
        : undefined;
    const opening = yield* Effect.acquireRelease(
      Effect.forkDetach(
        Effect.tryPromise({
          try: () => openPinnedDirectory(destination, creation !== undefined, creation, onParent),
          catch: inspectionError(operation),
        }),
      ),
      (worker, exit) => {
        const close = Fiber.await(worker).pipe(
          Effect.flatMap((result) => {
            if (Exit.isFailure(result)) return Effect.void;
            // Do not let a close defect skip the public name check or
            // settlement after cleanup. Never retry a released descriptor.
            return Effect.tryPromise({
              try: () => result.value.close(),
              catch: inspectionError(operation),
            }).pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not release a clone directory handle.", { operation }),
              ),
            );
          }),
        );
        if (
          waitForClose === "background" ||
          (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))
        )
          return Effect.forkDetach(close, { startImmediately: true }).pipe(Effect.asVoid);
        return waitForClose
          ? Effect.forkDetach(close).pipe(
              Effect.flatMap((owner) => waitForClose(Fiber.join(owner))),
            )
          : close;
      },
    );
    const handle = yield* Fiber.join(opening);
    if (expected !== undefined && expected !== handle.identity) {
      return yield* new CloneDestinationUnconfirmed({
        operation,
        provider: SourceControlProviderKind.make("unknown"),
        detail: "The clone destination has been replaced.",
      });
    }
    return handle;
  });

  const withDestination = <A, E>(
    destination: string,
    operation: "cloneRepository" | "discardClone",
    expected: string,
    use: (directory: string, cwdIdentity: string) => Effect.Effect<A, E>,
    onParent?: (identity: string) => void,
  ) =>
    // A close can also stall after Git exits. Its owner finishes even if
    // the caller stops waiting. Respect uninterruptible cleanup transactions.
    Effect.uninterruptibleMask((restore) =>
      restore(
        acquireDestination(destination, operation, expected, restore, onParent).pipe(
          Effect.flatMap((pin) => use(pin.directory, pin.cwdIdentity)),
          Effect.scoped,
        ),
      ),
    );

  // Check the public name against the original pin on both sides of the
  // listing. A directory can acquire data without changing identity.
  const inspectEmpty = Effect.fnUntraced(function* (
    destination: string,
    operation: "cloneRepository" | "discardClone",
    identity: string,
  ) {
    const reopen = acquireDestination(destination, operation, identity);
    const first = yield* reopen;
    const before = yield* Effect.tryPromise({
      try: first.revision,
      catch: inspectionError(operation),
    });
    const entries = yield* fileSystem.readDirectory(first.directory, { recursive: false });
    const last = yield* reopen;
    const after = yield* Effect.tryPromise({
      try: last.revision,
      catch: inspectionError(operation),
    });
    return entries.length === 0 && before === after ? after : null;
  }, Effect.scoped);

  // The caller retains the original directory pin. Both inspection pins
  // have now closed, possibly slowly. Recheck the public pathname against
  // the pinned revision without opening another handle that must close.
  const isVerifiedEmpty = Effect.fnUntraced(function* (
    destination: string,
    operation: "cloneRepository" | "discardClone",
    identity: string,
  ) {
    const revision = yield* inspectEmpty(destination, operation, identity);
    if (revision === null) return false;
    const current = yield* Effect.tryPromise({
      try: () => namedDirectoryRevision(destination),
      catch: inspectionError(operation),
    });
    return revision === current;
  });

  // The inspection owns its two pins. A slow open, pending stat or close
  // can outlive cancellation, but only the caller can grant a retry. Interrupt
  // the worker without joining its finalizers so late pins close in its scope.
  const inspectForRetry = (destination: string, identity: string) =>
    Effect.acquireUseRelease(
      Effect.forkDetach(isVerifiedEmpty(destination, "cloneRepository", identity)),
      Fiber.join,
      (inspection, exit) =>
        Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
          ? Effect.sync(() => inspection.interruptUnsafe())
          : Effect.void,
    );

  const verifyCloneDestination = Effect.fn("SourceControlRepositoryService.verifyCloneDestination")(
    function* (destinationPath: string, destinationIdentity: string) {
      const normalized = yield* normalizeDestinationPath(destinationPath);
      yield* withDestination(normalized, "cloneRepository", destinationIdentity, () => Effect.void);
      // The original pin remains held. A temporary verification pin may
      // have taken time to close, during which the public name could move.
      const matches = yield* Effect.tryPromise({
        try: () => namedDirectoryMatches(normalized, destinationIdentity),
        catch: inspectionError("cloneRepository"),
      });
      if (!matches)
        return yield* new CloneDestinationUnconfirmed({
          operation: "cloneRepository",
          provider: SourceControlProviderKind.make("unknown"),
          detail: "The clone destination has been replaced.",
        });
    },
  );

  const checkAvailable = Effect.fnUntraced(function* (destination: string, identity?: string) {
    if (
      (yield* cleanupPendingNow(destination, identity)) ||
      (yield* cleanupPendingAtPath(destination))
    )
      return yield* new CloneDestinationUnconfirmed({
        operation: "cloneRepository",
        provider: SourceControlProviderKind.make("unknown"),
        detail: "Cleanup is still in progress at the clone destination.",
      });
  });

  const prepareClone = Effect.fn("SourceControlRepositoryService.prepareClone")(function* (
    input: SourceControlCloneRepositoryInput,
    expected?: string,
    release?: "background",
    claimOwner?: Scope.Closeable | "direct",
  ) {
    const destinationPath = yield* normalizeDestinationPath(input.destinationPath);
    let repository: SourceControlRepositoryInfo | null = null;
    let remoteUrl = input.remoteUrl?.trim() ?? null;
    let provider: SourceControlProviderKind =
      input.provider ?? SourceControlProviderKind.make("unknown");

    if (input.provider && input.repository) {
      repository = yield* lookupRepository({
        provider: input.provider,
        repository: input.repository,
        cwd: config.cwd,
      });
      remoteUrl = selectRemoteUrl(repository, input.protocol);
      provider = input.provider;
    }

    if (!remoteUrl || !allowedCloneUrl(remoteUrl)) {
      return yield* new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider,
        detail: "Enter an HTTPS or SSH repository URL before cloning.",
      });
    }

    // Keep the original inode pinned across Git, postchecks and recovery,
    // even on filesystems where birth time falls back to mutable ctime.
    yield* checkAvailable(destinationPath, expected);
    // Reserve before opening or creating any folder. Direct WS and MCP
    // calls own their reservation across both transports. A tracked Git
    // launch uses the existing reservation from project registration.
    const owner = expected !== undefined ? yield* CurrentCloneOwner : null;
    const reservation = claimOwner
      ? yield* reserveCloneDestination(
          destinationPath,
          claimOwner === "direct" ? undefined : claimOwner,
        )
      : owner && expected !== undefined
        ? reopenCloneDestination(destinationPath, expected, owner)
        : null;
    const conflict = () =>
      new CloneDestinationUnconfirmed({
        operation: "cloneRepository",
        provider,
        detail: "The clone destination is already in use.",
      });
    if ((claimOwner || expected !== undefined) && !reservation) return yield* conflict();
    const pin = yield* acquireDestination(
      destinationPath,
      "cloneRepository",
      expected,
      release,
      reservation?.onParent,
    );
    const entries = yield* fileSystem.readDirectory(pin.directory, { recursive: false });
    if (entries.length > 0) {
      return yield* new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider,
        detail: "Destination path already exists and is not empty.",
      });
    }

    yield* checkAvailable(destinationPath, pin.identity);
    if (reservation && !(yield* reservation.bind(pin.identity))) return yield* conflict();
    return {
      destinationPath,
      destinationIdentity: pin.identity,
      remoteUrl: redactRemoteUrl(remoteUrl),
      cloneUrl: remoteUrl,
      repository,
    } satisfies SourceControlPreparedClone;
  });

  // Git and git-lfs print nothing while one object downloads, so a healthy transfer reads as a
  // stall. Its partial files growing are the only sign of life a plain clone gives.
  const watchLfsDownload = (
    destinationPath: string,
    onChange: (partialBytes: number) => Effect.Effect<void>,
  ) => {
    const incomplete = path.join(destinationPath, ".git", "lfs", "incomplete");
    const partialBytes = fileSystem.readDirectory(incomplete).pipe(
      Effect.flatMap(
        Effect.forEach((name) =>
          fileSystem
            .stat(path.join(incomplete, name))
            .pipe(Effect.map((info) => Number(info.size))),
        ),
      ),
      Effect.map((sizes) => sizes.reduce((total, size) => total + size, 0)),
      // No directory means no LFS download; a part that landed mid-read counts on the next poll.
      Effect.orElseSucceed(() => 0),
    );
    return Effect.gen(function* () {
      let previous = 0;
      while (true) {
        yield* Effect.sleep(LFS_DOWNLOAD_POLL_INTERVAL);
        const current = yield* partialBytes;
        if (current > 0 && current !== previous) yield* onChange(current);
        previous = current;
      }
    });
  };

  const runClone = Effect.fn("SourceControlRepositoryService.runClone")(function* (
    input: SourceControlCloneRepositoryInput,
    prepared: SourceControlPreparedClone,
    cloneUrl: string,
    options?: SourceControlCloneOptions,
    env: NodeJS.ProcessEnv = CLONE_ENV,
  ) {
    const { destinationPath, destinationIdentity } = prepared;
    const onProgress = options?.onProgress;
    // Git mixes progress and diagnostics on stderr; retain non-progress tail lines for failure details.
    const stderrTail: Array<string> = [];
    let filterPercent: number | null = null;
    const onStderrLine = (line: string) => {
      const parsed = parseGitCloneProgressLine(line);
      if (parsed && isGitFilterProgressLine(line)) filterPercent = parsed.percent;
      if (parsed) return onProgress ? onProgress(parsed) : Effect.void;
      return Effect.sync(() => {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("Cloning into")) return;
        // Git echoes the remote in some failures; the tail becomes user-facing text.
        stderrTail.push(redactUrlCredentials(trimmed));
        if (stderrTail.length > 4) stderrTail.shift();
      });
    };
    // Git misreads @ in a pathless URL's query as userinfo and echoes its suffix as the host.
    const normalizedCloneUrl = cloneUrl.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)\?/i, "$1/?");
    const provider = input.provider ?? SourceControlProviderKind.make("unknown");
    if (!allowedCloneUrl(cloneUrl)) {
      return yield* new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider,
        detail: "Unsupported repository URL.",
      });
    }
    const checkedCwd = platform === "darwin" || platform === "linux";
    // The checked shell and Git share a status channel. The wrapper can
    // refuse the cwd (125), fail to exec (126) or find no executable (127).
    // None establishes that Git touched this checkout.
    const refused = (code: number | undefined) =>
      checkedCwd && (code === CHECKED_CWD_REFUSED || code === 126 || code === 127);
    let launch: "unknown" | "not-started" | "refused" | "exited" = "unknown";
    let verifiedEmpty = false;
    const unconfirmed = options?.onCheckoutUnconfirmed ?? Effect.void;
    const complete = options?.onCheckoutComplete ?? Effect.void;
    const traversal = reopenCloneDestination(
      destinationPath,
      destinationIdentity,
      options?.destinationIdentity === undefined ? null : yield* CurrentCloneOwner,
    );
    const clone = withDestination(
      destinationPath,
      "cloneRepository",
      destinationIdentity,
      Effect.fnUntraced(function* (cwd: string, cwdIdentity: string) {
        yield* checkAvailable(destinationPath, destinationIdentity);
        if (!traversal || !(yield* traversal.bind(destinationIdentity)))
          return yield* new CloneDestinationUnconfirmed({
            operation: "cloneRepository",
            provider,
            detail: "The clone destination is already in use.",
          });
        return yield* git
          .execute({
            operation: "SourceControlRepositoryService.cloneRepository",
            cwd,
            ...(checkedCwd ? { cwdIdentity, cwdParents: traversal.parents } : {}),
            args: ["clone", "--progress", "--", normalizedCloneUrl, "."],
            // The deadline is applied below so a timeout is reported as one, not as git's last line.
            timeoutMs: null,
            // Buffered output is unused and progress can be huge; cap it while retaining line callbacks.
            maxOutputBytes: 256 * 1024,
            appendTruncationMarker: true,
            keepLineCallbacksAfterTruncation: true,
            env,
            progress: { onStderrLine },
            onProcessNotStarted: Effect.sync(() => {
              launch = "not-started";
            }),
            onProcessExit: (code) =>
              Effect.suspend(() => {
                launch = refused(code) ? "refused" : "exited";
                return code === 0 ? complete : Effect.void;
              }),
          })
          .pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
            Effect.mapError((cause) => {
              if (launch === "refused" || refused(cause.exitCode)) {
                // A failed hooks probe can carry the same status, while the
                // driver knows the clone command has not yet been dispatched.
                if (launch !== "not-started") launch = "refused";
                return new CloneDestinationUnconfirmed({
                  operation: "cloneRepository",
                  provider,
                  detail: "Git could not be confirmed to have started in the clone directory.",
                });
              }
              return new SourceControlRepositoryError({
                operation: "cloneRepository",
                provider,
                detail:
                  stderrTail.length > 0
                    ? stderrTail.join(" ")
                    : "The repository could not be cloned.",
                cause,
              });
            }),
          );
      }),
      traversal?.onParent,
    ).pipe(
      // Inspection runs inside the existing clone deadline, before the
      // uninterruptible exit notification. A blocked listing must not delay
      // cancellation or grant a retry after the timeout.
      Effect.tapError(() => {
        if (
          launch !== "not-started" ||
          !(options?.onCheckoutNotStarted || options?.onCheckoutUnconfirmed)
        )
          return Effect.void;
        return inspectForRetry(destinationPath, destinationIdentity).pipe(
          Effect.match({
            onFailure: () => undefined,
            onSuccess: (empty) => {
              verifiedEmpty = empty;
            },
          }),
        );
      }),
      // A process may have exited even if its output hasn't drained. Keep
      // uncertain outcomes blocked, including failure to acquire the pin.
      Effect.onExit((exit) => {
        if (launch === "exited") return Effect.void;
        if (launch === "refused") return unconfirmed;
        if (Exit.isSuccess(exit)) return complete;
        return launch === "not-started" && verifiedEmpty && !Cause.hasInterrupts(exit.cause)
          ? (options?.onCheckoutNotStarted ?? Effect.void)
          : unconfirmed;
      }),
    );
    const watchedClone = onProgress
      ? clone.pipe(
          Effect.raceFirst(
            watchLfsDownload(destinationPath, (partialBytes) =>
              onProgress(gitLfsDownloadProgressLine(partialBytes, filterPercent)),
            ),
          ),
        )
      : clone;
    return yield* watchedClone;
  });

  const cloneRepository = Effect.fn("SourceControlRepositoryService.cloneRepository")(function* (
    input: SourceControlCloneRepositoryInput,
    options?: SourceControlCloneOptions,
  ) {
    // A project may have acquired files since registration. A failed
    // preparation gives us no claim on the contents of that destination.
    // Keep this pin through the final public name check. Its release must
    // neither postpone that decision nor hold up an interrupted request.
    const prepared = yield* prepareClone(
      input,
      options?.destinationIdentity,
      "background",
      options?.destinationIdentity !== undefined && (yield* CurrentCloneOwner)
        ? undefined
        : "direct",
    ).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) ? (options?.onCheckoutUnconfirmed ?? Effect.void) : Effect.void,
      ),
    );
    const fallback = fallbackClone(input, prepared);
    const primary = runClone(input, prepared, prepared.cloneUrl, options).pipe(
      Effect.as(prepared.remoteUrl),
    );
    const remoteUrl = yield* fallback === null
      ? primary
      : primary.pipe(
          Effect.catchIf(
            (error) => isRetryableFallbackError(fallback, error),
            (primaryError) =>
              runClone(
                input,
                prepared,
                fallback.url,
                options,
                fallback.protocol === "ssh" ? SSH_FALLBACK_ENV : CLONE_ENV,
              ).pipe(
                Effect.as(redactRemoteUrl(fallback.url)),
                Effect.mapError(
                  (fallbackError) =>
                    new SourceControlRepositoryError({
                      operation: "cloneRepository",
                      provider: primaryError.provider,
                      detail: fallbackFailureDetail(fallback, primaryError, fallbackError),
                      cause: fallbackError.cause,
                    }),
                ),
              ),
          ),
        );

    // A ref list read while the clone ran saw an unborn HEAD and no refs.
    yield* git.invalidateRefs(prepared.destinationPath);
    yield* verifyCloneDestination(prepared.destinationPath, prepared.destinationIdentity);
    return {
      cwd: prepared.destinationPath,
      remoteUrl,
      repository: prepared.repository,
    };
  });

  const discardClone = Effect.fn("SourceControlRepositoryService.discardClone")(function* (
    destinationPath: string,
    destinationIdentity: string,
    signal?: AbortSignal,
    reservation?: () => void,
  ) {
    const normalized = yield* normalizeDestinationPath(destinationPath);
    const unconfirmed = (cause?: unknown) =>
      new CloneDestinationUnconfirmed({
        operation: "discardClone",
        provider: SourceControlProviderKind.make("unknown"),
        detail: "The clone destination could not be verified during cleanup.",
        cause,
      });
    // Tracker calls transfer a live reservation from before deletion.
    // Other service callers must acquire the same exclusion themselves.
    const release =
      reservation ??
      (yield* Effect.acquireRelease(tryReserveCleanup(normalized, destinationIdentity), (release) =>
        release ? Effect.sync(release) : Effect.void,
      ));
    if (!release || !ownsCleanup(release, normalized, destinationIdentity))
      return yield* unconfirmed();
    // A caller can stop waiting during a native removal. Finish only the
    // in-flight operation; never start another batch on a late read.
    const stillActive = Effect.suspend(() =>
      signal?.aborted ? Effect.fail(unconfirmed()) : Effect.void,
    );
    const inspect = (directory: string) =>
      fileSystem.readDirectory(directory).pipe(Effect.mapError(unconfirmed));
    const verifyEmpty = isVerifiedEmpty(normalized, "discardClone", destinationIdentity).pipe(
      Effect.mapError(unconfirmed),
      Effect.flatMap((empty) => (empty ? Effect.void : Effect.fail(unconfirmed()))),
    );
    // Always open the original directory before certifying cleanup. A missing
    // path could mean a move, even if the caller verified it just before commit.
    yield* stillActive;
    yield* withDestination(
      normalized,
      "discardClone",
      destinationIdentity,
      (directory, cwdIdentity) =>
        Effect.gen(function* () {
          yield* stillActive;
          const entries = yield* inspect(directory);
          yield* stillActive;
          if (entries.length > 0 && !entries.includes(".git")) {
            return yield* new CloneDestinationUnconfirmed({
              operation: "discardClone",
              provider: SourceControlProviderKind.make("unknown"),
              detail: "Destination path contains files that are not from the clone.",
            });
          }
          if (entries.length === 0) return;
          // Leave repository metadata in place until the other entries are removed.
          const contents = entries.filter((entry) => entry !== ".git");
          if (platform === "darwin") {
            // Darwin cannot traverse /dev/fd/N. Recheck cwd in each child
            // and keep .git in its own invocation since rm continues on errors.
            const removeBatch = Effect.fnUntraced(function* (batch: readonly string[]) {
              yield* stillActive;
              const cleanup = checkedCwdCommand(platform, cwdIdentity, "/bin/rm", [
                "-rf",
                ...batch.map((name) => "./" + name),
              ]);
              const code = yield* spawner.exitCode(
                ChildProcess.make(cleanup.command, cleanup.args, {
                  cwd: directory,
                  env: {},
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                }),
              );
              if (code === CHECKED_CWD_REFUSED) return yield* unconfirmed();
              if (code !== 0)
                return yield* new SourceControlRepositoryError({
                  operation: "discardClone",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "The partial clone could not be removed.",
                });
            });
            const batchSize = 128;
            for (let i = 0; i < contents.length; i += batchSize) {
              yield* removeBatch(contents.slice(i, i + batchSize));
            }
            return yield* removeBatch([".git"]);
          }
          // Never unlink the checked directory and recreate it through an unchecked parent.
          const removeEntry = (entry: string) =>
            stillActive.pipe(
              Effect.andThen(() =>
                fileSystem.remove(path.join(directory, entry), { recursive: true, force: true }),
              ),
            );
          yield* Effect.forEach(contents, removeEntry, { discard: true });
          yield* removeEntry(".git");
        }),
    ).pipe(
      // A surviving directory can contain new work even if its name and
      // the root revision match. Only a verified empty root is safe to reuse.
      Effect.catchIf(
        (cause) =>
          !isSourceControlRepositoryError(cause) ||
          cleanupFailureStatus(cause, "failed") !== "unknown",
        (cause) =>
          stillActive.pipe(
            Effect.andThen(verifyEmpty),
            Effect.andThen(
              Effect.fail(
                new CloneCleanupEmpty({
                  operation: "discardClone",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "Cleanup reported an error, but the clone directory is empty.",
                  cause,
                }),
              ),
            ),
          ),
      ),
    );
    yield* stillActive;
    yield* verifyEmpty;
  }, Effect.scoped);

  const publishRepository = Effect.fn("SourceControlRepositoryService.publishRepository")(
    function* (input: SourceControlPublishRepositoryInput) {
      const providerKind = yield* ensureConcreteProvider({
        operation: "publishRepository",
        provider: input.provider,
      });
      const provider = yield* providers.get(providerKind);
      const urls = yield* provider.createRepository({
        cwd: input.cwd,
        repository: input.repository.trim(),
        visibility: input.visibility,
      });
      const remoteUrl = selectRemoteUrl(urls, input.protocol);
      const remoteName = yield* git.ensureRemote({
        cwd: input.cwd,
        preferredName: input.remoteName?.trim() || "origin",
        url: remoteUrl,
      });

      // Empty repos cannot push HEAD; report partial success because the remote already exists.
      const hasCommits = yield* git
        .execute({
          operation: "SourceControlRepositoryService.publishRepository.headCheck",
          cwd: input.cwd,
          args: ["rev-parse", "--verify", "HEAD"],
        })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (!hasCommits) {
        const details = yield* git.statusDetails(input.cwd).pipe(Effect.orElseSucceed(() => null));
        return {
          repository: toRepositoryInfo(providerKind, urls),
          remoteName,
          remoteUrl,
          branch: details?.branch ?? "main",
          status: "remote_added" as const,
        };
      }

      const push = (pushUrl: string) =>
        git.pushCurrentBranch(input.cwd, null, { remoteName }).pipe(
          Effect.map((result) => ({ branch: result.branch, remoteUrl: pushUrl })),
          Effect.mapError(
            (cause) =>
              new SourceControlRepositoryError({
                operation: "publishRepository",
                provider: providerKind,
                detail: publishPushFailureDetail({
                  urls,
                  remoteName,
                  remoteUrl: pushUrl,
                  reason: cause.reason,
                }),
                cause,
              }),
          ),
        );

      // Like clone, an auto-selected SSH remote switches to HTTPS when SSH is refused;
      // otherwise the remote keeps failing every later fetch and push.
      const canSwitchToHttps = input.protocol !== "ssh" && remoteUrl === urls.sshUrl;
      const pushed = yield* push(remoteUrl).pipe(
        Effect.catchIf(
          (error) => canSwitchToHttps && isSshRejection(error),
          (sshError) =>
            git
              .execute({
                operation: "SourceControlRepositoryService.publishRepository.switchToHttps",
                cwd: input.cwd,
                args: ["remote", "set-url", remoteName, urls.url],
              })
              .pipe(
                Effect.mapError(() => sshError),
                Effect.andThen(push(urls.url)),
              ),
        ),
      );

      return {
        repository: toRepositoryInfo(providerKind, urls),
        remoteName,
        remoteUrl: pushed.remoteUrl,
        branch: pushed.branch,
        status: "pushed" as const,
      };
    },
  );

  // Forwarders retain the underlying operation spans.
  return SourceControlRepositoryService.of({
    lookupRepository: Effect.fnUntraced(function* (input) {
      return yield* lookupRepository(input).pipe(
        mapRepositoryError("lookupRepository", input.provider),
      );
    }),
    prepareClone: Effect.fnUntraced(function* (input, owner) {
      return yield* prepareClone(input, undefined, undefined, owner).pipe(
        mapRepositoryError(
          "cloneRepository",
          input.provider ?? SourceControlProviderKind.make("unknown"),
        ),
      );
    }),
    cloneRepository: Effect.fnUntraced(function* (input, options) {
      // Share a single deadline across preparation, both transports, and
      // verification. Interrupt the scoped work itself so Git still stops.
      const timeoutMs = options?.timeoutMs === undefined ? CLONE_TIMEOUT_MS : options.timeoutMs;
      const provider = input.provider ?? SourceControlProviderKind.make("unknown");
      const request = cloneRepository(input, options).pipe(
        Effect.scoped,
        mapRepositoryError("cloneRepository", provider),
      );
      if (timeoutMs === null) return yield* request;
      return yield* request.pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () =>
            Effect.fail(
              new SourceControlRepositoryError({
                operation: "cloneRepository",
                provider,
                detail: `The clone timed out after ${Duration.format(Duration.millis(timeoutMs))}.`,
              }),
            ),
        }),
      );
    }),
    verifyCloneDestination,
    discardClone: Effect.fnUntraced(
      function* (destinationPath, destinationIdentity, signal, reservation) {
        return yield* discardClone(destinationPath, destinationIdentity, signal, reservation).pipe(
          mapRepositoryError("discardClone", SourceControlProviderKind.make("unknown")),
        );
      },
    ),
    publishRepository: Effect.fnUntraced(function* (input) {
      return yield* publishRepository(input).pipe(
        mapRepositoryError("publishRepository", input.provider),
      );
    }),
  });
});

export const layer = Layer.effect(SourceControlRepositoryService, make);
