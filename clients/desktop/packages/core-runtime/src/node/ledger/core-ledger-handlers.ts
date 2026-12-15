import type {
  CanopyInstructionHandler,
  CanopyQueryHandler,
} from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { LedgerService } from './service';
import type {
  LedgerCommandOperation,
  LedgerQueryOperation,
} from './service-errors';

/*
 * The `core.ledger.*` handlers over a Ledger service (moved verbatim from
 * Electron main's core-ledger-adapter.ts, CAN-9905 LG-3a). The handlers are
 * thin: the dispatcher has already validated params, metadata and grants,
 * and the service does the rest.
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

export function createCoreLedgerQueryHandlers(
  service: LedgerService,
): CoreLedgerQueryHandlers {
  return {
    'core.ledger.entries.search': (params, context) =>
      service.searchEntries(params, context),
    'core.ledger.entry.get': (params, context) =>
      service.getEntry(params, context),
    'core.ledger.owners.list': (params, context) =>
      service.listOwners(params, context),
    'core.ledger.workSummary.get': (params, context) =>
      service.getWorkSummary(params, context),
    'core.ledger.changes.list': (params, context) =>
      service.listChanges(params, context),
    'core.ledger.rollups.list': (params, context) =>
      service.listRollups(params, context),
  };
}

export function createCoreLedgerInstructionHandlers(
  service: LedgerService,
): CoreLedgerInstructionHandlers {
  return {
    'core.ledger.entry.add': (params, context) =>
      service.addEntry(params, context),
    'core.ledger.entry.update': (params, context) =>
      service.updateEntry(params, context),
    'core.ledger.summary.publish': (params, context) =>
      service.publishSummary(params, context),
  };
}
