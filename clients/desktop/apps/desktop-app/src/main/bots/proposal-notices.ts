import { stringifyAgentWatcherPayload } from '@canopy/agent-actions';
import type {
  BotProposalNotice,
  BotProposalRecord,
  BotProposalRefusalReason,
  BotProposalStore,
} from './proposal-store';

/**
 * CAN-8133: tells the proposing chat how the person answered its Bot
 * proposal, once. Each notice is written with the answer it reports, then
 * delivered through the generated watcher message route under its own ID as
 * the chat message ID. That route answers `already_delivered` for an ID the
 * chat already holds, so a retry after a crash or a lost mark never posts
 * twice; the mark only stops further tries.
 */

/** The watcher title the chat shows above the message. */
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

export interface BotProposalNoticeDeliveryDependencies {
  store: BotProposalStore;
  deliver: (
    message: BotProposalNoticeMessage,
  ) => Promise<BotProposalNoticeDeliveryOutcome>;
  brand: { displayName: string; toolNamespace: string };
  log: (message: string, error: unknown) => void;
}

export interface BotProposalNoticeDelivery {
  /** Delivers every notice not yet delivered. Never throws. */
  flush(): Promise<void>;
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
};

function proposedName(record: BotProposalRecord): string | undefined {
  const change = record.change;
  return change.kind === 'create'
    ? change.draft.name
    : change.kind === 'update'
      ? change.patch.name
      : undefined;
}

function visibleText(
  record: BotProposalRecord,
  notice: BotProposalNotice,
): string {
  const name = proposedName(record);
  const suffix = name === undefined ? '' : `: ${name}`;
  if (notice.outcome === 'accepted')
    return record.change.kind === 'create'
      ? `Bot created${suffix}`
      : record.change.kind === 'instructions'
        ? 'Bot instructions changed'
        : record.change.kind === 'wake_check'
          ? 'Wake check applied'
          : `Bot changes applied${suffix}`;
  if (notice.outcome === 'declined') return `Bot proposal declined${suffix}`;
  return `Bot proposal not applied: ${
    notice.reason === null ? 'it was refused' : REFUSAL_TEXT[notice.reason]
  }`;
}

/**
 * CAN-8700: after an accepted create, the proposing chat offers one tailored
 * first job and asks before handing it over. Only guidance: the chat starts
 * nothing until the person answers, and the hand-off reuses
 * bots.send_message, whose send re-checks the target Bot at that moment.
 */
const FIRST_JOB_GUIDANCE = [
  'accepted create: the new Bot exists now (botId in the payload). Reply in at most three short lines: (1) name the Bot and what it is set up for; (2) suggest one concrete first job tailored to it, after reading the other Bots with bots.list; if this conversation created other Bots just before this one, suggest one job that uses them together instead of one each; (3) ask whether to hand that brief to the new Bot or Bots from here and report back.',
  'This is a question only: do not send, start or create anything until the person says yes. Do not list capabilities.',
  "If the person says yes: read each target Bot again with bots.get first; if one was renamed, archived or deleted, say so and do not send to it. Otherwise send the brief with bots.send_message to its Primary chat (taskId 'home', chatId 'primary') with a completion watcher, and report back what it found.",
] as const;

/** The message one notice delivers; pure, for its golden. */
export function botProposalNoticeMessage(
  record: BotProposalRecord,
  notice: BotProposalNotice,
  brand: { displayName: string; toolNamespace: string },
): BotProposalNoticeMessage {
  const payload = {
    kind: 'bot_proposal_answered',
    proposalId: record.proposalId,
    change: record.change.kind,
    outcome: notice.outcome,
    ...(notice.reason !== null ? { reason: notice.reason } : {}),
    ...(notice.outcome === 'accepted' && record.result !== null
      ? { botId: record.result.botId, revision: record.result.revision }
      : {}),
  };
  const appName = brand.displayName;
  const tag = `${brand.toolNamespace}_watcher_event`;
  const hiddenContextText = [
    '<system_instruction>',
    `${appName} Bot proposal notice. This message was generated by ${appName} when the person answered a Bot proposal this chat made with bots.propose, not typed by the user.`,
    'accepted: the change is done; do not propose it again. declined: the person chose Not now; do not propose it again unless asked. refused: nothing changed; say why in one sentence and offer a corrected proposal only if the person wants one.',
    ...(notice.outcome === 'accepted' && record.change.kind === 'create'
      ? FIRST_JOB_GUIDANCE
      : []),
    'Do not show the raw payload or internal ids unless the user explicitly asks for debugging details.',
    '',
    `<${tag}>`,
    stringifyAgentWatcherPayload(payload),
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

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging must not change delivery.
    }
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

  async function flushOnce(): Promise<void> {
    let owed: { record: BotProposalRecord; notice: BotProposalNotice }[];
    try {
      owed = await dependencies.store.run((tx) =>
        Promise.resolve(
          tx.records.flatMap((record) =>
            (record.notices ?? [])
              .filter((notice) => notice.deliveredAt === null)
              .map((notice) => ({ record, notice })),
          ),
        ),
      );
    } catch {
      // Bots off or the file unreadable: the notices wait for the next try.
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
        // The chat holds it; the next try finds it there and marks it.
        log('Could not record a delivered Bot proposal notice', error);
      }
    }
  }

  return {
    flush(): Promise<void> {
      // One flush at a time, so two never deliver the same notice together.
      const next = tail.then(flushOnce, flushOnce);
      tail = next.catch(() => undefined);
      return tail;
    },
  };
}
