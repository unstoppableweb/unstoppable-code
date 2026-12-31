import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import {
  AgentFeedError,
  type AgentActionCall,
  type AgentFeedPort,
} from '@canopy/agent-actions';
import {
  LEDGER_LIMITS,
  LedgerEntriesSearchResultSchema,
  LedgerEntryAddResultSchema,
  LedgerEntryUpdateResultSchema,
  type LedgerActorRef,
  type LedgerAuthorDetails,
  type LedgerCommandReceipt,
  type LedgerEntriesSearchParams,
  type LedgerEntriesSearchResult,
  type LedgerEntryAddParams,
  type LedgerEntryUpdateParams,
  type LedgerGlobalOwner,
  type LedgerToolFailure,
} from '@canopy/protocol/canopy-core';
import {
  CloudLedgerError,
  bindCloudLedger,
  registerCloudLedgerActor,
  type CloudLedgerAccount,
  type CloudLedgerAttempt,
  type CloudLedgerScope,
} from '@/lib/ledger/cloud-writer';
import { operateCloudLedger } from '@/lib/web-core/cloud-run-ledger';
import {
  WEB_CORE_KEY_REUSED_MESSAGE,
  WebCoreError,
} from '@/lib/web-core/operations';
import { coreTurnIdOfCall, type WebAgentActionHost } from './host-context';

export interface WebFeedLedger {
  bind(
    account: CloudLedgerAccount,
    owner: LedgerGlobalOwner,
  ): Promise<CloudLedgerScope | null>;
  registerChat(
    ledger: CloudLedgerScope,
    chat: { readonly originKey: string; readonly displayName: string },
  ): Promise<LedgerActorRef>;
  add(
    attempt: CloudLedgerAttempt,
    params: LedgerEntryAddParams,
  ): Promise<LedgerCommandReceipt>;
  update(
    attempt: CloudLedgerAttempt,
    params: LedgerEntryUpdateParams,
  ): Promise<LedgerCommandReceipt>;
  search(
    attempt: CloudLedgerAttempt,
    params: LedgerEntriesSearchParams,
  ): Promise<LedgerEntriesSearchResult>;
}

const CLOUD_FEED_LEDGER: WebFeedLedger = {
  bind: (account, owner) => bindCloudLedger(account, owner),
  registerChat: (ledger, chat) =>
    registerCloudLedgerActor(ledger, { kind: 'chat', ...chat }),
  add: async (attempt, params) =>
    LedgerEntryAddResultSchema.parse(
      await operateCloudLedger(attempt, 'core.ledger.entry.add', params),
    ),
  update: async (attempt, params) =>
    LedgerEntryUpdateResultSchema.parse(
      await operateCloudLedger(attempt, 'core.ledger.entry.update', params),
    ),
  search: async (attempt, params) =>
    LedgerEntriesSearchResultSchema.parse(
      await operateCloudLedger(attempt, 'core.ledger.entries.search', params),
    ),
};

const IDEMPOTENCY_KEY_MAX_LENGTH = 512;

export function chatLedgerOwner(host: WebAgentActionHost): LedgerGlobalOwner {
  const organizationId =
    host.chat.workspaceOwnerOrganization?.externalId.toLowerCase() ?? null;
  const personal =
    host.user.personalOrganizationExternalId?.toLowerCase() ?? null;
  return organizationId === null || organizationId === personal
    ? { kind: 'personal' }
    : { kind: 'organization', organizationId };
}

function bounded(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0 || trimmed.includes('\0'))
    return null;
  return Array.from(trimmed)
    .slice(0, LEDGER_LIMITS.settingMaxCodePoints)
    .join('');
}

function authorDetailsOf(host: WebAgentActionHost): LedgerAuthorDetails {
  return {
    harness: null,
    model: bounded(host.chat.modelDefinitionId),
    thinkingEffort: bounded(host.chat.thinkingLevel),
    mode: 'default',
    pipelineExecutionId: null,
    settingsRevision: null,
    unavailableReason: null,
  };
}

