import {
  CANOPY_CONNECTION_DEFAULTS,
  CanopyClientError,
} from '@canopy/core-client';
import type {
  LedgerContainer,
  LedgerHostChange,
  LedgerHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  isDaemonOwnerQuitting,
  onDaemonOwnerQuit,
} from '../canopy-runtime/electron-daemon-owner';
import { readLedgerContainerLiveChats } from './actor-directory';
import {
  notifyLedgerEntryChanged,
  notifyLedgerSyncChanged,
} from '@canopy/core-runtime/node/ledger/change-events';
import {
  readLedgerContainerLiveDelegates,
  readLedgerDelegateLineage,
  readLedgerNewDelegates,
  type LedgerDelegateLineageOwner,
} from '@canopy/core-runtime/node/ledger/delegate-owners';
import {
  followLedgerDaemonChannel,
  replaceLedgerPipelineAgentsOnDaemon,
} from './daemon-ledger-route';
import { answerLedgerLifecycleHostRequest } from './lifecycle-host-responder';
import { getLedgerPipelineAgentOwners } from '@canopy/core-runtime/node/ledger/pipeline-agent-owners';
import { scheduleLedgerPendingTitle } from './service';
import { noteLedgerSyncProhibited } from './sync-host';

interface ContainerArgs {
  readonly container: LedgerContainer;
}
interface LineageArgs extends ContainerArgs {
  readonly owner: LedgerDelegateLineageOwner;
}

export function respondToLedgerHostRequest(
  request: LedgerHostRequest,
): Promise<unknown> {
  const args = JSON.parse(request.argsJson) as never;
  switch (request.port) {
    case 'liveChats':
      return readLedgerContainerLiveChats((args as ContainerArgs).container);
    case 'liveDelegates':
      return readLedgerContainerLiveDelegates(
        (args as ContainerArgs).container,
      );
    case 'delegateLineage':
      return readLedgerDelegateLineage(
        (args as LineageArgs).container,
        (args as LineageArgs).owner,
      );
    case 'newDelegates':
      return readLedgerNewDelegates(
        (args as LineageArgs).container,
        (args as LineageArgs).owner,
      );
    default:
      return (
        answerLedgerLifecycleHostRequest(request.port, args) ??
        Promise.reject(new Error('Unknown Ledger host port'))
      );
  }
}

export function relayLedgerChange(change: LedgerHostChange): void {
  if (change.kind === 'pendingTitle') {
    scheduleLedgerPendingTitle({
      ledgerId: change.ledgerId,
      entryId: change.entryId,
      createdAt: change.createdAt,
      attempts: change.attempts,
      lastAttemptAt: change.lastAttemptAt,
    });
    return;
  }
  if (change.kind === 'sync') {
    notifyLedgerSyncChanged(change.change);
    return;
  }
  if (change.kind === 'syncProhibited') {
    noteLedgerSyncProhibited();
    return;
  }
  notifyLedgerEntryChanged({
    container: change.container,
    ledgerId: change.ledgerId,
    entryId: change.entryId,
    revision: change.revision,
    ...(change.titleResolved === true ? { titleResolved: true } : {}),
  });
}

const MAX_PIPELINE_RETRIES = 3;
const NEVER_RETRIED = new Set([
  'cancelled',
  'unauthenticated',
  'permission_denied',
]);
let generation = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let watchingQuit = false;

function cancelPipelineRetry(): void {
  clearTimeout(retryTimer);
  retryTimer = undefined;
}

function pipelineRetryDelay(
  error: unknown,
  retries: number,
): number | undefined {
  if (!(error instanceof CanopyClientError)) return undefined;
  const { kind, retry } = error.payload;
  if (retry.kind !== 'same_request' || NEVER_RETRIED.has(kind))
    return undefined;
  const { retryInitialDelayMs, retryMaxDelayMs } = CANOPY_CONNECTION_DEFAULTS;
  return Math.max(
    retry.delayMs ?? 0,
    Math.min(retryMaxDelayMs, retryInitialDelayMs * 2 ** retries),
  );
}

function pushPipelineAgents(active: () => boolean): void {
  if (!active()) return;
  cancelPipelineRetry();
  generation = Math.max(generation + 1, Date.now());
  const sentGeneration = generation;
  const agents = Object.freeze(getLedgerPipelineAgentOwners().snapshot());
  const current = (): boolean => active() && sentGeneration === generation;

  function send(retries: number): void {
    if (!current()) return;
    retryTimer = undefined;
    void replaceLedgerPipelineAgentsOnDaemon(sentGeneration, agents).catch(
      (error: unknown) => {
        if (!current() || retries >= MAX_PIPELINE_RETRIES) return;
        const delay = pipelineRetryDelay(error, retries);
        if (delay === undefined) return;
        if (!watchingQuit) {
          onDaemonOwnerQuit(cancelPipelineRetry);
          watchingQuit = true;
        }
        retryTimer = setTimeout(() => send(retries + 1), delay);
        retryTimer.unref?.();
      },
    );
  }
  send(0);
}

let stop: (() => void) | undefined;

export function startLedgerHostResponder(): () => void {
  if (stop === undefined) {
    let stopped = false;
    const active = (): boolean => !stopped && !isDaemonOwnerQuitting();
    const push = (): void => pushPipelineAgents(active);
    const stopFollow = followLedgerDaemonChannel({
      respond: respondToLedgerHostRequest,
      onChange: relayLedgerChange,
      onAttached: push,
    });
    const stopAgents = getLedgerPipelineAgentOwners().onChanged(push);
    stop = (): void => {
      if (stopped) return;
      stopped = true;
      cancelPipelineRetry();
      stop = undefined;
      stopFollow();
      stopAgents();
    };
  }
  return stop;
}
