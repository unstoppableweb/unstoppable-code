// Node instrumentation entry for headless hosts and backend modules, beside
// `./electron/main` (CAN-4136). It exposes the pure-Node operation, error,
// session, and crash-dump inspection surface without importing Electron or
// PostHog. When the Electron main entry (`./electron/main`) is loaded in the
// same process, it registers itself as the active delegate so backend modules
// share Electron main's live PostHog and AppErrorHandler state seamlessly; in
// plain Node 24 hosts, calls fall back to the headless Node instrumentation
// implementation, which has no sink and so records nothing until a host wires
// its own `createNodeInstrumentation` sink.
// Portable telemetry policy, buffering and drain belong to CAN-4179.
import type { PostHogSessionState } from '@canopy/execution-engine/types/observability';
import {
  toAppError,
  type AppErrorHandler,
  type AppErrorReport,
  type AppErrorReportOptions,
} from '@canopy/protocol/app-errors';
import type { DesktopOperationName } from '../operations';
import { createPostHogSessionStore } from '../posthog-session';
import { redactText, sanitizeExternalInstrumentationContext } from '../privacy';
import type {
  DesktopInstrumentationContext,
  DesktopInstrumentationErrorOptions,
  DesktopInstrumentationFailureReason,
  DesktopInstrumentationOperationOptions,
} from '../types';

export {
  createForeignCrashDumpFilter,
  hasWin32ShortNameComponent,
  type CrashDumpClassification,
} from './crash-dumps/foreign-dump-filter';
export { readMinidumpExecutablePath } from './crash-dumps/minidump';
export type { MainCrashCapturePolicy } from './crash-dumps/types';

export type NodeInstrumentationRecord =
  | {
      kind: 'operation_started' | 'operation_succeeded';
      name: DesktopOperationName;
      operationKey?: string;
      context?: DesktopInstrumentationContext;
    }
  | {
      kind: 'operation_failed';
      name: DesktopOperationName;
      failureReason: DesktopInstrumentationFailureReason;
      operationKey?: string;
      context?: DesktopInstrumentationContext;
    }
  | {
      kind: 'error';
      message: string;
      context?: DesktopInstrumentationContext;
    };

export interface NodeInstrumentationOptions {
  /** Receives every redacted record. Without one, records are dropped. */
  sink?: (record: NodeInstrumentationRecord) => void;
}

export interface NodeInstrumentation {
  startOperation(
    name: DesktopOperationName,
    options?: DesktopInstrumentationOperationOptions,
  ): void;
  succeedOperation(
    name: DesktopOperationName,
    options?: DesktopInstrumentationOperationOptions,
  ): void;
  failOperation(
    name: DesktopOperationName,
    failureReason: DesktopInstrumentationFailureReason,
    options?: DesktopInstrumentationOperationOptions,
  ): void;
  captureError(
    error: unknown,
    options?: DesktopInstrumentationErrorOptions,
  ): void;
}

export interface DesktopPostHogCapturePolicy {
  /** LaunchDarkly capture flag ∧ effective Usage analytics. */
  events: boolean;
  /** LaunchDarkly capture flag ∧ effective Error reports. */
  errors: boolean;
  /**
   * Effective Usage analytics alone, for launch events such as
   * `desktop:app_start` that the LaunchDarkly kill switch does not gate.
   */
  launchEvents: boolean;
}

export interface NodeInstrumentationDelegate {
  startDesktopOperation(
    name: DesktopOperationName,
    options?: DesktopInstrumentationOperationOptions,
  ): void;
  succeedDesktopOperation(
    name: DesktopOperationName,
    options?: DesktopInstrumentationOperationOptions,
  ): void;
  failDesktopOperation(
    name: DesktopOperationName,
    failureReason: DesktopInstrumentationFailureReason,
    options?: DesktopInstrumentationOperationOptions,
  ): void;
  captureDesktopInstrumentationError(
    error: unknown,
    options?: DesktopInstrumentationErrorOptions,
  ): void;
  setDesktopPostHogCapturePolicy(policy: DesktopPostHogCapturePolicy): void;
  isDesktopPostHogOperationCaptureEnabled(): boolean;
  getDesktopPostHogEmailDomain(): Promise<string | null>;
  getDesktopPostHogSession(): PostHogSessionState;
  adoptDesktopPostHogSession(
    proposal: PostHogSessionState,
  ): PostHogSessionState;
  carryDesktopPostHogSession(state: PostHogSessionState): PostHogSessionState;
  captureDesktopPostHogEvent(
    event: string,
    context?: DesktopInstrumentationContext,
  ): void;
  reportMainAppError(
    value: unknown,
    options?: AppErrorReportOptions,
  ): AppErrorReport | undefined;
}

