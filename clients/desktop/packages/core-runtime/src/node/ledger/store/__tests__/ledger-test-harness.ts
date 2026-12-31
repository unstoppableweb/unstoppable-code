import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  LedgerActorKind,
  LedgerActorRef,
  LedgerAddEntryParams,
  LedgerAttribution,
  LedgerAuthorDetails,
  LedgerContainer,
  LedgerGlobalOwner,
  LedgerOrigin,
  LedgerUpdateEntryParams,
} from '@canopy/protocol/canopy-core';

import { LedgerRepository } from '../repository';
import type {
  LedgerAddEntryInput,
  LedgerCommitHookContext,
  LedgerRepositoryOptions,
  LedgerScopeRecord,
  LedgerStoreOperation,
  LedgerUpdateEntryInput,
} from '../types';

export const AUTHORITY_ID = 'desktop-authority-1';
export const START_TIME_MS = Date.parse('2026-09-28T12:00:00.000Z');
export function worktreeContainer(
  worktreeId: string,
  workspaceId = 'workspace-1',
): LedgerContainer {
  return { kind: 'code_worktree', workspaceId, worktreeId };
}

export const WORKTREE_CONTAINER: LedgerContainer =
  worktreeContainer('worktree-1');
export const CONTAINER_CREATED_AT = '2026-09-01T08:00:00.000Z';

export const PERSONAL_OWNER: LedgerGlobalOwner = { kind: 'personal' };

export function organizationOwner(organizationId: string): LedgerGlobalOwner {
  return { kind: 'organization', organizationId };
}

export function bindGlobal(
  repository: LedgerRepository,
  owner: LedgerGlobalOwner,
  accountId: string | null,
): LedgerScopeRecord {
  return repository.bindGlobalScope({
    authorityId: AUTHORITY_ID,
    owner,
    accountId,
  }).scope;
}

export const NO_DETAILS: LedgerAuthorDetails = {
  harness: null,
  model: null,
  thinkingEffort: null,
  mode: null,
  pipelineExecutionId: null,
  settingsRevision: null,
  unavailableReason: 'not_applicable',
};

export const CHAT_DETAILS: LedgerAuthorDetails = {
  harness: 'claude',
  model: 'claude-sonnet',
  thinkingEffort: 'medium',
  mode: 'default',
  pipelineExecutionId: null,
  settingsRevision: null,
  unavailableReason: null,
};

export class TestClock {
  private currentMs: number;

  constructor(startMs: number = START_TIME_MS) {
    this.currentMs = startMs;
  }

  readonly now = (): Date => new Date(this.currentMs);

  advance(ms: number): void {
    this.currentMs += ms;
  }

  get ms(): number {
    return this.currentMs;
  }

  iso(): string {
    return new Date(this.currentMs).toISOString();
  }
}

export function sequentialUuids(): () => string {
  let counter = 0;
  return (): string => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
  };
}

export class CommitHooks {
  private pending: {
    readonly operation: LedgerStoreOperation;
    readonly run: () => void;
  } | null = null;

  failNext(operation: LedgerStoreOperation): void {
    this.runNext(operation, (): void => {
      throw new Error('Injected fault before commit');
    });
  }

  runNext(operation: LedgerStoreOperation, run: () => void): void {
    this.pending = { operation, run };
  }

  readonly beforeCommit = (context: LedgerCommitHookContext): void => {
    const pending = this.pending;
    if (pending === null || pending.operation !== context.operation) return;
    this.pending = null;
    pending.run();
  };
}

export function createTempDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'canopy-ledger-'));
}

export function removeTempDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

export interface LedgerTestContext {
  readonly directory: string;
  readonly databasePath: string;
  readonly clock: TestClock;
  readonly faults: CommitHooks;
  readonly repository: LedgerRepository;
  readonly ledgerId: string;
  readonly user: LedgerActorRef;
  readonly chat: LedgerActorRef;
  readonly otherChat: LedgerActorRef;
  readonly helper: LedgerActorRef;
  readonly sidecar: LedgerActorRef;
  reopen(options?: Partial<LedgerRepositoryOptions>): LedgerRepository;
  dispose(): void;
}

