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
import { getLedgerCallerBindingRegistry } from '@canopy/core-runtime/node/ledger/caller-bindings';
import {
  getLedgerScopeOnDaemon,
  resolveLedgerScopeOnDaemon,
} from './daemon-ledger-lifecycle-route';
import { forwardLedgerCallToDaemon } from './daemon-ledger-route';
import type { LedgerBoundScope } from './scope-bindings';

export { startLedgerHostResponder } from './host-request-responder';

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

export async function readLedgerGlobalAccountId(): Promise<string | null> {
  const result = await readCanopyCloudAccountWithStatus();
  if (result.status !== 'ok') {
    throw new Error('The signed-in account could not be read');
  }
  const accountId = result.entry?.account?.id.trim();
  return accountId !== undefined && accountId.length > 0 ? accountId : null;
}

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

export function resolveDesktopGlobalLedgerScope(
  owner: LedgerGlobalOwner,
): Promise<LedgerBoundScope> {
  return resolveLedgerScopeOnDaemon({ kind: 'global', owner });
}

export function findDesktopGlobalLedgerScope(
  owner: LedgerGlobalOwner,
): Promise<LedgerBoundScope | null> {
  return getLedgerScopeOnDaemon({ kind: 'global', owner });
}