function originField(value: string | undefined): string | undefined {
  return value !== undefined &&
    value.length > 0 &&
    value.length <= LEDGER_LIMITS.opaqueIdMaxCodePoints &&
    !value.includes('\0')
    ? value
    : undefined;
}

function writeKey(idempotencyKey: string | undefined): string {
  if (idempotencyKey === undefined) return `call:${randomUUID()}`;
  return idempotencyKey.length <= IDEMPOTENCY_KEY_MAX_LENGTH
    ? idempotencyKey
    : `invocation-sha256:${createHash('sha256').update(idempotencyKey).digest('hex')}`;
}

function unavailable(
  reason: 'no_ledger_scope' | 'ledger_runtime_unavailable',
): AgentFeedError {
  return new AgentFeedError({ kind: 'unavailable', reason });
}

function refusal(error: unknown, selfActorId: string): unknown {
  const refused = (failure: LedgerToolFailure): AgentFeedError =>
    new AgentFeedError({ kind: 'refused', failure }, selfActorId);
  if (error instanceof CloudLedgerError)
    return refused({ details: error.details, kind: null });
  if (error instanceof WebCoreError)
    return error.payload.message === WEB_CORE_KEY_REUSED_MESSAGE
      ? refused({ details: { reason: 'IDEMPOTENCY_KEY_REUSED' }, kind: null })
      : refused({ details: null, kind: error.payload.kind });
  return error;
}

export function createWebFeedPort(
  ledger: WebFeedLedger = CLOUD_FEED_LEDGER,
): AgentFeedPort<WebAgentActionHost> {
  const attemptFor = async (
    call: AgentActionCall<WebAgentActionHost>,
  ): Promise<CloudLedgerAttempt> => {
    const { host } = call;
    let scope: CloudLedgerScope | null;
    let actor: LedgerActorRef;
    try {
      scope = await ledger.bind(
        { id: host.user.id, externalId: host.user.externalId },
        chatLedgerOwner(host),
      );
      if (scope === null) throw unavailable('no_ledger_scope');
      actor = await ledger.registerChat(scope, {
        originKey: `chat:${host.chat.chatId}`,
        displayName: host.chat.title ?? '',
      });
    } catch (error) {
      if (error instanceof AgentFeedError) throw error;
      throw unavailable('ledger_runtime_unavailable');
    }
    const turnId = originField(coreTurnIdOfCall(call) ?? undefined);
    const toolCallId = originField(call.toolUseId);
    return {
      attemptKey: `cloud-chat:${scope.scope.ledgerId}:${host.chat.chatId}`,
      ledger: scope,
      actor,
      authorDetails: authorDetailsOf(host),
      origin: {
        kind: 'chat',
        ledgerId: scope.scope.ledgerId,
        chatId: host.chat.chatId,
        ...(turnId === undefined ? {} : { turnId }),
        ...(toolCallId === undefined ? {} : { toolCallId }),
      },
      secretValues: [],
    };
  };

  return {
    add: async (params, idempotencyKey, call) => {
      const attempt = await attemptFor(call);
      try {
        const receipt = await ledger.add(attempt, {
          ...params,
          _meta: { idempotencyKey: writeKey(idempotencyKey) },
        });
        return { receipt, selfActorId: attempt.actor.actorId };
      } catch (error) {
        throw refusal(error, attempt.actor.actorId);
      }
    },
    update: async (params, idempotencyKey, call) => {
      const attempt = await attemptFor(call);
      try {
        const receipt = await ledger.update(attempt, {
          ...params,
          _meta: { idempotencyKey: writeKey(idempotencyKey) },
        });
        return { receipt, selfActorId: attempt.actor.actorId };
      } catch (error) {
        throw refusal(error, attempt.actor.actorId);
      }
    },
    search: async (params, call) => {
      const attempt = await attemptFor(call);
      try {
        const result = await ledger.search(attempt, params);
        return { result, selfActorId: attempt.actor.actorId };
      } catch (error) {
        throw refusal(error, attempt.actor.actorId);
      }
    },
  };
}
