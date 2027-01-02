import {
  toAppError,
  createAppErrorHandler,
  isExpectedCanopyProxyAppError,
  type AppErrorHandler,
  type AppErrorReport,
  type AppErrorReportOptions,
  type AppErrorRecord,
  type AppErrorThrownType,
} from '@canopy/protocol/app-errors';
import {
  APP_ERROR_CAP_POSTHOG_EVENT,
  APP_ERROR_POSTHOG_EVENT,
  APP_ERROR_VIEW_POSTHOG_EVENT,
  appErrorException,
  buildAppErrorPostHogProperties,
} from '../app-error-telemetry';
import { loadRequiredNodeModule } from '@canopy/desktop-shared/node/lib/packaged-module-loader';
import { basename } from 'node:path';
import { readMainCrash } from '../node/crash-dumps/minidump';
import {
  isMainCrashDumpName,
  type MainCrashCapturePolicy,
} from './crash-dumps/delivery';
import {
  registerNodeInstrumentationDelegate,
  type DesktopPostHogCapturePolicy,
} from '../node';
import type { PostHog } from 'posthog-node';
import type * as PostHogNodeModule from 'posthog-node';
import type {
  PostHogInstallLaunch,
  PostHogSessionState,
} from '@canopy/execution-engine/types/observability';
import { createPostHogSessionStore } from '../posthog-session';
import { sanitizePostHogEvent } from '../posthog-privacy';
import { tagMainExceptionFrames } from './main-sourcemaps';
import {
  getDesktopInstrumentationConfig,
  getPostHogInstrumentationReadiness,
} from '../config';
import { sanitizeInstrumentationContext } from '../privacy';
import {
  createPostHogAccountTracker,
  type PostHogAccountSource,
  type PostHogAccountTracker,
} from '../posthog-account';
import {
  readPostHogPlatformProperties,
  type PostHogHostPlatform,
  type PostHogPlatformProperties,
} from './posthog-platform';
import {
  createPostHogOperationTracker,
  isDesktopPostHogOperationEvent,
  type DesktopOperationName,
  type DesktopOperationOutcome,
  type PostHogOperationEvent,
} from '../operations';
import type {
  DesktopInstrumentationContext,
  DesktopInstrumentationErrorOptions,
  DesktopInstrumentationFailureReason,
  DesktopInstrumentationInitResult,
  DesktopInstrumentationOperationOptions,
} from '../types';
export {
  createForeignCrashDumpFilter,
  hasWin32ShortNameComponent,
} from '../node/crash-dumps/foreign-dump-filter';
export type { CrashDumpClassification } from '../node/crash-dumps/foreign-dump-filter';
export {
  createMainCrashAnnotation,
  createMainCrashDeliveryReceipts,
  resolveMainCrashCapturePolicy,
  type MainCrashAnnotation,
  type MainCrashCapturePolicy,
} from './crash-dumps/delivery';
export {
  MAIN_CRASH_ELIGIBLE_ANNOTATION,
  readMinidumpExecutablePath,
} from '../node/crash-dumps/minidump';

export async function capturePreviousMainCrash(
  dumpPath: string,
  policy: () => MainCrashCapturePolicy,
  onAcknowledged?: () => void,
): Promise<'discard' | 'delivered' | 'retry'> {
  if (!posthogNativeCrashDeliveryEnabled || policy() !== 'allow')
    return 'retry';
  const dumpId = basename(dumpPath);
  if (!isMainCrashDumpName(dumpId)) return 'discard';
  if (!posthogErrorsCaptureEnabled) return 'retry';
  const epoch = posthogErrorsEpoch;
  const crash = await readMainCrash(dumpPath).catch(() => null);
  if (policy() !== 'allow' || crash === null) return 'retry';
  if (!crash) return 'discard';
  if (
    !posthogErrorsCaptureEnabled ||
    epoch !== posthogErrorsEpoch ||
    posthogShutdownRequested ||
    posthogShutdown
  )
    return 'retry';

  const client = posthog;
  const uuid = dumpId.slice(0, -'.dmp'.length).toLowerCase();
  if (!client || crashDeliveries.has(uuid)) return 'retry';

  let blocked = false;
  const delivery: MainCrashDelivery = {
    status: 'pending',
    timestamp: crash.timestamp,
    onAcknowledged,
    canSend(): boolean {
      if (blocked) return false;
      try {
        if (policy() === 'allow') return true;
      } catch {}
      blocked = true;
      return false;
    },
  };
  crashDeliveries.set(uuid, delivery);
  try {
    const error = new Error('Native main-process crash');
    error.name = 'NativeMainProcessCrash';
    error.stack = error.toString();
    if (
      !delivery.canSend() ||
      !sendDesktopPostHogException(
        error,
        { crash_app_version: crash.version, crash_dump_id: dumpId },
        'instrumentation',
        uuid,
      )
    )
      return 'retry';
    await client.flush().catch(() => undefined);
    if (delivery.status === 'receipt-failed')
      throw new Error('Could not persist native crash delivery receipt');
    return delivery.status === 'acknowledged' ? 'delivered' : 'retry';
  } finally {
    crashDeliveries.delete(uuid);
  }
}

