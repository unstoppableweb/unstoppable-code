import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  LEDGER_LIMITS,
  LedgerOpaqueIdSchema,
  LedgerOwnerPipelineAgentSchema,
  type LedgerActorKind,
  type LedgerActorLabel,
  type LedgerContainer,
  type LedgerOwnerCandidate,
  type LedgerOwnerCandidatePage,
  type LedgerOwnerPipelineAgent,
  toLedgerDisplayName,
} from '@canopy/protocol/canopy-core';
import type { LedgerViewActorHost } from '@canopy/protocol/ledger-view';
import { chatDisplayLabel } from '@canopy/protocol';
import type { LedgerActorRecord } from './store';
import { readChatTabsFile } from './host-ports';
import { isRecord } from '../type-guards';
import type { LedgerCallerActor } from './caller-bindings';
import {
  getLedgerCallerBindingRegistry,
  type LedgerCallerBinding,
  type LedgerCallerBindingRegistry,
} from './caller-bindings';
import type {
  LedgerDelegateLineageOwner,
  LedgerDelegateLivenessSource,
  LedgerLiveDelegate,
} from './delegate-owners';
import { readLedgerNewDelegates } from './delegate-owners';
import type { LedgerStoreClient } from './ledger-store-client';
import type {
  LedgerPausedPipelineAgent,
  LedgerPipelineAgentSource,
} from './pipeline-agent-owners';
import { ledgerContainerKey, type LedgerBoundScope } from './scope-bindings';

export const LEDGER_USER_ACTOR_ORIGIN_KEY = 'user:local';
export const LEDGER_USER_ACTOR_DISPLAY_NAME = 'You';
export const LEDGER_ELIGIBILITY_TOKEN_LIFETIME_MS = 10 * 60 * 1_000;

const TOKEN_VERSION = 'v1';
const TOKEN_EXPIRY_TEXT = /^[0-9]{1,16}$/;
const REVISION_TEXT = /^(0|[1-9][0-9]{0,15})$/;
const OWNER_CURSOR_VERSION = 1;
const CHAT_ORIGIN_PREFIX = 'chat:';
const DELEGATE_ORIGIN_PREFIX = 'managed_delegation:';
const PIPELINE_AGENT_ORIGIN_PREFIX = 'pipeline_agent:';
const SAFE_CONTAINER_ID = /^[a-z0-9][a-z0-9-]*$/;

const DEFAULT_DISPLAY_NAMES: { readonly [Kind in LedgerActorKind]: string } = {
  user: LEDGER_USER_ACTOR_DISPLAY_NAME,
  chat: 'Chat',
  pipeline_agent: 'Workflow agent',
  managed_delegation: 'Delegate',
  background: 'Background task',
  ledger_sidecar: 'Feed sidecar',
};

export function ledgerActorOriginKey(actor: {
  readonly kind: LedgerActorKind;
  readonly originKey: string;
}): string {
  return actor.kind === 'user'
    ? LEDGER_USER_ACTOR_ORIGIN_KEY
    : `${actor.kind}:${actor.originKey}`;
}

export interface LedgerLiveChat {
  readonly chatId: string;
  readonly title: string;
  readonly createdAt: string | null;
  readonly lastActivityAt?: string;
}

export type LedgerChatLivenessSource = (
  container: LedgerContainer,
) => Promise<readonly LedgerLiveChat[]>;

function chatScopeOf(container: LedgerContainer): {
  projectId: string;
  worktreeId: string;
} | null {
  switch (container.kind) {
    case 'code_worktree':
      return {
        projectId: container.workspaceId,
        worktreeId: container.worktreeId,
      };
    case 'cowork_entry':
      return {
        projectId: container.workspaceId,
        worktreeId: container.entryId,
      };
    case 'advisor_entry':
      return {
        projectId: container.appWorkspaceId,
        worktreeId: container.entryId,
      };
    case 'global':
      return null;
  }
}

export async function readLedgerContainerLiveChats(
  container: LedgerContainer,
): Promise<LedgerLiveChat[]> {
  const chatScope = chatScopeOf(container);
  if (chatScope === null) return [];
  const { projectId, worktreeId } = chatScope;
  if (
    !SAFE_CONTAINER_ID.test(projectId) ||
    !SAFE_CONTAINER_ID.test(worktreeId)
  ) {
    return [];
  }
  const tabs = await readChatTabsFile(projectId, worktreeId);
  return tabs.tabs
    .filter((tab) => tab.kind !== 'file')
    .map((tab): LedgerLiveChat => {
      const lastMessageAt = tab.transcript?.lastMessageAt;
      const lastActivityAt =
        typeof lastMessageAt === 'number' && Number.isFinite(lastMessageAt)
          ? new Date(lastMessageAt).toISOString()
          : undefined;
      return {
        chatId: tab.id,
        title: chatDisplayLabel({
          title: tab.title,
          customTitle: tab.customTitle,
          description: tab.description,
          fallback: '',
        }),
        createdAt: typeof tab.createdAt === 'string' ? tab.createdAt : null,
        ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
      };
    });
}

export interface LedgerOwnerEligibilityTarget {
  readonly container: LedgerContainer;
  readonly actor?: {
    readonly kind: LedgerActorKind;
    readonly originKey: string;
  };
}