function operationFields(
  options: DesktopInstrumentationOperationOptions | undefined,
): { operationKey?: string; context?: DesktopInstrumentationContext } {
  const context = sanitizeExternalInstrumentationContext(options?.context);
  return {
    ...(options?.operationKey === undefined
      ? {}
      : { operationKey: options.operationKey }),
    ...(context === undefined ? {} : { context }),
  };
}

export function createNodeInstrumentation(
  options: NodeInstrumentationOptions = {},
): NodeInstrumentation {
  const emit = (build: () => NodeInstrumentationRecord): void => {
    const sink = options.sink;
    if (!sink) return;
    try {
      sink(build());
    } catch {
      // Instrumentation must never affect the host path.
    }
  };
  return {
    startOperation: (name, operationOptions): void => {
      emit(() => ({
        kind: 'operation_started',
        name,
        ...operationFields(operationOptions),
      }));
    },
    succeedOperation: (name, operationOptions): void => {
      emit(() => ({
        kind: 'operation_succeeded',
        name,
        ...operationFields(operationOptions),
      }));
    },
    failOperation: (name, failureReason, operationOptions): void => {
      emit(() => ({
        kind: 'operation_failed',
        name,
        failureReason,
        ...operationFields(operationOptions),
      }));
    },
    captureError: (error, errorOptions): void => {
      emit(() => {
        const context = sanitizeExternalInstrumentationContext(
          errorOptions?.context,
        );
        return {
          kind: 'error',
          message: redactText(
            error instanceof Error ? error.message : String(error),
          ),
          ...(context === undefined ? {} : { context }),
        };
      });
    },
  };
}

let activeDelegate: NodeInstrumentationDelegate | undefined;
const defaultNodeInstrumentation: NodeInstrumentation =
  createNodeInstrumentation();
const headlessSessionStore = createPostHogSessionStore();
let warnedHeadlessInElectronMain = false;
/** Latest policy set before a delegate registered; replayed on registration. */
let pendingCapturePolicy: DesktopPostHogCapturePolicy | undefined;

const headlessAppErrorHandler: AppErrorHandler = {
  report(
    value: unknown,
    options?: AppErrorReportOptions,
  ): AppErrorReport | undefined {
    const error = toAppError(value, options);
    if (!error) return undefined;
    const context: DesktopInstrumentationContext = {
      ...(options?.source === undefined ? {} : { source: options.source }),
      ...(options?.surface === undefined ? {} : { surface: options.surface }),
    };
    defaultNodeInstrumentation.captureError(value, {
      ...(Object.keys(context).length === 0 ? {} : { context }),
    });
    // The headless instrumentation has no sink, so nothing recorded this error:
    // leave `recordedBy` unset so a downstream handler can still capture it.
    return { error, disposition: 'none' };
  },
  flush(): void {},
  dispose(): void {},
};

/**
 * `./electron/main` registers itself as a side effect of being evaluated, so a
 * backend module that reports before that happens, or in an Electron main that
 * never loads it, silently takes the sink-less headless path. Say so once.
 */
function warnIfHeadlessInElectronMain(
  dropped = 'used its headless fallback',
): void {
  if (
    warnedHeadlessInElectronMain ||
    activeDelegate ||
    !process.versions.electron ||
    !('type' in process && process.type === 'browser')
  )
    return;
  warnedHeadlessInElectronMain = true;
  process.emitWarning(
    `desktop-instrumentation/node ${dropped} in Electron main before ./electron/main registered; import ./electron/main earlier in the main entry.`,
    'DesktopInstrumentationDelegateWarning',
  );
}

/**
 * Registers the host's live instrumentation implementation (for example
 * `./electron/main` in Electron main) so backend modules importing this Node
 * entry share the host's telemetry client and error handler.
 */
