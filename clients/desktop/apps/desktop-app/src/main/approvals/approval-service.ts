import { createApprovalCanonicalizer } from '@canopy/desktop-shared/node/approvals/canonicalize';
import { randomUUID } from 'node:crypto';
import {
  IPC_CHANNELS,
  type ApprovalRequestEvent,
  type ApprovalCheck,
  type ApprovalEvaluation,
  type ApprovalMode,
  type ApprovalPromptDecision,
  type ApprovalRequestDetails,
  type ApprovalRule,
  type ApprovalRuleScope,
  type ApprovalRuleSets,
  type ApprovalRuleTarget,
  type PersistedChatMessage,
  type SafetyDenyReason,
} from '@canopy/desktop-shared/types';
import {
  approvalSafetyDeniedInfoSchema,
  safetyDenyReasonSchema,
  SAFETY_DENIED_COMMAND_MAX_CHARS,
  FAIL_CLOSED_MESSAGE,
  POLICY_DENIED_FALLBACK_MESSAGE,
  safetyDeniedMessage,
  savedRuleDeniedMessage,
  userDeniedMessage,
} from '@canopy/protocol/approvals';
import { safetyNoticeId } from '@canopy/core-runtime/node/agent/approvals/safety-notice';
import { lookupAccountMcpServerAccount } from '../mcp/account-mcp-server-accounts';
import { redactSecrets } from '@canopy/execution-engine/lib/redaction';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import { addApprovalRuleInDaemon } from '../canopy-runtime/daemon-approvals-route';
import { sendToWindow, type SendableBrowserWindow } from '../lib/window-send';
import { getObservabilityService } from '../observability';
import { requestApprovalDecision } from './prompt-bridge';
import {
  cancelApproval,
  rejectAllApprovalsForSession,
  resolveApprovalFromMain,
} from './pending-approvals';
import { registerApprovalSession } from './approval-session-registry';
import { bindBotModeToolRefusal } from './bot-mode-binding';
import {
  approvalPolicyWorkspaceId,
  isPathCaseInsensitiveAt,
  protectedApprovalFileWriteOriginals,
  protectedApprovalFileWritePaths,
  protectedApprovalWriteOnlyOriginals,
  protectedApprovalWriteOnlyPaths,
  readGlobalApprovalRuleTier,
  readWorkspaceApprovalRuleTier,
  resolveExistingAncestorPath as resolveExistingAncestorPathFrom,
} from './approval-rule-sources';
import { clampToLiveApprovalMode } from './live-approval-modes';
import {
  approvalEvaluationContext,
  evaluateWithSentCommand,
  isApprovalModeDowngrade,
  scopeForMatchedRule,
  type ApprovalRevalidation,
} from '@canopy/core-runtime/node/agent/approvals';
import {
  getApprovalAuthorityRevision,
  getGlobalApprovalRulesRevision,
  getGlobalApprovalRulesSaveGeneration,
  getWorkspaceApprovalRulesRevision,
  getWorkspaceApprovalRulesSaveGeneration,
  isFileWriteNarrowingInFlight,
  isGlobalApprovalRulesSettled,
  isWorkspaceApprovalRulesSettled,
} from './rule-revisions';
import { isApprovalPromptDecision } from './approval-decision-validation';
import { chatStateConstructionRefusal } from '../services/chat-state-construction-gate';
import {
  AMBIENT_TURN_APPROVAL_DENIAL,
  isAmbientTurnActive,
} from '../app-advisor/ambient-turn-policy';

const RULES_CACHE_TTL_MS = 5000;

const refuseMainChatWrite = (): Promise<never> =>
  Promise.reject(chatStateConstructionRefusal());

async function hostReleaseStillStands(options: {
  decidedUnder: number;
  currentRevision: () => number;
  reevaluate: () => Promise<ApprovalRevalidation>;
  maxAttempts?: number;
}): Promise<boolean> {
  if (options.currentRevision() === options.decidedUnder) return true;
  const attempts = options.maxAttempts ?? 3;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const revision = options.currentRevision();
    let outcome: ApprovalRevalidation;
    try {
      outcome = await options.reevaluate();
    } catch {
      return false;
    }
    if (options.currentRevision() === revision) return outcome === 'allow';
  }
  return false;
}

export const APPROVAL_REQUEST_RESOLVED = 'approval_request_resolved';

interface ApprovalCheckCancellation {
  cancellation: Promise<never>;
  isCancelled(): boolean;
  registerRequestId(requestId: string): void;
  throwIfCancelled(): void;
  accept(): void;
  dispose(): void;
}

