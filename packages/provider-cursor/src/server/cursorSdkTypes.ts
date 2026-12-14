/**
 * Minimal structural TypeScript interfaces for the optional, user-installed
 * `@cursor/sdk` runtime. n8gnull does not bundle or redistribute `@cursor/sdk`.
 */

export interface ModelParameterValue {
  readonly id: string;
  readonly value: string;
}

export interface ModelSelection {
  readonly id: string;
  readonly params?: ReadonlyArray<ModelParameterValue>;
  readonly maxMode?: boolean;
}

export interface ModelParameterDefinition {
  readonly id: string;
  readonly displayName?: string;
  readonly values: ReadonlyArray<{
    readonly value: string;
    readonly displayName?: string;
    readonly description?: string;
    readonly isDefault?: boolean;
  }>;
  readonly defaultValue?: string;
}

export interface ModelVariant {
  readonly id?: string;
  readonly displayName?: string;
  readonly params: ReadonlyArray<ModelParameterValue>;
  readonly isMaxMode?: boolean;
  readonly isDefault?: boolean;
  readonly default?: boolean;
}

export interface SDKModel {
  readonly id: string;
  readonly displayName: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly default?: boolean;
  readonly isDefault?: boolean;
  readonly parameters?: ReadonlyArray<ModelParameterDefinition>;
  readonly variants?: ReadonlyArray<ModelVariant>;
  readonly supportsThinking?: boolean;
  readonly supportsImages?: boolean;
  readonly contextWindow?: number;
}

export interface SDKUser {
  readonly id?: string;
  readonly email?: string;
  readonly userEmail?: string;
  readonly name?: string;
  readonly apiKeyName: string;
  readonly plan?: string;
  readonly subscription?: string;
  readonly membershipType?: string;
  readonly createdAt?: string;
}

export interface StoredSdkCredentials {
  readonly version: 1;
  readonly backendUrl: string;
  readonly apiKey: string;
  readonly createdAtMs: number;
  readonly apiKeyExpiresAtMs?: number;
  readonly email?: string;
}

export interface SdkCredentialStore {
  load(): Promise<StoredSdkCredentials | undefined | null>;
  save(credentials: StoredSdkCredentials): Promise<void>;
  clear(): Promise<void>;
}

export interface SdkLoginOptions {
  readonly backendUrl?: string;
  readonly store?: SdkCredentialStore;
  readonly onLoginUrl?: (url: string) => void;
  readonly openBrowser?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly apiKeyName?: string;
}

export interface SdkLoginResult {
  readonly apiKey: string;
  readonly email?: string;
  readonly expiresAtMs?: number;
}

export interface CursorConfigureOptions {
  readonly local?: {
    readonly useHttp1ForAgent?: boolean | null;
  };
}

export type SettingSource = "user" | "project" | "local" | (string & {});

export interface McpServerConfig {
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly type?: string;
}

export interface SDKUserMessage {
  readonly text: string;
  readonly content?: string | ReadonlyArray<unknown>;
  readonly images?: ReadonlyArray<{
    readonly data: string | Uint8Array;
    readonly mimeType?: string;
    readonly mediaType?: string;
    readonly dimension?: { readonly width: number; readonly height: number };
  }>;
}

export interface AgentMessage {
  readonly uuid: string;
  readonly id?: string;
  readonly type: "assistant" | "system" | "user";
  readonly message: unknown;
  readonly text?: string;
  readonly content?: unknown;
}

export type ToolResult<T> =
  | { readonly status: "success"; readonly value: T }
  | { readonly status: "error"; readonly error: unknown };

export interface TodoItem {
  readonly id?: string;
  readonly content: string;
  readonly status: "pending" | "inProgress" | "completed" | "cancelled" | (string & {});
}

export interface DirectoryTreeNode {
  readonly absPath: string;
  readonly name?: string;
  readonly childrenDirs: ReadonlyArray<DirectoryTreeNode>;
  readonly childrenFiles: ReadonlyArray<{ readonly name: string }>;
  readonly childrenWereProcessed?: boolean;
  readonly fullSubtreeExtensionCounts?: Readonly<Record<string, number>>;
  readonly numFiles?: number;
}

