import {
  LedgerContainerSchema,
  ledgerGlobalAccountKey,
  ledgerGlobalOwnerKey,
  type LedgerContainer,
  type LedgerGlobalOwner,
} from '@canopy/protocol/canopy-core';
import { deriveWorktreeUuid } from '../w5/worktree-identity';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
} from '../w5/worktree-storage-keys';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import {
  getWorkspaceWorktreeCreatedAt,
  readWorkEntriesFile,
} from './host-ports';
import type { LedgerScopeRecord } from './store';
import type { LedgerStoreClient } from './ledger-store-client';
import { LedgerStorageHostError } from './storage-host';

export interface LedgerBoundScope {
  readonly ledgerId: string;
  readonly authorityId: string;
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
  readonly accountId: string | null;
}

export interface LedgerScopeBindingsOptions {
  readonly store: () => LedgerStoreClient;
  readonly getAccountId: () => string | null | Promise<string | null>;
  readonly getGlobalAccountId?: () => Promise<string | null>;
}

function containerIds(container: LedgerContainer): [string, string] {
  switch (container.kind) {
    case 'code_worktree':
      return [
        container.workspaceId,
        worktreeIdForSavedReference(
          container.workspaceId,
          container.worktreeId,
        ),
      ];
    case 'cowork_entry':
      return [container.workspaceId, container.entryId];
    case 'advisor_entry':
      return [container.appWorkspaceId, container.entryId];
    case 'global':
      return ['global', ledgerGlobalOwnerKey(container.owner)];
  }
}

export function worktreeSavedReferencesForContainer(
  container: LedgerContainer,
): readonly string[] | undefined {
  if (container.kind !== 'code_worktree') return undefined;
  const worktreeId = worktreeIdForSavedReference(
    container.workspaceId,
    container.worktreeId,
  );
  return worktreeSavedReferences(container.workspaceId, worktreeId);
}

export function worktreeSavedReferencesForIncarnation(incarnation: {
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
}): readonly string[] | undefined {
  const { container, containerCreatedAt } = incarnation;
  const references = worktreeSavedReferencesForContainer(container);
  if (
    references === undefined ||
    container.kind !== 'code_worktree' ||
    isWorktreeUuid(container.worktreeId)
  )
    return references;
  const derived = deriveWorktreeUuid(
    container.workspaceId,
    container.worktreeId,
    containerCreatedAt,
  );
  return references.includes(derived) ? references : [...references, derived];
}

export function ledgerContainerKey(container: LedgerContainer): string {
  return JSON.stringify([container.kind, ...containerIds(container)]);
}

function incarnationKey(
  container: LedgerContainer,
  containerCreatedAt: string,
): string {
  return JSON.stringify([
    container.kind,
    ...containerIds(container),
    containerCreatedAt,
  ]);
}

interface LedgerCachedIncarnation {
  readonly containerKey: string;
  readonly scope: Promise<LedgerBoundScope>;
}

function toBoundScope(scope: LedgerScopeRecord): LedgerBoundScope {
  return Object.freeze({
    ledgerId: scope.scope.ledgerId,
    authorityId: scope.scope.authorityId,
    container: Object.freeze(
      LedgerContainerSchema.parse(scope.scope.container),
    ),
    containerCreatedAt: scope.containerCreatedAt,
    accountId: scope.accountId,
  });
}

export class LedgerScopeBindings {
  private readonly options: LedgerScopeBindingsOptions;
  private authorityId: Promise<string> | undefined;
  private readonly byIncarnation = new Map<string, LedgerCachedIncarnation>();
  private readonly byGlobalOwner = new Map<string, Promise<LedgerBoundScope>>();

  constructor(options: LedgerScopeBindingsOptions) {
    this.options = options;
  }

  resolve(
    container: LedgerContainer,
    containerCreatedAt: string,
  ): Promise<LedgerBoundScope> {
    const key = incarnationKey(container, containerCreatedAt);
    const cached = this.byIncarnation.get(key);
    if (cached !== undefined) return cached.scope;
    const entry: LedgerCachedIncarnation = {
      containerKey: ledgerContainerKey(container),
      scope:
        container.kind === 'global'
          ? this.findBound(container, containerCreatedAt)
          : this.bind(container, containerCreatedAt),
    };
    this.byIncarnation.set(key, entry);
    void entry.scope.catch((): void => {
      if (this.byIncarnation.get(key) === entry) {
        this.byIncarnation.delete(key);
      }
    });
    return entry.scope;
  }

  forgetContainer(container: LedgerContainer): void {
    const containerKey = ledgerContainerKey(container);
    this.byIncarnation.forEach((entry, key): void => {
      if (entry.containerKey === containerKey) this.byIncarnation.delete(key);
    });
  }

