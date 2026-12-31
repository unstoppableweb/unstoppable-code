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
export {
  readMinidumpExecutablePath,
  readMinidumpProcessType,
} from './crash-dumps/minidump';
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
  events: boolean;
  errors: boolean;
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
    } catch {}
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
    return { error, disposition: 'none' };
  },
  flush(): void {},
  dispose(): void {},
};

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

export function registerNodeInstrumentationDelegate(
  delegate: NodeInstrumentationDelegate | undefined,
): void {
  if (!delegate) {
    activeDelegate = undefined;
    return;
  }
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
    pendingCapturePolicy = undefined;
    return;
  }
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
