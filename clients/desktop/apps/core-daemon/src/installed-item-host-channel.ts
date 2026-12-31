import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyDispatcherStreamHandlerMap,
} from '@canopy/core-runtime';
import type {
  CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS,
  CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_STREAMS,
  CanopyAgentCustodyMode,
  InstalledItemHostCallback,
  InstalledItemHostFailure,
  InstalledItemHostRequest,
  InstalledItemHostRequestBody,
  InstalledItemHostResponse,
  InstalledItemUninstallInitiator,
} from '@canopy/protocol/canopy-core';
import { classifyError } from '@canopy/protocol/app-errors/classification';

export const INSTALLED_ITEM_HOST_UNAVAILABLE =
  'InstalledItemHostUnavailableError';

const NO_DESKTOP: InstalledItemHostFailure = {
  name: INSTALLED_ITEM_HOST_UNAVAILABLE,
  message: 'No desktop answers the installed-item host.',
};

export const INSTALLED_ITEM_HOST_OWNER_WAIT_MS = 10_000;
export const INSTALLED_ITEM_HOST_ANSWER_MS = 30 * 60_000;

type Sink = (request: InstalledItemHostRequest) => void;

export class InstalledItemHostRequestError extends Error {
  readonly code?: string;
  readonly serverUnlinked?: true;
  readonly changedNothing?: true;
  readonly payload?: { readonly kind: 'unavailable'; readonly message: string };

  constructor(failure: InstalledItemHostFailure) {
    super(failure.message);
    this.name = failure.name ?? 'InstalledItemHostRequestError';
    if (failure.code !== undefined) this.code = failure.code;
    if (failure.serverUnlinked) this.serverUnlinked = true;
    if (failure.changedNothing) this.changedNothing = true;
    if (failure.outage !== undefined) {
      this.payload = { kind: 'unavailable', message: failure.outage };
      classifyError(this, 'external.service_unavailable');
    }
  }
}

export type InstalledItemHostCallbackRun =
  | {
      readonly kind: 'recordRecovery';
      readonly run: (
        source: Extract<
          InstalledItemHostCallback,
          { kind: 'recordRecovery' }
        >['source'],
      ) => Promise<void>;
    }
  | { readonly kind: 'reconcile'; readonly run: () => Promise<void> };

interface Pending {
  readonly request: InstalledItemHostRequest;
  readonly settle: (response: InstalledItemHostResponse) => void;
  callback?: InstalledItemHostCallbackRun;
  callbackRun?: Promise<void>;
}

export interface InstalledItemHostChannel {
  readonly agentCustody: CanopyAgentCustodyMode;
  request(
    initiator: InstalledItemUninstallInitiator,
    body: InstalledItemHostRequestBody,
    callback?: InstalledItemHostCallbackRun,
  ): Promise<unknown>;
  readonly handlers: {
    instructions: Pick<
      CanopyDispatcherInstructionHandlerMap<
        typeof CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS
      >,
      | 'core.catalog.installedItems.hostRequest.respond'
      | 'core.catalog.installedItems.hostRequest.callback'
    >;
    streams: CanopyDispatcherStreamHandlerMap<
      typeof CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_STREAMS
    >;
  };
  close(): void;
}

function callbackRefused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.catalog.installedItems.callbackRefused',
    message,
    retry: { kind: 'never' },
  });
}