export type GrepWorkspaceResult =
  | { readonly type: "files"; readonly output: { readonly files: ReadonlyArray<string> } }
  | {
      readonly type: "count";
      readonly output: {
        readonly counts: ReadonlyArray<{ readonly file: string; readonly count: number }>;
        readonly total?: number;
      };
    }
  | {
      readonly type: "content";
      readonly output: {
        readonly matches: ReadonlyArray<{
          readonly file: string;
          readonly lineNumber?: number;
          readonly line?: string;
        }>;
      };
    };

export type ToolCall =
  | {
      readonly type: "shell";
      readonly args: { readonly command: string; readonly cwd?: string };
      readonly result?: ToolResult<{
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
        readonly signal?: string;
        readonly executionTime?: number;
      }>;
    }
  | {
      readonly type: "read";
      readonly args: {
        readonly path: string;
        readonly offset?: number;
        readonly limit?: number;
      };
      readonly result?: ToolResult<Record<string, unknown>>;
    }
  | {
      readonly type: "write";
      readonly args: { readonly path: string; readonly fileText?: string };
      readonly result?: ToolResult<{
        readonly path?: string;
        readonly linesCreated?: number;
        readonly fileSize?: number;
      }>;
    }
  | {
      readonly type: "edit";
      readonly args: {
        readonly path: string;
        readonly oldStr?: string;
        readonly newStr?: string;
      };
      readonly result?: ToolResult<{
        readonly path?: string;
        readonly diffString?: string;
        readonly additions?: number;
        readonly deletions?: number;
        readonly linesAdded?: number;
        readonly linesRemoved?: number;
      }>;
    }
  | {
      readonly type: "delete";
      readonly args: { readonly path: string };
      readonly result?: ToolResult<Record<string, unknown>>;
    }
  | {
      readonly type: "ls";
      readonly args: { readonly path: string };
      readonly result?: ToolResult<{
        readonly directoryTreeRoot: DirectoryTreeNode;
      }>;
    }
  | {
      readonly type: "glob";
      readonly args: { readonly globPattern?: string; readonly targetDirectory?: string };
      readonly result?: ToolResult<{
        readonly files: ReadonlyArray<string>;
      }>;
    }
  | {
      readonly type: "grep";
      readonly args: {
        readonly pattern?: string;
        readonly path?: string;
        readonly outputMode?: string;
      };
      readonly result?: ToolResult<{
        readonly workspaceResults?: Readonly<Record<string, GrepWorkspaceResult>>;
      }>;
    }
  | {
      readonly type: "semSearch";
      readonly args: {
        readonly query?: string;
        readonly targetDirectories?: ReadonlyArray<string>;
      };
      readonly result?: ToolResult<{ readonly results: string }>;
    }
  | {
      readonly type: "readLints";
      readonly args: { readonly paths: ReadonlyArray<string> };
      readonly result?: ToolResult<{
        readonly totalFiles?: number;
        readonly totalDiagnostics?: number;
        readonly fileDiagnostics: ReadonlyArray<{
          readonly path: string;
          readonly diagnosticsCount?: number;
          readonly diagnostics: ReadonlyArray<{
            readonly message: string;
            readonly code?: string | number;
            readonly severity?: string;
            readonly source?: string;
            readonly range?: {
              readonly start?: { readonly line?: number; readonly character?: number };
              readonly end?: { readonly line?: number; readonly character?: number };
            };
          }>;
        }>;
      }>;
    }
  | {
      readonly type: "mcp";
      readonly args: {
        readonly providerIdentifier?: string;
        readonly toolName?: string;
        readonly name?: string;
        readonly args?: unknown;
      };
      readonly result?: ToolResult<{
        readonly isError: boolean;
        readonly content: ReadonlyArray<{
          readonly text?: { readonly text: string };
          readonly image?: { readonly mimeType: string; readonly data: string };
        }>;
      }>;
    }
  | {
      readonly type: "updateTodos";
      readonly args: { readonly todos: ReadonlyArray<TodoItem>; readonly merge?: boolean };
      readonly result?: ToolResult<{ readonly todos: ReadonlyArray<TodoItem> }>;
    }
  | {
      readonly type: "createPlan";
      readonly args: {
        readonly name?: string;
        readonly overview?: string;
        readonly plan: string;
        readonly todos?: ReadonlyArray<TodoItem>;
      };
      readonly result?: ToolResult<Record<string, unknown>>;
    }
  | {
      readonly type: "task";
      readonly args: {
        readonly description: string;
        readonly prompt: string;
        readonly subagentType?: string | { readonly kind: string; readonly [key: string]: unknown };
        readonly mode?: string;
        readonly model?: string | undefined;
        readonly agentId?: string;
      };
      readonly result?: ToolResult<{
        readonly summary?: string;
        readonly text?: string;
        readonly resultSuffix?: string;
        readonly conversationSteps?: ReadonlyArray<unknown>;
        readonly subagentId?: string;
        readonly backgrounded?: boolean;
        readonly isBackground?: boolean;
        readonly backgroundReason?: string;
      }>;
    }
  | {
      readonly type: "generateImage";
      readonly args: {
        readonly filePath?: string;
        readonly description?: string;
      };
      readonly result?: ToolResult<Record<string, unknown>>;
    };