export interface LedgerEligibilityClaim {
  readonly ledgerId: string;
  readonly actorId: string;
  readonly container: LedgerContainer;
  readonly originKey: string;
  readonly runGeneration?: number;
  readonly checkpoint?: LedgerPipelineAgentCheckpoint;
  readonly delegateOwner?: LedgerDelegateLineageOwner;
}

export interface LedgerPipelineAgentCheckpoint {
  readonly checkpointId: string;
  readonly executionGeneration: number;
}

export interface LedgerOwnerEligibilityOptions {
  readonly now?: () => number;
  readonly tokenLifetimeMs?: number;
}

function incrementRevision(revisions: Map<string, number>, key: string): void {
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
}

function actorRevisionKey(containerKey: string, originKey: string): string {
  return JSON.stringify([containerKey, originKey]);
}

function tokenMacInput(
  claim: LedgerEligibilityClaim,
  fields: readonly string[],
): string {
  return [
    'ledger-owner-token',
    claim.ledgerId,
    claim.actorId,
    ...(claim.runGeneration === undefined
      ? []
      : [`run-generation:${String(claim.runGeneration)}`]),
    ...(claim.checkpoint === undefined
      ? []
      : [
          `checkpoint:${claim.checkpoint.checkpointId}`,
          `execution-generation:${String(claim.checkpoint.executionGeneration)}`,
        ]),
    ...(claim.delegateOwner === undefined
      ? []
      : [
          claim.delegateOwner.kind === 'chat'
            ? `delegate-owner:chat:${claim.delegateOwner.chatId}`
            : `delegate-owner:managed_delegation:${claim.delegateOwner.delegationId}`,
        ]),
    ...fields,
  ].join('\n');
}

export class LedgerOwnerEligibility {
  private readonly secret: Buffer = randomBytes(32);
  private readonly now: () => number;
  private readonly tokenLifetimeMs: number;
  private readonly containerRevisions = new Map<string, number>();
  private readonly actorRevisions = new Map<string, number>();
  private readonly fences = new Map<string, Promise<void>>();

  constructor(options: LedgerOwnerEligibilityOptions = {}) {
    this.now = options.now ?? ((): number => Date.now());
    this.tokenLifetimeMs =
      options.tokenLifetimeMs ?? LEDGER_ELIGIBILITY_TOKEN_LIFETIME_MS;
  }

  invalidate(target: LedgerOwnerEligibilityTarget): void {
    const containerKey = ledgerContainerKey(target.container);
    if (target.actor === undefined) {
      incrementRevision(this.containerRevisions, containerKey);
      return;
    }
    incrementRevision(
      this.actorRevisions,
      actorRevisionKey(containerKey, ledgerActorOriginKey(target.actor)),
    );
  }

  issueToken(claim: LedgerEligibilityClaim): string {
    const fields = [
      TOKEN_VERSION,
      String(this.now() + this.tokenLifetimeMs),
      ...this.revisions(claim),
    ];
    return [...fields, this.mac(tokenMacInput(claim, fields))].join('.');
  }

  checkToken(claim: LedgerEligibilityClaim, token: string): boolean {
    const parts = token.split('.');
    if (parts.length !== 5) return false;
    const [version, expiresAt, containerRevision, actorRevision, mac] = parts;
    if (
      version !== TOKEN_VERSION ||
      !TOKEN_EXPIRY_TEXT.test(expiresAt) ||
      !REVISION_TEXT.test(containerRevision) ||
      !REVISION_TEXT.test(actorRevision) ||
      !this.macMatches(
        tokenMacInput(claim, [
          version,
          expiresAt,
          containerRevision,
          actorRevision,
        ]),
        mac,
      )
    ) {
      return false;
    }
    if (this.now() >= Number(expiresAt)) return false;
    const [currentContainer, currentActor] = this.revisions(claim);
    return (
      containerRevision === currentContainer && actorRevision === currentActor
    );
  }

  async withAdmission<T>(ledgerId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.fences.get(ledgerId) ?? Promise.resolve();
    let release: () => void = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => held);
    this.fences.set(ledgerId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.fences.get(ledgerId) === tail) this.fences.delete(ledgerId);
    }
  }

  mac(input: string): string {
    return createHmac('sha256', this.secret).update(input).digest('base64url');
  }

  macMatches(input: string, mac: string): boolean {
    const expected = Buffer.from(this.mac(input), 'utf8');
    const actual = Buffer.from(mac, 'utf8');
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  }

  private revisions(claim: LedgerEligibilityClaim): [string, string] {
    const containerKey = ledgerContainerKey(claim.container);
    return [
      String(this.containerRevisions.get(containerKey) ?? 0),
      String(
        this.actorRevisions.get(
          actorRevisionKey(containerKey, claim.originKey),
        ) ?? 0,
      ),
    ];
  }
}

let defaultEligibility: LedgerOwnerEligibility | undefined;

export function getLedgerOwnerEligibility(): LedgerOwnerEligibility {
  defaultEligibility ??= new LedgerOwnerEligibility();
  return defaultEligibility;
}

export function invalidateLedgerOwnerEligibility(
  target: LedgerOwnerEligibilityTarget,
): void {
  getLedgerOwnerEligibility().invalidate(target);
}

export function withLedgerOwnerAdmission<T>(
  ledgerId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return getLedgerOwnerEligibility().withAdmission(ledgerId, fn);
}

