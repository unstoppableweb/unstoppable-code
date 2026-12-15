import type {
  CanopyInstructionHandler,
  CanopyQueryHandler,
  LedgerContainer,
  LedgerGlobalOwner,
} from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  LedgerCommandOperation,
  LedgerOperation,
  LedgerQueryOperation,
} from '@canopy/core-runtime/node/ledger/service-errors';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { getLedgerCallerBindingRegistry } from './caller-bindings';
import {
  getLedgerScopeOnDaemon,
  resolveLedgerScopeOnDaemon,
} from './daemon-ledger-lifecycle-route';
import { forwardLedgerCallToDaemon } from './daemon-ledger-route';
import type { LedgerBoundScope } from './scope-bindings';

/** Main's side of the daemon's Ledger host channel; main starts it at startup. */
export { startLedgerHostResponder } from './host-request-responder';

/*
 * The `core.ledger.*` operations on the desktop dispatcher (CAN-9905 LG-3a,
 * Ruling 16:18 UK Dec 14): the Ledger service runs on core-daemon, so each
 * handler forwards the admitted call there with the caller binding it
 * resolved for that call (Q4). The scope lookups main's own hosts (Summary
 * publication, pipelines, E2E seeding) make before a command are daemon
 * operations too (LG-3b2), over the daemon's own scope cache.
 */

export type CoreLedgerQueryHandlers = {
  [Name in LedgerQueryOperation]: CanopyQueryHandler<
    Name,
    CanopyHandlerContext
  >;
};

export type CoreLedgerInstructionHandlers = {
  [Name in LedgerCommandOperation]: CanopyInstructionHandler<
    Name,
    CanopyHandlerContext
  >;
};

function forward(operation: LedgerOperation) {
  return (params: object, context: CanopyHandlerContext): Promise<never> =>
    forwardLedgerCallToDaemon(
      operation,
      params,
      context,
      getLedgerCallerBindingRegistry().resolve(context.caller.principalId),
    ) as Promise<never>;
}

/**
 * The `core.ledger.*` handlers, each forwarding to the daemon. Building them
 * opens nothing: main's side of the daemon's Ledger host channel starts at
 * startup (`startLedgerHostResponder`), so creating the desktop runtime never
 * depends on reaching the daemon.
 */
export function createDesktopLedgerAdapter(): {
  readonly queries: CoreLedgerQueryHandlers;
  readonly instructions: CoreLedgerInstructionHandlers;
} {
  return {
    queries: {
      'core.ledger.entries.search': forward('core.ledger.entries.search'),
      'core.ledger.entry.get': forward('core.ledger.entry.get'),
      'core.ledger.owners.list': forward('core.ledger.owners.list'),
      'core.ledger.workSummary.get': forward('core.ledger.workSummary.get'),
      'core.ledger.changes.list': forward('core.ledger.changes.list'),
      'core.ledger.rollups.list': forward('core.ledger.rollups.list'),
    },
    instructions: {
      'core.ledger.entry.add': forward('core.ledger.entry.add'),
      'core.ledger.entry.update': forward('core.ledger.entry.update'),
      'core.ledger.summary.publish': forward('core.ledger.summary.publish'),
    },
  };
}

/**
 * The account a global (workflow) Ledger belongs to: the signed-in account's
 * server ID, or null when signed out. Throws when the account cannot be read,
 * so a failed read never selects the signed-out Ledger.
 */
export async function readLedgerGlobalAccountId(): Promise<string | null> {
  const result = await readCanopyCloudAccountWithStatus();
  if (result.status !== 'ok') {
    throw new Error('The signed-in account could not be read');
  }
  const accountId = result.entry?.account?.id.trim();
  return accountId !== undefined && accountId.length > 0 ? accountId : null;
}

/**
 * The ledger of a container incarnation, minting it on first use. For host
 * bookkeeping that needs the ledger ID before a command, such as a Summary
 * publication's idempotency key; check `canopy-ledger-enabled` first.
 */
export function resolveDesktopLedgerScope(
  container: LedgerContainer,
  containerCreatedAt: string,
): Promise<LedgerBoundScope> {
  return resolveLedgerScopeOnDaemon({
    kind: 'incarnation',
    container,
    containerCreatedAt,
  });
}

/**
 * An owner's global (workflow) Ledger for the signed-in account, minting it
 * on first use. Only the pipeline host binds one, once its exposure gate
 * passed.
 */
export function resolveDesktopGlobalLedgerScope(
  owner: LedgerGlobalOwner,
): Promise<LedgerBoundScope> {
  return resolveLedgerScopeOnDaemon({ kind: 'global', owner });
}

/**
 * An owner's global (workflow) Ledger for the signed-in account, looked up
 * without minting one: null when that account never recorded there.
 */
export function findDesktopGlobalLedgerScope(
  owner: LedgerGlobalOwner,
): Promise<LedgerBoundScope | null> {
  return getLedgerScopeOnDaemon({ kind: 'global', owner });
}
