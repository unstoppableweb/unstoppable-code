import { stat } from 'node:fs/promises';
import type { BrowserWindow } from 'electron';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { OperationRecoveryUnavailableError } from '@canopy/core-runtime/node/operations/service';
import type {
  HookChatClaims,
  HookQueueEntryRef,
  HookQueueHost,
} from '@canopy/core-runtime/node/initiated-work';
import type {
  ApprovalMode,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  InitiatedWorkHookOriginContextSchema,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { HOOK_CHAT_FEATURE } from '../canopy-runtime/daemon-chat-seed-trust';
import { notifyCanonicalChatStarted } from '../services/active-chat-input';
import { isSplitLocked } from '../services/split-lock-service';
import type {
  PreparedHookChatLaunch,
  QueuedHookChatPayload,
} from './hook-chat';
import {
  hookChatProblemMessage,
  reportHookChatProblem,
  whenHookChatNoticesShow,
  type HookChatStartProblem,
} from './hook-chat-notices';
import { lessPermissiveApprovalMode } from './approval-mode-resolution';
import { deriveQueuedHookChatApprovalMode } from './hook-chat-resume-authority';
import { getHookChatClaims, getHookQueue } from './hook-initiated-work';
import { isHooksHeldForShutdown } from './hook-runner';
import type {
  AdmittedMainPromptChat,
  MainPromptChat,
  MainPromptChatHost,
} from './main-prompt-chat';
import { replayNotSentKind } from '../canopy-runtime/daemon-chat-send-launch';
import { readRepeatingWhileBusy } from '../canopy-runtime/service-overload-repeat';
import { isMissingFileError } from './fs-utils';
import { logMainProcessWarn } from './main-process-logging';
import {
  failedWithServiceAway,
  isOutcomeUnknown,
  withCause,
} from './rebase-resolution-launch-error';
import { resolveWorktreeCwd } from './resolve-worktree';

export class RecoveredHookInvalidatedError extends Error {}

export type DaemonHookChatOutcome =
  | 'started'
  | 'already_started'
  | 'removed'
  | 'cancelled';

export interface DaemonHookChatEntry {
  readonly queueId: string;
  readonly prepared: PreparedHookChatLaunch;
  readonly operationId?: string;
  readonly cancelled: boolean;
  startExposed: boolean;
  approvalModeChosen?: boolean;
  unconfirmedStartMode?: ApprovalMode;
  replayOf?: QueuedHookChatPayload;
  problem?: HookChatStartProblem;
  claimId?: string;
  unsettled?: boolean;
  checkMissingPrompt?: boolean;
  waits?: boolean;
  policyHold?: boolean;
  splitWaiting?: boolean;
  stoppingHook?: Promise<void>;
}

function errorFact(
  error: unknown,
  fact: 'kind' | 'code' | 'reason' | 'unread',
): unknown {
  if (typeof error !== 'object' || error === null || !('payload' in error))
    return undefined;
  const { payload } = error;
  if (typeof payload !== 'object' || payload === null) return undefined;
  if (fact === 'kind') return 'kind' in payload ? payload.kind : undefined;
  if (fact === 'code') return 'code' in payload ? payload.code : undefined;
  const details = 'details' in payload ? payload.details : undefined;
  if (typeof details !== 'object' || details === null) return undefined;
  if (fact === 'unread')
    return 'unread' in details ? details.unread : undefined;
  return 'reason' in details ? details.reason : undefined;
}

const settling = new Set<string>();

const maybeStarted = new Set<string>();

export function hookChatMayHaveStarted(queueId: string): boolean {
  return maybeStarted.has(queueId);
}

async function hookChatSnapshot(
  { projectId, worktreeId, chatId }: PreparedHookChatLaunch,
  signal?: AbortSignal,
): Promise<CanopyQueryResult<'core.chat.snapshot.get'>> {
  const { desktopChatReader, readChatSnapshot } =
    await import('./chat-snapshot-reader');
  return readChatSnapshot(
    { projectId, worktreeId },
    desktopChatReader('hook-chat'),
    chatId,
    signal,
  );
}

async function openHookChat(
  prepared: PreparedHookChatLaunch,
): Promise<
  | CanopyQueryResult<'core.chat.snapshot.get'>['tabs']['items'][number]
  | undefined
> {
  const { tabs } = await readRepeatingWhileBusy(() =>
    hookChatSnapshot(prepared),
  );
  return tabs.items.find((tab) => tab.chatId === prepared.chatId);
}

export async function isHookChatOpen(
  prepared: PreparedHookChatLaunch,
): Promise<boolean | undefined> {
  try {
    return (await openHookChat(prepared)) !== undefined;
  } catch (error) {
    logMainProcessWarn(
      '[hook-chat] Could not check whether a waiting hook chat is open.',
      error,
    );
    return undefined;
  }
}

type BuildTab = (prepared: PreparedHookChatLaunch) => PersistedChatTab;

function promptChat(
  prepared: PreparedHookChatLaunch,
  buildTab: BuildTab,
): MainPromptChat {
  return {
    projectId: prepared.projectId,
    worktreeId: prepared.worktreeId,
    tab: buildTab(prepared),
    userMessageId: prepared.userMessageId,
    text: prepared.prompt,
    ...(prepared.botModeOrigins !== undefined && {
      botModeOrigins: prepared.botModeOrigins,
    }),
  };
}

export async function recoveredHookChatPlans(
  prepared: PreparedHookChatLaunch,
  buildTab: BuildTab,
  createdInPlan: boolean,
): Promise<boolean> {
  const { promptRoute } = await import('./main-prompt-chat');
  const route = await promptRoute(promptChat(prepared, buildTab), 'hook');
  if (route === 'main') return true;
  if (route === 'daemon')
    return (
      prepared.executionHarness === 'claude' &&
      prepared.providerType === 'claude'
    );
  const chat = await openHookChat(prepared);
  return chat === undefined ? createdInPlan : chat.settings?.planMode === true;
}

export async function admitHookChatOnDaemon(
  prepared: PreparedHookChatLaunch,
  buildTab: BuildTab,
  options: Partial<MainPromptChatHost> & {
    modeChosen?: boolean;
    modeLimit?: ApprovalMode;
  } = {},
): Promise<AdmittedMainPromptChat> {
  const { admitMainPromptChat, mainPromptFeatureCaller } =
    await import('./main-prompt-chat');
  const { modeChosen, modeLimit, ...host } = options;
  return admitMainPromptChat(promptChat(prepared, buildTab), {
    caller: mainPromptFeatureCaller(HOOK_CHAT_FEATURE),
    getWindow: prepared.getWindow,
    requiresWindow: false,
    activateTab: false,
    source: 'hook',
    ...(modeChosen === true
      ? {}
      : {
          approvalCeiling: async (): Promise<ApprovalMode> => {
            const mode = await deriveQueuedHookChatApprovalMode(
              prepared.projectId,
              undefined,
            );
            return modeLimit
              ? lessPermissiveApprovalMode(mode, modeLimit)
              : mode;
          },
        }),
    ...host,
  });
}

function startRefused(reason: string, message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    details: { reason, operation: 'core.chat.create' },
    retry: { kind: 'never' },
  });
}