export async function capturePreviousMainCrashes(
  dumpPaths: readonly string[],
  policy: () => MainCrashCapturePolicy,
  onDelivered?: (dumpName: string) => void,
): Promise<boolean> {
  let finished = true;
  const delivered = new Set<string>();
  for (const dumpPath of dumpPaths) {
    if (policy() !== 'allow') return false;
    const dumpName = basename(dumpPath).toLowerCase();
    if (delivered.has(dumpName)) continue;
    const outcome = await capturePreviousMainCrash(dumpPath, policy, () =>
      onDelivered?.(dumpName),
    );
    if (outcome === 'retry') finished = false;
    if (outcome === 'delivered') delivered.add(dumpName);
  }
  return finished && policy() === 'allow';
}

function safelyInvoke(callback: () => void): void {
  try {
    callback();
  } catch {}
}

const posthogOperations = createPostHogOperationTracker({
  appVersion: getDesktopInstrumentationConfig().appVersion,
});

function forwardPostHogOperation(
  name: DesktopOperationName,
  outcome: DesktopOperationOutcome,
  options: DesktopInstrumentationOperationOptions | undefined,
): void {
  safelyInvoke(() => {
    const operation = posthogOperations.finish(
      name,
      outcome,
      'background',
      options,
    );
    if (!operation) return;
    forwardGatedPostHogEvent(operation);
  });
}

function isPostHogErrorEvent(event: string): boolean {
  return (
    event === '$exception' ||
    event === APP_ERROR_POSTHOG_EVENT ||
    event === APP_ERROR_VIEW_POSTHOG_EVENT ||
    event === APP_ERROR_CAP_POSTHOG_EVENT
  );
}

function isPostHogFlagGatedProductEvent(event: string): boolean {
  return (
    isDesktopPostHogOperationEvent(event) ||
    event === 'memory:local_turn_end' ||
    event.startsWith('bots:') ||
    event === '$set'
  );
}

function postHogEpochFor(event: string): number {
  if (isPostHogErrorEvent(event)) return posthogErrorsEpoch;
  return isPostHogFlagGatedProductEvent(event)
    ? posthogEventsEpoch
    : posthogLaunchEventsEpoch;
}

function forwardGatedPostHogEvent(operation: PostHogOperationEvent): void {
  if (
    !(isPostHogErrorEvent(operation.event)
      ? posthogErrorsCaptureEnabled
      : posthogEventsCaptureEnabled) ||
    posthogInitializationUnavailable ||
    posthogShutdownRequested
  )
    return;
  if (!posthog || !posthogAnonymousId) {
    if (pendingPostHogOperations.length >= MAX_PENDING_POSTHOG_OPERATIONS) {
      pendingPostHogOperations.shift();
    }
    pendingPostHogOperations.push(operation);
    return;
  }
  captureDesktopPostHogOperation(operation);
}

export function startDesktopOperation(
  name: DesktopOperationName,
  options?: DesktopInstrumentationOperationOptions,
): void {
  safelyInvoke(() =>
    posthogOperations.start(
      name,
      options,
      isDesktopPostHogOperationCaptureEnabled(),
    ),
  );
}

export function succeedDesktopOperation(
  name: DesktopOperationName,
  options?: DesktopInstrumentationOperationOptions,
): void {
  forwardPostHogOperation(name, { status: 'success' }, options);
}

export function failDesktopOperation(
  name: DesktopOperationName,
  failureReason: DesktopInstrumentationFailureReason,
  options?: DesktopInstrumentationOperationOptions,
): void {
  forwardPostHogOperation(name, { status: 'failure', failureReason }, options);
}

export function captureDesktopInstrumentationError(
  error: unknown,
  options?: DesktopInstrumentationErrorOptions,
): void {
  safelyInvoke(() => captureDesktopPostHogException(error, options?.context));
}