export interface LedgerOwnerCandidateEntry {
  readonly record: LedgerActorRecord;
  readonly displayName: string;
  readonly sortKey: LedgerOwnerSortKey;
  readonly runGeneration?: number;
  readonly checkpoint?: LedgerPipelineAgentCheckpoint;
  readonly delegateOwner?: LedgerDelegateLineageOwner;
  readonly pipelineAgent?: LedgerOwnerPipelineAgent;
}

export type LedgerOwnerSortKey = readonly [number, string, string];

export interface LedgerOwnerPageRequest {
  readonly callerActorId: string;
  readonly delegateOwner?: LedgerDelegateLineageOwner;
  readonly delegationId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export type LedgerOwnerPageResult =
  | { readonly kind: 'page'; readonly page: LedgerOwnerCandidatePage }
  | { readonly kind: 'cursor_expired' };

export interface LedgerActorDirectoryOptions {
  readonly store: () => LedgerStoreClient;
  readonly liveChats: LedgerChatLivenessSource;
  readonly liveDelegates?: LedgerDelegateLivenessSource;
  readonly pipelineAgents?: LedgerPipelineAgentSource;
  readonly callerBindings?: Pick<LedgerCallerBindingRegistry, 'listForScope'>;
  readonly eligibility?: LedgerOwnerEligibility;
  readonly now?: () => number;
}

export type LedgerActorReadScope = Pick<
  LedgerBoundScope,
  'ledgerId' | 'container' | 'containerCreatedAt'
>;

export interface LedgerActorWorkView {
  readonly actors: readonly LedgerActorLabel[];
  readonly actorHosts: Readonly<Record<string, LedgerViewActorHost>>;
}

function compareSortKeys(
  left: LedgerOwnerSortKey,
  right: LedgerOwnerSortKey,
): number {
  if (left[0] !== right[0]) return left[0] - right[0];
  if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
  if (left[2] !== right[2]) return left[2] < right[2] ? -1 : 1;
  return 0;
}

function actorCacheKey(ledgerId: string, key: string): string {
  return `${ledgerId}\u0000${key}`;
}

function copyActorRecord(record: LedgerActorRecord): LedgerActorRecord {
  return Object.freeze({
    actor: Object.freeze({
      actorId: record.actor.actorId,
      kind: record.actor.kind,
      authorityId: record.actor.authorityId,
    }),
    ledgerId: record.ledgerId,
    originKey: record.originKey,
    displayName: record.displayName,
    createdAt: record.createdAt,
  });
}

function uniqueLiveChats(chats: readonly LedgerLiveChat[]): LedgerLiveChat[] {
  const seen = new Set<string>();
  return chats.filter((chat) => {
    if (
      seen.has(chat.chatId) ||
      !LedgerOpaqueIdSchema.safeParse(chat.chatId).success
    ) {
      return false;
    }
    seen.add(chat.chatId);
    return true;
  });
}

function delegateLineage(
  record: LedgerActorRecord,
  bindings: readonly LedgerCallerBinding[],
  delegates: readonly LedgerLiveDelegate[],
): {
  readonly delegationId: string;
  readonly rootChatId: string | null;
} | null {
  if (!record.originKey.startsWith(DELEGATE_ORIGIN_PREFIX)) return null;
  const bindingOrigin = latestBindingForActor(
    bindings,
    record,
    'managed_delegation',
  )?.origin;
  if (bindingOrigin?.kind === 'managed_delegation') {
    return {
      delegationId: record.originKey.slice(DELEGATE_ORIGIN_PREFIX.length),
      rootChatId:
        bindingOrigin.root.kind === 'chat' ? bindingOrigin.root.chatId : null,
    };
  }
  const delegate = delegates.find(
    (candidate) =>
      ledgerActorOriginKey({
        kind: 'managed_delegation',
        originKey: candidate.delegationId,
      }) === record.originKey,
  );
  return delegate === undefined
    ? null
    : { delegationId: delegate.delegationId, rootChatId: delegate.rootChatId };
}

function latestBindingForActor(
  bindings: readonly LedgerCallerBinding[],
  actor: LedgerActorRecord,
  role: LedgerCallerBinding['role'],
): LedgerCallerBinding | undefined {
  let latest: LedgerCallerBinding | undefined;
  for (const binding of bindings) {
    if (
      binding.role !== role ||
      ledgerActorOriginKey(binding.actor) !== actor.originKey ||
      (latest !== undefined && binding.registeredAt <= latest.registeredAt)
    ) {
      continue;
    }
    latest = binding;
  }
  return latest;
}

function pipelineAgentLocator(agent: LedgerPausedPipelineAgent): {
  readonly pipelineAgent?: LedgerOwnerPipelineAgent;
} {
  const locator = {
    executionId: agent.executionId,
    jobId: agent.jobId,
    stepId: agent.stepId,
    attempt: agent.attempt,
    checkpointId: agent.checkpointId,
  };
  const exact = LedgerOwnerPipelineAgentSchema.safeParse({
    ...locator,
    pausedAt: agent.pausedAt,
  });
  if (exact.success) return { pipelineAgent: exact.data };
  const withoutTime = LedgerOwnerPipelineAgentSchema.safeParse({
    ...locator,
    pausedAt: null,
  });
  return withoutTime.success ? { pipelineAgent: withoutTime.data } : {};
}

function selectableDelegates(
  delegates: readonly LedgerLiveDelegate[],
  liveChats: readonly LedgerLiveChat[],
): LedgerLiveDelegate[] {
  const liveChatIds = new Set(liveChats.map((chat) => chat.chatId));
  const seen = new Set<string>();
  return delegates.filter((delegate) => {
    if (
      seen.has(delegate.delegationId) ||
      !LedgerOpaqueIdSchema.safeParse(delegate.delegationId).success ||
      !Number.isSafeInteger(delegate.runGeneration) ||
      delegate.runGeneration < 1 ||
      !liveChatIds.has(delegate.rootChatId)
    ) {
      return false;
    }
    seen.add(delegate.delegationId);
    return true;
  });
}

export class LedgerActorDirectory {
  readonly eligibility: LedgerOwnerEligibility;
  private readonly options: LedgerActorDirectoryOptions;
  private readonly now: () => number;
  private readonly registrations = new Map<
    string,
    Promise<LedgerActorRecord>
  >();
  private readonly byActorId = new Map<string, LedgerActorRecord>();
  constructor(options: LedgerActorDirectoryOptions) {
    this.options = options;
    this.eligibility = options.eligibility ?? getLedgerOwnerEligibility();
    this.now = options.now ?? ((): number => Date.now());
  }

