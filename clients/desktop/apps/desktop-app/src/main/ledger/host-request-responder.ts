import type {
  LedgerContainer,
  LedgerHostChange,
  LedgerHostRequest,
  LedgerOrigin,
  LedgerSourceAvailability,
} from '@canopy/protocol/canopy-core';
import type { LedgerSourceAvailabilityRequest } from '@canopy/core-runtime/node/ledger/service';
import { readLedgerContainerLiveChats } from './actor-directory';
import {
  notifyLedgerEntryChanged,
  notifyLedgerSyncChanged,
} from './change-events';
import {
  readLedgerContainerLiveDelegates,
  readLedgerDelegateLineage,
  readLedgerNewDelegates,
  type LedgerDelegateLineageOwner,
} from './delegate-owners';
import {
  followLedgerDaemonChannel,
  replaceLedgerPipelineAgentsOnDaemon,
} from './daemon-ledger-route';
import { answerLedgerLifecycleHostRequest } from './lifecycle-host-responder';
import { getLedgerPipelineAgentOwners } from './pipeline-agent-owners';
import { scheduleLedgerPendingTitle } from './service';
import { resolveDesktopLedgerSourceAvailability } from './source-resolver';
import { noteLedgerSyncProhibited } from './sync-host';

/*
 * Electron main's side of the Agent Ledger host channel (CAN-9905 LG-3a,
 * Ruling 16:18 UK Dec 14). The daemon runs the Ledger service; main answers
 * what only it holds from its existing readers (TRANSITIONAL, Q3: these go
 * once L6 moves the stores behind them), pushes its paused pipeline agents
 * (gap fix 1), relays committed and sync changes to its views, and queues the
 * titles the daemon marks pending on its own title orchestrator (gap fix 3).
 * Answers carry IDs, timestamps, counts and display names, never entry text.
 */

interface ContainerArgs {
  readonly container: LedgerContainer;
}
interface LineageArgs extends ContainerArgs {
  readonly owner: LedgerDelegateLineageOwner;
}
interface SourceArgs {
  readonly scope: { container: LedgerContainer; ledgerId: string };
  readonly kind: 'entry' | 'search_item';
  readonly origin: LedgerOrigin;
  readonly stored: LedgerSourceAvailability;
  readonly page: string;
}

/** One search page's source reads share a cache, as they did in process. */
const pages = new Map<string, object>();
function pageFor(key: string): object {
  let page = pages.get(key);
  if (page === undefined) {
    pages.set(key, (page = {}));
    setTimeout(() => pages.delete(key), 30_000).unref?.();
  }
  return page;
}

function sourceAvailability(
  args: SourceArgs,
): Promise<LedgerSourceAvailability> {
  // The resolver reads only the scope's container and ledger and the origin.
  const request = {
    scope: args.scope,
    subject:
      args.kind === 'entry'
        ? { kind: 'entry', entry: { origin: args.origin } }
        : { kind: 'search_item', item: {}, origin: args.origin },
    stored: args.stored,
    page: pageFor(args.page),
  } as unknown as LedgerSourceAvailabilityRequest;
  return resolveDesktopLedgerSourceAvailability(request);
}

/** Main's answer to one of the daemon's host requests. */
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
    case 'sourceAvailability':
      return sourceAvailability(args);
    default:
      // LG-3b1/LG-3b2: the lifecycle, sweep, sync and Feed ports.
      return (
        answerLedgerLifecycleHostRequest(request.port, args) ??
        Promise.reject(new Error('Unknown Ledger host port'))
      );
  }
}

/** A daemon change, as main's views, sync and title queue hear it. */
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
  // LG-3b2: sync runs on the daemon; main's views follow how entries sync.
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

let generation = 0;
/** Sends the paused agents; a newer generation always wins on the daemon. */
function pushPipelineAgents(): void {
  generation = Math.max(generation + 1, Date.now());
  void replaceLedgerPipelineAgentsOnDaemon(
    generation,
    getLedgerPipelineAgentOwners().snapshot(),
  ).catch(() => undefined);
}

let stop: (() => void) | undefined;

/** Starts answering the daemon's Ledger; idempotent. Returns the stop. */
export function startLedgerHostResponder(): () => void {
  if (stop === undefined) {
    const stopFollow = followLedgerDaemonChannel({
      respond: respondToLedgerHostRequest,
      onChange: relayLedgerChange,
      onAttached: pushPipelineAgents,
    });
    const stopAgents =
      getLedgerPipelineAgentOwners().onChanged(pushPipelineAgents);
    stop = (): void => {
      stop = undefined;
      stopFollow();
      stopAgents();
    };
  }
  return stop;
}
