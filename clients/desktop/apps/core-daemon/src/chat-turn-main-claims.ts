import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  CoreChatMessageSendHostSendSchema,
  CoreChatTurnLaunchIntentSchema,
  MainHostedScheduleIdSchema,
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_HARNESSES,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentHarness,
  CORE_CHAT_TURN_LAUNCH_PERSISTENT_MESSAGES,
} from '@canopy/protocol/canopy-core';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import { underOwnWorktreeId } from './chat-host-queue';
import { isVoiceHandoff } from './chat-turn-attempt-fields';
import { strictestHeldMode } from './chat-turn-held-approval';
import { runsOnlyHere } from './chat-turn-pinned-connection';
import { harnessMatches, launchApprovalMode } from './chat-turn-launch-builder';
import {
  continuesDeliveredPrompt,
  harnessOf,
  movedFromAttempts,
  type ChatTab,
} from './chat-turn-dispatch-match';
import {
  chatTurnLaunchIntentDigest,
  chatTurnLaunchRefused,
  chatTurnWaitsInQueue,
  heldByQueuedResume,
  type DaemonChatTurnAttemptKey,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';
import type {
  DaemonChatMainHosted,
  MainHostedOffer,
  MainHostedOfferNeverReason,
} from './chat-turn-main-hosted';
import {
  offerFilesFit,
  queuedRowFiles,
  queuedRowFromAgent,
  sameQueuedRowFiles,
} from './chat-queued-row-files';
import { rowIsAgents, usageLimitTurn } from './chat-queued-row-sender';

type Scope = { readonly projectId: string; readonly worktreeId: string };
type Target = Scope & { readonly chatId: string };
type Mode = CoreChatTurnLaunchIntent['approval']['mode'];

export const OFFER_AGAIN_MS = 30_000;
export const OFFER_MAX_BYTES = 768 * 1024;
const OFFER_FRAME_BYTES = 6 * 1024 * 1024;
export const CLAIM_WAIT_MS = 15_000;
export const REFUSED_AGAIN_MS = 1_000;
const WAITS_SHOWN = 2;

const NEVER_RUNS =
  "The desktop app can't run this queued message as it was saved. Send it again.";
const NEVER_RUNS_FILES =
  "The desktop app can't run this queued message with its files as they were saved. Send it again.";
const NEVER_RUNS_BECAUSE: Readonly<Record<MainHostedOfferNeverReason, string>> =
  {
    folder_gone:
      "The desktop app can't run this queued message: its folder is gone.",
    model_gone:
      "The desktop app can't run this queued message: its model is no longer available. Choose another model and send it again.",
    chat_kind_unsupported:
      "The desktop app can't run a queued message in this kind of chat. Send it again.",
    grant_lost:
      'The device that sent this queued message can no longer send to this chat.',
    no_session:
      "The desktop app can't continue this chat's session for this queued message. Send it again.",
    persistent_unconfirmed:
      CORE_CHAT_TURN_LAUNCH_PERSISTENT_MESSAGES.persistent_unconfirmed,
  };
const FROM_AGENT =
  "The desktop app can't run this queued message: another agent sent it. Ask it to send it again.";
const TOO_LARGE =
  'This queued message, or its files, is too large to hand to the desktop app. Send it again when the chat is free.';
const UNFIT = {
  resume:
    "The desktop app can't continue this message from where the agent stopped. Send a new message to go on.",
  other_agent:
    'This chat changed to another agent while this message waited, so it was not sent. Send it again.',
} as const;
const NOT_STARTED =
  "The desktop app didn't start this queued message after several tries. Send it again.";

const LIVE: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'completing',
  'awaiting_input',
]);

export function mainClaimRefused(
  reason:
    | 'choice_changed'
    | 'host_unavailable'
    | 'row_gone'
    | 'foreground_held'
    | 'approval_unavailable'
    | 'approval_widened'
    | 'pairing_held'
    | 'pairing_unknown'
    | 'files_unnamed'
    | 'sender_agent',
  details: Readonly<Record<string, string>> = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind: reason === 'row_gone' ? 'failed_precondition' : 'conflict',
    code: 'core.chat.turn.launch.refused',
    message: 'The claim of this queued message was refused.',
    details: { reason, ...details },
    retry: { kind: 'never' },
  });
}

function claimFilesDiffer(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'core.chat.turn.launch.refused',
    message: "The claim names other files than this message's.",
    details: { reason: 'not_admitted' },
    retry: { kind: 'never' },
  });
}

const WAIT_REASONS: ReadonlySet<string> = new Set([
  'parked',
  'host_unavailable',
  'choice_changed',
  'model_policy_unavailable',
  'not_first',
  'foreground_held',
  'approval_unavailable',
  'approval_widened',
  'pairing_held',
  'pairing_unknown',
  'split_locked',
  'sender_agent',
]);

const FINAL_REASONS: ReadonlySet<string> = new Set([
  'row_gone',
  'receipt_spent',
  'generation_superseded',
  'stopped_before_handoff',
  'pairing_revoked',
]);