  ensureUser(scope: LedgerBoundScope): Promise<LedgerActorRecord> {
    return this.ensureRegistered(
      scope,
      'user',
      LEDGER_USER_ACTOR_ORIGIN_KEY,
      LEDGER_USER_ACTOR_DISPLAY_NAME,
    );
  }

  async ensureCaller(
    scope: LedgerBoundScope,
    actor: Readonly<LedgerCallerActor>,
  ): Promise<LedgerActorRecord> {
    const user = await this.ensureUser(scope);
    if (actor.kind === 'user') return user;
    return this.ensureHostActor(scope, actor);
  }

  async findCaller(
    scope: LedgerBoundScope,
    actor: Readonly<LedgerCallerActor>,
  ): Promise<LedgerActorRecord | null> {
    const originKey =
      actor.kind === 'user'
        ? LEDGER_USER_ACTOR_ORIGIN_KEY
        : ledgerActorOriginKey(actor);
    const actors = await this.options.store().listActors(scope.ledgerId);
    const found = actors.find(
      (record) =>
        record.originKey === originKey && record.actor.kind === actor.kind,
    );
    return found === undefined ? null : copyActorRecord(found);
  }

  ensureHostActor(
    scope: LedgerBoundScope,
    actor: Readonly<LedgerCallerActor>,
  ): Promise<LedgerActorRecord> {
    if (actor.kind === 'user') return this.ensureUser(scope);
    return this.ensureRegistered(
      scope,
      actor.kind,
      ledgerActorOriginKey(actor),
      toLedgerDisplayName(actor.displayName, DEFAULT_DISPLAY_NAMES[actor.kind]),
    );
  }

  ensureChat(
    scope: LedgerBoundScope,
    chat: LedgerLiveChat,
  ): Promise<LedgerActorRecord> {
    return this.ensureRegistered(
      scope,
      'chat',
      ledgerActorOriginKey({ kind: 'chat', originKey: chat.chatId }),
      toLedgerDisplayName(chat.title, DEFAULT_DISPLAY_NAMES.chat),
    );
  }

  async findActor(
    scope: LedgerBoundScope,
    actorId: string,
  ): Promise<LedgerActorRecord | null> {
    const key = actorCacheKey(scope.ledgerId, actorId);
    const cached = this.byActorId.get(key);
    if (cached !== undefined) return cached;
    const actors = await this.options.store().listActors(scope.ledgerId);
    for (const actor of actors) this.remember(copyActorRecord(actor));
    return this.byActorId.get(key) ?? null;
  }

  private async actorRecordsFor(
    scope: LedgerActorReadScope,
    actorIds: readonly string[],
  ): Promise<LedgerActorRecord[]> {
    if (
      actorIds.some(
        (actorId) =>
          this.byActorId.get(actorCacheKey(scope.ledgerId, actorId)) ===
          undefined,
      )
    ) {
      const actors = await this.options.store().listActors(scope.ledgerId);
      for (const actor of actors) this.remember(copyActorRecord(actor));
    }
    return actorIds.flatMap((actorId): LedgerActorRecord[] => {
      const record = this.byActorId.get(actorCacheKey(scope.ledgerId, actorId));
      return record === undefined ? [] : [record];
    });
  }

  async labelsFor(
    scope: LedgerActorReadScope,
    actorIds: readonly string[],
  ): Promise<LedgerActorLabel[]> {
    const unique = Array.from(new Set(actorIds));
    const records = await this.actorRecordsFor(scope, unique);
    const chatNames = new Map<string, string>();
    if (records.some((record) => record.actor.kind === 'chat')) {
      const chats = uniqueLiveChats(
        await this.liveChats(scope.container).catch(() => []),
      );
      for (const chat of chats) {
        chatNames.set(
          ledgerActorOriginKey({ kind: 'chat', originKey: chat.chatId }),
          chat.title,
        );
      }
    }
    return records.map((record): LedgerActorLabel => {
      const chatName =
        record.actor.kind === 'chat'
          ? chatNames.get(record.originKey)
          : undefined;
      return {
        actorId: record.actor.actorId,
        kind: record.actor.kind,
        displayName:
          chatName === undefined
            ? record.displayName
            : toLedgerDisplayName(chatName, record.displayName),
      };
    });
  }