function recordClaim(write: Promise<void>): Promise<void> {
  return write.catch((error: unknown) =>
    logMainProcessWarn(
      '[hook-chat] Could not record the hook chat start claim.',
      error,
    ),
  );
}

function coreWasAway(
  { startExposed }: DaemonHookChatEntry,
  error: unknown,
): boolean {
  return (
    failedWithServiceAway(error) && !(startExposed && isOutcomeUnknown(error))
  );
}

const SPLIT_LOCKED = 'split_locked';

const HELD_WORKTREE_REASONS: ReadonlySet<unknown> = new Set([
  SPLIT_LOCKED,
  'scope_deleting',
]);

function isWorktreeHeld(error: unknown): boolean {
  return HELD_WORKTREE_REASONS.has(errorFact(error, 'reason'));
}

async function isFolderGone(
  prepared: PreparedHookChatLaunch,
): Promise<boolean> {
  try {
    await stat(
      resolveWorktreeCwd(
        prepared.projectId,
        prepared.worktreeId,
        prepared.selectedRepoId,
      ),
    );
    return false;
  } catch (error) {
    return isMissingFileError(error);
  }
}

const PASSING_REASONS: ReadonlySet<unknown> = new Set([
  'workspace_manifest_unreadable',
  'chat_unread',
  'create_not_saved',
  'create_unconfirmed',
]);