export async function flushDesktopInstrumentation(): Promise<void> {
  await flushDesktopPostHog();
}

let posthog: PostHog | undefined;
let posthogAnonymousId: string | undefined;
let posthogInitialization:
  | Promise<DesktopInstrumentationInitResult>
  | undefined;
let posthogShutdown: Promise<void> | undefined;
let posthogShutdownRequested = false;
const posthogSessionStore = createPostHogSessionStore();
let posthogPlatformProperties: PostHogPlatformProperties = {};
let posthogEventsCaptureEnabled = false;
let posthogErrorsCaptureEnabled = false;
let posthogNativeCrashDeliveryEnabled = false;
let posthogLaunchEventsCaptureEnabled = false;
let posthogInitializationUnavailable = false;
let posthogEventsEpoch = 0;
let posthogLaunchEventsEpoch = 0;
let posthogErrorsEpoch = 0;
let posthogAppStartCaptured = false;
let posthogInstallLaunch: PostHogInstallLaunch | undefined;
let posthogInstallLaunchRead = false;
let posthogLifecycle: Promise<void> = Promise.resolve();
const POSTHOG_OPERATION_EPOCH_KEY = '__canopy_operation_epoch';
const MAX_PENDING_POSTHOG_OPERATIONS = 100;
const pendingPostHogOperations: PostHogOperationEvent[] = [];
const POSTHOG_INITIALIZATION_SHUTDOWN_TIMEOUT_MS = 5_000;
let posthogCaptureFlagKnown = false;
interface PendingPostHogException {
  error: unknown;
  context: DesktopInstrumentationContext | undefined;
}
const MAX_PENDING_POSTHOG_EXCEPTIONS = 20;
type MainExceptionKind = 'instrumentation' | 'handled';
const pendingPostHogExceptions: Record<
  MainExceptionKind,
  PendingPostHogException[]
> = {
  instrumentation: [],
  handled: [],
};

function clearPendingPostHogExceptions(): void {
  pendingPostHogExceptions.instrumentation.length = 0;
  pendingPostHogExceptions.handled.length = 0;
}
const MAX_POSTHOG_EXCEPTIONS_PER_WINDOW = 100;
let posthogExceptionsSent = 0;
let posthogExceptionsDroppedOverCap = 0;
const POSTHOG_CAP_WINDOW_MS = 60 * 60 * 1000;
let posthogCapWindowStartedAt = 0;
const posthogCapsReportedInWindow = new Set<'exception' | 'app_error'>();

interface MainCrashDelivery {
  status: 'pending' | 'acknowledged' | 'receipt-failed';
  readonly timestamp?: Date;
  readonly onAcknowledged?: () => void;
  canSend(): boolean;
}

const crashDeliveries = new Map<string, MainCrashDelivery>();

async function sendPostHogRequest(
  url: string,
  options: Parameters<typeof fetch>[1] & {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  },
): Promise<Response> {
  if (!url.endsWith('/batch/')) {
    return fetch(url, options);
  }
  if (typeof options.body !== 'string') {
    return new Response('{}', { status: 200 });
  }
  let send: Promise<Response>;
  try {
    const payload: unknown = JSON.parse(options.body);
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !('batch' in payload) ||
      !Array.isArray(payload.batch)
    ) {
      return new Response('{}', { status: 200 });
    }
    const batch: unknown[] = payload.batch;
    const allowed = batch.flatMap((message) => {
      if (
        typeof message !== 'object' ||
        message === null ||
        !('event' in message) ||
        typeof message.event !== 'string'
      )
        return [];
      const permitted = isPostHogErrorEvent(message.event)
        ? posthogErrorsCaptureEnabled
        : isPostHogFlagGatedProductEvent(message.event)
          ? posthogEventsCaptureEnabled
          : posthogLaunchEventsCaptureEnabled;
      if (
        !permitted ||
        !('properties' in message) ||
        typeof message.properties !== 'object' ||
        message.properties === null ||
        !(POSTHOG_OPERATION_EPOCH_KEY in message.properties) ||
        message.properties[POSTHOG_OPERATION_EPOCH_KEY] !==
          postHogEpochFor(message.event)
      )
        return [];
      if (
        message.event === '$set' &&
        (!('email_domain' in message.properties) ||
          message.properties.email_domain !== posthogAccount?.domain)
      )
        return [];
      if (
        message.event === '$exception' &&
        'crash_dump_id' in message.properties
      ) {
        const delivery =
          'uuid' in message && typeof message.uuid === 'string'
            ? crashDeliveries.get(message.uuid)
            : undefined;
        if (!delivery || delivery.status !== 'pending' || !delivery.canSend())
          return [];
      }
      const properties = { ...message.properties };
      delete properties[POSTHOG_OPERATION_EPOCH_KEY];
      return [{ ...message, properties }];
    });
    if (allowed.length === 0) return new Response('{}', { status: 200 });
    send = fetch(url, {
      ...options,
      body: JSON.stringify({ ...payload, batch: allowed }),
    }).then((response) => {
      if (response.ok && crashDeliveries.size > 0) {
        for (const message of allowed) {
          if (
            message.event !== '$exception' ||
            !('uuid' in message) ||
            typeof message.uuid !== 'string'
          )
            continue;
          const delivery = crashDeliveries.get(message.uuid);
          if (!delivery || delivery.status !== 'pending') continue;
          delivery.status = 'acknowledged';
          try {
            delivery.onAcknowledged?.();
          } catch {
            delivery.status = 'receipt-failed';
          }
        }
      }
      return response;
    });
  } catch {
    return new Response('{}', { status: 200 });
  }
  return send;
}

