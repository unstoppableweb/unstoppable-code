import { randomUUID } from 'node:crypto';
import type { ApprovalPromptDecision } from '@canopy/protocol/approvals';
import {
  type CanopyCallerDescriptor,
  CORE_APPROVAL_GRANTS,
  CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
  type CoreApprovalPendingDecision,
  type CoreApprovalPendingEventItem,
  type CoreApprovalPendingOpenResult,
  type CoreApprovalPendingPresentation,
  type CoreApprovalPendingSettlement,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
  CanopyStreamSink,
} from '../../../runtime/types';
import {
  ChatWaitLifecycle,
  CHAT_WAIT_NO_CLIENT_MODE,
  type ChatWaitScope,
} from '../waits/chat-wait-lifecycle';
import {
  CoreApprovalRequests,
  type ApprovalAuthorityRevisions,
  type ApprovalClientPort,
  type ApprovalRevalidation,
  type ApprovalSettlement,
  type DeliveredApprovalRequest,
} from './approval-requests';

type PendingSink = CanopyStreamSink<CoreApprovalPendingEventItem>;

/** Stream key for every chat of one worktree (`chatId: null`). */
const WILDCARD_CHAT = '\0wildcard';

function scopeKey(
  workspaceId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${workspaceId}\0${worktreeId}\0${chatId}`;
}

/**
 * The broker keys replay detection on behavior and scope only, so it holds a
 * decision without its rule target; the protocol decision with its target is
 * kept beside it and returned on settlement.
 */
function brokerDecisionOf(
  decision: CoreApprovalPendingDecision,
): ApprovalPromptDecision {
  return {
    behavior: decision.behavior,
    scope: decision.scope,
    ...(decision.message !== undefined ? { message: decision.message } : {}),
    ...(decision.stopTurn !== undefined ? { stopTurn: decision.stopTurn } : {}),
  };
}

function protocolDecisionOf(
  decision: ApprovalPromptDecision,
  answered: CoreApprovalPendingDecision | undefined,
): CoreApprovalPendingDecision {
  if (
    answered !== undefined &&
    answered.behavior === decision.behavior &&
    answered.scope === decision.scope
  ) {
    return answered;
  }
  return {
    behavior: decision.behavior,
    scope: decision.scope,
    ...(decision.message !== undefined ? { message: decision.message } : {}),
    ...(decision.stopTurn !== undefined ? { stopTurn: decision.stopTurn } : {}),
  };
}

/** Keyed respond outcomes kept for replay, oldest evicted first. */
export const APPROVAL_PENDING_RESPOND_KEY_MEMORY = 512;

/**
 * Early terminal settlements (`revise` deny/failed verdicts and `cancel`
 * requests that arrive before `open`) kept so a reordered `open` settles
 * immediately instead of bypassing a policy deny or leaking an orphan.
 */
const APPROVAL_PENDING_EARLY_SETTLEMENT_MEMORY = 1024;
/** How long an unconsumed early settlement stays valid before expiring. */
const APPROVAL_PENDING_EARLY_SETTLEMENT_TTL_MS = 60_000;

function idempotencyConflict(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message:
      'This idempotency key was already used for a different approval answer.',
    retry: { kind: 'never' },
  });
}

/** The pending approval broker's operations (CAN-6995 S4, CAN-9909). */
export const CORE_APPROVAL_PENDING_DEFINITIONS = {
  queries: CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  instructions: CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  streams: CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
};

/** Handlers for every pending approval operation, over one broker. */
export interface ApprovalPendingHandlers {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_APPROVAL_PENDING_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS
  >;
  streams: CanopyDispatcherStreamHandlerMap<
    typeof CORE_APPROVAL_PENDING_STREAM_DEFINITIONS
  >;
}

export interface ApprovalPendingHandlersOptions {
  /**
   * Whose `wait`-delivery requests are held while no client is attached,
   * instead of failing at once (CAN-10760 R7a: the daemon's own chat turns).
   * Composed in process, so no caller can ask for it on the wire; every other
   * request, and every `events` one, keeps the no-client rule.
   */
  readonly holdsWithoutClient?: (caller: CanopyCallerDescriptor) => boolean;
}

/** Builds the approval-pending broker module for the daemon (CAN-6995 S4). */
export function createDaemonApprovalPendingModule(
  options: ApprovalPendingHandlersOptions = {},
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.approval.pending',
    plane: 'core',
    definitions: CORE_APPROVAL_PENDING_DEFINITIONS,
    handlers: createApprovalPendingHandlers(options),
  });
}

/**
 * One pending approval broker and its operation handlers. core-daemon serves
 * them as a module; a host that cannot reach the daemon as its proven peer
 * (Electron main on Windows, CAN-5771 D19) serves the same handlers in
 * process, so both hosts settle requests by the same rules.
 */
export function createApprovalPendingHandlers(
  options: ApprovalPendingHandlersOptions = {},
): ApprovalPendingHandlers {
  // Active events stream sinks: scopeKey → Set<PendingSink>.
  const eventSinks = new Map<string, Set<PendingSink>>();

  // One-use secret consumers: requestId → resolve. Never logged or stored.
  const secretConsumers = new Map<string, (secret: string) => void>();

  // The protocol decision (with its rule target) that settled each request.
  const answeredDecisions = new Map<string, CoreApprovalPendingDecision>();

  // Keyed respond outcomes: caller and idempotency key → params and result.
  const respondOutcomes = new Map<
    string,
    { readonly fingerprint: string; readonly settled: boolean }
  >();

  // `events`-delivery requests: requestId → their chat's stream key.
  const detached = new Map<string, string>();

  // Open requests of the core's own turns: the core itself stores the rule a
  // project or global answer asks for, so only a responder that may write
  // rules can give one (CAN-10760 R7a).
  const storesAnswerRules = new Set<string>();

  // Host verdicts for the next revalidation of each open request.
  const hostVerdicts = new Map<string, ApprovalRevalidation>();

  // Terminal settlements (policy deny/failed verdicts or cancels) that arrived
  // before their `open` reached this broker; bounded by TTL and count, and
  // evicting cancels before policy denies so unknown cancels cannot displace
  // a pending deny verdict.
  const earlySettlements = new Map<
    string,
    {
      readonly settlement: CoreApprovalPendingSettlement;
      readonly expiresAt: number;
    }
  >();

  // Recently settled request IDs (bounded FIFO), so a late cancel or revise
  // verdict for an already-settled request never pollutes `earlySettlements`.
  const settledIds = new Set<string>();

  function rememberSettledId(requestId: string): void {
    settledIds.delete(requestId);
    settledIds.add(requestId);
    while (settledIds.size > APPROVAL_PENDING_EARLY_SETTLEMENT_MEMORY) {
      const oldest = settledIds.values().next();
      if (oldest.done) break;
      settledIds.delete(oldest.value);
    }
  }

  function pruneExpiredEarlySettlements(now: number): void {
    for (const [id, entry] of earlySettlements) {
      if (entry.expiresAt <= now) earlySettlements.delete(id);
    }
  }

  function rememberEarlySettlement(
    requestId: string,
    settlement: CoreApprovalPendingSettlement,
  ): void {
    // Already settled: nothing will open this request again.
    if (settledIds.has(requestId)) return;
    const now = Date.now();
    pruneExpiredEarlySettlements(now);
    // Keep the first terminal outcome, matching in-order execution where the
    // first deny/failed verdict or cancel settles the request.
    if (earlySettlements.has(requestId)) return;
    earlySettlements.set(requestId, {
      settlement,
      expiresAt: now + APPROVAL_PENDING_EARLY_SETTLEMENT_TTL_MS,
    });
    while (earlySettlements.size > APPROVAL_PENDING_EARLY_SETTLEMENT_MEMORY) {
      // Prefer evicting an older cancel before evicting a policy deny/failed
      // verdict so unknown cancels can never displace a pending policy deny.
      let victim: string | undefined;
      for (const [id, entry] of earlySettlements) {
        if (entry.settlement.state === 'cancelled') {
          victim = id;
          break;
        }
      }
      if (victim === undefined) {
        const oldest = earlySettlements.keys().next();
        if (oldest.done) break;
        victim = oldest.value;
      }
      earlySettlements.delete(victim);
    }
  }

  // Policy revision counter; the host advances it via core.approval.pending.revise.
  let policyRevision = 0;
  // The newest host authority revision `revise` reported; fences hostRelease.
  let hostAuthorityRevision = -1;
  const revisionListeners = new Set<(r: number) => void>();

  const revisions: ApprovalAuthorityRevisions = {
    current: () => policyRevision,
    subscribe: (listener) => {
      revisionListeners.add(listener);
      return () => void revisionListeners.delete(listener);
    },
  };

  const sinkCount = (key: string): number => eventSinks.get(key)?.size ?? 0;

  const attachedTo = (key: string): boolean =>
    sinkCount(key) > 0 || sinkCount(wildcardKey(key)) > 0;

  const hasSink = (scope: ChatWaitScope | null): boolean =>
    scope !== null &&
    attachedTo(scopeKey(scope.workspaceId, scope.worktreeId, scope.chatId));

  const waits = new ChatWaitLifecycle({
    presence: { attached: hasSink },
    noClientMode: CHAT_WAIT_NO_CLIENT_MODE,
  });

  const broker = new CoreApprovalRequests<CoreApprovalPendingPresentation>({
    waits,
    revisions,
    newId: randomUUID,
  });

  function wildcardKey(chatKey: string): string {
    const sep = chatKey.lastIndexOf('\0');
    return sep === -1 ? chatKey : chatKey.slice(0, sep + 1) + WILDCARD_CHAT;
  }

  const emitToScope = (
    key: string,
    item: CoreApprovalPendingEventItem,
  ): void => {
    for (const target of [key, wildcardKey(key)]) {
      const sinks = eventSinks.get(target);
      if (!sinks) continue;
      for (const sink of sinks) sink.emit(item);
    }
  };

  const waitFor = (
    key: string,
    attached: boolean,
    signal: AbortSignal,
  ): Promise<void> =>
    new Promise<void>((resolve) => {
      if (signal.aborted || attachedTo(key) === attached) {
        resolve();
        return;
      }
      const timer = setInterval(() => {
        if (signal.aborted || attachedTo(key) === attached) {
          clearInterval(timer);
          resolve();
        }
      }, 50);
      signal.addEventListener(
        'abort',
        () => {
          clearInterval(timer);
          resolve();
        },
        { once: true },
      );
    });

  function makePort(
    key: string,
  ): ApprovalClientPort<CoreApprovalPendingPresentation> {
    return {
      presence: {
        attached: () => attachedTo(key),
        whenAttached: (signal) => waitFor(key, true, signal),
        whenDetached: (signal) => waitFor(key, false, signal),
      },
      deliver: (
        request: DeliveredApprovalRequest<CoreApprovalPendingPresentation>,
      ) => {
        emitToScope(key, {
          kind: 'deliver',
          requestId: request.requestId,
          policyRevision: request.policyRevision,
          presentation: request.presentation,
        });
      },
      withdraw: (requestId) => {
        emitToScope(key, { kind: 'withdraw', requestId });
      },
      // The `respond` grant is scoped to the launching desktop's proven peer
      // (connectionCaller in daemon.ts), which checks the answering window
      // itself before it forwards; no other caller reaches this.
      accepts: (responder) =>
        typeof responder === 'string' && responder.length > 0,
    };
  }

  function settle(
    requestId: string,
    settlement: ApprovalSettlement,
    secret: string | null,
  ): CoreApprovalPendingSettlement {
    const answered = answeredDecisions.get(requestId);
    answeredDecisions.delete(requestId);
    hostVerdicts.delete(requestId);
    storesAnswerRules.delete(requestId);
    earlySettlements.delete(requestId);
    rememberSettledId(requestId);
    switch (settlement.state) {
      case 'allowed':
        return {
          state: 'allowed',
          decision: protocolDecisionOf(settlement.decision, answered),
          by: settlement.by,
          secret,
        };
      case 'denied':
        if (settlement.by === 'policy') {
          return { state: 'denied', by: 'policy', reason: settlement.reason };
        }
        return {
          state: 'denied',
          decision: protocolDecisionOf(settlement.decision, answered),
          by: settlement.by,
        };
      case 'cancelled':
        return { state: 'cancelled', reason: settlement.reason };
      case 'expired':
        return { state: 'expired' };
      case 'failed':
        return { state: 'failed', reason: settlement.reason };
    }
  }

  /** Answers through the broker, keeping the protocol decision on acceptance. */
  function answer(
    requestId: string,
    scope: ChatWaitScope,
    responder: string,
    revision: number | null,
    decision: CoreApprovalPendingDecision,
  ): boolean {
    const result = broker.respond({
      requestId,
      scope,
      responderId: responder,
      responder,
      policyRevision: revision,
      decision: brokerDecisionOf(decision),
    });
    // The open call reads this only after the settlement resolves, which is
    // always a later microtask than this synchronous handler.
    if (result.status === 'accepted')
      answeredDecisions.set(requestId, decision);
    return result.status !== 'refused';
  }

  return {
    queries: {
      'core.approval.pending.list': (params) => {
        const { projectId, worktreeId, chatId } = params;
        const pending = broker
          .pending()
          .filter(
            (v) =>
              v.scope.workspaceId === projectId &&
              v.scope.worktreeId === worktreeId &&
              (chatId === null || v.scope.chatId === chatId),
          )
          .map((v) => ({
            requestId: v.requestId,
            policyRevision: v.policyRevision,
            presentation: v.presentation,
          }));
        return { pending };
      },
    },
    instructions: {
      'core.approval.pending.open': async (
        params,
        context,
      ): Promise<CoreApprovalPendingOpenResult> => {
        const { requestId, presentation, sessionKey, timeoutMs } = params;
        const now = Date.now();
        const early = earlySettlements.get(requestId);
        if (early !== undefined) {
          earlySettlements.delete(requestId);
          if (early.expiresAt > now) {
            rememberSettledId(requestId);
            return early.settlement;
          }
        }
        // Applies to both `wait` and `events` delivery: an already-aborted open
        // call must not register an orphaned pending request in the broker.
        if (context.signal.aborted) {
          return { state: 'cancelled', reason: 'host_disconnected' };
        }
        const { projectId, worktreeId, chatId, secretInput } = presentation;
        const scope: ChatWaitScope = {
          workspaceId: projectId,
          worktreeId,
          chatId,
        };
        const port = makePort(scopeKey(projectId, worktreeId, chatId));

        let secretResolve: ((secret: string) => void) | null = null;
        const secretPromise =
          secretInput !== undefined
            ? new Promise<string>((resolve) => {
                secretResolve = resolve;
              })
            : null;

        const ownTurn =
          params.delivery !== 'events' &&
          options.holdsWithoutClient?.(context.caller) === true;
        if (ownTurn) storesAnswerRules.add(requestId);
        const handle = broker.open({
          requestId,
          owner: sessionKey,
          scope,
          presentation: (rid) => {
            if (secretResolve !== null) secretConsumers.set(rid, secretResolve);
            return presentation;
          },
          port,
          timeoutMs: timeoutMs ?? null,
          holdWithoutClient: ownTurn,
          // The host owns policy: it sends a verdict for each of its
          // requests with `revise`. No verdict re-delivers the card.
          revalidate: (): Promise<ApprovalRevalidation> => {
            const verdict = hostVerdicts.get(requestId) ?? 'prompt';
            hostVerdicts.delete(requestId);
            return Promise.resolve(verdict);
          },
        });

        const finished = async (): Promise<CoreApprovalPendingSettlement> => {
          try {
            const settlement = await handle.settled;
            const secret =
              settlement.state === 'allowed' && secretPromise !== null
                ? await secretPromise
                : null;
            return settle(handle.requestId, settlement, secret);
          } finally {
            secretConsumers.delete(handle.requestId);
          }
        };

        if (params.delivery === 'events') {
          // The host holds no call while this request waits: the settlement
          // goes out on the events stream, and a request no subscription
          // covers any more is cancelled (see the stream's cleanup).
          const key = scopeKey(projectId, worktreeId, chatId);
          detached.set(handle.requestId, key);
          void finished().then((settlement) => {
            detached.delete(handle.requestId);
            emitToScope(key, {
              kind: 'settled',
              requestId: handle.requestId,
              settlement,
            });
          });
          if (!attachedTo(key)) {
            broker.cancel(handle.requestId, 'host_disconnected');
          }
          return { state: 'open' };
        }

        // Cancel if the caller disconnects mid-flight.
        const onAbort = (): void => {
          broker.cancel(handle.requestId, 'host_disconnected');
        };
        context.signal.addEventListener('abort', onAbort, { once: true });

        try {
          return await finished();
        } finally {
          context.signal.removeEventListener('abort', onAbort);
        }
      },

      'core.approval.pending.cancel': (params) => {
        const { requestId, reason } = params;
        const cancelled = broker.cancel(requestId, reason);
        if (!cancelled) {
          rememberEarlySettlement(requestId, { state: 'cancelled', reason });
        }
        return { cancelled };
      },

      'core.approval.pending.revise': (params) => {
        const open = new Set(broker.pending().map((v) => v.requestId));
        for (const { requestId, result } of params.verdicts ?? []) {
          if (open.has(requestId)) {
            hostVerdicts.set(requestId, result);
          } else if (result === 'deny' || result === 'failed') {
            rememberEarlySettlement(requestId, {
              state: 'denied',
              by: 'policy',
              reason:
                result === 'deny' ? 'policy_denied' : 'revalidation_failed',
            });
          }
        }
        if (params.authorityRevision !== undefined) {
          hostAuthorityRevision = Math.max(
            hostAuthorityRevision,
            params.authorityRevision,
          );
        }
        policyRevision += 1;
        const next = policyRevision;
        // The broker starts each revalidation synchronously, so every
        // verdict above is read before this call returns.
        for (const listener of Array.from(revisionListeners)) {
          try {
            listener(next);
          } catch {
            /* one listener must not stop the others */
          }
        }
        return {};
      },

      'core.approval.pending.hostRelease': (params) => {
        const { requestId, sessionKey, decision, authorityRevision } = params;
        // A secret-input card is allowed only with its secret; a host
        // release would leave the open call waiting for one forever.
        if (secretConsumers.has(requestId)) return { settled: false };
        // A release decided under an authority revision older than one the
        // host has since reported (a narrowing) is stale.
        if (
          authorityRevision !== undefined &&
          authorityRevision < hostAuthorityRevision
        ) {
          return { settled: false };
        }
        const settled = broker.resolveFromHost(
          requestId,
          sessionKey,
          brokerDecisionOf(decision),
        );
        if (settled) answeredDecisions.set(requestId, decision);
        return { settled };
      },

      'core.approval.pending.respond': (params, context) => {
        const { requestId, projectId, worktreeId, chatId, decision } = params;
        // Keyed (protocol rule 4): a retry with the same key and params gets
        // the first outcome; the same key with other params is a conflict.
        const key = `${context.caller.clientInstanceId}\0${params._meta.idempotencyKey}`;
        const fingerprint = JSON.stringify([
          requestId,
          projectId,
          worktreeId,
          chatId,
          decision,
          params.policyRevision,
        ]);
        const earlier = respondOutcomes.get(key);
        if (earlier !== undefined) {
          if (earlier.fingerprint !== fingerprint) throw idempotencyConflict();
          return { settled: earlier.settled };
        }
        // A secret-input card may only be allowed via secretInput.
        const writesRule =
          (decision.scope === 'project' || decision.scope === 'global') &&
          storesAnswerRules.has(requestId);
        const settled =
          (decision.behavior === 'allow' && secretConsumers.has(requestId)) ||
          (writesRule &&
            !context.caller.grants.includes(CORE_APPROVAL_GRANTS.write))
            ? false
            : answer(
                requestId,
                { workspaceId: projectId, worktreeId, chatId },
                context.caller.clientInstanceId,
                params.policyRevision,
                decision,
              );
        respondOutcomes.set(key, { fingerprint, settled });
        while (respondOutcomes.size > APPROVAL_PENDING_RESPOND_KEY_MEMORY) {
          const oldest = respondOutcomes.keys().next();
          if (oldest.done) break;
          respondOutcomes.delete(oldest.value);
        }
        return { settled };
      },

      'core.approval.pending.dismiss': (params, context) => {
        const { requestId, projectId, worktreeId, chatId } = params;
        return {
          settled: answer(
            requestId,
            { workspaceId: projectId, worktreeId, chatId },
            context.caller.clientInstanceId,
            null,
            { behavior: 'deny', scope: 'once' },
          ),
        };
      },

      'core.approval.pending.secretInput': (params, context) => {
        const { requestId, bindingId, projectId, worktreeId, chatId } = params;
        const consume = secretConsumers.get(requestId);
        if (!consume) return { settled: false };

        const pending = broker.pending().find((v) => v.requestId === requestId);
        if (pending?.presentation.secretInput?.bindingId !== bindingId) {
          return { settled: false };
        }

        // The card's own revision: a secret typed into a card shown under
        // an older policy is refused as stale, like any other allow.
        const result = broker.respond({
          requestId,
          scope: { workspaceId: projectId, worktreeId, chatId },
          responderId: context.caller.clientInstanceId,
          responder: context.caller.clientInstanceId,
          policyRevision: params.policyRevision ?? null,
          decision: { behavior: 'allow', scope: 'once' },
        });
        if (result.status !== 'accepted') return { settled: false };

        // Secret reaches the consumer only after the broker accepted the allow.
        // Secret is never logged or persisted.
        secretConsumers.delete(requestId);
        consume(params.secret);
        return { settled: true };
      },
    },
    streams: {
      'core.approval.pending.events': (params, _context, sink) => {
        const { projectId, worktreeId, chatId } = params;
        // chatId: null means "all chats in this worktree". The wildcard key
        // starts with a NUL, so it never collides with a real chat id.
        const key = scopeKey(projectId, worktreeId, chatId ?? WILDCARD_CHAT);

        let sinks = eventSinks.get(key);
        if (!sinks) {
          sinks = new Set<PendingSink>();
          eventSinks.set(key, sinks);
        }
        sinks.add(sink);

        // Snapshot: emit all currently pending approvals for this scope.
        for (const view of broker.pending()) {
          const matchesChat = chatId === null || view.scope.chatId === chatId;
          if (
            view.scope.workspaceId === projectId &&
            view.scope.worktreeId === worktreeId &&
            matchesChat
          ) {
            sink.emit({
              kind: 'deliver',
              requestId: view.requestId,
              policyRevision: view.policyRevision,
              presentation: view.presentation,
            });
          }
        }

        return Promise.resolve(() => {
          sinks.delete(sink);
          if (sinks.size === 0) eventSinks.delete(key);
          // An `events`-delivery request whose chat no subscription covers
          // any more has lost its host: cancel it rather than wait forever.
          for (const [requestId, chatKey] of Array.from(detached)) {
            if (!attachedTo(chatKey)) {
              broker.cancel(requestId, 'host_disconnected');
            }
          }
        });
      },
    },
  };
}