function refusalMayPass(error: unknown): boolean {
  return PASSING_REASONS.has(errorFact(error, 'reason'));
}

async function isStartRefused(
  prepared: PreparedHookChatLaunch,
  error: unknown,
): Promise<boolean> {
  if (isHookRecordEnded(error)) return true;
  if (refusalMayPass(error)) return false;
  const reason = errorFact(error, 'reason');
  if (reason === 'cwd_unbound') return isFolderGone(prepared);
  const kind = errorFact(error, 'kind');
  return (
    typeof reason === 'string' ||
    kind === 'capability_unavailable' ||
    kind === 'permission_denied'
  );
}

function sendLimits({
  planMode,
  pluginSelections,
  deferredToolsAllowed,
}: PreparedHookChatLaunch): string {
  return stableStringify({ planMode, pluginSelections, deferredToolsAllowed });
}

export async function startHookChatOnDaemon(
  entry: DaemonHookChatEntry,
  buildTab: BuildTab,
  saveStart: (approvalMode: ApprovalMode | undefined) => Promise<void>,
  refreshForRetry?: (createdInPlan: boolean) => Promise<void>,
  recheckHook?: (createdInPlan: boolean) => Promise<void>,
): Promise<DaemonHookChatOutcome> {
  const { prepared } = entry;
  const createdInPlan = prepared.planMode;
  const claims = getHookChatClaims();
  const ids = {
    chatId: prepared.chatId,
    userMessageId: prepared.userMessageId,
  };
  let created = false;
  let turnRefused = false;
  let waitingAfterCreate = false;
  let waits: boolean | undefined;
  const sending: {
    refusal?: { readonly error: unknown };
    asked: boolean;
    stopped: boolean;
  } = { asked: false, stopped: false };
  const waitsForRead = (error: unknown): boolean =>
    created &&
    refreshForRetry !== undefined &&
    errorFact(error, 'unread') === true;
  const canWait = async (error: unknown): Promise<boolean> => {
    if (
      errorFact(error, 'reason') === 'hook_origin_unverified' ||
      replayNotSentKind(error) === 'unknown'
    )
      return false;
    if (sending.refusal?.error === error)
      return !(error instanceof RecoveredHookInvalidatedError);
    if (refreshForRetry === undefined) return false;
    if (turnRefused) return true;
    if (created) return waitsForRead(error);
    return entry.startExposed
      ? refusalMayPass(error) && !isOutcomeUnknown(error)
      : !(await isStartRefused(prepared, error));
  };
  const claimedHere = entry.claimId !== undefined;
  let claimRead = false;
  let replaying = hookChatMayHaveStarted(entry.queueId);
  entry.waits = false;
  entry.startExposed = false;
  let replayOf: MainPromptChat | undefined;
  try {
    if (entry.cancelled) return 'cancelled';
    const admitted = await admitHookChatOnDaemon(prepared, buildTab, {
      ...(entry.approvalModeChosen === true ? { modeChosen: true } : {}),
      modeLimit: entry.unconfirmedStartMode,
      ...(refreshForRetry && {
        refreshForRetry: async (): Promise<MainPromptChat> => {
          try {
            await refreshForRetry(createdInPlan);
          } catch (error) {
            entry.checkMissingPrompt = created && !replaying;
            waitingAfterCreate =
              !created && !(error instanceof RecoveredHookInvalidatedError);
            throw error;
          }
          return promptChat(prepared, buildTab);
        },
      }),
      ...(recheckHook && {
        confirmSend: async (): Promise<ApprovalMode | undefined> => {
          const before = sendLimits(prepared);
          try {
            await recheckHook(createdInPlan);
            if (sendLimits(prepared) !== before)
              throw new OperationRecoveryUnavailableError(
                "This hook's settings changed while it was starting. Trying again.",
              );
          } catch (error) {
            sending.refusal = { error };
            throw error;
          }
          sending.refusal = undefined;
          sending.asked = true;
          return prepared.approvalMode;
        },
        willWait: (error: unknown): boolean =>
          waitsForRead(error) ||
          (sending.refusal !== undefined &&
            !(sending.refusal.error instanceof RecoveredHookInvalidatedError)),
      }),
      onStopped: () => {
        sending.stopped = true;
      },
      onTurnRefused: () => {
        turnRefused = true;
      },
      beforeCreate: async (create) => {
        if (create.save) await saveStart(create.approvalMode);
        if (entry.cancelled) return false;
        if (isSplitLocked(prepared.projectId, prepared.worktreeId))
          throw startRefused(
            SPLIT_LOCKED,
            'This worktree is locked while a Split PR is in progress.',
          );
        entry.startExposed = true;
        return true;
      },
      onCreated: async () => {
        created = true;
        await notifyCanonicalChatStarted(
          prepared,
          prepared.userMessageId,
          new Date().toISOString(),
        ).catch(() => undefined);
      },
    });
    const claim = await claims.claim({
      runOperationId: prepared.identity.operationId,
      ...ids,
      scope: {
        workspaceId: prepared.projectId,
        worktreeId: prepared.worktreeId,
      },
    });
    const claimId = claim.claimOperationId;
    entry.claimId = claimId;
    claimRead = true;
    if (claim.status === 'already_claimed') {
      if (claim.state === 'accepted') return 'already_started';
      if (!claimedHere) {
        replaying = true;
        maybeStarted.add(entry.queueId);
      }
      if (claim.state === 'not_accepted')
        throw startRefused('start_refused', 'An earlier try already ended.');
      if (claim.state === 'expired')
        throw startRefused('start_expired', 'Its record is no longer kept.');
      replayOf = promptChat(
        {
          ...prepared,
          ...entry.replayOf,
          projectId: prepared.projectId,
          worktreeId: prepared.worktreeId,
        },
        buildTab,
      );
    }
    let outcome: DaemonHookChatOutcome;
    try {
      outcome = await admitted.start(replayOf);
    } catch (caught) {
      let error =
        sending.refusal &&
        errorFact(caught, 'reason') !== 'stopped' &&
        !(sending.asked && isOutcomeUnknown(caught))
          ? sending.refusal.error
          : caught;
      waits = await canWait(error);
      if (sending.stopped) {
        waitingAfterCreate = false;
        if (waits || coreWasAway(entry, error) || isWorktreeHeld(error)) {
          waits = false;
          error = startRefused(
            'stopped',
            'This chat was stopped before its prompt was sent.',
          );
        }
      }
      const away = coreWasAway(entry, error);
      if (
        waitingAfterCreate ||
        (created && (waits || away)) ||
        ((created || replaying) && isWorktreeHeld(error))
      )
        entry.splitWaiting = true;
      if (entry.stoppingHook) await entry.stoppingHook.catch(() => undefined);
      if (entry.cancelled) return 'cancelled';
      if (
        !isOutcomeUnknown(error) &&
        !away &&
        !isWorktreeHeld(error) &&
        !(error instanceof RecoveredHookInvalidatedError) &&
        !waits
      )
        await recordClaim(
          claims.recordFailed(
            claimId,
            error instanceof Error ? error.message : String(error),
          ),
        );
      throw error;
    }
    if (entry.stoppingHook) await entry.stoppingHook.catch(() => undefined);
    if (entry.cancelled) return 'cancelled';
    if (outcome === 'removed' || outcome === 'cancelled') {
      await recordClaim(claims.recordNotAccepted(claimId, ids, outcome));
      entry.claimId = undefined;
    } else await recordClaim(claims.recordAccepted(claimId, ids));
    return outcome;
  } catch (error) {
    waits ??= await canWait(error);
    entry.waits =
      waits ||
      waitingAfterCreate ||
      coreWasAway(entry, error) ||
      isWorktreeHeld(error);
    if ((turnRefused || sending.refusal) && entry.waits)
      entry.policyHold = true;
    if (waitingAfterCreate || (entry.waits && created))
      maybeStarted.add(entry.queueId);
    entry.unsettled = !entry.waits && isOutcomeUnknown(error);
    if (entry.claimId && !claimRead && !entry.waits && !entry.unsettled)
      await recordClaim(
        claims.recordFailed(
          entry.claimId,
          error instanceof Error ? error.message : String(error),
        ),
      );
    entry.problem =
      errorFact(error, 'reason') === 'not_admitted'
        ? 'prompt_not_run'
        : replaying || entry.unsettled || replayNotSentKind(error) === 'unknown'
          ? 'unknown'
          : created
            ? 'prompt_not_run'
            : 'not_started';
    throw error;
  }
}