  async workViewFor(
    scope: LedgerActorReadScope,
    actorIds: readonly string[],
  ): Promise<LedgerActorWorkView> {
    const unique = Array.from(new Set(actorIds));
    const records = await this.actorRecordsFor(scope, unique);
    const hasChats = records.some(
      (record) =>
        record.actor.kind === 'chat' ||
        record.actor.kind === 'managed_delegation',
    );
    const chats = hasChats
      ? uniqueLiveChats(
          await this.options
            .liveChats(scope.container)
            .catch((): readonly LedgerLiveChat[] => []),
        )
      : [];
    const chatNames = new Map<string, string>();
    const liveChatIds = new Set<string>();
    for (const chat of chats) {
      const originKey = ledgerActorOriginKey({
        kind: 'chat',
        originKey: chat.chatId,
      });
      chatNames.set(originKey, chat.title);
      liveChatIds.add(originKey);
    }
    const bindings = (
      this.options.callerBindings ?? getLedgerCallerBindingRegistry()
    ).listForScope(scope.container, scope.containerCreatedAt);
    const delegates =
      (await this.options
        .liveDelegates?.(scope.container)
        .catch((): readonly LedgerLiveDelegate[] => [])) ?? [];
    const paused = this.pausedPipelineAgents(scope);
    const chatScope = chatScopeOf(scope.container);
    const actorHosts: Record<string, LedgerViewActorHost> = {};
    const actors: LedgerActorLabel[] = [];

    for (const record of records) {
      const chatName =
        record.actor.kind === 'chat'
          ? chatNames.get(record.originKey)
          : undefined;
      actors.push({
        actorId: record.actor.actorId,
        kind: record.actor.kind,
        displayName:
          chatName === undefined
            ? record.displayName
            : toLedgerDisplayName(chatName, record.displayName),
      });
      if (chatScope === null) continue;
      const { projectId, worktreeId } = chatScope;

      if (record.actor.kind === 'chat' && liveChatIds.has(record.originKey)) {
        const chatId = record.originKey.slice(CHAT_ORIGIN_PREFIX.length);
        actorHosts[record.actor.actorId] = {
          kind: 'chat',
          projectId,
          worktreeId,
          chatId,
        };
        continue;
      }

      if (record.actor.kind === 'managed_delegation') {
        const lineage = delegateLineage(record, bindings, delegates);
        if (lineage !== null) {
          actorHosts[record.actor.actorId] = {
            kind: 'delegation',
            projectId,
            worktreeId,
            ...lineage,
          };
        }
        continue;
      }

      if (
        record.actor.kind === 'pipeline_agent' &&
        record.originKey.startsWith(PIPELINE_AGENT_ORIGIN_PREFIX)
      ) {
        const binding = latestBindingForActor(
          bindings,
          record,
          'pipeline_agent',
        );
        const bindingOrigin = binding?.origin;
        if (bindingOrigin?.kind === 'pipeline_agent') {
          actorHosts[record.actor.actorId] = {
            kind: 'pipeline',
            projectId,
            worktreeId,
            executionId: bindingOrigin.executionId,
          };
          continue;
        }
        const agentSessionId = record.originKey.slice(
          PIPELINE_AGENT_ORIGIN_PREFIX.length,
        );
        const agent = paused.find(
          (candidate) => candidate.agentSessionId === agentSessionId,
        );
        if (agent !== undefined) {
          actorHosts[record.actor.actorId] = {
            kind: 'pipeline',
            projectId,
            worktreeId,
            executionId: agent.executionId,
          };
        }
      }
    }

    return { actors, actorHosts };
  }