export function createInstalledItemHostChannel(
  options: {
    readonly agentCustody?: CanopyAgentCustodyMode;
    readonly ownerWaitMs?: number;
    readonly answerMs?: number;
  } = {},
): InstalledItemHostChannel {
  const daemonCustody = options.agentCustody === 'daemon';
  const ownerWaitMs = options.ownerWaitMs ?? INSTALLED_ITEM_HOST_OWNER_WAIT_MS;
  const answerMs = options.answerMs ?? INSTALLED_ITEM_HOST_ANSWER_MS;
  const pending = new Map<string, Pending>();
  const ownerWaiters = new Set<() => void>();
  let sink: Sink | null = null;
  let endCurrent: (() => void) | null = null;
  let closed = false;

  const waitForOwner = (): Promise<boolean> =>
    sink !== null
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          const wake = (): void => {
            clearTimeout(timer);
            ownerWaiters.delete(wake);
            resolve(sink !== null);
          };
          const timer = setTimeout(wake, ownerWaitMs);
          timer.unref?.();
          ownerWaiters.add(wake);
        });

  async function request(
    initiator: InstalledItemUninstallInitiator,
    body: InstalledItemHostRequestBody,
    callback?: InstalledItemHostCallbackRun,
  ): Promise<unknown> {
    if (closed)
      throw new InstalledItemHostRequestError({
        name: INSTALLED_ITEM_HOST_UNAVAILABLE,
        message: "The app's background service is closing.",
      });
    const available = daemonCustody ? sink !== null : await waitForOwner();
    if (!available || closed)
      throw new InstalledItemHostRequestError(NO_DESKTOP);
    const raised: InstalledItemHostRequest = {
      requestId: randomUUID(),
      initiator,
      request: body,
    };
    const response = await new Promise<InstalledItemHostResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (!pending.delete(raised.requestId)) return;
        resolve({
          ok: false,
          failure: {
            name: 'InstalledItemHostTimeoutError',
            message: 'The desktop did not answer in time.',
          },
        });
      }, answerMs);
      timer.unref?.();
      pending.set(raised.requestId, {
        request: raised,
        settle: (answer): void => {
          clearTimeout(timer);
          resolve(answer);
        },
        ...(callback !== undefined && { callback }),
      });
      sink?.(raised);
    });
    if (!response.ok) throw new InstalledItemHostRequestError(response.failure);
    return JSON.parse(response.valueJson) as unknown;
  }

  function settleAll(failure: InstalledItemHostFailure): void {
    for (const [requestId, entry] of Array.from(pending)) {
      pending.delete(requestId);
      const refuse = (): void => entry.settle({ ok: false, failure });
      if (entry.callbackRun) void entry.callbackRun.then(refuse, refuse);
      else refuse();
    }
  }

  return {
    agentCustody: options.agentCustody ?? 'desktop',
    request,
    handlers: {
      instructions: {
        'core.catalog.installedItems.hostRequest.respond': ({
          requestId,
          response,
        }) => {
          const entry = pending.get(requestId);
          if (entry === undefined)
            return Promise.resolve({ outcome: 'already_settled' as const });
          pending.delete(requestId);
          entry.settle(response);
          return Promise.resolve({ outcome: 'applied' as const });
        },
        'core.catalog.installedItems.hostRequest.callback': async ({
          requestId,
          callback,
        }) => {
          const entry = pending.get(requestId);
          if (entry === undefined)
            throw callbackRefused('No pending host request has this id.');
          const declared = entry.callback;
          const declaredKind: string | undefined = declared?.kind;
          if (declared === undefined || declaredKind !== callback.kind)
            throw callbackRefused(
              'This host request did not declare that callback.',
            );
          if (entry.callbackRun)
            throw callbackRefused('This callback already ran.');
          entry.callbackRun = Promise.resolve().then(
            async (): Promise<void> => {
              if (declared.kind === 'reconcile') await declared.run();
              else if (callback.kind === 'recordRecovery')
                await declared.run(callback.source);
            },
          );
          await entry.callbackRun;
          return { outcome: 'ran' as const };
        },
      },
      streams: {
        'core.catalog.installedItems.hostRequests': (
          _params,
          _context,
          streamSink,
        ) => {
          let stopped = false;
          const mine: Sink = (item): void => {
            if (streamSink.emit(item) === null) release();
          };
          const release = (): void => {
            stopped = true;
            if (sink !== mine) return;
            sink = null;
            endCurrent = null;
            if (daemonCustody) settleAll(NO_DESKTOP);
          };
          const previousEnd = endCurrent;
          sink = mine;
          endCurrent = (): void => {
            release();
            streamSink.end('completed');
          };
          previousEnd?.();
          for (const { request: item } of Array.from(pending.values()))
            if (!stopped) mine(item);
          for (const wake of Array.from(ownerWaiters)) wake();
          return Promise.resolve(release);
        },
      },
    },
    close(): void {
      closed = true;
      settleAll({ message: "The app's background service is closing." });
      const end = endCurrent;
      sink = null;
      endCurrent = null;
      end?.();
      for (const wake of Array.from(ownerWaiters)) wake();
    },
  };
}