export type { DesktopPostHogCapturePolicy };

export function setDesktopPostHogCapturePolicy(
  policy: DesktopPostHogCapturePolicy,
): void {
  posthogCaptureFlagKnown = true;
  const eventsNarrowed = posthogEventsCaptureEnabled && !policy.events;
  const launchEventsNarrowed =
    posthogLaunchEventsCaptureEnabled && !policy.launchEvents;
  posthogEventsCaptureEnabled = policy.events;
  posthogLaunchEventsCaptureEnabled = policy.launchEvents;
  posthogErrorsCaptureEnabled = policy.errors;
  if (launchEventsNarrowed) posthogLaunchEventsEpoch += 1;
  if (eventsNarrowed || launchEventsNarrowed || !policy.events) {
    posthogOperations.discardAcquisitionStarts();
    if (eventsNarrowed) posthogEventsEpoch += 1;
    removePendingPostHogOperations((event) => !isPostHogErrorEvent(event));
  }
  if (!policy.errors) {
    mainAppErrorHandler?.dispose();
    mainAppErrorHandler = undefined;
    posthogErrorsEpoch += 1;
    removePendingPostHogOperations(isPostHogErrorEvent);
    clearPendingPostHogExceptions();
  }
  if (policy.launchEvents) captureDesktopPostHogAppStart();
  if (policy.events) publishPostHogAccount();
  if (policy.errors) drainPendingPostHogExceptions();
}

function removePendingPostHogOperations(
  matches: (event: string) => boolean,
): void {
  const kept = pendingPostHogOperations.filter(
    (operation) => !matches(operation.event),
  );
  pendingPostHogOperations.length = 0;
  pendingPostHogOperations.push(...kept);
}

export function isDesktopPostHogOperationCaptureEnabled(): boolean {
  return Boolean(
    posthogEventsCaptureEnabled &&
    posthog &&
    posthogAnonymousId &&
    !posthogInitializationUnavailable &&
    !posthogShutdownRequested &&
    !posthogShutdown,
  );
}

let posthogAccount: PostHogAccountTracker | undefined;
let publishedPostHogAccountDomain: string | null | undefined;
let publishedPostHogAccountEpoch: number | undefined;

export async function getDesktopPostHogEmailDomain(): Promise<string | null> {
  await posthogAccount?.ready;
  return posthogAccount?.domain ?? null;
}

function publishPostHogAccount(): void {
  const domain = posthogAccount?.domain;
  if (
    !posthogEventsCaptureEnabled ||
    domain === undefined ||
    !posthog ||
    !posthogAnonymousId ||
    posthogShutdownRequested ||
    (domain === publishedPostHogAccountDomain &&
      posthogEventsEpoch === publishedPostHogAccountEpoch)
  )
    return;
  captureDesktopPostHogEvent('$set');
  publishedPostHogAccountDomain = domain;
  publishedPostHogAccountEpoch = posthogEventsEpoch;
}

export function getDesktopPostHogSession(): PostHogSessionState {
  return posthogSessionStore.get();
}

export function adoptDesktopPostHogSession(
  proposal: PostHogSessionState,
): PostHogSessionState {
  return posthogSessionStore.adopt(proposal);
}

export function carryDesktopPostHogSession(
  state: PostHogSessionState,
): PostHogSessionState {
  return posthogSessionStore.carry(state);
}