export function registerNodeInstrumentationDelegate(
  delegate: NodeInstrumentationDelegate | undefined,
): void {
  if (!delegate) {
    activeDelegate = undefined;
    return;
  }
  // Registration must never fail the importing module, so each carry-over
  // step is guarded. A step that fails keeps its state for a later attempt;
  // one that succeeds is cleared so a re-registration cannot replay it over
  // newer live state.
  activeDelegate = delegate;
  const headless = headlessSessionStore.peek();
  if (headless) {
    try {
      delegate.carryDesktopPostHogSession(headless);
      headlessSessionStore.clear();
    } catch (error) {
      warnReplayFailure('session', error);
    }
  }
  if (pendingCapturePolicy) {
    try {
      delegate.setDesktopPostHogCapturePolicy(pendingCapturePolicy);
      pendingCapturePolicy = undefined;
    } catch (error) {
      warnReplayFailure('capture policy', error);
    }
  }
}

function warnReplayFailure(what: string, error: unknown): void {
  process.emitWarning(
    `desktop-instrumentation/node could not carry the ${what} into the registered delegate: ${redactText(error instanceof Error ? error.message : String(error))}`,
    'DesktopInstrumentationDelegateWarning',
  );
}

export function startDesktopOperation(
  name: DesktopOperationName,
  options?: DesktopInstrumentationOperationOptions,
): void {
  if (activeDelegate) {
    activeDelegate.startDesktopOperation(name, options);
    return;
  }
  warnIfHeadlessInElectronMain();
  defaultNodeInstrumentation.startOperation(name, options);
}

export function succeedDesktopOperation(
  name: DesktopOperationName,
  options?: DesktopInstrumentationOperationOptions,
): void {
  if (activeDelegate) {
    activeDelegate.succeedDesktopOperation(name, options);
    return;
  }
  warnIfHeadlessInElectronMain();
  defaultNodeInstrumentation.succeedOperation(name, options);
}

export function failDesktopOperation(
  name: DesktopOperationName,
  failureReason: DesktopInstrumentationFailureReason,
  options?: DesktopInstrumentationOperationOptions,
): void {
  if (activeDelegate) {
    activeDelegate.failDesktopOperation(name, failureReason, options);
    return;
  }
  warnIfHeadlessInElectronMain();
  defaultNodeInstrumentation.failOperation(name, failureReason, options);
}

export function captureDesktopInstrumentationError(
  error: unknown,
  options?: DesktopInstrumentationErrorOptions,
): void {
  if (activeDelegate) {
    activeDelegate.captureDesktopInstrumentationError(error, options);
    return;
  }
  warnIfHeadlessInElectronMain();
  defaultNodeInstrumentation.captureError(error, options);
}

export function setDesktopPostHogCapturePolicy(
  policy: DesktopPostHogCapturePolicy,
): void {
  if (activeDelegate) {
    activeDelegate.setDesktopPostHogCapturePolicy(policy);
    // A live policy supersedes one kept for retry after a failed replay.
    pendingCapturePolicy = undefined;
    return;
  }
  // Replayed when a delegate registers, so capture is not left off all session.
  pendingCapturePolicy = { ...policy };
}

export function isDesktopPostHogOperationCaptureEnabled(): boolean {
  return activeDelegate?.isDesktopPostHogOperationCaptureEnabled() ?? false;
}

export function getDesktopPostHogEmailDomain(): Promise<string | null> {
  return activeDelegate
    ? activeDelegate.getDesktopPostHogEmailDomain()
    : Promise.resolve(null);
}

export function getDesktopPostHogSession(): PostHogSessionState {
  if (activeDelegate) {
    return activeDelegate.getDesktopPostHogSession();
  }
  warnIfHeadlessInElectronMain();
  return headlessSessionStore.get();
}

export function adoptDesktopPostHogSession(
  proposal: PostHogSessionState,
): PostHogSessionState {
  if (activeDelegate) {
    const adopted = activeDelegate.adoptDesktopPostHogSession(proposal);
    // The live session supersedes a headless one kept after a failed carry.
    headlessSessionStore.clear();
    return adopted;
  }
  warnIfHeadlessInElectronMain();
  return headlessSessionStore.adopt(proposal);
}

export function captureDesktopPostHogEvent(
  event: string,
  context?: DesktopInstrumentationContext,
): void {
  if (activeDelegate) {
    activeDelegate.captureDesktopPostHogEvent(event, context);
    return;
  }
  warnIfHeadlessInElectronMain('dropped a PostHog event');
}

export function reportMainAppError(
  value: unknown,
  options?: AppErrorReportOptions,
): AppErrorReport | undefined {
  if (activeDelegate) {
    return activeDelegate.reportMainAppError(value, options);
  }
  warnIfHeadlessInElectronMain();
  return headlessAppErrorHandler.report(value, options);
}