const UNEXPECTED_ERROR =
  "An unexpected error stopped it. The details are in the app's log on the computer that runs the hook.";

const WORDED_REASONS: ReadonlySet<unknown> = new Set([
  'account_changed',
  'account_unavailable',
  'account_unread',
  'account_unserved',
  'create_fields_unserved',
  'create_not_saved',
  'create_refused',
  'create_unconfirmed',
  'cwd_unbound',
  'file_references_unserved',
  'harness_unserved',
  'hook_bot_policy',
  'hook_origin_unverified',
  'host_send_unwired',
  'host_state_unwired',
  'main_route_unserved',
  'plan_mode_unserved',
  'plugins_unserved',
  'route_changed',
  'scope_deleting',
  'scope_unserved',
  'seed_unserved',
  'service_busy',
  SPLIT_LOCKED,
  'start_expired',
  'start_refused',
  'start_service_busy',
  'stopped',
  'terminal_unserved',
  'withdrawn',
]);

const WORDED_ERRORS: ReadonlySet<string> = new Set([
  'BackgroundServiceRefusedBeforeSaveError',
  'ChatSendAdmissionRefusedError',
  'ModelGatewayRefusedError',
  'TurnAuthPreflightBlockedError',
]);

function hasFixedWording(error: Error): boolean {
  return (
    error instanceof RecoveredHookInvalidatedError ||
    WORDED_ERRORS.has(error.name) ||
    WORDED_REASONS.has(errorFact(error, 'reason')) ||
    isHookRecordEnded(error)
  );
}