  async listOwnerCandidates(
    scope: LedgerBoundScope,
    delegateOwner?: LedgerDelegateLineageOwner,
  ): Promise<LedgerOwnerCandidateEntry[]> {
    const user = await this.ensureUser(scope);
    const chats = uniqueLiveChats(await this.liveChats(scope.container));
    const delegates = selectableDelegates(
      await this.liveDelegates(scope.container),
      chats,
    );
    const retainedDelegateIds = new Set(
      delegates.map((delegate) => delegate.delegationId),
    );
    const newDelegates =
      delegateOwner === undefined
        ? []
        : selectableDelegates(
            await readLedgerNewDelegates(scope.container, delegateOwner),
            chats,
          ).filter(
            (delegate) => !retainedDelegateIds.has(delegate.delegationId),
          );
    const chatCandidates = await Promise.all(
      chats.map(async (chat): Promise<LedgerOwnerCandidateEntry> => {
        const record = await this.ensureChat(scope, chat);
        const displayName = toLedgerDisplayName(
          chat.title,
          DEFAULT_DISPLAY_NAMES.chat,
        );
        return {
          record,
          displayName,
          sortKey: [1, chat.createdAt ?? '', chat.chatId],
        };
      }),
    );
    const delegateCandidates = await Promise.all(
      delegates.map(async (delegate): Promise<LedgerOwnerCandidateEntry> => {
        const displayName = toLedgerDisplayName(
          delegate.description,
          DEFAULT_DISPLAY_NAMES.managed_delegation,
        );
        return {
          record: await this.ensureHostActor(scope, {
            kind: 'managed_delegation',
            originKey: delegate.delegationId,
            displayName,
          }),
          displayName,
          sortKey: [2, delegate.createdAt ?? '', delegate.delegationId],
          runGeneration: delegate.runGeneration,
        };
      }),
    );
    const pipelineAgentCandidates = await Promise.all(
      this.pausedPipelineAgents(scope).map(
        async (agent): Promise<LedgerOwnerCandidateEntry> => {
          const displayName = toLedgerDisplayName(
            agent.displayName,
            DEFAULT_DISPLAY_NAMES.pipeline_agent,
          );
          return {
            record: await this.ensureHostActor(scope, {
              kind: 'pipeline_agent',
              originKey: agent.agentSessionId,
              displayName,
            }),
            displayName,
            sortKey: [3, agent.pausedAt ?? '', agent.agentSessionId],
            checkpoint: {
              checkpointId: agent.checkpointId,
              executionGeneration: agent.executionGeneration,
            },
            ...pipelineAgentLocator(agent),
          };
        },
      ),
    );
    const newDelegateCandidates = await Promise.all(
      newDelegates.map(async (delegate): Promise<LedgerOwnerCandidateEntry> => {
        const displayName = toLedgerDisplayName(
          delegate.description,
          DEFAULT_DISPLAY_NAMES.managed_delegation,
        );
        return {
          record: await this.ensureHostActor(scope, {
            kind: 'managed_delegation',
            originKey: delegate.delegationId,
            displayName,
          }),
          displayName,
          sortKey: [2, delegate.createdAt ?? '', delegate.delegationId],
          runGeneration: delegate.runGeneration,
          ...(delegateOwner === undefined ? {} : { delegateOwner }),
        };
      }),
    );
    const candidates = [
      ...chatCandidates,
      ...delegateCandidates,
      ...newDelegateCandidates,
      ...pipelineAgentCandidates,
    ];
    candidates.sort((left, right) =>
      compareSortKeys(left.sortKey, right.sortKey),
    );
    return [
      {
        record: user,
        displayName: LEDGER_USER_ACTOR_DISPLAY_NAME,
        sortKey: [0, '', ''],
      },
      ...candidates,
    ];
  }

  async pageOwnerCandidates(
    scope: LedgerBoundScope,
    request: LedgerOwnerPageRequest,
  ): Promise<LedgerOwnerPageResult> {
    let after: LedgerOwnerSortKey | null = null;
    if (request.cursor !== undefined) {
      after = this.decodeOwnerCursor(scope, request.cursor);
      if (after === null) return { kind: 'cursor_expired' };
    }
    const limit = Math.min(
      Math.max(1, request.limit ?? LEDGER_LIMITS.ownersPageDefault),
      LEDGER_LIMITS.ownersPageMax,
    );
    const candidates = await this.listOwnerCandidates(
      scope,
      request.delegateOwner,
    );
    const exactDelegateOrigin =
      request.delegationId === undefined
        ? undefined
        : `${DELEGATE_ORIGIN_PREFIX}${request.delegationId}`;
    const remaining = candidates.filter(
      (candidate) =>
        (exactDelegateOrigin === undefined ||
          (candidate.record.actor.kind === 'managed_delegation' &&
            candidate.record.originKey === exactDelegateOrigin)) &&
        (after === null || compareSortKeys(candidate.sortKey, after) > 0),
    );
    const page = remaining.slice(0, limit);
    const last = page[page.length - 1];
    return {
      kind: 'page',
      page: {
        candidates: page.map((candidate): LedgerOwnerCandidate => ({
          actor: candidate.record.actor,
          displayName: candidate.displayName,
          eligibilityToken: this.issueEligibilityToken(
            scope,
            candidate.record,
            candidate.runGeneration,
            candidate.checkpoint,
            candidate.delegateOwner,
          ),
          isSelf: candidate.record.actor.actorId === request.callerActorId,
          ...(candidate.pipelineAgent === undefined
            ? {}
            : { pipelineAgent: candidate.pipelineAgent }),
        })),
        nextCursor:
          request.delegationId === undefined &&
          remaining.length > limit &&
          last !== undefined
            ? this.encodeOwnerCursor(scope, last.sortKey)
            : null,
      },
    };
  }

  issueEligibilityToken(
    scope: LedgerBoundScope,
    owner: LedgerActorRecord,
    runGeneration?: number,
    checkpoint?: LedgerPipelineAgentCheckpoint,
    delegateOwner?: LedgerDelegateLineageOwner,
  ): string {
    return this.eligibility.issueToken(
      claimFor(scope, owner, runGeneration, checkpoint, delegateOwner),
    );
  }

  async verifyOwnerEligibility(
    scope: LedgerBoundScope,
    owner: LedgerActorRecord,
    token: string,
    delegateOwner?: LedgerDelegateLineageOwner,
  ): Promise<boolean> {
    if (owner.actor.kind === 'pipeline_agent') {
      const agent = this.pausedPipelineAgent(scope, owner);
      return (
        agent !== undefined &&
        this.eligibility.checkToken(
          claimFor(scope, owner, undefined, {
            checkpointId: agent.checkpointId,
            executionGeneration: agent.executionGeneration,
          }),
          token,
        )
      );
    }
    if (owner.actor.kind === 'managed_delegation') {
      const delegate = await this.retainedDelegate(scope, owner);
      if (delegate !== null) {
        return this.eligibility.checkToken(
          claimFor(scope, owner, delegate.runGeneration),
          token,
        );
      }
      if (delegateOwner === undefined) return false;
      const newDelegate = await this.newDelegateForOwner(
        scope,
        owner,
        delegateOwner,
      );
      return (
        newDelegate !== null &&
        this.eligibility.checkToken(
          claimFor(
            scope,
            owner,
            newDelegate.runGeneration,
            undefined,
            delegateOwner,
          ),
          token,
        )
      );
    }
    if (!this.eligibility.checkToken(claimFor(scope, owner), token)) {
      return false;
    }
    return this.isAssignable(scope, owner);
  }