export function initializePostHogMain(
  getAnonymousId: () => Promise<string>,
  accountSource?: PostHogAccountSource,
  getInstallLaunch?: () => Promise<PostHogInstallLaunch>,
  getHostPlatform?: () => PostHogHostPlatform,
): Promise<DesktopInstrumentationInitResult> {
  const lifecycle = posthogLifecycle;
  return (posthogInitialization ??=
    (async (): Promise<DesktopInstrumentationInitResult> => {
      await lifecycle;
      try {
        const result = await initializePostHogMainClient(
          getAnonymousId,
          accountSource,
          getInstallLaunch,
          getHostPlatform,
        );
        posthogInitializationUnavailable = !result.enabled;
        return result;
      } finally {
        pendingPostHogOperations.length = 0;
        if (posthogInitializationUnavailable) clearPendingPostHogExceptions();
      }
    })());
}

async function initializePostHogMainClient(
  getAnonymousId: () => Promise<string>,
  accountSource?: PostHogAccountSource,
  getInstallLaunch?: () => Promise<PostHogInstallLaunch>,
  getHostPlatform?: () => PostHogHostPlatform,
): Promise<DesktopInstrumentationInitResult> {
  const config = getDesktopInstrumentationConfig();
  const readiness = getPostHogInstrumentationReadiness(config.posthog);
  if (!readiness.enabled)
    return {
      enabled: false,
      provider: 'posthog',
      reason: readiness.reason,
    };
  if (posthogShutdownRequested)
    return {
      enabled: false,
      provider: 'posthog',
      reason: 'shutdown',
    };
  let failureReason: DesktopInstrumentationInitResult['reason'] =
    'sdk_init_failed';
  try {
    posthogAccount = createPostHogAccountTracker(
      accountSource,
      publishPostHogAccount,
    );
    getDesktopPostHogSession();
    const id = await getAnonymousId();
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        id,
      )
    ) {
      failureReason = 'anonymous_id_unavailable';
      throw new Error('PostHog anonymous identity is unavailable');
    }
    if (!posthogInstallLaunchRead) {
      posthogInstallLaunchRead = true;
      posthogInstallLaunch = await readPostHogInstallLaunch(getInstallLaunch);
    }
    posthogPlatformProperties = readPostHogPlatformProperties(getHostPlatform);
    const sdk = loadRequiredNodeModule<typeof PostHogNodeModule>({
      moduleId: 'posthog-node',
      requireFrom: __filename,
      validate: (value): value is typeof PostHogNodeModule =>
        typeof value === 'object' &&
        value !== null &&
        'PostHog' in value &&
        typeof value.PostHog === 'function',
    });
    const captureMode = process.env.POSTHOG_CAPTURE_MODE ?? 'v0';
    posthog = new sdk.PostHog(readiness.config.projectKey, {
      host: readiness.config.host,
      disableGeoip: false,
      isServer: false,
      flushAt: 20,
      flushInterval: 5_000,
      disableCompression: true,
      fetch: sendPostHogRequest,
      requestTimeout: 5_000,
      enableExceptionAutocapture: false,
      before_send: (event): typeof event | null => {
        try {
          const delivery =
            event?.event === '$exception' && event.uuid
              ? crashDeliveries.get(event.uuid)
              : undefined;
          let outgoing =
            event && delivery?.timestamp
              ? {
                  ...event,
                  timestamp: delivery.timestamp,
                  properties: { ...event.properties, $ignore_sent_at: true },
                }
              : event;
          const exceptions: readonly unknown[] | undefined = Array.isArray(
            outgoing?.properties?.$exception_list,
          )
            ? outgoing.properties.$exception_list
            : undefined;
          const root = exceptions?.[0];
          if (
            outgoing?.event === '$exception' &&
            (outgoing.properties?.kind === 'main_uncaught_exception' ||
              outgoing.properties?.kind === 'main_unhandled_rejection') &&
            exceptions !== undefined &&
            typeof root === 'object' &&
            root !== null &&
            !Array.isArray(root)
          ) {
            const mechanism: unknown =
              'mechanism' in root ? root.mechanism : undefined;
            outgoing = {
              ...outgoing,
              properties: {
                ...outgoing.properties,
                $exception_list: [
                  {
                    ...root,
                    mechanism: {
                      ...(typeof mechanism === 'object' && mechanism !== null
                        ? mechanism
                        : {}),
                      handled: false,
                    },
                  },
                  ...exceptions.slice(1),
                ],
              },
            };
          }
          return sanitizePostHogEvent(
            outgoing?.event === '$exception'
              ? tagMainExceptionFrames(outgoing)
              : outgoing,
            { exceptionBuild: config },
          );
        } catch {
          return null;
        }
      },
    });
    posthogNativeCrashDeliveryEnabled = captureMode === 'v0';
    posthog.on('error', () => {});
    posthogAnonymousId = id;
    if (posthogShutdownRequested) {
      void shutdownDesktopPostHogClient();
      return {
        enabled: false,
        provider: 'posthog',
        reason: 'shutdown',
      };
    }
    captureDesktopPostHogAppStart();
    publishPostHogAccount();
    for (const operation of pendingPostHogOperations) {
      if (
        isPostHogErrorEvent(operation.event)
          ? posthogErrorsCaptureEnabled
          : posthogEventsCaptureEnabled
      )
        captureDesktopPostHogOperation(operation);
    }
    drainPendingPostHogExceptions();
    return { enabled: true, provider: 'posthog' };
  } catch {
    return { enabled: false, provider: 'posthog', reason: failureReason };
  }
}