export function claimedRowIsAgents(
  request: object | undefined,
  record: Pick<ChatTurnLaunchAttemptRecord, 'agentSend' | 'agentSent'>,
): boolean {
  const row = isRecord(request) ? request : {};
  return queuedRowFromAgent(row, record) || rowIsAgents(row);
}

const rank = (mode: string): number =>
  WORKER_AGENT_APPROVAL_MODES.findIndex((value) => value === mode);

function namesSameSend(
  claimed: CoreChatTurnLaunchIntent,
  sent: CoreChatTurnLaunchIntent,
): boolean {
  return (
    digestWithoutMode({
      ...claimed,
      harness: sent.harness,
      model: { ...claimed.model, selectedModelId: sent.model.selectedModelId },
    }) === digestWithoutMode(sent)
  );
}

function digestWithoutMode(intent: CoreChatTurnLaunchIntent): string {
  return chatTurnLaunchIntentDigest({
    ...intent,
    approval: { ...intent.approval, mode: WORKER_AGENT_APPROVAL_MODES[0] },
  });
}

export interface MainHostedOffers {
  offer(
    target: Target,
    record: ChatTurnLaunchAttemptRecord,
    text: string,
    facts?: OfferFacts,
  ): void;
  forget(attemptRef: string): void;
  refused(attemptRef: string, reason: string | undefined): void;
  parked(queueEntryId: string): void;
  note(target: Target): void;
  noteWaiting(target: Target): void;
  again(): void;
  dispose(): void;
}

export const OFFER_LIMIT = 5;

export interface OfferFacts {
  readonly storedVoice?: boolean;
  readonly chat?: MainHostedOffer['chat'];
  readonly sender?: MainHostedOffer['sender'];
  readonly fromAgent?: boolean;
  readonly filesTooLarge?: boolean;
  readonly intent?: CoreChatTurnLaunchIntent;
  readonly unfit?: keyof typeof UNFIT;
  readonly gate?: () => Promise<boolean | 'held'>;
}

function namesAnotherAgent(
  tab: ChatAgent,
  named: CoreChatTurnLaunchIntent['harness'],
): boolean {
  if (!named || tab.providerType === undefined) return false;
  if (named.providerType !== null && named.providerType !== tab.providerType)
    return true;
  const harness =
    tab.executionHarness ??
    (named.providerType === null && tab.providerType !== 'ollama'
      ? tab.providerType
      : undefined);
  return (
    harness !== undefined &&
    named.executionHarness !== null &&
    named.executionHarness !== harness
  );
}

interface ChatAgent {
  readonly providerType?: string;
  readonly executionHarness?: string;
}

function staleHarnessOf(
  movedFrom: ReadonlySet<string>,
  { providerType, executionHarness, model }: ChatTab,
  { harness, model: named }: CoreChatTurnLaunchIntent,
): WorkerAgentHarness | undefined {
  const stored = WORKER_AGENT_HARNESSES.find(
    (known) => known === executionHarness,
  );
  return stored !== undefined &&
    stored !== providerType &&
    model === undefined &&
    (named.selectedModelId === null ||
      harness?.executionHarness === providerType) &&
    movedFrom.has(stored)
    ? stored
    : undefined;
}

function namesFormerAgent(
  movedFrom: ReadonlySet<string>,
  tab: ChatTab,
  agent: ChatAgent,
  { harness: named, model }: CoreChatTurnLaunchIntent,
): boolean {
  if (!named || model.selectedModelId !== null) return false;
  const { providerType, executionHarness } = named;
  if (providerType !== null && providerType !== tab.providerType)
    return movedFrom.has(providerType) && harnessMatches(tab, named, movedFrom);
  return (
    executionHarness !== null &&
    executionHarness !== (agent.executionHarness ?? agent.providerType) &&
    movedFrom.has(executionHarness)
  );
}

function storedModelOf(
  { model }: ChatTab,
  sent: CoreChatTurnLaunchIntent,
): string | undefined {
  if (sent.model.selectedModelId !== null) return undefined;
  return (
    CoreChatTurnLaunchIntentSchema.shape.model.shape.selectedModelId
      .catch(null)
      .parse(model?.trim()) ?? undefined
  );
}

export interface MainHostedRun {
  readonly intent: CoreChatTurnLaunchIntent;
  readonly staleHarness?: WorkerAgentHarness;
  readonly unfit?: OfferFacts['unfit'];
}

export function mainHostedRunOf(
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
  tab: ChatTab,
  sent: CoreChatTurnLaunchIntent,
): MainHostedRun {
  const movedFrom = movedFromAttempts(view, record.chatId, tab, sent);
  const staleHarness = staleHarnessOf(movedFrom, tab, sent);
  const { providerType, executionHarness } = tab;
  const agent: ChatAgent = staleHarness
    ? { providerType, executionHarness: providerType }
    : { providerType, executionHarness };
  const selectedModelId = storedModelOf(tab, sent);
  const renamed =
    providerType !== undefined && namesFormerAgent(movedFrom, tab, agent, sent);
  const intent: CoreChatTurnLaunchIntent = {
    ...sent,
    ...(selectedModelId !== undefined && {
      model: { ...sent.model, selectedModelId },
    }),
    ...(renamed && {
      harness: {
        providerType,
        executionHarness:
          executionHarness === undefined || movedFrom.has(executionHarness)
            ? null
            : executionHarness,
      },
    }),
  };
  const resume =
    record.manualResume ||
    continuesDeliveredPrompt(
      tab,
      record.messageId,
      sent,
      harnessOf(tab, sent.defaultRoute, movedFrom),
      view.sessionBefore(record),
    );
  const unfit = resume
    ? 'resume'
    : namesAnotherAgent(agent, intent.harness)
      ? 'other_agent'
      : undefined;
  return {
    intent,
    ...(staleHarness && { staleHarness }),
    ...(unfit && { unfit }),
  };
}