export interface ShellOutputDeltaEvent {
  readonly toolCallId?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly data?: string;
  readonly chunk?: string;
  readonly [key: string]: unknown;
}

export interface RunUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens?: number;
  readonly totalTokens?: number;
}

export type InteractionUpdate =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "thinking-delta"; readonly text: string }
  | { readonly type: "thinking-completed"; readonly thinkingDurationMs?: number }
  | {
      readonly type: "tool-call-started";
      readonly callId: string;
      readonly toolCall: ToolCall;
      readonly modelCallId?: string;
    }
  | {
      readonly type: "partial-tool-call";
      readonly callId: string;
      readonly toolCall: ToolCall;
      readonly modelCallId?: string;
    }
  | {
      readonly type: "tool-call-completed";
      readonly callId: string;
      readonly toolCall: ToolCall;
      readonly modelCallId?: string;
    }
  | {
      readonly type: "tool-call-delta";
      readonly callId: string;
      readonly modelCallId?: string;
      readonly toolCallDelta?: unknown;
      readonly taskUpdate?: InteractionUpdate | undefined;
    }
  | {
      readonly type: "shell-tool-call-delta";
      readonly callId: string;
      readonly modelCallId?: string;
      readonly content: string;
      readonly stdout?: string;
      readonly stderr?: string;
      readonly stream?: string;
    }
  | {
      readonly type: "shell-output-delta";
      readonly callId?: string;
      readonly event: ShellOutputDeltaEvent;
    }
  | { readonly type: "step-started"; readonly stepId?: number | string }
  | {
      readonly type: "step-completed";
      readonly stepId?: number | string;
      readonly stepDurationMs?: number;
    }
  | { readonly type: "turn-ended"; readonly usage?: RunUsage }
  | { readonly type: "summary-started" }
  | { readonly type: "summary-completed"; readonly summary?: string; readonly failed?: boolean }
  | { readonly type: "summary"; readonly summary?: string }
  | { readonly type: "user-message-appended" }
  | { readonly type: "token-delta"; readonly tokens?: number }
  | { readonly type: "model-call-completed" }
  | {
      readonly type: "nested-task";
      readonly callId?: string;
      readonly parentCallId?: string;
      readonly update?: InteractionUpdate;
      readonly taskUpdate?: InteractionUpdate | undefined;
    };

export type SteerAckOutcome =
  | "delivered"
  | "queued"
  | "dropped"
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason?: string }
  | (string & {});

export interface RunError {
  readonly message: string;
  readonly code?: string;
  readonly status?: number;
  readonly details?: unknown;
}

export interface RunResult {
  readonly id?: string;
  readonly status: "finished" | "cancelled" | "error";
  readonly result?: string;
  readonly error?: RunError;
  readonly usage?: RunUsage;
  readonly runId?: string;
  readonly agentId?: string;
}

