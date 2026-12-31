import { join } from 'node:path';
import {
  admitDelegateSessionEnd,
  type StoredDelegation,
} from '../../chat/delegation/broker';
import { FileDelegationStorage } from '../../chat/delegation/storage';
import {
  ledgerDelegateDescendants,
  type LedgerDelegateLineageOwner,
  type LedgerDelegateLink,
  type LedgerLiveDelegate,
} from '../../ledger/delegate-owners';
import {
  DelegationActorUnavailableError,
  type DelegationActor,
  type DelegationActorHost,
  type DelegationScopeKey,
} from './actor-host';

type LedgerContinuable = Omit<LedgerLiveDelegate, 'createdAt'> & {
  readonly createdAt: number;
};

const liveDelegate = (delegate: LedgerContinuable): LedgerLiveDelegate => {
  const created = new Date(delegate.createdAt);
  return {
    delegationId: delegate.delegationId,
    description: delegate.description,
    runGeneration: delegate.runGeneration,
    rootChatId: delegate.rootChatId,
    createdAt: Number.isNaN(created.getTime()) ? null : created.toISOString(),
  };
};

export interface DelegationLedgerReads {
  live(scope: DelegationScopeKey): Promise<readonly LedgerLiveDelegate[]>;
  takingOver(
    scope: DelegationScopeKey,
    owner: LedgerDelegateLineageOwner,
  ): Promise<readonly LedgerLiveDelegate[]>;
  descendants(
    scope: DelegationScopeKey,
    owner: LedgerDelegateLineageOwner,
  ): Promise<readonly string[]>;
  runGeneration(
    scope: DelegationScopeKey,
    delegationId: string,
  ): Promise<number | null | 'gone'>;
  admitSessionEnd(
    scope: DelegationScopeKey,
    delegationId: string,
    runGeneration: number,
    apply: (signal: AbortSignal) => Promise<void>,
  ): Promise<'applied' | 'superseded' | 'unknown'>;
}

function linkOf(record: StoredDelegation): LedgerDelegateLink {
  const parentDelegationId =
    record.parentDelegationId ?? record.parent.parentDelegationId;
  return {
    delegationId: record.state.delegationId,
    rootChatId: record.parent.chatId,
    ...(parentDelegationId && { parentDelegationId }),
  };
}

export function createDelegationLedgerReads(
  brokers: Pick<DelegationActorHost, 'existingActor' | 'whileIdle'>,
): DelegationLedgerReads {
  const read = async <Result>(
    scope: DelegationScopeKey,
    live: (actor: DelegationActor) => Result | Promise<Result>,
    stored: (runs: FileDelegationStorage) => Promise<Result>,
  ): Promise<Result> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const idle = await brokers.whileIdle(scope, stored);
      if (idle) return idle.result;
      const actor = await brokers.existingActor(scope);
      if (actor === 'closing') break;
      if (actor) return live(actor);
    }
    throw new DelegationActorUnavailableError('scope_closing');
  };

  const running = async (
    scope: DelegationScopeKey,
  ): Promise<DelegationActor['broker'] | undefined> => {
    const actor = await brokers.existingActor(scope);
    return actor === 'closing' ? undefined : actor?.broker;
  };

  return {
    live: async (scope) =>
      ((await running(scope))?.continuationCandidates(scope) ?? []).map(
        ({ chatId, ...delegate }) =>
          liveDelegate({ ...delegate, rootChatId: chatId }),
      ),
    takingOver: async (scope, owner) =>
      ((await running(scope))?.delegatesTakingOverTasks() ?? [])
        .filter((delegate) =>
          owner.kind === 'chat'
            ? delegate.rootChatId === owner.chatId &&
              delegate.parentDelegationId === undefined
            : delegate.parentDelegationId === owner.delegationId,
        )
        .map(liveDelegate),
    descendants: (scope, owner) =>
      read(
        scope,
        ({ broker }) =>
          ledgerDelegateDescendants(broker.retainedLedgerDelegations(), owner),
        async (runs) => {
          const { records } = await runs.loadReadOnly({ skipInvalid: true });
          return ledgerDelegateDescendants(records.map(linkOf), owner);
        },
      ),
    runGeneration: (scope, delegationId) =>
      read<number | null | 'gone'>(
        scope,
        async ({ broker, directory }) => {
          const generation = broker.sessionEndRunGeneration(delegationId);
          if (generation !== 'gone') return generation;
          const runs = new FileDelegationStorage(join(directory, 'runs'));
          return (await runs.loadOne(delegationId)) ? null : 'gone';
        },
        async (runs) => {
          if (!(await runs.validateDirectoryReadOnly())) return null;
          const record = await runs.loadOne(delegationId);
          return record?.state.runGeneration ?? 'gone';
        },
      ),
    admitSessionEnd: (scope, delegationId, runGeneration, apply) =>
      read<'applied' | 'superseded' | 'unknown'>(
        scope,
        ({ broker }) =>
          broker.withSessionEndAdmission(delegationId, runGeneration, apply),
        async (runs) => {
          const record = await runs.loadOne(delegationId);
          return record
            ? admitDelegateSessionEnd(
                record.state.runGeneration,
                runGeneration,
                apply,
              )
            : 'unknown';
        },
      ),
  };
}