type QueuedRequestLike = Readonly<Record<string, unknown>>;
type ChatTabLike = Readonly<Record<string, unknown>> | undefined;

const SESSION_ID_MAX = 512;
const SNAPSHOT_MAX = 512 * 1024;
const longer = (value: unknown, max: number): boolean =>
  typeof value === 'string' && value.length > max;
const text512 = (value: unknown): string | null =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= SESSION_ID_MAX
    ? value
    : null;

export function offerChatFacts(
  tab: ChatTabLike,
  intent: CoreChatTurnLaunchIntent,
): NonNullable<MainHostedOffer['chat']> {
  const deferredToolsAllowed =
    intent.capabilities?.deferredToolsAllowed !== false &&
    tab?.deferredToolsAllowed !== false;
  if (tab?.providerSwitchSeedPending === true)
    return { sessionWithheld: 'owes_earlier_messages', deferredToolsAllowed };
  if (tab?.staleSessionDetected !== undefined)
    return { sessionWithheld: 'session_gone', deferredToolsAllowed };
  const tooLarge = {
    sessionWithheld: 'too_large',
    deferredToolsAllowed,
  } as const;
  const unspent =
    intent.startFresh !== true && typeof tab?.sdkSessionId !== 'string';
  const seed =
    (intent.reseed === true || unspent) &&
    tab?.providerType === 'codex' &&
    (tab.executionHarness === undefined || tab.executionHarness === 'codex')
      ? tab.codexReconstructionSeedId
      : undefined;
  if (longer(seed, SESSION_ID_MAX)) return tooLarge;
  const codexReconstructionSeedId = text512(seed);
  if (intent.startFresh === true)
    return {
      session: {
        providerSessionId: null,
        codexReconstructionSeedId,
        globalInstructionsSnapshot: null,
      },
      deferredToolsAllowed,
    };
  if (tab?.claudeForkSessionOnNextSend === true)
    return { sessionWithheld: 'fork_unsent', deferredToolsAllowed };
  const providerSessionId = text512(tab?.sdkSessionId);
  const snapshot = tab?.globalInstructionsSnapshot;
  if (
    longer(tab?.sdkSessionId, SESSION_ID_MAX) ||
    (providerSessionId !== null && longer(snapshot, SNAPSHOT_MAX))
  )
    return tooLarge;
  return {
    session: {
      providerSessionId,
      codexReconstructionSeedId,
      globalInstructionsSnapshot:
        providerSessionId !== null && typeof snapshot === 'string'
          ? snapshot
          : null,
    },
    deferredToolsAllowed,
  };
}

const present = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.length > 0
    : value !== undefined &&
      value !== null &&
      (typeof value !== 'object' || Object.keys(value).length > 0);

export function offerSenderFacts(
  request: QueuedRequestLike,
  record: ChatTurnLaunchAttemptRecord,
  intent: CoreChatTurnLaunchIntent,
): NonNullable<MainHostedOffer['sender']> {
  const from = record.pairedSender
    ? 'paired'
    : record.remoteBridge || request.remoteInput === true
      ? 'other_device'
      : 'local';
  const kind =
    request.watcherFired !== undefined
      ? 'watcher'
      : request.initiationSource === 'hook'
        ? 'hook'
        : request.initiationSource === 'automation' ||
            request.nativeAutomationScheduleId !== undefined
          ? 'automation'
          : request.autoResume !== undefined ||
              request.resumesInterruptedTurn === true
            ? 'resume'
            : intent.inputMode === 'voice' || request.inputMode === 'voice'
              ? 'dictated'
              : 'typed';
  const shape = CoreChatMessageSendHostSendSchema.shape;
  const hidden = shape.hiddenContext.safeParse(
    request.hiddenContext ?? record.hiddenContext,
  );
  const schedule = MainHostedScheduleIdSchema.safeParse(
    request.nativeAutomationScheduleId,
  );
  const watcher = shape.watcherFired.safeParse(request.watcherFired);
  const resume = shape.autoResume.safeParse(request.autoResume);
  const hiddenContext = hidden.success ? hidden.data : undefined;
  const watcherFired = watcher.success ? watcher.data : undefined;
  const autoResume = resume.success ? resume.data : undefined;
  const files = queuedRowFiles(record, request);
  const bots = unionStoredBotModeOrigins(
    request.botModeOrigins,
    record.botModeOrigins,
  );
  return {
    from,
    kind,
    hasFiles:
      present(request.fileReferences) ||
      present(request.attachmentPaths) ||
      present(request.attachmentPromptContexts) ||
      present(request.attachments),
    ...(files.length > 0 &&
      offerFilesFit(files) && {
        files: files.map(({ fileId }) => ({ fileId })),
      }),
    ...(hiddenContext && { hiddenContext }),
    ...(watcherFired && { watcherFired }),
    ...(autoResume && { autoResume }),
    ...(request.resumesInterruptedTurn === true && {
      resumesInterruptedTurn: true as const,
    }),
    ...(request.quickTurn === true && { quickTurn: true as const }),
    ...(bots !== undefined && {
      botModeOrigins: typeof bots === 'string' ? bots : [...bots],
    }),
    ...(schedule.success && { automationScheduleId: schedule.data }),
  };
}

