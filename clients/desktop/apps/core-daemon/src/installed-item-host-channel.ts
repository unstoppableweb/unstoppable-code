import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyDispatcherStreamHandlerMap,
} from '@canopy/core-runtime';
import type {
  CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS,
  CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_STREAMS,
  InstalledItemHostCallback,
  InstalledItemHostFailure,
  InstalledItemHostRequest,
  InstalledItemHostRequestBody,
  InstalledItemHostResponse,
  InstalledItemUninstallInitiator,
} from '@canopy/protocol/canopy-core';
import { classifyError } from '@canopy/protocol/app-errors/classification';

/*
 * CAN-9911 L5: the daemon side of the installed-item host channel. The
 * daemon raises one typed request per effect (or read) only Electron main
 * holds, on `core.catalog.installedItems.hostRequests`, one owner
 * subscription at a time (a new one replaces the old and receives every
 * pending request again). Main settles each with
 * `core.catalog.installedItems.hostRequest.respond`.
 *
 * A request that runs main's effect under a lease main holds may declare ONE
 * callback (`recordRecovery` or `reconcile`). Main calls it back with
 * `core.catalog.installedItems.hostRequest.callback` while it holds the
 * lease; the daemon then runs only its own closure for that request, at most
 * once. A replay, an undeclared kind and an unknown or settled request id
 * each refuse, and nothing runs.
 */

/** How long a request waits for an owner to attach. */
export const INSTALLED_ITEM_HOST_OWNER_WAIT_MS = 10_000;
/** How long one effect may take in main (provider CLIs, Codex, a removal). */
export const INSTALLED_ITEM_HOST_ANSWER_MS = 30 * 60_000;

type Sink = (request: InstalledItemHostRequest) => void;

/** A host request main answered with a failure, as the uninstall reads it. */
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
      // As main's own route raised it: the outage's text is shown as it is.
      this.payload = { kind: 'unavailable', message: failure.outage };
      classifyError(this, 'external.service_unavailable');
    }
  }
}

function hostUnavailable(message: string): InstalledItemHostRequestError {
  return new InstalledItemHostRequestError({
    name: 'InstalledItemHostUnavailableError',
    message,
  });
}

/** The closure a request's declared callback runs. */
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
  callbackUsed: boolean;
}

export interface InstalledItemHostChannel {
  /** Main's answer to one request; rejects when it fails or never comes. */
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
  options: { readonly ownerWaitMs?: number; readonly answerMs?: number } = {},
): InstalledItemHostChannel {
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
      throw hostUnavailable("The app's background service is closing.");
    if (!(await waitForOwner()) || closed)
      throw hostUnavailable('No desktop answers the installed-item host.');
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
        callbackUsed: false,
      });
      sink?.(raised);
    });
    if (!response.ok) throw new InstalledItemHostRequestError(response.failure);
    return JSON.parse(response.valueJson) as unknown;
  }

  function settleAll(): void {
    for (const [requestId, entry] of Array.from(pending)) {
      pending.delete(requestId);
      entry.settle({
        ok: false,
        failure: { message: "The app's background service is closing." },
      });
    }
  }

  return {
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
          // Fail closed: an unknown or settled request, a kind it never
          // declared and a second call all refuse before anything runs.
          if (entry === undefined)
            throw callbackRefused('No pending host request has this id.');
          const declared = entry.callback;
          // Compared as strings: a build may declare kinds the wire lacks.
          const declaredKind: string | undefined = declared?.kind;
          if (declared === undefined || declaredKind !== callback.kind)
            throw callbackRefused(
              'This host request did not declare that callback.',
            );
          if (entry.callbackUsed)
            throw callbackRefused('This callback already ran.');
          entry.callbackUsed = true;
          if (declared.kind === 'reconcile') await declared.run();
          else if (callback.kind === 'recordRecovery')
            await declared.run(callback.source);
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
      settleAll();
      const end = endCurrent;
      sink = null;
      endCurrent = null;
      end?.();
      for (const wake of Array.from(ownerWaiters)) wake();
    },
  };
}