export interface CheckpointRef {
  readonly blobId: string;
  readonly storeKind?: string;
}

export interface RunRecord {
  readonly id: string;
  readonly runId: string;
  readonly status: string;
  readonly turnNumber: number;
  readonly startCheckpointRef?: CheckpointRef;
  readonly latestCheckpointRef?: CheckpointRef;
}

export interface ListRunsOptions {
  readonly limit?: number;
  readonly cursor?: string;
  readonly runtime?: string;
  readonly cwd?: string;
  readonly store?: unknown;
}

export interface SendOptions {
  readonly model?: ModelSelection;
  readonly mode?: string;
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly onDelta?: (event: { readonly update: InteractionUpdate }) => void;
  readonly local?: {
    readonly force?: boolean;
    readonly customTools?: ReadonlyArray<unknown>;
  };
  readonly idempotencyKey?: string;
}

export interface AgentOptions {
  readonly apiKey?: string;
  readonly backendUrl?: string;
  readonly model?: ModelSelection;
  readonly name?: string;
  readonly mode?: string;
  readonly tools?: ReadonlyArray<unknown> | Record<string, unknown>;
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly local?: {
    readonly cwd?: string;
    readonly autoReview?: boolean;
    readonly settingSources?: ReadonlyArray<SettingSource>;
    readonly sandboxOptions?: {
      readonly enabled: boolean;
      readonly [key: string]: unknown;
    };
    readonly enableAgentRetries?: boolean;
    readonly customTools?: ReadonlyArray<unknown>;
    readonly store?: unknown;
    readonly localStore?: unknown;
  };
  readonly agents?: Readonly<Record<string, unknown>>;
}

export interface Run extends AsyncIterable<unknown> {
  readonly id: string;
  readonly runId?: string;
  readonly agentId: string;
  readonly status?: "running" | "finished" | "cancelled" | "error";
  wait(): Promise<RunResult>;
  cancel(): Promise<void>;
  steer(text: string): Promise<SteerAckOutcome>;
}