export function offerFilesTooLarge(
  request: QueuedRequestLike,
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  const files = queuedRowFiles(record, request);
  return files.length > 0 && !offerFilesFit(files);
}

export function createMainHostedOffers(options: {
  readonly mainHosted: () => DaemonChatMainHosted | undefined;
  readonly wake: (target: Target) => void;
  readonly retire?: (
    target: Target,
    record: ChatTurnLaunchAttemptRecord,
    queueEntryId: string,
    shown: string,
  ) => Promise<boolean>;
  readonly waiting?: (
    target: Target,
    queueEntryId: string,
    waits: boolean,
  ) => void;
  readonly onError?: (error: unknown, context: string) => void;
}): MainHostedOffers {
  type Row = {
    readonly target: Target;
    timer?: ReturnType<typeof setTimeout>;
    seen: boolean;
    waited: boolean;
    failures: number;
    retiring?: boolean;
    never?: string;
    offerId?: string;
    shown?: boolean;
    waits: number;
    queueEntryId?: string;
    pending?: () => void;
    gate?: OfferFacts['gate'];
  };
  const rows = new Map<string, Row>();
  const show = (row: Row, waits: boolean): void => {
    if ((row.shown ?? false) === waits || row.queueEntryId === undefined)
      return;
    row.shown = waits;
    options.waiting?.(row.target, row.queueEntryId, waits);
  };
  const forget = (attemptRef: string): void => {
    const row = rows.get(attemptRef);
    if (!row) return;
    if (row.timer) clearTimeout(row.timer);
    rows.delete(attemptRef);
    show(row, false);
  };
  const end = (
    record: ChatTurnLaunchAttemptRecord,
    row: Row,
    queueEntryId: string,
    shown: string,
  ): void => {
    if (!options.retire || row.retiring) return;
    row.retiring = true;
    void options.retire(row.target, record, queueEntryId, shown).then(
      (ended) => {
        forget(record.attemptRef);
        if (ended) options.wake(row.target);
      },
      (error: unknown) => {
        row.retiring = false;
        options.onError?.(error, 'main-hosted:offer-retire');
      },
    );
  };
  const waitAgain = (attemptRef: string, row: Row): void => {
    row.waited = true;
    if (row.timer) clearTimeout(row.timer);
    const delay = Math.min(REFUSED_AGAIN_MS * 2 ** row.waits, OFFER_AGAIN_MS);
    row.waits += 1;
    if (row.waits >= WAITS_SHOWN) show(row, true);
    row.timer = setTimeout(() => retry(attemptRef, row), delay);
    row.timer.unref?.();
  };
  const retry = (attemptRef: string, row: Row): void => {
    if (rows.get(attemptRef) !== row) return;
    row.timer = undefined;
    if (!row.gate) {
      options.wake(row.target);
      return;
    }
    const offerId = row.offerId;
    const current = (): boolean =>
      rows.get(attemptRef) === row && row.offerId === offerId && !row.timer;
    void row.gate().then(
      (go) => {
        if (!current()) return;
        if (go === 'held') waitAgain(attemptRef, row);
        else if (go) options.wake(row.target);
        else forget(attemptRef);
      },
      (error: unknown) => {
        options.onError?.(error, 'main-hosted:offer-retry');
        if (current()) waitAgain(attemptRef, row);
      },
    );
  };
  const noted = new Map<string, Target>();
  const note = (target: Target): void => {
    noted.set(JSON.stringify(target), target);
  };
  const again = (): void => {
    const targets = new Map<string, Target>(noted);
    for (const [attemptRef, row] of rows) {
      if (row.timer) clearTimeout(row.timer);
      row.timer = undefined;
      const key = JSON.stringify(row.target);
      if (row.gate) {
        targets.delete(key);
        retry(attemptRef, row);
      } else targets.set(key, row.target);
    }
    for (const target of targets.values()) options.wake(target);
  };
  const lost = (): void => {
    for (const row of rows.values()) {
      row.seen = false;
      row.never = undefined;
    }
  };
  const listen = (mainHosted: DaemonChatMainHosted): (() => void) => {
    const offs = [
      mainHosted.onMainLost(lost),
      mainHosted.onLeasesChanged(again),
    ];
    return () => offs.forEach((stop) => stop());
  };
  const first = options.mainHosted();
  let off: (() => void) | undefined = first && listen(first);
  return {
    offer: (target, record, text, facts = {}) => {
      const agentOnly =
        record.agentSent !== undefined && record.agentSend === undefined;
      if (
        agentOnly
          ? !options.retire
          : record.agentSend !== undefined || facts.fromAgent === true
      ) {
        forget(record.attemptRef);
        if (record.queueEntryId !== undefined)
          options.waiting?.(target, record.queueEntryId, true);
        return;
      }
      const mainHosted = options.mainHosted();
      if (!mainHosted) return;
      off ??= listen(mainHosted);
      let row = rows.get(record.attemptRef);
      if (row?.timer || row?.retiring) return;
      row ??= { target, seen: false, waited: false, failures: 0, waits: 0 };
      rows.set(record.attemptRef, row);
      const current = row;
      if (current.seen && !current.waited) current.failures += 1;
      current.seen = false;
      current.waited = false;
      current.gate = record.pairedSender ? undefined : facts.gate;
      current.timer = setTimeout(() => {
        current.timer = undefined;
        if (rows.get(record.attemptRef) === current && current.pending) {
          const send = current.pending;
          current.pending = undefined;
          send();
        }
        retry(record.attemptRef, current);
      }, OFFER_AGAIN_MS);
      current.timer.unref?.();
      const intent = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
      if (!intent.success || !record.queueEntryId) return;
      const queueEntryId = record.queueEntryId;
      for (const [attemptRef, earlier] of rows)
        if (earlier !== current && earlier.queueEntryId === queueEntryId)
          forget(attemptRef);
      const ending =
        current.never ??
        (agentOnly
          ? FROM_AGENT
          : current.failures >= OFFER_LIMIT
            ? NOT_STARTED
            : undefined);
      if (ending !== undefined && options.retire) {
        current.queueEntryId = queueEntryId;
        current.pending = (): void =>
          end(record, current, queueEntryId, ending);
        return;
      }
      const asNow = facts.intent ?? intent.data;
      const offered = facts.storedVoice
        ? {
            ...asNow,
            approval: {
              ...asNow.approval,
              mode: WORKER_AGENT_APPROVAL_MODES[0],
            },
          }
        : asNow;
      const request: MainHostedOffer = {
        kind: 'chatTurn.mainHosted.offer',
        offerId: randomUUID(),
        scope: { workspaceId: target.projectId, worktreeId: target.worktreeId },
        chatId: target.chatId,
        messageId: record.messageId,
        queueEntryId,
        receipt: {
          attemptRef: record.attemptRef,
          admissionGeneration: record.admissionGeneration,
        },
        approvalMode: offered.approval.mode,
        intent: offered,
        text,
        ...(record.pairedSender && { pairedSender: record.pairedSender }),
        ...(facts.chat && { chat: facts.chat }),
        ...(facts.sender && { sender: facts.sender }),
        ...(record.releasedHere && { releasedHere: true as const }),
      };
      const bytes = (offer: MainHostedOffer): number =>
        Buffer.byteLength(JSON.stringify(offer), 'utf8');
      const { text: _text, ...withoutText } = request;
      void _text;
      let sent: MainHostedOffer =
        bytes(request) > OFFER_MAX_BYTES ? withoutText : request;
      if (sent.chat?.session && bytes(sent) > OFFER_MAX_BYTES)
        sent = {
          ...sent,
          chat: {
            sessionWithheld: 'too_large',
            deferredToolsAllowed: sent.chat.deferredToolsAllowed,
            ...(sent.chat.staleHarness && {
              staleHarness: sent.chat.staleHarness,
            }),
          },
        };
      const unsendable =
        facts.unfit !== undefined
          ? UNFIT[facts.unfit]
          : options.retire !== undefined &&
              (bytes(sent) > OFFER_FRAME_BYTES || facts.filesTooLarge === true)
            ? TOO_LARGE
            : undefined;
      current.queueEntryId = queueEntryId;
      current.offerId = sent.offerId;
      current.pending = (): void => {
        void (facts.gate ? facts.gate() : Promise.resolve(true))
          .then(async (go) => {
            if (go === 'held') {
              if (rows.get(record.attemptRef) === current)
                waitAgain(record.attemptRef, current);
              return;
            }
            if (!go) {
              if (rows.get(record.attemptRef) === current)
                forget(record.attemptRef);
              return;
            }
            if (unsendable !== undefined) {
              if (rows.get(record.attemptRef) !== current) return;
              current.never = unsendable;
              end(record, current, queueEntryId, unsendable);
              return;
            }
            const answer = await mainHosted.offer(sent);
            if (rows.get(record.attemptRef) !== current) return;
            if (
              (answer === 'never' || typeof answer === 'object') &&
              options.retire
            ) {
              current.never =
                typeof answer === 'object'
                  ? NEVER_RUNS_BECAUSE[answer.never]
                  : facts.sender?.hasFiles
                    ? NEVER_RUNS_FILES
                    : NEVER_RUNS;
              end(record, current, queueEntryId, current.never);
              return;
            }
            if (current.offerId !== sent.offerId) return;
            if (answer === 'wait') waitAgain(record.attemptRef, current);
            else if (answer === 'unseen') show(current, true);
            else current.seen = true;
          })
          .catch((error: unknown) => {
            options.onError?.(error, 'main-hosted:offer');
          });
      };
    },
    forget,
    refused: (attemptRef, reason) => {
      const row = rows.get(attemptRef);
      if (!row) return;
      if (reason !== undefined && FINAL_REASONS.has(reason)) {
        forget(attemptRef);
        return;
      }
      if (reason === undefined || !WAIT_REASONS.has(reason)) {
        row.waits = 0;
        show(row, false);
        return;
      }
      waitAgain(attemptRef, row);
    },
    parked: (queueEntryId) => {
      for (const row of rows.values()) {
        if (row.queueEntryId !== queueEntryId || !row.pending) continue;
        const send = row.pending;
        row.pending = undefined;
        send();
      }
    },
    note,
    noteWaiting: (target) => {
      note(target);
      options.wake(target);
    },
    again,
    dispose: () => {
      off?.();
      for (const attemptRef of [...rows.keys()]) forget(attemptRef);
    },
  };
}

