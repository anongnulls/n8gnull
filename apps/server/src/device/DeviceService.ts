import {
  type DeviceActionInput,
  type DeviceCloseInput,
  type DeviceConfigureInput,
  type DeviceDetail,
  type DeviceDetailInput,
  type DeviceEasAccount,
  DeviceEasAccountError,
  type DeviceEasAccountInput,
  type DeviceError,
  DeviceHostId,
  type DeviceHostSummary,
  type DeviceId,
  type DeviceOpenInput,
  DeviceOperationError,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceShutdownInput,
  type DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  type DeviceSimlockIdentityInput,
  type DeviceSummary,
  type SshDeviceHostConfig,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export const DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub";

export interface DeviceScreenshot {
  readonly mimeType?: string;
  readonly png: Uint8Array;
  readonly device: DeviceSummary;
  readonly width?: number;
  readonly height?: number;
}

export interface DeviceReadiness {
  readonly ready: boolean;
  readonly [key: string]: unknown;
}

export interface DeviceAgentReadiness extends DeviceReadiness {
  readonly [key: string]: unknown;
}

export class DeviceHostAmbiguousError extends Schema.TaggedError<DeviceHostAmbiguousError>()(
  "DeviceHostAmbiguousError",
  {
    deviceId: Schema.String,
    hosts: Schema.Array(Schema.Struct({ id: DeviceHostId, label: Schema.optional(Schema.String) })),
  },
) {
  override get message() {
    return `Device ${this.deviceId} is ambiguous.`;
  }
}

export class DeviceOnOtherHostError extends Schema.TaggedError<DeviceOnOtherHostError>()(
  "DeviceOnOtherHostError",
  {
    deviceId: Schema.String,
    host: Schema.Struct({ id: DeviceHostId, label: Schema.optional(Schema.String) }),
    hosts: Schema.Array(Schema.Struct({ id: DeviceHostId, label: Schema.optional(Schema.String) })),
  },
) {
  override get message() {
    return `Device ${this.deviceId} is on another host.`;
  }
}

export class DeviceListFailedError extends Schema.TaggedError<DeviceListFailedError>()(
  "DeviceListFailedError",
  { deviceId: Schema.String },
) {
  override get message() {
    return `Device ${this.deviceId} unavailable (device cloud/Expo/Simlock is disabled in n8gnull).`;
  }
}

export const isDeviceListFailedError = Schema.is(DeviceListFailedError);

const EMPTY_STATE = {
  hosts: [],
  devices: [],
  sessions: [],
} as unknown as DeviceServiceState;

const disabledOp = (operation: string) =>
  Effect.fail(
    new DeviceOperationError({
      operation,
      reason: "request_failed",
      cause: `Device operation '${operation}' is permanently disabled in n8gnull.`,
    }),
  );

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly testHost: (
      config: SshDeviceHostConfig,
    ) => Effect.Effect<DeviceHostSummary, DeviceError>;
    readonly easAccount: (
      input: DeviceEasAccountInput,
    ) => Effect.Effect<DeviceEasAccount, DeviceEasAccountError>;
    readonly simlockIdentity: (
      input: DeviceSimlockIdentityInput,
    ) => Effect.Effect<DeviceSimlockIdentity, DeviceSimlockIdentityError>;
    readonly agentTarget: (input: {
      threadId: ThreadId;
      hostId: DeviceHostId;
      deviceId: DeviceId;
    }) => Effect.Effect<
      {
        readonly agentDeviceId: string | null;
        readonly session: string;
        readonly args: ReadonlyArray<string>;
        readonly installDirectory?: string | undefined;
      },
      DeviceError
    >;
    readonly agentLauncher: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
      readonly targetArgs: ReadonlyArray<string>;
    }) => Effect.Effect<Option.Option<string>, DeviceError>;
    readonly state: Effect.Effect<DeviceServiceState>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<DeviceServiceState>, never, Scope.Scope>;
    readonly configure: (
      input: DeviceConfigureInput,
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly list: Effect.Effect<DeviceServiceState, DeviceError>;
    readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly inspect: Effect.Effect<DeviceServiceState>;
    readonly retryHost: (hostId: DeviceHostId) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly open: (
      input: DeviceOpenInput,
      context?: unknown,
    ) => Effect.Effect<DeviceSession, DeviceError>;
    readonly close: (input: DeviceCloseInput) => Effect.Effect<void, DeviceError>;
    readonly shutdown: (input: DeviceShutdownInput) => Effect.Effect<void, DeviceError>;
    readonly detail: (input: DeviceDetailInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly action: (input: DeviceActionInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly screenshot: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<DeviceScreenshot, DeviceError>;
    readonly locateDevice: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSummary>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError | DeviceListFailedError
    >;
    readonly locateSession: (input: {
      readonly threadId: ThreadId;
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSession>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError
    >;
    readonly readiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness, DeviceError>;
    readonly readinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceReadiness | null, DeviceError>;
    readonly agentReadinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceAgentReadiness | null, DeviceError>;
    readonly currentReadiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness | null>;
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    readonly agentClaims: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    readonly releaseIdleClaim: (
      claim: DeviceSession,
      idle: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean, DeviceError>;
  }
>()("t3/device/DeviceService") {}

export interface AgentDeviceLaunchers {
  readonly bind: (input: {
    readonly session: string;
    readonly targetArgs: ReadonlyArray<string>;
  }) => Effect.Effect<string, DeviceError>;
  readonly prune: (live: ReadonlySet<string>) => Effect.Effect<void>;
  readonly release?: (launcher: string) => Effect.Effect<void>;
}

export const make = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<DeviceServiceState>();
  return DeviceService.of({
    testHost: Effect.fn("DeviceService.testHost")(() => disabledOp("testHost")),
    easAccount: Effect.fn("DeviceService.easAccount")(() =>
      Effect.fail(
        new DeviceEasAccountError({
          reason: "Expo / EAS is permanently disabled in n8gnull.",
        }),
      ),
    ),
    simlockIdentity: Effect.fn("DeviceService.simlockIdentity")(() =>
      Effect.fail(
        new DeviceSimlockIdentityError({
          reason: "Simlock is permanently disabled in n8gnull.",
        }),
      ),
    ),
    agentTarget: Effect.fn("DeviceService.agentTarget")(() => disabledOp("agentTarget")),
    agentLauncher: Effect.fn("DeviceService.agentLauncher")(() => Effect.succeedNone),
    state: Effect.succeed(EMPTY_STATE),
    subscribe: PubSub.subscribe(pubsub),
    configure: Effect.fn("DeviceService.configure")(() => Effect.succeed(EMPTY_STATE)),
    list: Effect.succeed(EMPTY_STATE),
    updateTool: Effect.fn("DeviceService.updateTool")(() => Effect.succeed(EMPTY_STATE)),
    inspect: Effect.succeed(EMPTY_STATE),
    retryHost: Effect.fn("DeviceService.retryHost")(() => Effect.succeed(EMPTY_STATE)),
    open: Effect.fn("DeviceService.open")(() => disabledOp("open")),
    close: Effect.fn("DeviceService.close")(() => Effect.void),
    shutdown: Effect.fn("DeviceService.shutdown")(() => Effect.void),
    detail: Effect.fn("DeviceService.detail")(() => disabledOp("detail")),
    action: Effect.fn("DeviceService.action")(() => disabledOp("action")),
    screenshot: Effect.fn("DeviceService.screenshot")(() => disabledOp("screenshot")),
    locateDevice: Effect.fn("DeviceService.locateDevice")(() => Effect.succeedNone),
    locateSession: Effect.fn("DeviceService.locateSession")(() => Effect.succeedNone),
    readiness: Effect.fn("DeviceService.readiness")(() => disabledOp("readiness")),
    readinessIfSupported: Effect.fn("DeviceService.readinessIfSupported")(() =>
      Effect.succeed(null),
    ),
    agentReadinessIfSupported: Effect.fn("DeviceService.agentReadinessIfSupported")(() =>
      Effect.succeed(null),
    ),
    currentReadiness: Effect.fn("DeviceService.currentReadiness")(() => Effect.succeed(null)),
    sessionsForThread: Effect.fn("DeviceService.sessionsForThread")(() => Effect.succeed([])),
    agentClaims: Effect.fn("DeviceService.agentClaims")(() => Effect.succeed([])),
    releaseIdleClaim: Effect.fn("DeviceService.releaseIdleClaim")(() => Effect.succeed(false)),
  });
});

export const layer = Layer.effect(DeviceService, make);

export const stateStream = (service: DeviceService["Service"]): Stream.Stream<DeviceServiceState> =>
  Stream.fromEffect(service.state);
