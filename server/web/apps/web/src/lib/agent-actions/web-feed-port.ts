// ---------------------------------------------------------------------------
// The cloud chat Feed port (CAN-6313): AddFeedEntry, SearchFeedEntries and
// UpdateFeedEntry for a cloud chat's agent.
//
// A cloud chat has no Ledger of its own yet: cloud tasks get Ledger scopes
// with M3, as worktree runs do. Until then it records in its owner's cloud
// Ledger, the global Ledger the cloud writer binds per account and run owner
// (CAN-6422), so its entries sit with the owner's cloud runs and show in the
// same Feed:
//
// - The account is the chat owner's; the owner is the calling chat's
//   project's saved owner, never one the call names. A Personal project's
//   Ledger is private; an organization's asks the mirror for the
//   organization, which it grants only under its usual membership, teams
//   and summaries rules. A summaries prohibition binds nothing, and the
//   tools answer that the chat has no Feed.
// - The chat writes as its own `chat` actor, registered once by its origin
//   (`chat:<chatId>`) under the chat's title, so its entries are its own and
//   `owner: "self"` means the chat. Its author details record the chat's
//   model and thinking level.
// - Writes and reads run through the web core's `core.ledger.*` dispatch for
//   bound cloud callers (`operateCloudLedger`, the one a run's attempt uses)
//   over the cloud writer and reads, so every Ledger rule has its one owner
//   there: policy and cascades in the protocol, the structural checks in the
//   mirror's push application, audience in its register service. A keyed
//   write runs once per chat and key.
// - The chat may assign entries to itself or to its person, with the
//   eligibility tokens the search's owner page issues; tokens are bound to
//   the chat and its Ledger.
// - Reference files name files on a computer, which a global Ledger has
//   none of: the writer refuses them (`INVALID_INPUT`, `referenceFiles`).
// ---------------------------------------------------------------------------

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

/**
 * The cloud writer and reads, as the Feed port uses them. The default runs
 * them against the mirror; tests substitute an in-memory Ledger.
 */
export interface WebFeedLedger {
  bind(
    account: CloudLedgerAccount,
    owner: LedgerGlobalOwner,
  ): Promise<CloudLedgerScope | null>;
  registerChat(
    ledger: CloudLedgerScope,
    chat: { readonly originKey: string; readonly displayName: string },
  ): Promise<LedgerActorRef>;
  /** Each throws `CloudLedgerError` to refuse. */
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

/**
 * The default: binding through the cloud writer, and each operation through
 * the web core's one `core.ledger.*` dispatch for a bound cloud Ledger
 * caller (`operateCloudLedger`), the one a run's attempt uses, so params and
 * results are checked with the operations' own schemas.
 */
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

/** Matches the request metadata's bound on idempotency keys. */
const IDEMPOTENCY_KEY_MAX_LENGTH = 512;

/**
 * The Ledger the calling chat records in: its project's saved owner's. A
 * project owned by the owner's personal organization records as Personal,
 * as the chat's cloud runs do.
 */
export function chatLedgerOwner(host: WebAgentActionHost): LedgerGlobalOwner {
  const organizationId =
    host.chat.workspaceOwnerOrganization?.externalId.toLowerCase() ?? null;
  const personal =
    host.user.personalOrganizationExternalId?.toLowerCase() ?? null;
  return organizationId === null || organizationId === personal
    ? { kind: 'personal' }
    : { kind: 'organization', organizationId };
}

/**
 * A setting as the Ledger records it: trimmed, then cut to the setting
 * limit. A value the mirror can't store (NUL) is left out.
 */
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
    // Core runs the chat's harness; the chat records no harness of its own.
    harness: null,
    model: bounded(host.chat.modelDefinitionId),
    thinkingEffort: bounded(host.chat.thinkingLevel),
    // Cloud chats have no plan mode or per-chat approval mode.
    mode: 'default',
    pipelineExecutionId: null,
    settingsRevision: null,
    unavailableReason: null,
  };
}

/** An opaque origin field the Ledger can store, or undefined. */
function originField(value: string | undefined): string | undefined {
  return value !== undefined &&
    value.length > 0 &&
    value.length <= LEDGER_LIMITS.opaqueIdMaxCodePoints &&
    !value.includes('\0')
    ? value
    : undefined;
}

/**
 * The write's key: the engine's, hashed when it passes the request
 * metadata's bound, or a fresh one that cannot dedupe when the call
 * carries no requestKey and no provider invocation.
 */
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

/**
 * A refusal as the tools report it: the Ledger's own, the keyed store's
 * key reuse as the Ledger names it, or another typed web core refusal by
 * its kind (an `unavailable` one stays an unknown outcome). Anything else is
 * rethrown, an unknown outcome.
 */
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

/** The Feed port of the calling chat, over `ledger`. */
export function createWebFeedPort(
  ledger: WebFeedLedger = CLOUD_FEED_LEDGER,
): AgentFeedPort<WebAgentActionHost> {
  /**
   * Binds the chat's Ledger and its actor for one call. Nothing has been
   * written when this fails, so a failure is the Feed being unavailable,
   * never an unknown outcome.
   */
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
      // Keys the chat's idempotency records and eligibility tokens, per
      // Ledger, so a project that changes owner never replays across them.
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