  withOwnerAdmission<T>(ledgerId: string, fn: () => Promise<T>): Promise<T> {
    return this.eligibility.withAdmission(ledgerId, fn);
  }

  withOwnerLifecycleAdmission<T>(
    owner: LedgerActorRecord,
    fn: () => Promise<T>,
  ): Promise<T> {
    const source = this.options.pipelineAgents;
    if (
      source === undefined ||
      owner.actor.kind !== 'pipeline_agent' ||
      !owner.originKey.startsWith(PIPELINE_AGENT_ORIGIN_PREFIX)
    ) {
      return fn();
    }
    const agent = source.find(
      owner.originKey.slice(PIPELINE_AGENT_ORIGIN_PREFIX.length),
    );
    return agent === undefined
      ? fn()
      : source.withAdmission(agent.executionId, fn);
  }

  forgetLedger(ledgerId: string): void {
    const prefix = actorCacheKey(ledgerId, '');
    this.registrations.forEach((_registration, key): void => {
      if (key.startsWith(prefix)) this.registrations.delete(key);
    });
    this.byActorId.forEach((_record, key): void => {
      if (key.startsWith(prefix)) this.byActorId.delete(key);
    });
  }

  private async retainedDelegate(
    scope: LedgerBoundScope,
    owner: LedgerActorRecord,
  ): Promise<LedgerLiveDelegate | null> {
    if (!owner.originKey.startsWith(DELEGATE_ORIGIN_PREFIX)) return null;
    const delegationId = owner.originKey.slice(DELEGATE_ORIGIN_PREFIX.length);
    const [chats, delegates] = await Promise.all([
      this.liveChats(scope.container),
      this.liveDelegates(scope.container),
    ]);
    return (
      selectableDelegates(delegates, uniqueLiveChats(chats)).find(
        (delegate) => delegate.delegationId === delegationId,
      ) ?? null
    );
  }

  private async newDelegateForOwner(
    scope: LedgerBoundScope,
    owner: LedgerActorRecord,
    delegateOwner: LedgerDelegateLineageOwner,
  ): Promise<LedgerLiveDelegate | null> {
    if (!owner.originKey.startsWith(DELEGATE_ORIGIN_PREFIX)) return null;
    const delegationId = owner.originKey.slice(DELEGATE_ORIGIN_PREFIX.length);
    try {
      const [chats, newDelegates] = await Promise.all([
        this.options.liveChats(scope.container),
        readLedgerNewDelegates(scope.container, delegateOwner),
      ]);
      return (
        selectableDelegates(newDelegates, uniqueLiveChats(chats)).find(
          (delegate) => delegate.delegationId === delegationId,
        ) ?? null
      );
    } catch {
      return null;
    }
  }

  async rootChatActorIds(
    scope: LedgerActorReadScope,
    chatId: string,
  ): Promise<string[]> {
    const chatOrigin = ledgerActorOriginKey({
      kind: 'chat',
      originKey: chatId,
    });
    const records = await this.options.store().listActors(scope.ledgerId);
    const actorIds = records.flatMap((record): string[] =>
      record.actor.kind === 'chat' && record.originKey === chatOrigin
        ? [record.actor.actorId]
        : [],
    );
    const delegateRecords = records.filter(
      (record) => record.actor.kind === 'managed_delegation',
    );
    if (delegateRecords.length === 0) return actorIds;
    const bindings = (
      this.options.callerBindings ?? getLedgerCallerBindingRegistry()
    ).listForScope(scope.container, scope.containerCreatedAt);
    const delegates =
      (await this.options
        .liveDelegates?.(scope.container)
        .catch((): readonly LedgerLiveDelegate[] => [])) ?? [];
    for (const record of delegateRecords) {
      if (delegateLineage(record, bindings, delegates)?.rootChatId === chatId) {
        actorIds.push(record.actor.actorId);
      }
    }
    return actorIds;
  }

  async managedDelegationActorIds(
    scope: LedgerActorReadScope,
    delegationIds: readonly string[],
  ): Promise<string[]> {
    const origins = new Set(
      delegationIds.map((delegationId) =>
        ledgerActorOriginKey({
          kind: 'managed_delegation',
          originKey: delegationId,
        }),
      ),
    );
    if (origins.size === 0) return [];
    const actors = await this.options.store().listActors(scope.ledgerId);
    return Array.from(
      new Set(
        actors.flatMap((actor): string[] =>
          actor.actor.kind === 'managed_delegation' &&
          origins.has(actor.originKey)
            ? [actor.actor.actorId]
            : [],
        ),
      ),
    );
  }

  private pausedPipelineAgents(
    scope: Pick<LedgerBoundScope, 'container' | 'containerCreatedAt'>,
  ): LedgerPausedPipelineAgent[] {
    const seen = new Set<string>();
    return (
      this.options.pipelineAgents?.list(
        scope.container,
        scope.containerCreatedAt,
      ) ?? []
    ).filter((agent) => {
      if (
        seen.has(agent.agentSessionId) ||
        !LedgerOpaqueIdSchema.safeParse(agent.agentSessionId).success
      ) {
        return false;
      }
      seen.add(agent.agentSessionId);
      return true;
    });
  }

