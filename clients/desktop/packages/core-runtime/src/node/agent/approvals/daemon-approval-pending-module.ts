import { randomUUID } from 'node:crypto';
import type { ApprovalPromptDecision } from '@canopy/protocol/approvals';
import {
  type CanopyCallerDescriptor,
  CORE_APPROVAL_GRANTS,
  CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_SECRET_PLACE_REVISIONS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
  type CoreApprovalPendingDecision,
  type CoreApprovalPendingEventItem,
  type CoreApprovalPendingOpenResult,
  type CoreApprovalPendingPresentation,
  type CoreApprovalPendingSettlement,
  WORKER_AGENT_HOST_REQUESTS_PENDING_MAX,
  withoutSecretPlace,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
} from '@canopy/protocol/chat-targets';
import { CanopyOperationError } from '../../../runtime/errors';
import { requireCanopyScopedCall } from '../../../runtime/scoped-access';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import type {
  CanopyHandlerContext,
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

export const APPROVAL_PENDING_SCOPED_FAMILIES = {
  read: 'core.approval.scoped.read',
  respond: 'core.approval.scoped.respond',
} as const;

export function approvalNeedsDesktop(
  presentation: CoreApprovalPendingPresentation,
): boolean {
  const { kind } = presentation.details;
  return (
    presentation.surface === 'non-chat' ||
    presentation.secretInput !== undefined ||
    kind === 'agent-secret-use' ||
    kind === 'browser-upload' ||
    kind === 'browser-file-request'
  );
}

function approvalOpenToPairedDevices(scope: ChatWaitScope): boolean {
  const worktreeId = scope.worktreeId.toLowerCase();
  return (
    !isWorkflowAssistantScopeId(worktreeId) &&
    !isLegacyWorkflowArchiveScopeId(worktreeId)
  );
}

type SinkKind = 'host' | 'responder' | 'reader';

const WILDCARD_CHAT = '\0wildcard';

function scopeKey(
  workspaceId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${workspaceId}\0${worktreeId}\0${chatId}`;
}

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

export const APPROVAL_PENDING_RESPOND_KEY_MEMORY = 512;

const APPROVAL_PENDING_EARLY_SETTLEMENT_MEMORY = 1024;
const APPROVAL_PENDING_EARLY_SETTLEMENT_TTL_MS = 60_000;

export const APPROVAL_PENDING_HELD_MAX = WORKER_AGENT_HOST_REQUESTS_PENDING_MAX;
export const APPROVAL_PENDING_HELD_MAX_REASON = 'too_many_held';
export const APPROVAL_PENDING_STOPPING_REASON = 'core_stopping';

function idempotencyConflict(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message:
      'This idempotency key was already used for a different approval answer.',
    retry: { kind: 'never' },
  });
}

export const CORE_APPROVAL_PENDING_DEFINITIONS = {
  queries: CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  instructions: CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  streams: CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
};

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
  readonly holdsWithoutClient?: (caller: CanopyCallerDescriptor) => boolean;
  readonly stopping?: AbortSignal;
}

export function createDaemonApprovalPendingModule(
  options: ApprovalPendingHandlersOptions = {},
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.approval.pending',
    plane: 'core',
    definitions: CORE_APPROVAL_PENDING_DEFINITIONS,
    handlers: createApprovalPendingHandlers(options),
    schemaRevisions: {
      'core.approval.pending.events':
        CORE_APPROVAL_PENDING_SECRET_PLACE_REVISIONS.events,
      'core.approval.pending.list':
        CORE_APPROVAL_PENDING_SECRET_PLACE_REVISIONS.list,
      'core.approval.pending.open':
        CORE_APPROVAL_PENDING_SECRET_PLACE_REVISIONS.open,
    },
  });
}

export function createApprovalPendingHandlers(
  options: ApprovalPendingHandlersOptions = {},
): ApprovalPendingHandlers {
  const eventSinks = new Map<string, Set<PendingSink>>();
  const sinkKinds = new WeakMap<PendingSink, SinkKind>();
  const readsSecretPlaces = new WeakSet<PendingSink>();

  const secretConsumers = new Map<string, (secret: string) => void>();

  const answeredDecisions = new Map<string, CoreApprovalPendingDecision>();

  const respondOutcomes = new Map<
    string,
    { readonly fingerprint: string; readonly settled: boolean }
  >();

  const detached = new Map<string, string>();

  const ownTurnRequests = new Map<string, string>();

  const desktopOnlyRequests = new Set<string>();

  const hostVerdicts = new Map<string, ApprovalRevalidation>();

  const earlySettlements = new Map<
    string,
    {
      readonly settlement: CoreApprovalPendingSettlement;
      readonly expiresAt: number;
    }
  >();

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
    if (settledIds.has(requestId)) return;
    const now = Date.now();
    pruneExpiredEarlySettlements(now);
    if (earlySettlements.has(requestId)) return;
    earlySettlements.set(requestId, {
      settlement,
      expiresAt: now + APPROVAL_PENDING_EARLY_SETTLEMENT_TTL_MS,
    });
    while (earlySettlements.size > APPROVAL_PENDING_EARLY_SETTLEMENT_MEMORY) {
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

  let policyRevision = 0;
  let hostAuthorityRevision = -1;
  const revisionListeners = new Set<(r: number) => void>();

  const revisions: ApprovalAuthorityRevisions = {
    current: () => policyRevision,
    subscribe: (listener) => {
      revisionListeners.add(listener);
      return () => void revisionListeners.delete(listener);
    },
  };

  const hasSinkOf = (key: string, kinds: readonly SinkKind[]): boolean =>
    [key, wildcardKey(key)].some((target) =>
      Array.from(eventSinks.get(target) ?? []).some((sink) =>
        kinds.includes(sinkKinds.get(sink) ?? 'reader'),
      ),
    );

  const hostAttachedTo = (key: string): boolean => hasSinkOf(key, ['host']);

  const attachedTo = (key: string, desktopOnly = false): boolean =>
    hasSinkOf(key, desktopOnly ? ['host'] : ['host', 'responder']);

  const heldFull = (): boolean => {
    let held = 0;
    for (const [requestId, key] of ownTurnRequests)
      if (!attachedTo(key, desktopOnlyRequests.has(requestId))) held += 1;
    return held >= APPROVAL_PENDING_HELD_MAX;
  };

  let openingForDesktop = false;
  const hasSink = (scope: ChatWaitScope | null): boolean =>
    scope !== null &&
    attachedTo(
      scopeKey(scope.workspaceId, scope.worktreeId, scope.chatId),
      openingForDesktop,
    );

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

  const emitCard = (
    sink: PendingSink,
    item: CoreApprovalPendingEventItem,
  ): void => {
    sink.emit(
      item.kind !== 'deliver' || readsSecretPlaces.has(sink)
        ? item
        : { ...item, presentation: withoutSecretPlace(item.presentation) },
    );
  };

  const emitToScope = (
    key: string,
    item: CoreApprovalPendingEventItem,
    desktopOnly: boolean,
  ): void => {
    for (const target of [key, wildcardKey(key)]) {
      const sinks = eventSinks.get(target);
      if (!sinks) continue;
      for (const sink of sinks)
        if (!desktopOnly || sinkKinds.get(sink) === 'host')
          emitCard(sink, item);
    }
  };

  const waitFor = (
    key: string,
    attached: boolean,
    signal: AbortSignal,
    desktopOnly: boolean,
  ): Promise<void> =>
    new Promise<void>((resolve) => {
      if (signal.aborted || attachedTo(key, desktopOnly) === attached) {
        resolve();
        return;
      }
      const timer = setInterval(() => {
        if (signal.aborted || attachedTo(key, desktopOnly) === attached) {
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
    desktopOnly: boolean,
  ): ApprovalClientPort<CoreApprovalPendingPresentation> {
    return {
      presence: {
        attached: () => attachedTo(key, desktopOnly),
        whenAttached: (signal) => waitFor(key, true, signal, desktopOnly),
        whenDetached: (signal) => waitFor(key, false, signal, desktopOnly),
      },
      deliver: (
        request: DeliveredApprovalRequest<CoreApprovalPendingPresentation>,
      ) => {
        emitToScope(
          key,
          {
            kind: 'deliver',
            requestId: request.requestId,
            policyRevision: request.policyRevision,
            presentation: request.presentation,
          },
          desktopOnly,
        );
      },
      withdraw: (requestId) => {
        emitToScope(key, { kind: 'withdraw', requestId }, desktopOnly);
      },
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
    ownTurnRequests.delete(requestId);
    if (!broker.pending().some((view) => view.requestId === requestId))
      desktopOnlyRequests.delete(requestId);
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

  function withheldFrom(
    context: CanopyHandlerContext,
    requestId: string,
  ): boolean {
    return (
      requireCanopyScopedCall(
        context,
        APPROVAL_PENDING_SCOPED_FAMILIES.respond,
      ) !== undefined && desktopOnlyRequests.has(requestId)
    );
  }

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
    if (result.status === 'accepted')
      answeredDecisions.set(requestId, decision);
    return result.status !== 'refused';
  }

  return {
    queries: {
      'core.approval.pending.list': (params, context) => {
        const { projectId, worktreeId, chatId, forPairedDevice } = params;
        const shown =
          params.secretPlaces === true
            ? (
                card: CoreApprovalPendingPresentation,
              ): CoreApprovalPendingPresentation => card
            : withoutSecretPlace;
        const scoped = requireCanopyScopedCall(
          context,
          APPROVAL_PENDING_SCOPED_FAMILIES.read,
        );
        if (scoped && projectId === null) return { pending: [] };
        const pending = broker
          .pending()
          .filter(
            (v) =>
              (projectId === null ||
                (v.scope.workspaceId === projectId &&
                  v.scope.worktreeId === worktreeId)) &&
              (chatId === null || v.scope.chatId === chatId) &&
              (forPairedDevice !== true ||
                approvalOpenToPairedDevices(v.scope)) &&
              (!scoped || !desktopOnlyRequests.has(v.requestId)),
          )
          .map((v) => ({
            requestId: v.requestId,
            policyRevision: v.policyRevision,
            presentation: shown(v.presentation),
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
        const ownTurn =
          params.delivery !== 'events' &&
          options.holdsWithoutClient?.(context.caller) === true;
        const stopping = ownTurn ? options.stopping : undefined;
        const withdrawn = stopping
          ? AbortSignal.any([context.signal, stopping])
          : context.signal;
        const withdrawnReason = (): string =>
          stopping?.aborted
            ? APPROVAL_PENDING_STOPPING_REASON
            : 'host_disconnected';
        if (withdrawn.aborted) {
          return { state: 'cancelled', reason: withdrawnReason() };
        }
        const { projectId, worktreeId, chatId, secretInput } = presentation;
        const scope: ChatWaitScope = {
          workspaceId: projectId,
          worktreeId,
          chatId,
        };
        const desktopOnly =
          approvalNeedsDesktop(presentation) ||
          (params.desktopOnly ?? !ownTurn);
        const chatKey = scopeKey(projectId, worktreeId, chatId);
        if (ownTurn && !attachedTo(chatKey, desktopOnly) && heldFull()) {
          return { state: 'failed', reason: APPROVAL_PENDING_HELD_MAX_REASON };
        }
        if (desktopOnly) desktopOnlyRequests.add(requestId);
        if (ownTurn) ownTurnRequests.set(requestId, chatKey);
        const port = makePort(chatKey, desktopOnly);

        let secretResolve: ((secret: string) => void) | null = null;
        const secretPromise =
          secretInput !== undefined
            ? new Promise<string>((resolve) => {
                secretResolve = resolve;
              })
            : null;

        const request: Parameters<typeof broker.open>[0] = {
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
          revalidate: (): Promise<ApprovalRevalidation> => {
            const verdict = hostVerdicts.get(requestId) ?? 'prompt';
            hostVerdicts.delete(requestId);
            return Promise.resolve(verdict);
          },
        };
        openingForDesktop = desktopOnly;
        let handle: ReturnType<typeof broker.open>;
        try {
          handle = broker.open(request);
        } finally {
          openingForDesktop = false;
        }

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
          detached.set(handle.requestId, chatKey);
          void finished().then((settlement) => {
            detached.delete(handle.requestId);
            emitToScope(
              chatKey,
              {
                kind: 'settled',
                requestId: handle.requestId,
                settlement,
              },
              desktopOnly,
            );
          });
          if (!hostAttachedTo(chatKey)) {
            broker.cancel(handle.requestId, 'host_disconnected');
          }
          return { state: 'open' };
        }

        const onAbort = (): void => {
          broker.cancel(handle.requestId, withdrawnReason());
        };
        withdrawn.addEventListener('abort', onAbort, { once: true });

        try {
          return await finished();
        } finally {
          withdrawn.removeEventListener('abort', onAbort);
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
        for (const listener of Array.from(revisionListeners)) {
          try {
            listener(next);
          } catch {}
        }
        return {};
      },

      'core.approval.pending.hostRelease': (params) => {
        const { requestId, sessionKey, decision, authorityRevision } = params;
        if (secretConsumers.has(requestId)) return { settled: false };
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
        const withheld = withheldFrom(context, requestId);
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
        const writesRule =
          (decision.scope === 'project' || decision.scope === 'global') &&
          ownTurnRequests.has(requestId);
        const settled =
          (decision.behavior === 'allow' && secretConsumers.has(requestId)) ||
          (writesRule &&
            !context.caller.grants.includes(CORE_APPROVAL_GRANTS.write)) ||
          withheld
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
        if (withheldFrom(context, requestId)) return { settled: false };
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

        const result = broker.respond({
          requestId,
          scope: { workspaceId: projectId, worktreeId, chatId },
          responderId: context.caller.clientInstanceId,
          responder: context.caller.clientInstanceId,
          policyRevision: params.policyRevision ?? null,
          decision: { behavior: 'allow', scope: 'once' },
        });
        if (result.status !== 'accepted') return { settled: false };

        secretConsumers.delete(requestId);
        consume(params.secret);
        return { settled: true };
      },
    },
    streams: {
      'core.approval.pending.events': (params, context, sink) => {
        const { projectId, worktreeId, chatId } = params;
        const scoped = requireCanopyScopedCall(
          context,
          APPROVAL_PENDING_SCOPED_FAMILIES.read,
        );
        sinkKinds.set(
          sink,
          !scoped
            ? 'host'
            : scoped.families.has(APPROVAL_PENDING_SCOPED_FAMILIES.respond)
              ? 'responder'
              : 'reader',
        );
        if (params.secretPlaces === true) readsSecretPlaces.add(sink);
        const key = scopeKey(projectId, worktreeId, chatId ?? WILDCARD_CHAT);

        let sinks = eventSinks.get(key);
        if (!sinks) {
          sinks = new Set<PendingSink>();
          eventSinks.set(key, sinks);
        }
        sinks.add(sink);

        for (const view of broker.pending()) {
          const matchesChat = chatId === null || view.scope.chatId === chatId;
          if (
            view.scope.workspaceId === projectId &&
            view.scope.worktreeId === worktreeId &&
            matchesChat &&
            (!scoped || !desktopOnlyRequests.has(view.requestId))
          ) {
            emitCard(sink, {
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
          for (const [requestId, chatKey] of Array.from(detached)) {
            if (!hostAttachedTo(chatKey)) {
              broker.cancel(requestId, 'host_disconnected');
            }
          }
        });
      },
    },
  };
}
