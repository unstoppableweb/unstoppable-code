import { createHash } from 'node:crypto';
import {
  botProposalSavedPart,
  botProposalSavedSentence,
  type BotProposalBriefState,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type {
  BotProposalNotice,
  BotProposalRecord,
  BotProposalRefusalReason,
  BotProposalStore,
  BotProposer,
} from './proposal-store';
import { stringifyBotWatcherPayload } from './monitors';

export const BOT_PROPOSAL_NOTICE_KIND = 'Bot proposal';

export type BotProposalNoticeDeliveryOutcome =
  | 'submitted'
  | 'already_delivered'
  | 'terminal_presenter'
  | 'parent_gone';

export interface BotProposalNoticeMessage {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  text: string;
  hiddenContextText: string;
  watcherFired: { kind: string };
}

export interface BotProposalBrief {
  proposalId: string;
  proposer: BotProposer;
  botId: BotId;
  text: string;
  ids: { commandId: string; userMessageId: string };
}

export interface BotProposalBriefPort {
  send(brief: BotProposalBrief): Promise<'sent' | 'refused'>;
  held(brief: BotProposalBrief): Promise<boolean>;
}

export interface BotProposalNoticeDeliveryDependencies {
  store: BotProposalStore;
  deliver: (
    message: BotProposalNoticeMessage,
  ) => Promise<BotProposalNoticeDeliveryOutcome>;
  briefs: BotProposalBriefPort;
  brand: { displayName: string; toolNamespace: string };
  log: (message: string, error: unknown) => void;
  briefAttemptMs?: number;
  briefRetryMs?: number;
}

const BRIEF_ATTEMPTS_PER_FLUSH = 3;
const BRIEF_ATTEMPT_MS = 60_000;
const BRIEF_RETRY_MS = 60_000;
export const BOT_PROPOSAL_BRIEF_DEADLINE_MS = 24 * 60 * 60 * 1000;

const BRIEF_ID_NAMESPACE = 'canopy-bot-proposal-brief-v1';

function fixedUuid(name: string): string {
  const bytes = createHash('sha256')
    .update(BRIEF_ID_NAMESPACE)
    .update('\0')
    .update(name, 'utf8')
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function botProposalBriefIds(proposalId: string): {
  commandId: string;
  userMessageId: string;
} {
  return {
    commandId: fixedUuid(`${proposalId}\ncommand`),
    userMessageId: fixedUuid(`${proposalId}\nmessage`),
  };
}

function owedBrief(record: BotProposalRecord): BotProposalBrief | null {
  if (
    record.state !== 'accepted' ||
    record.brief?.state !== 'pending' ||
    record.change.kind !== 'create' ||
    record.change.draft.brief === undefined ||
    record.result === null
  )
    return null;
  return {
    proposalId: record.proposalId,
    proposer: record.proposer,
    botId: record.result.botId,
    text: record.change.draft.brief,
    ids: botProposalBriefIds(record.proposalId),
  };
}

export interface BotProposalNoticeDelivery {
  flush(): Promise<void>;
  dispose(): void;
}

const REFUSAL_TEXT: Record<BotProposalRefusalReason, string> = {
  name_conflict: 'a Bot with that name already exists',
  revision_conflict: 'the Bot changed after the proposal was made',
  unknown_bot: 'the Bot no longer exists',
  unknown_project: 'a pinned project is no longer available',
  default_bot_protected: "this change isn't available for the default Bot",
  invalid_input: "the proposal couldn't be applied",
  chat_archived: 'the chat is archived',
  instructions_changed: "the Bot's instructions changed since it was proposed",
  instructions_too_long: 'the instructions would be too long',
  unknown_routine: 'the routine was deleted or no longer runs here',
  not_own_routine: 'the routine no longer belongs to this Bot',
  routine_changed:
    'the routine or its wake check changed since it was proposed',
  wake_check_secret: 'the wake check may hold a secret',
  wake_check_invisible: 'the wake check holds hidden characters',
  wake_check_blank: 'the wake check is empty',
  wake_check_too_long: 'the wake check is too long',
  unknown_browser_profile: 'the shared browser profile was deleted',
  browser_profile_agent_access_off:
    "agents can't use the shared browser profile",
  browser_profile_not_created: "the new browser profile couldn't be made",
};

const BROWSER_PROFILE_KEPT =
  ' The new browser profile was made and kept; the person can delete it in Settings.';

function proposedName(record: BotProposalRecord): string | undefined {
  const change = record.change;
  return change.kind === 'create'
    ? change.draft.name
    : change.kind === 'update'
      ? change.patch.name
      : undefined;
}

function savedSentence(record: BotProposalRecord): string | null {
  const part = botProposalSavedPart(record);
  return part === null ? null : botProposalSavedSentence(part);
}

function visibleText(
  record: BotProposalRecord,
  notice: BotProposalNotice,
): string {
  const saved = savedSentence(record);
  if (saved !== null && notice.outcome === 'declined')
    return `Bot proposal declined. ${saved}`;
  if (saved !== null && notice.outcome === 'refused')
    return `Bot proposal not finished. ${saved}`;
  const name = proposedName(record);
  const suffix = name === undefined ? '' : `: ${name}`;
  if (notice.outcome === 'accepted')
    return record.change.kind === 'create'
      ? `Bot created${suffix}`
      : record.change.kind === 'instructions'
        ? 'Bot instructions changed'
        : record.change.kind === 'wake_check'
          ? 'Wake check applied'
          : record.change.kind === 'browser_profile'
            ? 'Bot browser profile changed'
            : `Bot changes applied${suffix}`;
  const kept = record.browserProfileMade === true ? BROWSER_PROFILE_KEPT : '';
  if (notice.outcome === 'declined')
    return `Bot proposal declined${suffix}${kept === '' ? '' : `.${kept}`}`;
  return `Bot proposal not applied: ${
    notice.reason === null ? 'it was refused' : REFUSAL_TEXT[notice.reason]
  }${kept === '' ? '' : `.${kept}`}`;
}

const CREATED_GUIDANCE: Record<BotProposalBriefState | 'none', string> = {
  sent: 'accepted create: the new Bot exists now (botId in the payload), and your brief was sent from this chat as the first message in its Primary chat, where it is working on it now. Do not send the brief again. Reply in one short line: name the Bot and say it started on the brief. Do not list capabilities and do not ask anything.',
  not_delivered:
    "accepted create: the new Bot exists now (botId in the payload), but your brief was not delivered to it. Say so in one short sentence and offer to send it. Only if the person says yes: read the Bot again with bots.get, and send the brief with bots.send_message to its Primary chat (taskId 'home', chatId 'primary').",
  unknown:
    "accepted create: the new Bot exists now (botId in the payload), but it isn't known whether your brief reached it. Say so in one short sentence and ask the person to check the Bot's chat before anything is sent again. Do not send the brief again on your own.",
  pending:
    'accepted create: the new Bot exists now (botId in the payload), and your brief is still being sent to its Primary chat. Do not send it again. Reply in one short line naming the Bot.',
  none: 'accepted create: the new Bot exists now (botId in the payload). Reply in one short line: name the Bot and say the person can give it a first job in its chat. Do not ask anything. Next time, include a brief in the proposal.',
};

export function botProposalNoticeMessage(
  record: BotProposalRecord,
  notice: BotProposalNotice,
  brand: { displayName: string; toolNamespace: string },
): BotProposalNoticeMessage {
  const saved = savedSentence(record);
  const payload = {
    kind: 'bot_proposal_answered',
    proposalId: record.proposalId,
    change: record.change.kind,
    outcome: notice.outcome,
    ...(notice.reason !== null ? { reason: notice.reason } : {}),
    ...(notice.outcome === 'accepted' && record.result !== null
      ? { botId: record.result.botId, revision: record.result.revision }
      : {}),
    ...(notice.outcome === 'accepted' &&
    record.brief !== undefined &&
    record.brief !== null
      ? { brief: record.brief.state }
      : {}),
    ...(saved !== null ? { savedPart: saved } : {}),
  };
  const appName = brand.displayName;
  const tag = `${brand.toolNamespace}_watcher_event`;
  const hiddenContextText = [
    '<system_instruction>',
    `${appName} Bot proposal notice. This message was generated by ${appName} when the person answered a Bot proposal this chat made with bots.propose, not typed by the user.`,
    'accepted: the change is done; do not propose it again. declined: the person chose Not now; do not propose it again unless asked. refused: the change was not applied; say why in one sentence and offer a corrected proposal only if the person wants one.',
    ...(saved !== null
      ? [
          'savedPart says what was saved before this answer. Say that instead of saying it was not applied, and do not propose a saved part again.',
        ]
      : []),
    ...(notice.outcome === 'accepted' && record.change.kind === 'create'
      ? [CREATED_GUIDANCE[record.brief?.state ?? 'none']]
      : []),
    'Do not show the raw payload or internal ids unless the user explicitly asks for debugging details.',
    '',
    `<${tag}>`,
    stringifyBotWatcherPayload(payload),
    `</${tag}>`,
    '</system_instruction>',
  ].join('\n');
  return {
    projectId: record.proposer.projectId,
    worktreeId: record.proposer.worktreeId,
    chatId: record.proposer.chatId,
    userMessageId: notice.noticeId,
    text: visibleText(record, notice),
    hiddenContextText,
    watcherFired: { kind: BOT_PROPOSAL_NOTICE_KIND },
  };
}

export function createBotProposalNoticeDelivery(
  dependencies: BotProposalNoticeDeliveryDependencies,
): BotProposalNoticeDelivery {
  let tail: Promise<void> = Promise.resolve();
  const briefsInFlight = new Map<string, Promise<unknown>>();
  const attemptMs = dependencies.briefAttemptMs ?? BRIEF_ATTEMPT_MS;
  const briefsWaiting = new Set<string>();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function retryWaitingBriefs(): void {
    clearTimeout(retryTimer);
    if (disposed || briefsWaiting.size === 0) return;
    retryTimer = setTimeout(
      () => void delivery.flush(),
      dependencies.briefRetryMs ?? BRIEF_RETRY_MS,
    );
    retryTimer.unref?.();
  }

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {}
  }

  async function mark(
    proposalId: string,
    noticeId: string,
    skipped: boolean,
  ): Promise<void> {
    await dependencies.store.run(async (tx) => {
      const at = tx.now.toISOString();
      await tx.write(
        tx.records.map((record) =>
          record.proposalId !== proposalId
            ? record
            : {
                ...record,
                notices: (record.notices ?? []).map((entry) =>
                  entry.noticeId === noticeId
                    ? {
                        ...entry,
                        deliveredAt: at,
                        ...(skipped ? { skipped: true } : {}),
                      }
                    : entry,
                ),
              },
        ),
      );
    });
  }

  async function briefHeld(brief: BotProposalBrief): Promise<boolean | null> {
    try {
      return await dependencies.briefs.held(brief);
    } catch (error) {
      log("Could not read whether a new Bot's brief arrived", error);
      return null;
    }
  }

  async function pastDeadline(deadline: number): Promise<boolean | null> {
    try {
      return await dependencies.store.run((tx) =>
        Promise.resolve(tx.now.getTime() >= deadline),
      );
    } catch {
      return null;
    }
  }

  async function deliverBrief(
    brief: BotProposalBrief,
    deadline: number,
  ): Promise<BotProposalBriefState> {
    if (
      briefsInFlight.has(brief.proposalId) &&
      (await pastDeadline(deadline)) !== true
    )
      return 'pending';
    for (let attempt = 0; attempt < BRIEF_ATTEMPTS_PER_FLUSH; attempt += 1) {
      const before = await briefHeld(brief);
      if (before === true) return 'sent';
      const expired = await pastDeadline(deadline);
      if (expired === true) return 'unknown';
      if (expired === null) return 'pending';
      if (before === null) continue;
      const sending = dependencies.briefs.send(brief);
      const settled = sending.then(
        (): void => undefined,
        (): void => undefined,
      );
      briefsInFlight.set(brief.proposalId, settled);
      void settled.then((): void => {
        if (briefsInFlight.get(brief.proposalId) === settled)
          briefsInFlight.delete(brief.proposalId);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'timed_out'>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), attemptMs);
      });
      let outcome: 'sent' | 'refused' | 'timed_out' | 'unknown';
      try {
        outcome = await Promise.race([sending, timedOut]);
      } catch (error) {
        if (!briefsWaiting.has(brief.proposalId))
          log("A new Bot's brief may not have arrived", error);
        outcome = 'unknown';
      } finally {
        clearTimeout(timer);
      }
      if (outcome === 'timed_out') {
        void settled.then(() => delivery.flush());
        return 'pending';
      }
      if (outcome === 'sent') return 'sent';
      const after = await briefHeld(brief);
      if (after === true) return 'sent';
      if (after !== false) continue;
      if (outcome === 'refused') return 'not_delivered';
      briefsWaiting.add(brief.proposalId);
    }
    return 'pending';
  }

  async function settleBrief(
    proposalId: string,
    state: BotProposalBriefState,
  ): Promise<void> {
    await dependencies.store.run(async (tx) => {
      const at = tx.now.toISOString();
      await tx.write(
        tx.records.map((record) =>
          record.proposalId === proposalId && record.brief?.state === 'pending'
            ? { ...record, brief: { state, settledAt: at } }
            : record,
        ),
      );
    });
  }

  async function flushBriefs(): Promise<void> {
    let owed: { brief: BotProposalBrief; deadline: number }[];
    try {
      owed = await dependencies.store.run((tx) =>
        Promise.resolve(
          tx.records.flatMap((record) => {
            const brief = owedBrief(record);
            if (brief === null) return [];
            const acceptedAt = Date.parse(record.closedAt ?? '');
            return [
              {
                brief,
                deadline: Number.isFinite(acceptedAt)
                  ? acceptedAt + BOT_PROPOSAL_BRIEF_DEADLINE_MS
                  : Infinity,
              },
            ];
          }),
        ),
      );
    } catch {
      return;
    }
    for (const { brief, deadline } of owed) {
      const state = await deliverBrief(brief, deadline);
      if (state === 'pending') continue;
      briefsWaiting.delete(brief.proposalId);
      try {
        await settleBrief(brief.proposalId, state);
      } catch (error) {
        log("Could not record where a new Bot's brief is", error);
      }
    }
  }

  async function flushOnce(): Promise<void> {
    await flushBriefs();
    retryWaitingBriefs();
    let owed: { record: BotProposalRecord; notice: BotProposalNotice }[];
    try {
      owed = await dependencies.store.run((tx) =>
        Promise.resolve(
          tx.records.flatMap((record) =>
            (record.notices ?? [])
              .filter(
                (notice) =>
                  notice.deliveredAt === null &&
                  !(
                    notice.outcome === 'accepted' &&
                    record.brief?.state === 'pending'
                  ),
              )
              .map((notice) => ({ record, notice })),
          ),
        ),
      );
    } catch {
      return;
    }
    for (const { record, notice } of owed) {
      let outcome: BotProposalNoticeDeliveryOutcome;
      try {
        outcome = await dependencies.deliver(
          botProposalNoticeMessage(record, notice, dependencies.brand),
        );
      } catch (error) {
        log('Could not tell a chat how its Bot proposal was answered', error);
        continue;
      }
      try {
        await mark(
          record.proposalId,
          notice.noticeId,
          outcome === 'parent_gone' || outcome === 'terminal_presenter',
        );
      } catch (error) {
        log('Could not record a delivered Bot proposal notice', error);
      }
    }
  }

  const delivery: BotProposalNoticeDelivery = {
    flush(): Promise<void> {
      const next = tail.then(flushOnce, flushOnce);
      tail = next.catch(() => undefined);
      return tail;
    },
    dispose(): void {
      disposed = true;
      clearTimeout(retryTimer);
    },
  };
  return delivery;
}