  async resolveGlobal(owner: LedgerGlobalOwner): Promise<LedgerBoundScope> {
    const accountId = await this.readGlobalAccountId();
    const key = JSON.stringify([
      ledgerGlobalOwnerKey(owner),
      ledgerGlobalAccountKey(accountId),
    ]);
    const cached = this.byGlobalOwner.get(key);
    if (cached !== undefined) return cached;
    const pending = this.bindGlobal(owner, accountId);
    this.byGlobalOwner.set(key, pending);
    void pending.catch((): void => {
      if (this.byGlobalOwner.get(key) === pending) {
        this.byGlobalOwner.delete(key);
      }
    });
    return pending;
  }

  async findGlobal(
    owner: LedgerGlobalOwner,
    accountId: string | null,
  ): Promise<LedgerBoundScope | null> {
    const scope = await this.options
      .store()
      .findGlobalScope({ owner, accountId });
    return scope === null ? null : toBoundScope(scope);
  }

  readGlobalAccountId(): Promise<string | null> {
    const read = this.options.getGlobalAccountId ?? this.options.getAccountId;
    return Promise.resolve(read());
  }

  forgetAll(): void {
    this.byIncarnation.clear();
    this.byGlobalOwner.clear();
  }

  async find(
    container: LedgerContainer,
    containerCreatedAt: string,
  ): Promise<LedgerBoundScope | null> {
    const scope = await this.options.store().findScope({
      container,
      containerCreatedAt,
      worktreeSavedReferences: worktreeSavedReferencesForContainer(container),
    });
    return scope === null ? null : toBoundScope(scope);
  }

  private async bind(
    container: LedgerContainer,
    containerCreatedAt: string,
  ): Promise<LedgerBoundScope> {
    const store = this.options.store();
    const authorityId = await this.getAuthorityId(store);
    const accountId = await this.options.getAccountId();
    const { scope } = await store.bindScope({
      authorityId,
      container,
      containerCreatedAt,
      accountId,
      worktreeSavedReferences: worktreeSavedReferencesForContainer(container),
    });
    return toBoundScope(scope);
  }

  private async bindGlobal(
    owner: LedgerGlobalOwner,
    accountId: string | null,
  ): Promise<LedgerBoundScope> {
    const store = this.options.store();
    const authorityId = await this.getAuthorityId(store);
    const { scope } = await store.bindGlobalScope({
      authorityId,
      owner,
      accountId,
    });
    return toBoundScope(scope);
  }

  private async findBound(
    container: LedgerContainer,
    containerCreatedAt: string,
  ): Promise<LedgerBoundScope> {
    const scope = await this.find(container, containerCreatedAt);
    if (scope === null) {
      throw new LedgerStorageHostError(
        'NOT_FOUND',
        'The global Ledger is not bound',
        { field: 'ledgerId' },
      );
    }
    return scope;
  }

  private getAuthorityId(store: LedgerStoreClient): Promise<string> {
    if (this.authorityId !== undefined) return this.authorityId;
    const pending = store.getAuthorityId();
    this.authorityId = pending;
    void pending.catch((): void => {
      if (this.authorityId === pending) this.authorityId = undefined;
    });
    return pending;
  }
}

export interface LedgerContainerCreatedAtReaders {
  readonly worktreeCreatedAt: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  readonly workEntryCreatedAt: (
    workspaceId: string,
    entryId: string,
  ) => Promise<string | null>;
}

const SAFE_CONTAINER_ID = /^[a-z0-9][a-z0-9-]*$/;

async function readWorkEntryCreatedAt(
  workspaceId: string,
  entryId: string,
): Promise<string | null> {
  const file = await readWorkEntriesFile(workspaceId);
  return file.entries.find((entry) => entry.id === entryId)?.createdAt ?? null;
}

export const DESKTOP_LEDGER_CONTAINER_CREATED_AT_READERS: LedgerContainerCreatedAtReaders =
  {
    worktreeCreatedAt: getWorkspaceWorktreeCreatedAt,
    workEntryCreatedAt: readWorkEntryCreatedAt,
  };

export async function resolveLedgerContainerCreatedAt(
  container: LedgerContainer,
  readers: LedgerContainerCreatedAtReaders = DESKTOP_LEDGER_CONTAINER_CREATED_AT_READERS,
): Promise<string | null> {
  if (container.kind === 'global') return null;
  const [parentId, itemId] = containerIds(container);
  if (!SAFE_CONTAINER_ID.test(parentId) || !SAFE_CONTAINER_ID.test(itemId)) {
    return null;
  }
  const createdAt =
    container.kind === 'code_worktree'
      ? await readers.worktreeCreatedAt(parentId, itemId)
      : await readers.workEntryCreatedAt(parentId, itemId);
  return typeof createdAt === 'string' && createdAt.length > 0
    ? createdAt
    : null;
}

export async function resolveArchivedLedgerContainerCreatedAt(
  container: LedgerContainer,
  store: Pick<LedgerStoreClient, 'findContainerScopes'>,
): Promise<string | null> {
  const archived = (
    await store.findContainerScopes({
      container,
      worktreeSavedReferences: worktreeSavedReferencesForContainer(container),
    })
  ).filter((scope) => scope.lifecycleState === 'archived');
  const [only] = archived;
  return archived.length === 1 && only !== undefined
    ? only.containerCreatedAt
    : null;
}
