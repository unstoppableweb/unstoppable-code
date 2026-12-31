import { randomUUID } from 'node:crypto';
import {
  type InputLedger,
  type InputRow,
  isInputLedger,
  isSteerRestoreIntent,
  MOVE_INTERRUPTED_REASON,
  restoreInputLedger,
  UNCONFIRMED_INPUT_REASON,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type {
  DaemonChatRecoveryRepository,
  DaemonChatScopeRecoveryOptions,
} from './chat-host-recovery';
import { restoreRefusedSteers } from './chat-host-requeue';

type Scope = Parameters<DaemonChatScopeRecoveryOptions['recover']>[1];

function cancelledUnproven(row: InputRow): boolean {
  const { queueIntent } = row;
  if (
    row.reason !== MOVE_INTERRUPTED_REASON &&
    (queueIntent === undefined || isSteerRestoreIntent(queueIntent.commandId))
  )
    return false;
  const last = row.attempts.find(({ id }) => id === row.currentAttemptId);
  return (
    last !== undefined &&
    last.withdrawnAt === undefined &&
    row.notDelivered === undefined
  );
}

function settledLedger(ledger: InputLedger): InputLedger {
  const rows = ledger.rows.map((row): InputRow => {
    const current = row.attempts.find(({ id }) => id === row.currentAttemptId);
    if (current?.generation === 'managed-terminal') return row;
    const { queueIntent, ...kept } = row;
    if (row.state === 'cancelled') {
      if (cancelledUnproven(row))
        return {
          ...kept,
          revision: row.revision + 1,
          state: 'uncertain',
          reason: UNCONFIRMED_INPUT_REASON,
        };
      if (queueIntent === undefined) return row;
      const settled = { ...kept, revision: row.revision + 1 };
      if (settled.reason === MOVE_INTERRUPTED_REASON) delete settled.reason;
      return settled;
    }
    const [settled] = restoreInputLedger({ ...ledger, rows: [kept] }).rows;
    return settled === undefined || settled === kept ? row : settled;
  });
  return rows.some((row, index) => row !== ledger.rows[index])
    ? { ...ledger, rows }
    : ledger;
}

export async function settleStrandedInput(
  repository: DaemonChatRecoveryRepository,
  scope: Scope,
  offersServed: boolean,
  {
    settles,
    onUnsettled,
    onUnsure,
  }: {
    readonly settles?: (chatId: string) => boolean;
    readonly onUnsettled?: (chatId: string, error: unknown) => void;
    readonly onUnsure?: (chatId: string) => void;
  } = {},
): Promise<void> {
  const { tabsFile } = await repository.getState(scope, { chatIds: [] });
  for (const { id, inputDelivery } of tabsFile.tabs) {
    if (
      isInputLedger(inputDelivery) &&
      inputDelivery.rows.some(({ state }) => state === 'uncertain')
    )
      onUnsure?.(id);
    if (
      settles?.(id) === false ||
      !isInputLedger(inputDelivery) ||
      settledLedger(inputDelivery) === inputDelivery
    )
      continue;
    const write = repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        const ledger = current.tabsFile.tabs.find(
          (tab) => tab.id === id,
        )?.inputDelivery;
        if (!isInputLedger(ledger)) return [];
        const back = restoreRefusedSteers(
          current,
          id,
          ledger,
          transaction.turnLaunchAttempts,
          offersServed,
        );
        const settled = settledLedger(back.ledger);
        return settled === ledger
          ? []
          : [
              ...back.mutations,
              {
                type: 'tab.metadata_patched',
                tabId: id,
                patch: { inputDelivery: settled },
              },
            ];
      },
      {
        source: 'automation',
        mutationId: `stranded-input:${id}:${randomUUID()}`,
        chatIds: [],
      },
    );
    await write.catch((error: unknown) => {
      if (!onUnsettled) throw error;
      onUnsettled(id, error);
    });
  }
}