  private pausedPipelineAgent(
    scope: LedgerBoundScope,
    owner: LedgerActorRecord,
  ): LedgerPausedPipelineAgent | undefined {
    if (!owner.originKey.startsWith(PIPELINE_AGENT_ORIGIN_PREFIX)) {
      return undefined;
    }
    const agentSessionId = owner.originKey.slice(
      PIPELINE_AGENT_ORIGIN_PREFIX.length,
    );
    return this.pausedPipelineAgents(scope).find(
      (agent) => agent.agentSessionId === agentSessionId,
    );
  }

  private liveChats(
    container: LedgerContainer,
  ): Promise<readonly LedgerLiveChat[]> {
    return container.kind === 'global'
      ? Promise.resolve([])
      : this.options.liveChats(container);
  }

  private liveDelegates(
    container: LedgerContainer,
  ): Promise<readonly LedgerLiveDelegate[]> {
    return this.options.liveDelegates === undefined ||
      container.kind === 'global'
      ? Promise.resolve([])
      : this.options.liveDelegates(container);
  }

  private async isAssignable(
    scope: LedgerBoundScope,
    owner: LedgerActorRecord,
  ): Promise<boolean> {
    if (owner.actor.kind === 'user') {
      return owner.originKey === LEDGER_USER_ACTOR_ORIGIN_KEY;
    }
    if (
      owner.actor.kind !== 'chat' ||
      !owner.originKey.startsWith(CHAT_ORIGIN_PREFIX)
    ) {
      return false;
    }
    const chatId = owner.originKey.slice(CHAT_ORIGIN_PREFIX.length);
    const chats = await this.liveChats(scope.container);
    return chats.some((chat) => chat.chatId === chatId);
  }

  private ensureRegistered(
    scope: LedgerBoundScope,
    kind: LedgerActorKind,
    originKey: string,
    displayName: string,
  ): Promise<LedgerActorRecord> {
    const key = actorCacheKey(scope.ledgerId, originKey);
    const cached = this.registrations.get(key);
    if (cached !== undefined) return cached;
    const pending = this.register(scope, kind, originKey, displayName);
    this.registrations.set(key, pending);
    void pending.catch((): void => {
      if (this.registrations.get(key) === pending) {
        this.registrations.delete(key);
      }
    });
    return pending;
  }

  private async register(
    scope: LedgerBoundScope,
    kind: LedgerActorKind,
    originKey: string,
    displayName: string,
  ): Promise<LedgerActorRecord> {
    const { actor } = await this.options.store().registerActor({
      ledgerId: scope.ledgerId,
      kind,
      authorityId: scope.authorityId,
      originKey,
      displayName,
    });
    const record = copyActorRecord(actor);
    this.remember(record);
    return record;
  }

  private remember(record: LedgerActorRecord): void {
    this.byActorId.set(
      actorCacheKey(record.ledgerId, record.actor.actorId),
      record,
    );
  }

  private encodeOwnerCursor(
    scope: LedgerBoundScope,
    sortKey: LedgerOwnerSortKey,
  ): string {
    const payload = Buffer.from(
      JSON.stringify({
        v: OWNER_CURSOR_VERSION,
        l: scope.ledgerId,
        k: sortKey,
        t: this.now(),
      }),
      'utf8',
    ).toString('base64url');
    return `${payload}.${this.eligibility.mac(ownerCursorMacInput(payload))}`;
  }

  private decodeOwnerCursor(
    scope: LedgerBoundScope,
    cursor: string,
  ): LedgerOwnerSortKey | null {
    const parts = cursor.split('.');
    if (parts.length !== 2) return null;
    const [payload, mac] = parts;
    if (!this.eligibility.macMatches(ownerCursorMacInput(payload), mac)) {
      return null;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (
      !isRecord(decoded) ||
      decoded.v !== OWNER_CURSOR_VERSION ||
      decoded.l !== scope.ledgerId ||
      typeof decoded.t !== 'number'
    ) {
      return null;
    }
    const age = this.now() - decoded.t;
    if (!(age >= 0 && age <= LEDGER_LIMITS.cursorLifetimeMs)) return null;
    return parseSortKey(decoded.k);
  }
}

function claimFor(
  scope: LedgerBoundScope,
  owner: LedgerActorRecord,
  runGeneration?: number,
  checkpoint?: LedgerPipelineAgentCheckpoint,
  delegateOwner?: LedgerDelegateLineageOwner,
): LedgerEligibilityClaim {
  return {
    ledgerId: scope.ledgerId,
    actorId: owner.actor.actorId,
    container: scope.container,
    originKey: owner.originKey,
    ...(runGeneration === undefined ? {} : { runGeneration }),
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(delegateOwner === undefined ? {} : { delegateOwner }),
  };
}

function ownerCursorMacInput(payload: string): string {
  return `ledger-owner-cursor\n${payload}`;
}

function parseSortKey(value: unknown): LedgerOwnerSortKey | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const group: unknown = value[0];
  const createdAt: unknown = value[1];
  const id: unknown = value[2];
  return typeof group === 'number' &&
    Number.isSafeInteger(group) &&
    typeof createdAt === 'string' &&
    typeof id === 'string'
    ? [group, createdAt, id]
    : null;
}