function reasonOf(error: unknown): string {
  const reason = errorFact(error, 'reason');
  if (reason === 'approval_stale')
    return 'The approval settings changed while it was starting.';
  if (reason === 'harness_unavailable') return "The agent isn't available.";
  if (reason === 'not_admitted') return 'Send it again from the chat.';
  if (error instanceof Error && hasFixedWording(error)) return error.message;
  logMainProcessWarn(
    '[hook-chat] An unexpected error stopped a hook chat.',
    error,
  );
  return UNEXPECTED_ERROR;
}

export function isHookRecordEnded(error: unknown): boolean {
  if (errorFact(error, 'code') === 'core.initiatedWork.hookQueue.refused')
    return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'refusal' in error &&
    (error.refusal === 'not-found' || error.refusal === 'invalid-state')
  );
}

const END_RETRY_MAX_MS = 30_000;
const END_TRIES_BEFORE_NOTICE = 15;

export async function endUnansweredStart(
  entry: DaemonHookChatEntry,
): Promise<boolean> {
  const { claimId, operationId, queueId } = entry;
  settling.add(queueId);
  const message = 'The hook chat did not start, or gave no answer.';
  const ended = async (write: () => Promise<void>): Promise<boolean> => {
    try {
      await write();
      return true;
    } catch (error) {
      if (isHookRecordEnded(error)) return true;
      logMainProcessWarn(
        '[hook-chat] Could not end a failed hook chat start yet.',
        error,
      );
      return false;
    }
  };
  return (
    (claimId === undefined ||
      (await ended(() =>
        getHookChatClaims().recordFailed(claimId, message),
      ))) &&
    (operationId === undefined ||
      (await ended(() =>
        getHookQueue().finishFailed(
          operationId,
          queueId,
          'core.initiatedWork.hookQueue.startFailed',
          message,
        ),
      )))
  );
}