export function withMainHostedClaims(
  attempts: DaemonChatTurnAttempts,
  options: {
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly wake: (target: Target) => void;
    readonly approvalDefault?: (scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    }) => Promise<string | undefined>;
    readonly claimWaitMs?: number;
    readonly offers?: Pick<MainHostedOffers, 'refused'>;
    readonly dataRoot?: string;
    readonly now?: () => number;
    readonly heldRows?: (target: Target) => ReadonlySet<string>;
    readonly holdRow?: (target: Target, rowId: string) => void;
    readonly releaseWorkHold?: (target: Target, rowId: string) => void;
    readonly wakePastWork?: (target: Target, rowId: string) => void;
    readonly memoryHeld?: (target: Target, rowId: string) => boolean;
  },
): DaemonChatTurnAttempts {
  const claimLaunch = async (
    params: Parameters<DaemonChatTurnAttempts['launch']>[0],
    context: CanopyHandlerContext,
  ): Promise<Awaited<ReturnType<DaemonChatTurnAttempts['launch']>> | null> => {
    const mainHosted = attempts.mainHosted;
    const lease = context.lease?.leaseId;
    if (
      !params.host ||
      !mainHosted ||
      !lease ||
      context.caller.interfaceKind !== 'desktop' ||
      !context.caller.grants.includes('core.chat.ingest') ||
      !context.caller.grants.includes('core.chat.write')
    )
      return null;
    const repository = options.getRepository();
    if (!repository) return null;
    const scope = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    const unread = (): never => {
      throw mainClaimRefused('host_unavailable');
    };
    const view = await repository
      .getTurnLaunchAttempts(scope)
      .then((read) => new ChatTurnLaunchAttemptsView(read, 0))
      .catch(unread);
    const found = view.find(params.receipt.attemptRef);
    if (
      !found ||
      found.queueEntryId === undefined ||
      found.chatId !== params.chatId ||
      found.messageId !== params.messageId ||
      found.admissionGeneration !== params.receipt.admissionGeneration
    )
      return null;
    const unmarked =
      !found.queuedBehindHost &&
      !runsOnlyHere(found) &&
      found.state === 'admitted' &&
      !found.claim &&
      found.stagedTextDigest === undefined &&
      !found.remoteBridge;
    const record = found;
    if (
      (!record.queuedBehindHost && !unmarked) ||
      record.queueEntryId === undefined
    )
      return null;
    if (
      params.opening?.stagedPrompt ||
      (params.opening?.constituentUserMessageIds?.length ?? 0) > 0 ||
      params.opening?.automationStartBanner
    )
      throw chatTurnLaunchRefused('not_admitted');
    const key: DaemonChatTurnAttemptKey = {
      scope,
      chatId: record.chatId,
      messageId: record.messageId,
      eventNamespace: record.eventNamespace,
      admissionGeneration: record.admissionGeneration,
    };
    if (record.claim) {
      if (
        record.claim.launchRequestId !== params.launchRequestId ||
        record.claim.host !== params.host
      )
        throw chatTurnLaunchRefused('receipt_spent');
      return (await attempts.lookup(key, context)) ?? null;
    }
    if (
      record.state !== 'admitted' ||
      view.forMessage(record.chatId, record.messageId)?.attemptRef !==
        record.attemptRef
    )
      return null;
    const stored = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
    if (!stored.success) throw chatTurnLaunchRefused('not_admitted');
    const workflowStartsFresh =
      isWorkflowAssistantProject(scope.projectId) &&
      params.intent.startFresh === true &&
      !params.intent.resume;
    const asClaimedIntent = (
      intent: CoreChatTurnLaunchIntent,
    ): CoreChatTurnLaunchIntent =>
      workflowStartsFresh
        ? { ...intent, resume: false, startFresh: true }
        : intent;
    const asClaimed = (intent: CoreChatTurnLaunchIntent): string =>
      digestWithoutMode(asClaimedIntent(intent));
    const readChat = (): ReturnType<typeof repository.getState> =>
      repository.getState(scope, {
        chatIds: [record.chatId],
        ...(view.sessionBefore(record)?.given && {
          messageAnchor: { messageId: record.messageId },
        }),
      });
    const state = await readChat().catch(unread);
    const tab = state.tabsFile.tabs.find(({ id }) => id === record.chatId);
    if (!tab || tab.kind === 'file' || tab.readOnly)
      throw chatTurnLaunchRefused('not_admitted');
    const run = mainHostedRunOf(view, record, tab, stored.data);
    const claimed = digestWithoutMode(params.intent);
    const offered = !unmarked && mainHosted.offersServed;
    if (asClaimed(run.intent) !== claimed) {
      const asSent = asClaimed(stored.data) === claimed;
      if (
        offered &&
        !run.unfit &&
        (asSent || namesSameSend(params.intent, asClaimedIntent(stored.data)))
      )
        throw mainClaimRefused('choice_changed');
      if (!asSent) throw chatTurnLaunchRefused('not_admitted');
    }
    if (run.unfit) throw chatTurnLaunchRefused('not_admitted');
    const runtime = state.runtimeByChatId[record.chatId];
    const rows = runtime?.queuedMessages ?? [];
    const at = rows.findIndex(({ id }) => id === record.queueEntryId);
    if (at < 0) throw mainClaimRefused('row_gone');
    const held = rows[at]?.request;
    if (claimedRowIsAgents(held, record))
      throw mainClaimRefused('sender_agent');
    const files = held ? queuedRowFiles(record, held) : [];
    if (
      (params.files !== undefined || !unmarked) &&
      !sameQueuedRowFiles(params.files, files)
    )
      throw params.files === undefined
        ? mainClaimRefused('files_unnamed')
        : claimFilesDiffer();
    const target = underOwnWorktreeId({ ...scope, chatId: record.chatId });
    const heldRows = options.heldRows?.(target) ?? new Set<string>();
    const order = async (
      current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    ): Promise<'row_gone' | 'not_first' | undefined> => {
      const saved =
        current.runtimeByChatId[record.chatId]?.queuedMessages ?? [];
      const ahead = saved.findIndex(({ id }) => id === record.queueEntryId);
      if (ahead < 0) return 'row_gone';
      const earlier = saved
        .slice(0, ahead)
        .filter(({ id }) => !heldRows.has(id));
      const candidate = saved[ahead];
      if (options.dataRoot && candidate) {
        const selected = await usageLimitTurn(
          {
            dataRoot: options.dataRoot,
            projectId: target.projectId,
            worktreeId: target.worktreeId,
          },
          current,
          record.chatId,
          [...earlier, candidate],
          (options.now ?? Date.now)(),
        );
        if (selected)
          return 'rowId' in selected && selected.rowId === candidate.id
            ? undefined
            : 'not_first';
      }
      return earlier.length ? 'not_first' : undefined;
    };
    const { queueEntryId } = record;
    const waitsItsTurn = (): CanopyOperationError => {
      if (unmarked) options.wakePastWork?.(target, queueEntryId);
      return chatTurnWaitsInQueue();
    };
    if (unmarked && options.memoryHeld?.(target, queueEntryId) === true)
      throw waitsItsTurn();
    if (await order(state)) throw waitsItsTurn();
    if (
      (runtime && LIVE.has(runtime.status)) ||
      runtime?.turn?.current !== undefined ||
      !attempts.foregroundFree(key)
    )
      throw mainClaimRefused('foreground_held');
    const resumed = await heldByQueuedResume(
      repository,
      key,
      record,
      view,
    ).catch(unread);
    const sentMode = stored.data.approval.mode;
    const saved =
      isVoiceHandoff(tab.messages, record.messageId, record) ||
      held?.inputMode === 'voice' ||
      tab.messages.some(
        (message) =>
          message.id === record.messageId && message.inputMode === 'voice',
      )
        ? WORKER_AGENT_APPROVAL_MODES[0]
        : (strictestHeldMode([sentMode, resumed.mode]) ?? sentMode);
    let committed: string | undefined = tab.approvalMode;
    if (committed === undefined && saved !== WORKER_AGENT_APPROVAL_MODES[0])
      committed = await options
        .approvalDefault?.({
          workspaceId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: record.chatId,
        })
        .catch(() => undefined);
    if (saved !== WORKER_AGENT_APPROVAL_MODES[0] && rank(committed ?? '') < 0)
      throw mainClaimRefused('approval_unavailable');
    const allowed: Mode = launchApprovalMode(
      saved,
      committed ?? WORKER_AGENT_APPROVAL_MODES[0],
    );
    const asked = params.intent.approval.mode;
    if (rank(asked) > rank(allowed))
      throw mainClaimRefused('approval_widened', { approvalMode: allowed });
    const sender = record.pairedSender ?? record.remoteBridge;
    if (sender) {
      const { controllerDeviceId, bridgeId, ownerInstance } = sender;
      const status = await mainHosted.pairingStatus({
        controllerDeviceId,
        bridgeId,
        ownerInstance,
      });
      if (status === 'revoked') {
        await attempts.stopRevoked(scope, record, record.queueEntryId);
        options.wake(target);
        throw chatTurnLaunchRefused('pairing_revoked');
      }
      if (status === 'other_run' && !record.releasedHere) {
        options.holdRow?.(target, record.queueEntryId);
        throw mainClaimRefused('pairing_held');
      }
      if (status !== 'paired' && status !== 'other_run')
        throw mainClaimRefused('pairing_unknown');
    }
    if (unmarked) {
      const marked = await markForMain(repository, scope, record, order, () =>
        attempts.foregroundFree(key),
      );
      if (marked === 'row_gone') throw mainClaimRefused('row_gone');
      if (marked === 'not_first') throw waitsItsTurn();
      if (marked === 'foreground_held')
        throw mainClaimRefused('foreground_held');
      if (marked !== 'marked') return null;
    }
    const passesWork = held?.asyncQuestionId === undefined;
    const waited = await mainHosted.claims.wait(
      {
        attemptRef: record.attemptRef,
        launchRequestId: params.launchRequestId,
        peerSessionId: lease,
        ...(unmarked && { marked: true as const }),
        approvalMode: asked,
        ...(workflowStartsFresh && { workflowStartsFresh: true as const }),
        ...(params.opening && { opening: params.opening }),
        ...(offered && {
          recheck: async (): Promise<void> => {
            const now = await readChat().catch(unread);
            const chat = now.tabsFile.tabs.find(
              ({ id }) => id === record.chatId,
            );
            const current =
              chat && mainHostedRunOf(view, record, chat, stored.data);
            if (
              !current ||
              current.unfit ||
              asClaimed(current.intent) !== claimed
            )
              throw mainClaimRefused('choice_changed');
          },
        }),
        ...(options.approvalDefault && {
          approvalDefault: (): Promise<string | undefined> =>
            options.approvalDefault?.({
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId: record.chatId,
            }) ?? Promise.resolve(undefined),
        }),
      },
      () => {
        if (passesWork) options.releaseWorkHold?.(target, queueEntryId);
        options.wake(target);
      },
      options.claimWaitMs ?? CLAIM_WAIT_MS,
    );
    switch (waited.kind) {
      case 'launched':
        return waited.result;
      case 'failed':
        throw waited.error;
      case 'spent':
        throw chatTurnLaunchRefused('receipt_spent');
      case 'not_dispatched':
        throw chatTurnWaitsInQueue();
    }
  };
  const { launchWake } = attempts;
  const wakeWithDefault: DaemonChatTurnAttempts['launchWake'] =
    launchWake &&
    ((params, context) =>
      launchWake(params, context, {
        approvalDefault: () =>
          options.approvalDefault?.({
            workspaceId: params.scope.workspaceId,
            worktreeId: params.scope.worktreeId,
            chatId: params.chatId,
          }) ?? Promise.resolve(undefined),
      }));
  return {
    ...attempts,
    launchWake: wakeWithDefault,
    launch: async (params, context) => {
      try {
        if (params.files !== undefined && !params.host)
          throw chatTurnLaunchRefused('not_admitted');
        if (params.files !== undefined && params.opening?.stagedPrompt)
          throw chatTurnLaunchRefused('not_admitted');
        return (
          (await claimLaunch(params, context)) ??
          (await attempts.launch(params, context))
        );
      } catch (error) {
        const details =
          error instanceof CanopyOperationError
            ? (error.payload.details as { reason?: unknown } | undefined)
            : undefined;
        if (params.host)
          options.offers?.refused(
            params.receipt.attemptRef,
            typeof details?.reason === 'string' ? details.reason : undefined,
          );
        throw error;
      }
    },
  };
}