function captureDesktopPostHogAppStart(): void {
  if (
    posthogAppStartCaptured ||
    !posthogLaunchEventsCaptureEnabled ||
    !posthog ||
    !posthogAnonymousId ||
    posthogShutdownRequested ||
    posthogShutdown
  )
    return;
  posthogAppStartCaptured = true;
  const config = getDesktopInstrumentationConfig();
  const installLaunch = posthogInstallLaunch;
  captureDesktopPostHogEvent('desktop:app_start', {
    ...(config.appVersion === undefined
      ? {}
      : { app_version: config.appVersion }),
    ...(config.releaseChannel === undefined
      ? {}
      : { release_channel: config.releaseChannel }),
    ...(installLaunch === undefined
      ? {}
      : {
          is_first_launch: installLaunch.isFirstLaunch,
          is_reinstall: installLaunch.isReinstall,
          ...(typeof installLaunch.isInvitedInstall === 'boolean'
            ? { is_invited_install: installLaunch.isInvitedInstall }
            : {}),
        }),
  });
}

async function readPostHogInstallLaunch(
  getInstallLaunch: (() => Promise<PostHogInstallLaunch>) | undefined,
): Promise<PostHogInstallLaunch | undefined> {
  if (!getInstallLaunch) return undefined;
  try {
    return await getInstallLaunch();
  } catch {
    return undefined;
  }
}

function captureDesktopPostHogOperation(
  operation: PostHogOperationEvent,
): void {
  captureDesktopPostHogEvent(operation.event, operation.properties);
}

export function captureDesktopPostHogEvent(
  event: string,
  context?: DesktopInstrumentationContext,
): void {
  if (
    !posthog ||
    !posthogAnonymousId ||
    posthogShutdownRequested ||
    posthogShutdown
  )
    return;
  const distinctId = posthogAnonymousId;
  safelyInvoke(() => {
    const domain =
      posthogEventsCaptureEnabled && event !== 'desktop:app_start'
        ? posthogAccount?.domain
        : undefined;
    const sanitized = sanitizePostHogEvent({
      properties: {
        ...sanitizeInstrumentationContext(context),
        ...posthogPlatformProperties,
        distinct_id: posthogAnonymousId,
        $session_id: getDesktopPostHogSession().sessionId,
        $process_person_profile: domain !== undefined,
        $is_identified: false,
        ...(domain !== undefined && {
          email_domain: domain,
          ...(event === '$set' && { $set: { email_domain: domain } }),
        }),
        [POSTHOG_OPERATION_EPOCH_KEY]: postHogEpochFor(event),
      },
    });
    posthog?.capture({ distinctId, event, properties: sanitized?.properties });
  });
}

function captureDesktopPostHogException(
  error: unknown,
  context: DesktopInstrumentationContext | undefined,
  kind: MainExceptionKind = 'instrumentation',
): void {
  if (
    posthogShutdownRequested ||
    posthogShutdown ||
    posthogInitializationUnavailable ||
    (posthogCaptureFlagKnown && !posthogErrorsCaptureEnabled)
  )
    return;
  if (!posthog || !posthogAnonymousId || !posthogErrorsCaptureEnabled) {
    const pending = pendingPostHogExceptions[kind];
    if (pending.length >= MAX_PENDING_POSTHOG_EXCEPTIONS) pending.shift();
    pending.push({ error, context });
    return;
  }
  sendDesktopPostHogException(error, context, kind);
}