function createApprovalCheckCancellation(
  signal: AbortSignal | undefined,
  onRequestCancelled: (requestId: string) => void,
): ApprovalCheckCancellation {
  let cancelled = false;
  let accepted = false;
  let requestId: string | undefined;
  let rejectCancellation: (reason: Error) => void = () => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });

  function cancelRegisteredRequest(id: string): void {
    try {
      onRequestCancelled(id);
    } catch {}
    try {
      cancelApproval(id, APPROVAL_REQUEST_RESOLVED);
    } catch {}
  }

  function onAbort(): void {
    if (accepted || cancelled) return;
    cancelled = true;
    if (requestId !== undefined) {
      cancelRegisteredRequest(requestId);
    }
    rejectCancellation(new Error(APPROVAL_REQUEST_RESOLVED));
  }

  function isCancelled(): boolean {
    if (!accepted && signal?.aborted) {
      onAbort();
    }
    return cancelled;
  }

  function throwIfCancelled(): void {
    if (isCancelled()) {
      throw new Error(APPROVAL_REQUEST_RESOLVED);
    }
  }

  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
  }

  return {
    cancellation,
    isCancelled,
    registerRequestId(id: string): void {
      requestId = id;
      if (cancelled) {
        cancelRegisteredRequest(id);
      }
    },
    throwIfCancelled,
    accept(): void {
      throwIfCancelled();
      accepted = true;
    },
    dispose(): void {
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

export interface ApprovalSessionContext {
  sessionKey: string;
  projectId: string;
  policyProjectId?: string;
  worktreeId: string;
  chatId: string;
  chatTurn: boolean;
  provider: ApprovalRequestEvent['provider'];
  workspaceRoot: string;
  mode: ApprovalMode;
  sessionRules: ApprovalRule[];
  getWindow: () => SendableBrowserWindow | null;
  onAwaitingUser?: () => void;
  promptTimeoutMs?: number;
  trackChatTurn?: boolean;
  getTurnUserMessageId?: () => string | undefined;
  isContinuation?: () => boolean;
}

interface SafetyReceiptIdentity {
  receiptId: string;
  turnUserMessageId?: string;
}

export interface ApprovalOutcome {
  decision: 'allow' | 'deny';
  message?: string;
  stopTurn?: boolean;
  grantedByModeChange?: true;
}

export interface ApprovalCheckDisplay {
  signal?: AbortSignal;
  onAwaitingUser?: () => void;
  title: string;
  description?: string;
  details: ApprovalRequestDetails;
  suggestedTarget?: ApprovalRuleTarget;
  toolUseId?: string;
  subagentId?: string;
  askWhateverMode?: true;
}

function modeFor(display: ApprovalCheckDisplay): ApprovalMode | undefined {
  return display.askWhateverMode ? 'ask' : undefined;
}

export interface ApprovalSessionHandle {
  check(
    check: ApprovalCheck,
    display: ApprovalCheckDisplay,
  ): Promise<ApprovalOutcome>;
  evaluate?(check: ApprovalCheck): Promise<ApprovalEvaluation['outcome']>;
  setMode(mode: ApprovalMode): void;
  policyContextKey?(): string;
  fileWriteNarrowingInFlight?(): boolean;
  reevaluatePendingApprovals(
    mode: ApprovalMode,
    previousMode?: ApprovalMode,
  ): Promise<void>;
  invalidatePending?(): void;
  botModeToolRefusal(
    tool: string,
    input: unknown,
    toolUseId?: string,
  ): Promise<string | null> | null;
  dispose(): void;
}

interface RuleCacheEntry {
  rules: ApprovalRule[];
  expiresAt: number;
  revision: number;
  forcePrompt?: boolean;
}

function withMcpServerAccount(
  details: ApprovalRequestDetails,
): ApprovalRequestDetails {
  if (details.kind !== 'mcp' || details.account !== undefined) return details;
  const account = lookupAccountMcpServerAccount(details.server);
  return account
    ? { ...details, connector: account.connector, account: account.account }
    : details;
}

export function createApprovalSession(
  ctx: ApprovalSessionContext,
): ApprovalSessionHandle {
  const policyWorkspaceId = approvalPolicyWorkspaceId(ctx);
  let mode = ctx.mode;
  let projectRulesCache: RuleCacheEntry | null = null;
  let globalRulesCache: RuleCacheEntry | null = null;
  let disposed = false;
  let promptGeneration = 0;
  const inFlightPrompts = new Map<
    string,
    {
      check: ApprovalCheck;
      display: ApprovalCheckDisplay;
      generation: number;
      cancellation: ApprovalCheckCancellation;
    }
  >();
  const modeWidenedRequestIds = new Set<string>();
  const hostReleaseChecks = new Map<string, () => Promise<boolean>>();
  const hostReleaseVerdicts = new Map<string, Promise<boolean>>();
  function hostReleaseStands(requestId: string): Promise<boolean> {
    const known = hostReleaseVerdicts.get(requestId);
    if (known !== undefined) return known;
    const stands =
      hostReleaseChecks.get(requestId)?.() ?? Promise.resolve(true);
    hostReleaseVerdicts.set(requestId, stands);
    return stands;
  }
  function forgetHostRelease(requestId: string): void {
    hostReleaseChecks.delete(requestId);
    hostReleaseVerdicts.delete(requestId);
  }
  let wideningGeneration = 0;
  let lastWideningPreviousMode: ApprovalMode | undefined;
  const staleDenyObservedRequestIds = new Set<string>();
  const {
    canonicalizeCheck,
    canonicalProtectedFileWritePaths,
    canonicalProtectedFileWriteOnlyPaths,
  } = createApprovalCanonicalizer(
    ctx.workspaceRoot,
    () => protectedApprovalFileWritePaths(policyWorkspaceId, ctx.workspaceRoot),
    resolveExistingAncestorPathFrom,
    isPathCaseInsensitiveAt,
    () => protectedApprovalWriteOnlyPaths(policyWorkspaceId, ctx.workspaceRoot),
    {
      fileWrite: () => protectedApprovalFileWriteOriginals(policyWorkspaceId),
      writeOnly: () => protectedApprovalWriteOnlyOriginals(policyWorkspaceId),
    },
  );

  async function loadProjectRules(): Promise<RuleCacheEntry> {
    for (;;) {
      const now = Date.now();
      const revision = getWorkspaceApprovalRulesRevision(policyWorkspaceId);
      if (
        projectRulesCache &&
        projectRulesCache.expiresAt > now &&
        projectRulesCache.revision === revision &&
        isWorkspaceApprovalRulesSettled(policyWorkspaceId)
      ) {
        return projectRulesCache;
      }
      const tier = await readWorkspaceApprovalRuleTier(policyWorkspaceId);
      if (getWorkspaceApprovalRulesRevision(policyWorkspaceId) !== revision) {
        continue;
      }
      const entry: RuleCacheEntry = {
        rules: tier.rules,
        expiresAt: tier.unreadable ? now : now + RULES_CACHE_TTL_MS,
        revision,
        ...(tier.unreadable ? { forcePrompt: true } : {}),
      };
      if (!tier.unreadable) {
        projectRulesCache = entry;
      }
      return entry;
    }
  }

  async function loadGlobalRules(): Promise<RuleCacheEntry> {
    for (;;) {
      const now = Date.now();
      const revision = getGlobalApprovalRulesRevision();
      if (
        globalRulesCache &&
        globalRulesCache.expiresAt > now &&
        globalRulesCache.revision === revision &&
        isGlobalApprovalRulesSettled()
      ) {
        return globalRulesCache;
      }
      const tier = await readGlobalApprovalRuleTier();
      if (getGlobalApprovalRulesRevision() !== revision) {
        continue;
      }
      const entry: RuleCacheEntry = {
        rules: tier.rules,
        expiresAt: tier.unreadable ? now : now + RULES_CACHE_TTL_MS,
        revision,
        ...(tier.unreadable ? { forcePrompt: true } : {}),
      };
      if (!tier.unreadable) {
        globalRulesCache = entry;
      }
      return entry;
    }
  }

  function recordDecision(options: {
    decision: 'allow' | 'deny';
    scope: ApprovalRuleScope | 'once';
    targetKind: ApprovalCheck['kind'];
    source?: 'prompt' | 'mode-widened' | 'safety-rule';
  }): void {
    getObservabilityService().recordSessionDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'approval_decision',
      sessionKey: ctx.sessionKey,
      projectId: ctx.projectId,
      worktreeId: ctx.worktreeId,
      chatId: ctx.chatId,
      providerType: ctx.provider,
      decision: options.decision,
      scope: options.scope,
      targetKind: options.targetKind,
      ...(options.source !== undefined
        ? { approvalDecisionSource: options.source }
        : {}),
    });
  }

  async function commitApprovalTurnPause(
    type: 'PauseOpened' | 'PauseClosed',
    ownerId: string,
  ): Promise<void> {
    if (ctx.trackChatTurn === false) return;
    const { commitChatTurnPause } =
      await import('../canopy-runtime/daemon-chat-ingest-route');
    await commitChatTurnPause(
      {
        projectId: ctx.projectId,
        worktreeId: ctx.worktreeId,
        chatId: ctx.chatId,
        type,
        ownerKind: 'approval',
        ownerId,
      },
      refuseMainChatWrite,
    );
  }

  async function persistScopedRule(
    scope: ApprovalRuleScope,
    rule: ApprovalRule,
  ): Promise<boolean> {
    if (scope === 'session') {
      const { saveChatSessionRule } =
        await import('../canopy-runtime/daemon-chat-session-rule-route');
      const saved = await saveChatSessionRule(
        {
          projectId: ctx.projectId,
          worktreeId: ctx.worktreeId,
          chatId: ctx.chatId,
        },
        rule,
        refuseMainChatWrite,
      );
      if (!saved) {
        return false;
      }
      if (!disposed) {
        ctx.sessionRules.push(rule);
      }
      sendToWindow(ctx.getWindow(), IPC_CHANNELS.approvalRuleAdded, {
        projectId: ctx.projectId,
        worktreeId: ctx.worktreeId,
        chatId: ctx.chatId,
        rule,
      });
      return true;
    }
    if (scope === 'project') {
      await addApprovalRuleInDaemon(
        { scope: 'project', workspaceId: policyWorkspaceId, rule },
        {},
      );
      projectRulesCache = null;
      return true;
    }
    await addApprovalRuleInDaemon({ scope: 'global', rule }, {});
    globalRulesCache = null;
    return true;
  }

  async function evaluateCheck(
    approvalCheck: ApprovalCheck,
    modeOverride?: ApprovalMode,
  ): Promise<{
    evaluation: ApprovalEvaluation;
    rules: ApprovalRuleSets;
    evaluatedMode: ApprovalMode;
  }> {
    let projectRules: RuleCacheEntry;
    let globalRules: RuleCacheEntry;
    let canonical: Awaited<ReturnType<typeof canonicalizeCheck>>;
    let protectedFileWritePaths: string[];
    let protectedFileWriteOnlyPaths: string[];
    const savesSoFar = (): number =>
      getWorkspaceApprovalRulesSaveGeneration(policyWorkspaceId) +
      getGlobalApprovalRulesSaveGeneration();
    for (;;) {
      const saves = savesSoFar();
      [
        projectRules,
        globalRules,
        canonical,
        protectedFileWritePaths,
        protectedFileWriteOnlyPaths,
      ] = await Promise.all([
        loadProjectRules(),
        loadGlobalRules(),
        canonicalizeCheck(approvalCheck),
        canonicalProtectedFileWritePaths(),
        canonicalProtectedFileWriteOnlyPaths(),
      ]);
      if (
        projectRules.revision ===
          getWorkspaceApprovalRulesRevision(policyWorkspaceId) &&
        globalRules.revision === getGlobalApprovalRulesRevision() &&
        saves === savesSoFar()
      ) {
        break;
      }
    }
    const rules: ApprovalRuleSets = {
      session: ctx.sessionRules,
      project: projectRules.rules,
      global: globalRules.rules,
    };
    const context = approvalEvaluationContext({
      canonical,
      mode: modeOverride ?? mode,
      rules,
      rulesUnreadable:
        projectRules.forcePrompt === true || globalRules.forcePrompt === true,
      protectedFileWritePaths,
      protectedFileWriteOnlyPaths,
    });
    return {
      evaluation: evaluateWithSentCommand(
        evaluateApproval,
        canonical.check,
        context,
      ),
      rules,
      evaluatedMode: context.mode,
    };
  }

  async function evaluateCheckFailClosed(
    approvalCheck: ApprovalCheck,
    modeOverride?: ApprovalMode,
  ): Promise<Awaited<ReturnType<typeof evaluateCheck>> | undefined> {
    try {
      return await evaluateCheck(approvalCheck, modeOverride);
    } catch {
      return undefined;
    }
  }

  async function promptForDecision(
    approvalCheck: ApprovalCheck,
    display: ApprovalCheckDisplay,
    generation: number,
    wideningAtCheckStart: number,
    cancellation: ApprovalCheckCancellation,
  ): Promise<ApprovalOutcome> {
    cancellation.throwIfCancelled();
    if (disposed || generation !== promptGeneration) {
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    }
    const timerTransitionId = `approval:${randomUUID()}`;
    let releaseFailed = false;
    let policyEnded: 'policy_denied' | 'revalidation_failed' | null = null;
    let promptDecision: ApprovalPromptDecision | undefined;
    let registeredRequestId: string | undefined;
    try {
      await commitApprovalTurnPause('PauseOpened', timerTransitionId);
      cancellation.throwIfCancelled();
      if (disposed || generation !== promptGeneration) {
        return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
      }
      const bridged = await requestApprovalDecision({
        sessionKey: ctx.sessionKey,
        event: {
          ...(ctx.trackChatTurn === false ? { surface: 'non-chat' } : {}),
          projectId: ctx.projectId,
          worktreeId: ctx.worktreeId,
          chatId: ctx.chatId,
          provider: ctx.provider,
          title: display.title,
          ...(display.description !== undefined
            ? { description: display.description }
            : {}),
          details: withMcpServerAccount(display.details),
          ...(display.suggestedTarget !== undefined
            ? { suggestedTarget: display.suggestedTarget }
            : {}),
          ...(display.toolUseId !== undefined
            ? { toolUseId: display.toolUseId }
            : {}),
          ...(display.subagentId !== undefined
            ? { subagentId: display.subagentId }
            : {}),
          timerPauseOwnerId: timerTransitionId,
        },
        getWindow: ctx.getWindow,
        onRegistered: (requestId: string): void => {
          registeredRequestId = requestId;
          inFlightPrompts.set(requestId, {
            check: approvalCheck,
            display,
            generation,
            cancellation,
          });
          cancellation.registerRequestId(requestId);
          if (cancellation.isCancelled()) {
            return;
          }
          if (disposed || generation !== promptGeneration) {
            cancelApproval(requestId, APPROVAL_REQUEST_RESOLVED);
            return;
          }
          if (wideningGeneration !== wideningAtCheckStart) {
            queueMicrotask(() => {
              void reevaluatePendingApprovals(mode, lastWideningPreviousMode);
            });
          }
        },
        ...(ctx.onAwaitingUser !== undefined ||
        display.onAwaitingUser !== undefined
          ? {
              onAwaitingUser: (): void => {
                try {
                  ctx.onAwaitingUser?.();
                } catch {}
                try {
                  display.onAwaitingUser?.();
                } catch {}
              },
            }
          : {}),
        ...(ctx.promptTimeoutMs !== undefined
          ? { timeoutMs: ctx.promptTimeoutMs }
          : {}),
        revalidate: async () => {
          if (disposed || generation !== promptGeneration) return 'failed';
          const evaluated = await evaluateCheckFailClosed(
            approvalCheck,
            modeFor(display),
          );
          if (!evaluated || disposed || generation !== promptGeneration) {
            return 'failed';
          }
          return evaluated.evaluation.outcome;
        },
      });
      cancellation.throwIfCancelled();
      cancellation.accept();
      if (
        bridged.kind === 'decision' &&
        bridged.by === 'host' &&
        registeredRequestId !== undefined &&
        !(await hostReleaseStands(registeredRequestId))
      ) {
        policyEnded = 'revalidation_failed';
      } else if (bridged.kind === 'decision') {
        promptDecision = bridged.decision;
      } else policyEnded = bridged.kind;
    } catch {
      cancellation.throwIfCancelled();
      recordDecision({
        decision: 'deny',
        scope: 'once',
        targetKind: approvalCheck.kind,
      });
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    } finally {
      if (registeredRequestId !== undefined) {
        inFlightPrompts.delete(registeredRequestId);
      } else {
        for (const [requestId, entry] of Array.from(inFlightPrompts)) {
          if (
            entry.check === approvalCheck &&
            entry.generation === generation
          ) {
            inFlightPrompts.delete(requestId);
          }
        }
      }
      try {
        await commitApprovalTurnPause('PauseClosed', timerTransitionId);
      } catch {
        releaseFailed = true;
      }
    }

    if (policyEnded !== null) {
      recordDecision({
        decision: 'deny',
        scope: 'once',
        targetKind: approvalCheck.kind,
      });
      return {
        decision: 'deny',
        message:
          policyEnded === 'policy_denied'
            ? POLICY_DENIED_FALLBACK_MESSAGE
            : FAIL_CLOSED_MESSAGE,
      };
    }

    if (releaseFailed || !isApprovalPromptDecision(promptDecision)) {
      recordDecision({
        decision: 'deny',
        scope: 'once',
        targetKind: approvalCheck.kind,
      });
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    }

    if (disposed || generation !== promptGeneration) {
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    }

    if (promptDecision.scope !== 'once' && promptDecision.target) {
      const rule: ApprovalRule = {
        id: randomUUID(),
        behavior: promptDecision.behavior,
        target: promptDecision.target,
        createdAt: new Date().toISOString(),
        origin: 'prompt',
      };
      let persisted = false;
      try {
        persisted = await persistScopedRule(promptDecision.scope, rule);
      } catch {}
      if (disposed || generation !== promptGeneration) {
        return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
      }
      if (!persisted) {
        recordDecision({
          decision: 'deny',
          scope: 'once',
          targetKind: approvalCheck.kind,
        });
        return {
          decision: 'deny',
          message:
            promptDecision.behavior === 'deny'
              ? userDeniedMessage(promptDecision.message)
              : FAIL_CLOSED_MESSAGE,
          ...(promptDecision.behavior === 'deny' &&
          promptDecision.stopTurn !== undefined
            ? { stopTurn: promptDecision.stopTurn }
            : {}),
        };
      }
    }

    const releasedByWidening =
      registeredRequestId !== undefined &&
      modeWidenedRequestIds.delete(registeredRequestId);
    if (!releasedByWidening) {
      recordDecision({
        decision: promptDecision.behavior,
        scope: promptDecision.scope,
        targetKind: approvalCheck.kind,
      });
    }

    return {
      decision: promptDecision.behavior,
      ...(promptDecision.behavior === 'deny'
        ? { message: userDeniedMessage(promptDecision.message) }
        : promptDecision.message !== undefined
          ? { message: promptDecision.message }
          : {}),
      ...(promptDecision.stopTurn !== undefined
        ? { stopTurn: promptDecision.stopTurn }
        : {}),
      ...(releasedByWidening && promptDecision.behavior === 'allow'
        ? { grantedByModeChange: true as const }
        : {}),
    };
  }

  let promptChain: Promise<unknown> = Promise.resolve();

  function safetyReceiptIdentity(
    display: ApprovalCheckDisplay,
  ): SafetyReceiptIdentity {
    const turnUserMessageId = ctx.getTurnUserMessageId?.();
    const receiptId = display.toolUseId
      ? safetyNoticeId({
          projectId: ctx.projectId,
          worktreeId: ctx.worktreeId,
          chatId: ctx.chatId,
          turn: turnUserMessageId ?? `${ctx.sessionKey}:${promptGeneration}`,
          toolUseId: display.toolUseId,
          subagentId: display.subagentId,
          continuation: ctx.isContinuation?.() === true,
        })
      : `approval-safety-${randomUUID()}`;
    return { receiptId, ...(turnUserMessageId ? { turnUserMessageId } : {}) };
  }

  async function denyEvaluation(
    approvalCheck: ApprovalCheck,
    display: ApprovalCheckDisplay,
    evaluated: Awaited<ReturnType<typeof evaluateCheck>>,
    identity: SafetyReceiptIdentity,
  ): Promise<ApprovalOutcome> {
    const { evaluation, rules, evaluatedMode } = evaluated;
    if (evaluation.outcome !== 'deny')
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    recordDecision({
      decision: 'deny',
      scope: scopeForMatchedRule(evaluation.matchedRule, rules),
      targetKind: approvalCheck.kind,
      ...(evaluation.safety ? { source: 'safety-rule' } : {}),
    });
    if (!evaluation.safety) {
      const scope = scopeForMatchedRule(evaluation.matchedRule, rules);
      return {
        decision: 'deny',
        message:
          evaluation.matchedRule?.origin === 'canopy-json'
            ? savedRuleDeniedMessage('repository')
            : scope !== 'once'
              ? savedRuleDeniedMessage(scope)
              : POLICY_DENIED_FALLBACK_MESSAGE,
      };
    }

    const labels: Record<SafetyDenyReason, string> = {
      'force-push': 'force-push',
      'destructive-delete': 'destructive delete',
      'disk-write': 'disk write',
      'unverifiable-command': 'unverifiable command',
    };
    const parsedReason = safetyDenyReasonSchema.safeParse(
      evaluation.safetyReason,
    );
    const reason = parsedReason.success
      ? parsedReason.data
      : 'unverifiable-command';
    const message = safetyDeniedMessage(labels[reason]);
    if (ctx.trackChatTurn !== false) {
      try {
        if (
          approvalCheck.kind !== 'command' ||
          evaluatedMode === 'full-access'
        ) {
          throw new Error('Invalid safety denial metadata');
        }
        const redacted = redactSecrets(approvalCheck.command);
        const suffix = '\n[truncated]';
        const command =
          redacted.length <= SAFETY_DENIED_COMMAND_MAX_CHARS
            ? redacted
            : redacted.slice(
                0,
                SAFETY_DENIED_COMMAND_MAX_CHARS - suffix.length,
              ) + suffix;
        const timestamp = Date.now();
        const receipt: PersistedChatMessage = {
          id: identity.receiptId,
          role: 'system',
          timestamp,
          blocks: [
            approvalSafetyDeniedInfoSchema.parse({
              type: 'approval_safety_denied_info',
              ...identity,
              timestamp,
              reason,
              command,
              mode: evaluatedMode,
              ...(display.toolUseId ? { toolUseId: display.toolUseId } : {}),
              ...(display.subagentId ? { subagentId: display.subagentId } : {}),
            }),
          ],
        };
        const { commitChatApprovalReceipt } =
          await import('../canopy-runtime/daemon-chat-approval-receipt-route');
        const delivered = await commitChatApprovalReceipt(
          {
            projectId: ctx.projectId,
            worktreeId: ctx.worktreeId,
            chatId: ctx.chatId,
          },
          { kind: 'safety_denied', message: receipt },
          async () => {
            const { getChatStateService } =
              await import('../services/chat-state-access');
            let alreadyCommitted = false;
            const result = await getChatStateService().updateCompatibilityTab(
              { projectId: ctx.projectId, worktreeId: ctx.worktreeId },
              ctx.chatId,
              (tab) => {
                alreadyCommitted = tab.messages.some(
                  (entry) => entry.id === receipt.id,
                );
                return alreadyCommitted
                  ? null
                  : { ...tab, messages: [...tab.messages, receipt] };
              },
              `approval-safety-denied:${receipt.id}`,
            );
            return (
              result.updated ||
              alreadyCommitted ||
              result.tabsFile.tabs.some(
                (tab) =>
                  tab.id === ctx.chatId &&
                  tab.messages.some((entry) => entry.id === receipt.id),
              )
            );
          },
        );
        if (!delivered) throw new Error('Receipt destination unavailable');
      } catch {
        logMainProcessWarn('approval_safety_denied_receipt_failed', {
          projectId: ctx.projectId,
          worktreeId: ctx.worktreeId,
          chatId: ctx.chatId,
          receiptId: identity.receiptId,
          reason,
        });
      }
    }
    return { decision: 'deny', message };
  }

  async function checkViaQueue(
    approvalCheck: ApprovalCheck,
    display: ApprovalCheckDisplay,
    generation: number,
    cancellation: ApprovalCheckCancellation,
    identity: SafetyReceiptIdentity,
  ): Promise<ApprovalOutcome> {
    cancellation.throwIfCancelled();
    if (disposed || generation !== promptGeneration) {
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    }
    const wideningAtCheckStart = wideningGeneration;
    const evaluated = await evaluateCheckFailClosed(
      approvalCheck,
      modeFor(display),
    );
    cancellation.throwIfCancelled();
    if (!evaluated) {
      cancellation.accept();
      recordDecision({
        decision: 'deny',
        scope: 'once',
        targetKind: approvalCheck.kind,
      });
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    }
    const { evaluation, rules } = evaluated;
    if (disposed || generation !== promptGeneration) {
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    }

    if (evaluation.outcome === 'allow') {
      cancellation.accept();
      recordDecision({
        decision: 'allow',
        scope: scopeForMatchedRule(evaluation.matchedRule, rules),
        targetKind: approvalCheck.kind,
      });
      return { decision: 'allow' };
    }

    if (evaluation.outcome === 'deny') {
      cancellation.accept();
      return denyEvaluation(approvalCheck, display, evaluated, identity);
    }

    if (disposed || generation !== promptGeneration) {
      return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
    }
    return promptForDecision(
      approvalCheck,
      display,
      generation,
      wideningAtCheckStart,
      cancellation,
    );
  }

  async function check(
    approvalCheck: ApprovalCheck,
    display: ApprovalCheckDisplay,
  ): Promise<ApprovalOutcome> {
    const cancellation = createApprovalCheckCancellation(
      display.signal,
      (requestId) => {
        inFlightPrompts.delete(requestId);
        modeWidenedRequestIds.delete(requestId);
        staleDenyObservedRequestIds.delete(requestId);
      },
    );
    try {
      return await Promise.race([
        (async (): Promise<ApprovalOutcome> => {
          cancellation.throwIfCancelled();
          if (disposed) {
            return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
          }
          const generation = promptGeneration;
          const identity = safetyReceiptIdentity(display);
          const evaluated = await evaluateCheckFailClosed(
            approvalCheck,
            modeFor(display),
          );
          cancellation.throwIfCancelled();
          if (!evaluated) {
            cancellation.accept();
            recordDecision({
              decision: 'deny',
              scope: 'once',
              targetKind: approvalCheck.kind,
            });
            return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
          }
          const { evaluation, rules } = evaluated;
          if (disposed || generation !== promptGeneration) {
            return { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
          }

          if (evaluation.outcome === 'allow') {
            cancellation.accept();
            recordDecision({
              decision: 'allow',
              scope: scopeForMatchedRule(evaluation.matchedRule, rules),
              targetKind: approvalCheck.kind,
            });
            return { decision: 'allow' };
          }

          if (evaluation.outcome === 'deny') {
            cancellation.accept();
            return denyEvaluation(approvalCheck, display, evaluated, identity);
          }

          if (
            isAmbientTurnActive(
              {
                projectId: ctx.projectId,
                worktreeId: ctx.worktreeId,
                chatId: ctx.chatId,
              },
              identity.turnUserMessageId,
            )
          ) {
            cancellation.accept();
            recordDecision({
              decision: 'deny',
              scope: 'once',
              targetKind: approvalCheck.kind,
            });
            return { decision: 'deny', message: AMBIENT_TURN_APPROVAL_DENIAL };
          }

          const queued = promptChain.then(() =>
            checkViaQueue(
              approvalCheck,
              display,
              generation,
              cancellation,
              identity,
            ),
          );
          promptChain = queued.catch(() => undefined);
          return queued;
        })(),
        cancellation.cancellation,
      ]);
    } finally {
      cancellation.dispose();
    }
  }

  async function commitApprovalResolutionMessage(args: {
    mode: ApprovalMode;
    previousMode: ApprovalMode | undefined;
    titles: string[];
  }): Promise<PersistedChatMessage | undefined> {
    const timestamp = Date.now();
    const message: PersistedChatMessage = {
      id: `msg-${randomUUID()}`,
      role: 'system',
      blocks: [
        {
          type: 'approval_resolution_info',
          timestamp,
          resolvedBy: 'mode-change',
          mode: args.mode,
          ...(args.previousMode !== undefined
            ? { previousMode: args.previousMode }
            : {}),
          titles: args.titles,
        },
      ],
      timestamp,
    };
    const { commitChatApprovalReceipt } =
      await import('../canopy-runtime/daemon-chat-approval-receipt-route');
    const committed = await commitChatApprovalReceipt(
      {
        projectId: ctx.projectId,
        worktreeId: ctx.worktreeId,
        chatId: ctx.chatId,
      },
      { kind: 'mode_change', message },
      refuseMainChatWrite,
    );
    return committed ? message : undefined;
  }

  async function reconcileApprovalResolutionMessage(
    committed: PersistedChatMessage,
    releasedTitles: string[],
  ): Promise<PersistedChatMessage | undefined> {
    const corrected: PersistedChatMessage | undefined =
      releasedTitles.length === 0
        ? undefined
        : {
            ...committed,
            blocks: committed.blocks.map((block) =>
              block.type === 'approval_resolution_info'
                ? { ...block, titles: releasedTitles }
                : block,
            ),
          };
    try {
      const { commitChatApprovalReceipt } =
        await import('../canopy-runtime/daemon-chat-approval-receipt-route');
      await commitChatApprovalReceipt(
        {
          projectId: ctx.projectId,
          worktreeId: ctx.worktreeId,
          chatId: ctx.chatId,
        },
        {
          kind: 'mode_change_correction',
          messageId: committed.id,
          titles: releasedTitles,
        },
        refuseMainChatWrite,
      );
    } catch {
      return corrected;
    }
    return corrected;
  }

  async function reevaluatePendingApprovals(
    requestedMode: ApprovalMode,
    requestedPreviousMode?: ApprovalMode,
  ): Promise<void> {
    if (disposed) {
      return;
    }
    if (ctx.trackChatTurn === false) {
      return;
    }
    wideningGeneration++;
    if (requestedPreviousMode !== undefined) {
      lastWideningPreviousMode = requestedPreviousMode;
    }
    if (inFlightPrompts.size === 0) {
      return;
    }
    const { receiptCardTitle } =
      await import('../canopy-runtime/daemon-chat-approval-receipt-route');
    if (disposed) {
      return;
    }
    const startGeneration = promptGeneration;
    const previousMode = requestedPreviousMode ?? mode;
    const effectiveMode =
      clampToLiveApprovalMode(
        ctx.projectId,
        ctx.worktreeId,
        ctx.chatId,
        requestedMode,
      ) ?? requestedMode;

    const candidates = Array.from(inFlightPrompts.entries());
    const releasable: Array<{
      requestId: string;
      check: ApprovalCheck;
      title: string;
      grantScope: ApprovalRuleScope | 'once';
    }> = [];
    for (const [requestId, entry] of candidates) {
      if (
        disposed ||
        entry.generation !== promptGeneration ||
        entry.display.askWhateverMode
      ) {
        continue;
      }
      const evaluated = await evaluateCheckFailClosed(
        entry.check,
        effectiveMode,
      );
      if (entry.cancellation.isCancelled()) {
        continue;
      }
      if (!evaluated) {
        continue;
      }
      if (evaluated.evaluation.outcome === 'deny') {
        if (staleDenyObservedRequestIds.has(requestId)) {
          continue;
        }
        staleDenyObservedRequestIds.add(requestId);
        getObservabilityService().recordSessionDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'approval_stale_deny_observed',
          sessionKey: ctx.sessionKey,
          projectId: ctx.projectId,
          worktreeId: ctx.worktreeId,
          chatId: ctx.chatId,
          providerType: ctx.provider,
          targetKind: entry.check.kind,
          approvalStaleDenyRequestId: requestId,
        });
        continue;
      }
      if (evaluated.evaluation.outcome !== 'allow') {
        continue;
      }
      releasable.push({
        requestId,
        check: entry.check,
        title: receiptCardTitle(entry.display.title),
        grantScope: scopeForMatchedRule(
          evaluated.evaluation.matchedRule,
          evaluated.rules,
        ),
      });
    }

    if (
      disposed ||
      promptGeneration !== startGeneration ||
      releasable.length === 0
    ) {
      return;
    }
    const stillPending = releasable.filter(({ requestId }) => {
      const entry = inFlightPrompts.get(requestId);
      return entry !== undefined && !entry.cancellation.isCancelled();
    });
    if (stillPending.length === 0) {
      return;
    }

    const reportablePreviousMode = isApprovalModeDowngrade(
      effectiveMode,
      previousMode,
    )
      ? previousMode
      : undefined;

    let resolutionMessage: PersistedChatMessage | undefined;
    try {
      resolutionMessage = await commitApprovalResolutionMessage({
        mode: effectiveMode,
        previousMode: reportablePreviousMode,
        titles: stillPending.map(({ title }) => title),
      });
    } catch {
      return;
    }
    if (
      !resolutionMessage ||
      disposed ||
      promptGeneration !== startGeneration
    ) {
      return;
    }

    const claimable = stillPending.filter(({ requestId }) => {
      const entry = inFlightPrompts.get(requestId);
      return entry !== undefined && !entry.cancellation.isCancelled();
    });

    const liveModeIsWide = (): boolean =>
      (clampToLiveApprovalMode(
        ctx.projectId,
        ctx.worktreeId,
        ctx.chatId,
        effectiveMode,
      ) ?? effectiveMode) === effectiveMode;

    const released: string[] = [];
    const releasedTitles: string[] = [];
    for (const { requestId, check, title, grantScope } of claimable) {
      const entry = inFlightPrompts.get(requestId);
      if (!entry || entry.cancellation.isCancelled()) {
        continue;
      }
      const authorityRevision = getApprovalAuthorityRevision();
      if (
        disposed ||
        promptGeneration !== startGeneration ||
        !liveModeIsWide()
      ) {
        break;
      }
      const hadMark = modeWidenedRequestIds.has(requestId);
      modeWidenedRequestIds.add(requestId);
      hostReleaseVerdicts.delete(requestId);
      hostReleaseChecks.set(requestId, () =>
        hostReleaseStillStands({
          decidedUnder: authorityRevision,
          currentRevision: getApprovalAuthorityRevision,
          reevaluate: async () =>
            (await evaluateCheckFailClosed(check))?.evaluation.outcome ??
            'failed',
        }),
      );
      const resolved = await resolveApprovalFromMain(
        requestId,
        ctx.sessionKey,
        {
          behavior: 'allow',
          scope: 'once',
        },
        authorityRevision,
      );
      if (!resolved) {
        if (!hadMark) {
          modeWidenedRequestIds.delete(requestId);
        }
        forgetHostRelease(requestId);
        continue;
      }
      if (!(await hostReleaseStands(requestId))) {
        if (!hadMark) modeWidenedRequestIds.delete(requestId);
        sendToWindow(ctx.getWindow(), IPC_CHANNELS.approvalCancelled, {
          requestId,
        });
        break;
      }
      entry.cancellation.accept();
      inFlightPrompts.delete(requestId);
      recordDecision({
        decision: 'allow',
        scope: grantScope,
        targetKind: check.kind,
        source: 'mode-widened',
      });
      released.push(requestId);
      releasedTitles.push(title);
    }

    if (releasedTitles.length !== stillPending.length) {
      resolutionMessage = await reconcileApprovalResolutionMessage(
        resolutionMessage,
        releasedTitles,
      );
    }
    if (released.length === 0 || !resolutionMessage) {
      return;
    }

    for (const requestId of released) {
      sendToWindow(ctx.getWindow(), IPC_CHANNELS.approvalAutoResolved, {
        requestId,
        projectId: ctx.projectId,
        worktreeId: ctx.worktreeId,
        chatId: ctx.chatId,
        reason: 'mode-change',
        mode: effectiveMode,
        ...(reportablePreviousMode !== undefined
          ? { previousMode: reportablePreviousMode }
          : {}),
        resolutionMessage,
      });
    }
  }

  async function evaluate(
    approvalCheck: ApprovalCheck,
  ): Promise<ApprovalEvaluation['outcome']> {
    if (disposed) return 'deny';
    const evaluated = await evaluateCheckFailClosed(approvalCheck);
    return disposed ? 'deny' : (evaluated?.evaluation.outcome ?? 'deny');
  }

  const unregisterSession = registerApprovalSession(
    ctx.projectId,
    ctx.worktreeId,
    ctx.chatId,
    { reevaluatePendingApprovals, check, evaluate },
  );

  return {
    check,
    evaluate,
    reevaluatePendingApprovals,
    botModeToolRefusal: bindBotModeToolRefusal(ctx),
    setMode(newMode: ApprovalMode): void {
      mode = newMode;
    },
    policyContextKey(): string {
      return JSON.stringify([
        mode,
        getWorkspaceApprovalRulesRevision(policyWorkspaceId),
        getGlobalApprovalRulesRevision(),
        getWorkspaceApprovalRulesSaveGeneration(policyWorkspaceId),
        getGlobalApprovalRulesSaveGeneration(),
      ]);
    },
    fileWriteNarrowingInFlight(): boolean {
      return isFileWriteNarrowingInFlight(policyWorkspaceId);
    },
    invalidatePending(): void {
      promptGeneration++;
      modeWidenedRequestIds.clear();
      hostReleaseChecks.clear();
      hostReleaseVerdicts.clear();
      staleDenyObservedRequestIds.clear();
      lastWideningPreviousMode = undefined;
      rejectAllApprovalsForSession(ctx.sessionKey, 'turn_cancelled');
    },
    dispose(): void {
      disposed = true;
      unregisterSession();
      inFlightPrompts.clear();
      modeWidenedRequestIds.clear();
      hostReleaseChecks.clear();
      hostReleaseVerdicts.clear();
      staleDenyObservedRequestIds.clear();
      lastWideningPreviousMode = undefined;
      rejectAllApprovalsForSession(ctx.sessionKey);
    },
  };
}