export function withParkedClaimsWaiting(
  attempts: DaemonChatTurnAttempts,
  offers: Pick<MainHostedOffers, 'refused'>,
): DaemonChatTurnAttempts {
  return {
    ...attempts,
    launch: async (params, context) => {
      const result = await attempts.launch(params, context);
      if (params.host && result.disposition === 'parked')
        offers.refused(params.receipt.attemptRef, 'parked');
      return result;
    },
  };
}

async function markForMain(
  repository: ChatStateV2Repository,
  scope: Scope,
  found: ChatTurnLaunchAttemptRecord,
  order: (
    state: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  ) => Promise<'row_gone' | 'not_first' | undefined>,
  foregroundFree: () => boolean,
): Promise<'marked' | 'moved' | 'row_gone' | 'not_first' | 'foreground_held'> {
  let outcome:
    | 'marked'
    | 'moved'
    | 'row_gone'
    | 'not_first'
    | 'foreground_held' = 'moved';
  await repository.transactWith(
    scope,
    async (current, _revision, transaction) => {
      const view = transaction.turnLaunchAttempts;
      const latest = view?.find(found.attemptRef);
      if (
        !view ||
        latest?.state !== 'admitted' ||
        latest.claim ||
        latest.queueEntryId !== found.queueEntryId ||
        view.forMessage(latest.chatId, latest.messageId)?.attemptRef !==
          latest.attemptRef
      )
        return [];
      const runtime = current.runtimeByChatId[found.chatId];
      const refused = await order(current);
      if (refused) {
        outcome = refused;
        return [];
      }
      if (
        (runtime && LIVE.has(runtime.status)) ||
        runtime?.turn?.current !== undefined ||
        !foregroundFree()
      ) {
        outcome = 'foreground_held';
        return [];
      }
      view.put({ ...latest, queuedBehindHost: 'electron_main' });
      outcome = 'marked';
      return [];
    },
    { source: 'renderer-command', chatIds: [found.chatId] },
  );
  return outcome;
}
