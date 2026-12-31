import type { LedgerGlobalOwner } from '@canopy/protocol/canopy-core';

export const LEDGER_GLOBAL_CONTEXT_LABEL = 'Workflows';

export function ledgerGlobalContextLabel(
  owner: LedgerGlobalOwner,
  organizationName: string | undefined,
): string {
  if (owner.kind === 'personal') {
    return `${LEDGER_GLOBAL_CONTEXT_LABEL} · Personal`;
  }
  const name = organizationName?.trim();
  return name === undefined || name.length === 0
    ? LEDGER_GLOBAL_CONTEXT_LABEL
    : `${LEDGER_GLOBAL_CONTEXT_LABEL} · ${name}`;
}