function drainPendingPostHogExceptions(): void {
  if (!posthog || !posthogAnonymousId || !posthogErrorsCaptureEnabled) return;
  for (const kind of ['instrumentation', 'handled'] as const) {
    for (const { error, context } of pendingPostHogExceptions[kind].splice(0)) {
      sendDesktopPostHogException(error, context, kind);
    }
  }
}

function rollPostHogCapWindow(): void {
  const now = Date.now();
  const elapsed = now - posthogCapWindowStartedAt;
  if (elapsed >= 0 && elapsed < POSTHOG_CAP_WINDOW_MS) return;
  posthogCapWindowStartedAt = now;
  posthogCapsReportedInWindow.clear();
  posthogExceptionsSent = 0;
  posthogExceptionsDroppedOverCap = 0;
  mainAppErrorAdmissions = 0;
  mainAppErrorsDroppedOverCap = 0;
}

function reportPostHogCapReached(cap: 'exception' | 'app_error'): void {
  if (posthogCapsReportedInWindow.has(cap)) return;
  posthogCapsReportedInWindow.add(cap);
  forwardGatedPostHogEvent({
    event: APP_ERROR_CAP_POSTHOG_EVENT,
    properties: {
      cap_name: cap,
      dropped_exception_count: posthogExceptionsDroppedOverCap,
      dropped_app_error_count: mainAppErrorsDroppedOverCap,
      cap_window_ms: POSTHOG_CAP_WINDOW_MS,
      app_version: getDesktopInstrumentationConfig().appVersion,
    },
  });
}

function sendDesktopPostHogException(
  error: unknown,
  context: DesktopInstrumentationContext | undefined,
  kind: MainExceptionKind,
  uuid?: string,
): boolean {
  if (!posthog || !posthogAnonymousId) return false;
  if (kind === 'instrumentation') {
    rollPostHogCapWindow();
    if (posthogExceptionsSent >= MAX_POSTHOG_EXCEPTIONS_PER_WINDOW) {
      posthogExceptionsDroppedOverCap += 1;
      reportPostHogCapReached('exception');
      return false;
    }
    posthogExceptionsSent += 1;
  }
  const distinctId = posthogAnonymousId;
  const domain = posthogEventsCaptureEnabled
    ? posthogAccount?.domain
    : undefined;
  try {
    posthog.captureException(
      error,
      distinctId,
      {
        ...sanitizeInstrumentationContext(context),
        ...posthogPlatformProperties,
        $session_id: getDesktopPostHogSession().sessionId,
        $process_person_profile: domain !== undefined,
        $is_identified: false,
        ...(domain !== undefined && { email_domain: domain }),
        [POSTHOG_OPERATION_EPOCH_KEY]: posthogErrorsEpoch,
      },
      uuid,
    );
    return true;
  } catch {
    return false;
  }
}

async function flushDesktopPostHog(): Promise<void> {
  disposeMainAppErrorHandler();
  if (!posthogShutdownRequested && mainAppErrorsDroppedOverCap > 0) {
    // eslint-disable-next-line no-console
    console.warn(
      `PostHog app error cap reached; ${mainAppErrorsDroppedOverCap} main error records were not sent.`,
    );
  }
  if (!posthogShutdownRequested && posthogExceptionsDroppedOverCap > 0) {
    // eslint-disable-next-line no-console
    console.warn(
      `PostHog exception cap reached; ${posthogExceptionsDroppedOverCap} main-process exceptions were not sent.`,
    );
  }
  posthogShutdownRequested = true;
  posthogAccount?.dispose();
  await waitForPostHogInitializationDuringShutdown();
  await shutdownDesktopPostHogClient();
}

async function waitForPostHogInitializationDuringShutdown(): Promise<void> {
  const initialization = posthogInitialization;
  if (!initialization) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(
      finish,
      POSTHOG_INITIALIZATION_SHUTDOWN_TIMEOUT_MS,
    );
    void initialization.then(finish, finish);
  });
}

function shutdownDesktopPostHogClient(): Promise<void> {
  if (!posthog) return Promise.resolve();
  return (posthogShutdown ??= posthog.shutdown(5_000).catch(() => {}));
}