export function registerTestActor(
  repository: LedgerRepository,
  ledgerId: string,
  kind: LedgerActorKind,
  originKey: string,
  displayName: string,
): LedgerActorRef {
  return repository.registerActor({
    ledgerId,
    kind,
    authorityId: AUTHORITY_ID,
    originKey,
    displayName,
  }).actor.actor;
}

export function setUpLedger(): LedgerTestContext {
  const directory = createTempDirectory();
  const databasePath = join(directory, 'ledger', 'ledger.sqlite');
  const clock = new TestClock();
  const faults = new CommitHooks();
  const uuid = sequentialUuids();
  const repository = LedgerRepository.open({
    databasePath,
    now: clock.now,
    randomUUID: uuid,
    beforeCommit: faults.beforeCommit,
  });
  const ledgerId = repository.bindScope({
    authorityId: AUTHORITY_ID,
    container: WORKTREE_CONTAINER,
    containerCreatedAt: CONTAINER_CREATED_AT,
    accountId: 'account-1',
  }).scope.scope.ledgerId;
  const opened: LedgerRepository[] = [repository];
  return {
    directory,
    databasePath,
    clock,
    faults,
    repository,
    ledgerId,
    user: registerTestActor(repository, ledgerId, 'user', 'user:local', 'You'),
    chat: registerTestActor(repository, ledgerId, 'chat', 'chat:1', 'Chat 1'),
    otherChat: registerTestActor(
      repository,
      ledgerId,
      'chat',
      'chat:2',
      'Chat 2',
    ),
    helper: registerTestActor(
      repository,
      ledgerId,
      'background',
      'summary:generation-1',
      'Summary',
    ),
    sidecar: registerTestActor(
      repository,
      ledgerId,
      'ledger_sidecar',
      'sidecar:1',
      'Feed sidecar',
    ),
    reopen(options: Partial<LedgerRepositoryOptions> = {}): LedgerRepository {
      const reopened = LedgerRepository.open({
        databasePath,
        now: clock.now,
        randomUUID: uuid,
        ...options,
      });
      opened.push(reopened);
      return reopened;
    },
    dispose(): void {
      for (const candidate of opened) {
        if (candidate.isOpen) candidate.close();
      }
      removeTempDirectory(directory);
    },
  };
}

export function chatOrigin(ledgerId: string, chatId = 'chat-1'): LedgerOrigin {
  return { kind: 'chat', ledgerId, chatId };
}

export function userOrigin(
  ledgerId: string,
  user: LedgerActorRef,
): LedgerOrigin {
  return { kind: 'user', ledgerId, userActorId: user.actorId };
}

export function attributionFor(actor: LedgerActorRef): LedgerAttribution {
  return {
    kind: actor.kind === 'user' ? 'user' : 'self_reported',
    effectiveActor: actor,
    recordedBy: actor,
    executorDetails: actor.kind === 'user' ? NO_DETAILS : CHAT_DETAILS,
  };
}

function originFor(ledgerId: string, actor: LedgerActorRef): LedgerOrigin {
  return actor.kind === 'user'
    ? userOrigin(ledgerId, actor)
    : chatOrigin(ledgerId);
}

export function addInput(
  context: Pick<LedgerTestContext, 'ledgerId'>,
  actor: LedgerActorRef,
  params: LedgerAddEntryParams,
  idempotencyKey: string,
  overrides: Partial<LedgerAddEntryInput> = {},
): LedgerAddEntryInput {
  return {
    ledgerId: context.ledgerId,
    author: actor,
    authorDetails: actor.kind === 'user' ? NO_DETAILS : CHAT_DETAILS,
    origin: originFor(context.ledgerId, actor),
    attribution: attributionFor(actor),
    owner: actor,
    params,
    idempotencyKey,
    ...overrides,
  };
}

export function updateInput(
  context: Pick<LedgerTestContext, 'ledgerId'>,
  actor: LedgerActorRef,
  params: LedgerUpdateEntryParams,
  idempotencyKey: string,
  overrides: Partial<LedgerUpdateEntryInput> = {},
): LedgerUpdateEntryInput {
  return {
    ledgerId: context.ledgerId,
    attribution: attributionFor(actor),
    invocationOrigin: originFor(context.ledgerId, actor),
    params,
    newOwner: null,
    mayUpdateAnyOpenEntry: actor.kind === 'user',
    idempotencyKey,
    ...overrides,
  };
}