async function promptMissing(
  prepared: PreparedHookChatLaunch,
): Promise<boolean> {
  const { chatId } = prepared;
  try {
    const snapshot = await hookChatSnapshot(
      prepared,
      AbortSignal.timeout(3_000),
    );
    const tab = snapshot.tabs.items.find((item) => item.chatId === chatId);
    const runtime = snapshot.runtimeByChatId[chatId];
    return (
      tab?.facts?.userMessageCount === 0 &&
      (!runtime ||
        (runtime.status === 'idle' && !runtime.queuedMessageIds.length)) &&
      !snapshot.queue.some((row) => row.chatId === chatId && row.entries.length)
    );
  } catch (error) {
    logMainProcessWarn(
      '[hook-chat] Could not check for the hook prompt.',
      error,
    );
    return false;
  }
}

async function settleUnansweredStart(
  entry: DaemonHookChatEntry,
  error: unknown,
): Promise<void> {
  settling.add(entry.queueId);
  await whenHookChatNoticesShow();
  let tries = 0;
  let ended = false;
  for (
    let delay = 1_000;
    !(await endUnansweredStart(entry));
    delay = Math.min(delay * 2, END_RETRY_MAX_MS)
  ) {
    if (++tries === END_TRIES_BEFORE_NOTICE)
      void whenHookChatNoticesShow().then(() => {
        if (!ended) showUnconfirmedStart(entry);
      });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, delay).unref();
    });
  }
  ended = true;
  if (entry.checkMissingPrompt && (await promptMissing(entry.prepared)))
    entry.problem = 'prompt_missing';
  await whenHookChatNoticesShow();
  showStartFailure(entry, error);
}

function showUnconfirmedStart(entry: DaemonHookChatEntry): void {
  const { prepared } = entry;
  reportHookChatProblem(
    prepared.getWindow(),
    {
      projectId: prepared.projectId,
      worktreeId: prepared.worktreeId,
      chatId: prepared.chatId,
      triggerName: prepared.triggerName,
    },
    'unconfirmed',
    '',
  );
}

export function unsettledStartError(error: unknown): Error {
  return withCause(
    new Error(
      "Couldn't confirm that this chat started. A notice will follow, or if the app closes first, the chat may start when it opens again.",
    ),
    error,
  );
}

export function waitingStartError(error: unknown): Error {
  return withCause(
    new Error(
      "Couldn't start this chat now. It's still waiting and will start by itself when it can.",
    ),
    error,
  );
}

export async function directStartError(
  entry: DaemonHookChatEntry,
  error: unknown,
): Promise<unknown> {
  if (entry.unsettled && !(await endUnansweredStart(entry))) {
    void settleUnansweredStart(entry, error);
    return unsettledStartError(error);
  }
  return entry.problem === 'unknown'
    ? withCause(
        new Error(
          hookChatProblemMessage(entry.prepared.triggerName, 'unknown', ''),
        ),
        error,
      )
    : error;
}

export function reportQueuedStartFailure(
  entry: DaemonHookChatEntry,
  error: unknown,
): void {
  if (entry.unsettled) void settleUnansweredStart(entry, error);
  else showStartFailure(entry, error);
}

function showStartFailure(entry: DaemonHookChatEntry, error: unknown): void {
  const { prepared, queueId, problem = 'not_started' } = entry;
  reportHookChatProblem(
    prepared.getWindow(),
    { ...prepared, queueId },
    problem,
    problem === 'unknown' &&
      errorFact(error, 'reason') === 'hook_origin_unverified'
      ? "The app couldn't verify who started it. If the chat never ran, use Run in the Hooks panel."
      : problem === 'prompt_missing' ||
          (problem === 'unknown' &&
            !(error instanceof RecoveredHookInvalidatedError))
        ? ''
        : reasonOf(error),
  );
}