export interface SDKAgent {
  readonly id?: string;
  readonly agentId: string;
  send(message: string | SDKUserMessage, options?: SendOptions): Promise<Run>;
  resumeTurn(options?: SendOptions): Promise<Run>;
  resume?(options?: SendOptions): Promise<Run>;
  summarize(options?: SendOptions): Promise<Run>;
  listMessages?(): Promise<ReadonlyArray<AgentMessage>>;
  listRuns?(options?: ListRunsOptions): Promise<{
    readonly items: ReadonlyArray<RunRecord>;
    readonly nextCursor?: string;
  }>;
  close(): Promise<void> | void;
  dispose?(): Promise<void> | void;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface AgentStatic {
  create(options: AgentOptions): Promise<SDKAgent>;
  resume(agentId: string, options: AgentOptions): Promise<SDKAgent>;
  listRuns(
    agentId: string,
    options?: ListRunsOptions & {
      readonly apiKey?: string;
      readonly local?: AgentOptions["local"];
    },
  ): Promise<{ readonly items: ReadonlyArray<Run>; readonly nextCursor?: string }>;
  cancelRun(
    runId: string,
    options?: {
      readonly runtime?: string;
      readonly cwd?: string;
      readonly store?: unknown;
      readonly apiKey?: string;
    },
  ): Promise<void>;
  readonly messages: {
    list(
      agentId: string,
      options?: { readonly runtime?: string; readonly cwd?: string; readonly store?: unknown },
    ): Promise<ReadonlyArray<AgentMessage>>;
  };
}

export interface CursorLocalAgentStore {
  createAgent(input: { readonly agentId: string; readonly workspaceRef: string }): Promise<{
    readonly agent: { readonly agentId: string };
    readonly run: { readonly runId: string };
  }>;
  getRun(agentId: string, runId: string): Promise<RunRecord | null | undefined>;
  listRuns(
    agentId: string,
    options?: { readonly cursor?: string },
  ): Promise<{ readonly items: ReadonlyArray<RunRecord>; readonly nextCursor?: string }>;
  markRunStarting(agentId: string, runId: string): Promise<void>;
  patchCheckpoint(agentId: string, runId: string, ref: CheckpointRef): Promise<void>;
  markRunTerminal(
    agentId: string,
    runId: string,
    patch: { readonly status: string },
  ): Promise<void>;
  createFollowUpRun(
    agentId: string,
    input: Record<string, unknown>,
  ): Promise<{ readonly runId: string }>;
  getAgent(
    agentId: string,
  ): Promise<
    | {
        readonly agentId: string;
        readonly latestCheckpointRef?: CheckpointRef;
        readonly [key: string]: unknown;
      }
    | null
    | undefined
  >;
  getAgent(
    agentId: string,
  ): Promise<
    | {
        readonly agentId: string;
        readonly latestCheckpointRef?: CheckpointRef;
        readonly [key: string]: unknown;
      }
    | null
    | undefined
  >;
  deleteRuns?(agentId: string, runIds: ReadonlyArray<string>): Promise<void>;
  [key: string]: unknown;
}

export interface CursorCheckpointStore {
  loadLatest(agentId: string): Promise<unknown>;
  load(agentId: string, blobId: string): Promise<unknown>;
  save(agentId: string, blobId: string, payload: unknown): Promise<void>;
  saveCheckpoint(agentId: string, checkpoint: unknown): Promise<CheckpointRef>;
  getBlobStore(agentId: string): {
    get(blobId: string): Promise<Uint8Array | undefined>;
    set(blobId: string, data: Uint8Array): Promise<void>;
    [key: string]: unknown;
  };
  saveCheckpoint(agentId: string, checkpoint: unknown): Promise<CheckpointRef>;
  getBlobStore(agentId: string): {
    get(blobId: string): Promise<Uint8Array | undefined>;
    set(blobId: string, data: Uint8Array): Promise<void>;
    [key: string]: unknown;
  };
  rewind?(agentId: string, blobId: string): Promise<void>;
  [key: string]: unknown;
}

export interface CursorAgentPlatform {
  prewarmLocalWorkspace(options: AgentOptions): Promise<() => Promise<void>>;
  createAgent(options: AgentOptions): Promise<SDKAgent>;
  resumeAgent(agentId: string, options: AgentOptions): Promise<SDKAgent>;
  listRuns(
    agentId: string,
    options?: ListRunsOptions,
  ): Promise<{ readonly items: ReadonlyArray<Run>; readonly nextCursor?: string }>;
  cancelRun(runId: string): Promise<void>;
  getAgentMessages(agentId: string): Promise<ReadonlyArray<AgentMessage>>;
  readonly store: CursorLocalAgentStore;
  readonly checkpointStore: CursorCheckpointStore;
}

export interface CursorSdkErrorCtor {
  new (message?: string, ...args: ReadonlyArray<unknown>): Error;
}

export interface CursorSdkModule {
  readonly Agent: AgentStatic;
  readonly Cursor: {
    configure(options: CursorConfigureOptions): void;
    readonly auth: {
      login(options: SdkLoginOptions): Promise<SdkLoginResult>;
    };
  };
  readonly createAgentPlatform: (options?: {
    readonly workspaceRef?: string;
    readonly localStore?: unknown;
  }) => Promise<CursorAgentPlatform>;
  readonly JsonlLocalAgentStore: new (workspace: string) => CursorLocalAgentStore;
  readonly AuthenticationError: CursorSdkErrorCtor;
  readonly ConfigurationError: CursorSdkErrorCtor;
  readonly CursorSdkError: CursorSdkErrorCtor;
  readonly InMemoryCredentialStore: new () => SdkCredentialStore;
}

export interface CursorSqliteStore {
  dispose(): Promise<void>;
  readonly [key: string]: unknown;
}

export interface CursorSqliteModule {
  readonly SqliteLocalAgentStore: {
    open(options: {
      readonly workspaceRef: string;
      readonly stateRoot?: string;
    }): Promise<CursorSqliteStore>;
  };
}