export function suspendPostHogMain(): Promise<void> {
  const initialization = posthogInitialization;
  posthogInitialization = undefined;
  posthogLifecycle = posthogLifecycle.then(async (): Promise<void> => {
    if (!initialization) return;
    await initialization.catch(() => undefined);
    if (posthogShutdownRequested) return;
    const client = posthog;
    posthogAccount?.dispose();
    posthogAccount = undefined;
    posthog = undefined;
    posthogNativeCrashDeliveryEnabled = false;
    posthogAnonymousId = undefined;
    posthogInitializationUnavailable = false;
    publishedPostHogAccountDomain = undefined;
    publishedPostHogAccountEpoch = undefined;
    pendingPostHogOperations.length = 0;
    clearPendingPostHogExceptions();
    await client?.shutdown(5_000).catch(() => {});
  });
  posthogLifecycle = posthogLifecycle.catch(() => undefined);
  return posthogLifecycle;
}

let mainAppErrorHandler: AppErrorHandler | undefined;
let mainAppErrorHandlerDisposed = false;
const MAX_MAIN_APP_ERROR_ADMISSIONS_PER_WINDOW = 100;
let mainAppErrorAdmissions = 0;
let mainAppErrorsDroppedOverCap = 0;

function captureMainAppError(
  record: AppErrorRecord,
  frames: readonly string[],
  thrownType?: AppErrorThrownType,
): void {
  if (
    !posthogErrorsCaptureEnabled ||
    posthogInitializationUnavailable ||
    posthogShutdownRequested ||
    posthogShutdown
  )
    return;
  rollPostHogCapWindow();
  if (mainAppErrorAdmissions >= MAX_MAIN_APP_ERROR_ADMISSIONS_PER_WINDOW) {
    mainAppErrorsDroppedOverCap++;
    reportPostHogCapReached('app_error');
    return;
  }
  mainAppErrorAdmissions++;
  const properties = buildAppErrorPostHogProperties(record);
  forwardGatedPostHogEvent({ event: APP_ERROR_POSTHOG_EVENT, properties });
  if (!record.isRepeatSummary && !isExpectedCanopyProxyAppError(record.error)) {
    captureDesktopPostHogException(
      appErrorException(record, frames),
      thrownType === undefined
        ? properties
        : { ...properties, thrown_type: thrownType },
      'handled',
    );
  }
}

function createMainAppErrorHandler(appVersion: string): AppErrorHandler {
  return createAppErrorHandler({
    host: 'main',
    appVersion,
    sinks: [],
    diagnosticSink: captureMainAppError,
    scheduler: {
      schedule(callback, delayMs): () => void {
        const timer = setTimeout(callback, delayMs);
        timer.unref();
        return (): void => clearTimeout(timer);
      },
    },
  });
}

const disposedMainAppErrorHandler: AppErrorHandler = {
  report(value, options): AppErrorReport | undefined {
    const error = toAppError(value, options);
    return error ? { error, disposition: 'none' } : undefined;
  },
  flush(): void {},
  dispose(): void {},
};

const captureDisabledMainAppErrorHandler: AppErrorHandler = {
  ...disposedMainAppErrorHandler,
  report(value, options): AppErrorReport | undefined {
    const report = disposedMainAppErrorHandler.report(value, options);
    if (!report || report.error.kind === 'input' || report.error.recordedBy)
      return report;
    return { ...report, error: { ...report.error, recordedBy: 'main' } };
  },
};

export function getMainAppErrorHandler(): AppErrorHandler {
  if (mainAppErrorHandlerDisposed)
    return mainAppErrorHandler ?? disposedMainAppErrorHandler;
  if (!posthogErrorsCaptureEnabled) return captureDisabledMainAppErrorHandler;
  if (!mainAppErrorHandler) {
    try {
      mainAppErrorHandler = createMainAppErrorHandler(
        getDesktopInstrumentationConfig().appVersion ?? 'unknown',
      );
    } catch {
      mainAppErrorHandler = createMainAppErrorHandler('unknown');
    }
  }
  return mainAppErrorHandler;
}

export function reportMainAppError(
  value: unknown,
  options?: AppErrorReportOptions,
): AppErrorReport | undefined {
  return getMainAppErrorHandler().report(value, options);
}

export function disposeMainAppErrorHandler(): void {
  if (mainAppErrorHandlerDisposed) return;
  mainAppErrorHandlerDisposed = true;
  mainAppErrorHandler?.dispose();
}

registerNodeInstrumentationDelegate({
  startDesktopOperation,
  succeedDesktopOperation,
  failDesktopOperation,
  captureDesktopInstrumentationError,
  setDesktopPostHogCapturePolicy,
  isDesktopPostHogOperationCaptureEnabled,
  getDesktopPostHogEmailDomain,
  getDesktopPostHogSession,
  adoptDesktopPostHogSession,
  carryDesktopPostHogSession,
  captureDesktopPostHogEvent,
  reportMainAppError,
});