export function withDaemonHookChatRecovery(
  host: Omit<HookQueueHost, 'reconcile'>,
  deps: {
    readonly getWindow: () => BrowserWindow | null;
    readonly parse: (payload: unknown) => QueuedHookChatPayload | null;
    readonly recoveryTarget: (
      ref: HookQueueEntryRef,
      payload: QueuedHookChatPayload,
    ) => Promise<{ worktreeId: string | undefined; signal: AbortSignal }>;
  },
): HookQueueHost {
  const report = (
    ref: HookQueueEntryRef,
    problem: HookChatStartProblem,
    reason: string,
  ): void => {
    const { workspaceId, worktreeId, chatId } = ref.operation.scope;
    if (!workspaceId || !worktreeId || !chatId) return;
    const origin = InitiatedWorkHookOriginContextSchema.safeParse(
      ref.operation.origin.context,
    );
    reportHookChatProblem(
      deps.getWindow(),
      {
        projectId: workspaceId,
        worktreeId,
        chatId,
        queueId: ref.queueId,
        triggerName: origin.success ? origin.data.triggerName : '',
      },
      problem,
      reason,
    );
  };
  const unasked = new Set<string>();
  const quitting = isHooksHeldForShutdown;
  const unanswered = <T>(): Promise<T> => new Promise<T>(() => undefined);
  return {
    ...host,
    reserve(ref): void {
      unasked.add(ref.queueId);
      host.reserve(ref);
    },
    release(ref): void {
      if (unasked.delete(ref.queueId) && !settling.has(ref.queueId))
        report(
          ref,
          'unknown',
          "Its saved details couldn't be read. If they can be read later, it may still run.",
        );
      host.release(ref);
    },
    cancelled(ref): void {
      unasked.delete(ref.queueId);
      host.cancelled?.(ref);
    },
    async reconcile(ref, saved) {
      unasked.delete(ref.queueId);
      if (quitting()) return unanswered();
      if (settling.has(ref.queueId)) return { status: 'lost' };
      const payload = deps.parse(saved.payload);
      if (
        !payload ||
        payload.identity.operationId !== saved.runOperationId ||
        payload.identity.actionIndex !== saved.actionIndex ||
        payload.ids.queueId !== ref.queueId
      ) {
        report(ref, 'unknown', '');
        return { status: 'lost' };
      }
      const { worktreeId, signal } = await deps.recoveryTarget(ref, payload);
      if (quitting()) return unanswered();
      signal.throwIfAborted();
      if (!worktreeId) {
        report(ref, 'unknown', '');
        return { status: 'lost' };
      }
      let claim: Awaited<ReturnType<HookChatClaims['lookup']>> | undefined;
      try {
        claim = await getHookChatClaims().lookup({
          runOperationId: payload.identity.operationId,
          chatId: payload.chatId,
          userMessageId: payload.userMessageId,
          scope: {
            workspaceId: payload.projectId,
            worktreeId,
          },
        });
      } catch (error) {
        if (quitting()) return unanswered();
        signal.throwIfAborted();
        if (
          errorFact(error, 'code') === 'core.initiatedWork.hookQueue.refused' ||
          (typeof error === 'object' &&
            error !== null &&
            'refusal' in error &&
            error.refusal === 'key-reused')
        ) {
          report(ref, 'unknown', '');
          return { status: 'lost' };
        }
      }
      if (quitting()) return unanswered();
      signal.throwIfAborted();
      if (claim === null) return { status: 'not_started' };
      if (claim?.state === 'accepted')
        return {
          status: 'started',
          outcome: { kind: 'chat', chatId: payload.chatId, result: 'started' },
        };
      if (
        claim === undefined ||
        claim.state === 'pending' ||
        claim.state === 'interrupted'
      ) {
        maybeStarted.add(ref.queueId);
        return { status: 'not_started' };
      }
      report(ref, 'unknown', '');
      return { status: 'lost' };
    },
    async resume(ref, saved, released) {
      unasked.delete(ref.queueId);
      if (quitting()) return unanswered();
      const problem = hookChatMayHaveStarted(ref.queueId)
        ? 'unknown'
        : 'not_started';
      let resumed: Awaited<ReturnType<HookQueueHost['resume']>>;
      try {
        resumed = await host.resume(ref, saved, released);
      } catch (error) {
        if (quitting()) return unanswered();
        if (
          ref.recoverySignal ||
          (error instanceof Error &&
            (error.name === 'AbortError' ||
              error.name === 'OperationRecoveryUnavailableError'))
        )
          throw error;
        report(ref, problem, reasonOf(error));
        throw error;
      }
      if (resumed.status !== 'queued' && quitting()) return unanswered();
      if (resumed.status !== 'queued')
        report(
          ref,
          problem,
          resumed.status === 'invalidated'
            ? resumed.message
            : 'Its model is no longer available.',
        );
      return resumed;
    },
  };
}
