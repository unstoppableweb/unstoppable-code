import type {
  BotAvatarGenerateRequest,
  BotAvatarGenerateResponse,
} from '@canopy/protocol/bot-avatar-generation';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { BotTriggersGetResult } from '@canopy/protocol/canopy-core';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type {
  BotActiveHours,
  BotCheckInsSetting,
  BotSuggestionsPerDay,
} from '@canopy/protocol/canopy-core';
import type { GmailTriggerStatusReply } from '@canopy/protocol/bots/gmail-trigger-status';
import type {
  BotJobSuggestionRequest,
  BotJobSuggestionResponse,
} from '@canopy/protocol/bots/job-suggestion';
import type {
  BotTemplateProvenance,
  BotTemplateRef,
} from '@canopy/protocol/bots/bot-templates';
import type {
  BotTriggerChange,
  BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import type {
  BotProposalSavedPart,
  BotRecord,
} from '@canopy/protocol/canopy-core/core';
import type { ChatTabPluginSelections, PersistedChatTab } from '../types';
import type { BotShareApi } from './bot-share';
import type { BotDecisionOverrideResult } from './bot-decisions';

/**
 * The Bot proposal card's window route (CAN-8133). An agent proposes a Bot
 * change with bots.propose; this window reads the proposal and sends the
 * person's answer. Nothing here is reachable from an agent, Remote Control,
 * the web or the CLI.
 */

/**
 * Definite refusals of an accept the person can act on. Anything else
 * (storage, unreadable chat state, Bots off) is not about the proposal.
 */
export const BOT_PROPOSAL_REFUSAL_REASONS = [
  'name_conflict',
  'revision_conflict',
  'unknown_bot',
  'unknown_project',
  'default_bot_protected',
  'invalid_input',
  'chat_archived',
  'instructions_changed',
  'instructions_too_long',
  // CAN-9816: a wake check's routine was deleted, is no longer the Bot's,
  // or changed (its definition or its wake check) since the proposal.
  'unknown_routine',
  'not_own_routine',
  'routine_changed',
  // Rule R: the command fails the screen at Apply (a record saved before
  // the screen tightened, or edited on disk).
  'wake_check_secret',
  'wake_check_invisible',
  // Rule V′ and the If Command limit, decided by the same write rule.
  'wake_check_blank',
  'wake_check_too_long',
] as const;
export type BotProposalRefusalReason =
  (typeof BOT_PROPOSAL_REFUSAL_REASONS)[number];

/**
 * CAN-9952: where a new Bot's brief is. `pending` until its Primary chat
 * holds it (`sent`), refused it (`not_delivered`), or it can't be known
 * whether it arrived (`unknown`).
 */
export const BOT_PROPOSAL_BRIEF_STATES = [
  'pending',
  'sent',
  'not_delivered',
  'unknown',
] as const;
export type BotProposalBriefState = (typeof BOT_PROPOSAL_BRIEF_STATES)[number];

/** An instructions change as its card shows it (CAN-8696). */
export type BotProposalInstructionsEdit =
  | { op: 'append'; text: string }
  | { op: 'replace'; find: string; replaceWith: string }
  | { op: 'remove'; find: string };

/**
 * Why a card doesn't show the check a wake check replaces (CAN-9816):
 * `secret` it may hold one; `changed` the routine's check is no longer the
 * one the proposal read (or the routine can't be read).
 */
export type BotProposalWakeCheckHidden = 'secret' | 'changed';

/**
 * A wake check proposal as its card shows it (CAN-9816). `command` is the
 * proposed check verbatim (null removes the check). `replacesCheck`: the
 * routine had a check when the proposal read it. `previousCommand` is that
 * check, only while the proposal is open, the check passes the secret screen
 * and is still the one the proposal read; otherwise null, with
 * `previousCommandHidden` saying why. Both null: the routine had no check,
 * the proposal is closed, or its change already landed (rule V: a change
 * the person applied is their own, so its card never says it changed).
 */
export interface BotProposalWakeCheckView {
  /** The routine's name now; null when it can't be read. */
  routineName: string | null;
  command: string | null;
  replacesCheck: boolean;
  previousCommand: string | null;
  previousCommandHidden: BotProposalWakeCheckHidden | null;
}

/** A proposal as its card shows it; built by main from the record. */
export interface BotProposalView {
  proposalId: string;
  kind: 'create' | 'update' | 'instructions' | 'wake_check';
  state: 'open' | 'accepted' | 'declined' | 'expired';
  /** The changed Bot's current name; null for a create or a deleted Bot. */
  botName: string | null;
  /** Fields the proposal sets; an update lists only what it changes. */
  name?: string;
  description?: string | null;
  glyph?: BotGlyph;
  /** Display names of the projects pinned and unpinned. */
  pinsAdded: string[];
  /** CAN-10626: a create's project ids, which the New Bot setup prefills. */
  pinIds?: string[];
  pinsRemoved: string[];
  showInSidebar?: boolean;
  pinnedToTop?: boolean;
  /** A create's starting instructions (CAN-8696). */
  instructions?: string;
  /** CAN-9952: a create's brief, the first message the new Bot gets. */
  brief?: string;
  /** CAN-9952: where the brief is, once the create was accepted. */
  briefState?: BotProposalBriefState;
  /** An instructions change: what it adds, replaces or removes (CAN-8696). */
  instructionsEdit?: BotProposalInstructionsEdit;
  /** A wake check change (CAN-9816). */
  wakeCheck?: BotProposalWakeCheckView;
  expiresAt: string;
  /** An accept started and its outcome is not known; Try again finishes it. */
  acceptInterrupted: boolean;
  /** Why the last accept was refused, while it still applies. */
  refusal: BotProposalRefusalReason | null;
  /**
   * Applied at once because the person's Always allow covers it (CAN-9953).
   */
  appliedWithoutAsking?: boolean;
  /**
   * CAN-9953: whether that change, or the saved part of one that closed
   * (CAN-9969), can be undone here, or was. Absent when it can't be: it is
   * over a day old, or what it replaced wasn't kept.
   */
  undo?: 'available' | 'undone';
  /** CAN-9953: main offers Always allow on this open card. */
  offersAlwaysAllow?: boolean;
  /**
   * The Bot an accepted create made, while it exists: without a card
   * (CAN-9953), on Apply, or in the New Bot setup (CAN-10626).
   */
  createdBotId?: string;
  /** CAN-9969: what a change that was only partly applied did. */
  savedPart?: BotProposalSavedPart;
}

/** Reads one proposal for the card in the chat that made it. */
export interface BotProposalGetRequest {
  chatId: string;
  proposalId: string;
}

/**
 * The person's answer from the card in the chat that made it.
 * `alwaysAllow` (CAN-9953): the card's Always allow, only where main offers
 * it; it also turns on Settings' Always allow Bot changes.
 */
export type BotProposalAnswerRequest =
  | {
      chatId: string;
      proposalId: string;
      answer: 'accept';
      alwaysAllow?: boolean;
    }
  | { chatId: string; proposalId: string; answer: 'decline' }
  /**
   * CAN-10626: the New Bot setup made this proposal's Bot; core links the one
   * saved under the proposal's create key.
   */
  | { chatId: string; proposalId: string; answer: 'set_up' }
  /** CAN-9953: only on a change, or a saved part, the view offers it for. */
  | { chatId: string; proposalId: string; answer: 'undo' };

/**
 * `view` is the proposal after the answer (null when it is gone or Bots are
 * off). `error` is a failure that is not about the proposal: `try_again`
 * nothing changed; `outcome_unknown` the Bot may have been written and Try
 * again finishes it; `unavailable` the proposal can't be answered here.
 * `undo_changed` and `undo_gone` (CAN-9953): the change was edited since, or
 * can no longer be undone; nothing was written.
 */
export interface BotProposalAnswerResponse {
  view: BotProposalView | null;
  error:
    | 'try_again'
    | 'outcome_unknown'
    | 'unavailable'
    | 'undo_changed'
    | 'undo_gone'
    | null;
}

/** What a Bot's routine change set, for its line in the chat. */
export type RoutineChangedField =
  | 'name'
  | 'schedule'
  | 'prompt'
  | 'settings'
  | 'enabled';

/**
 * CAN-9953: on the result of an `automation.create`, `update` or `disable`
 * that Always allow applied without a card. `undoId` only names what can be
 * taken back; no agent action accepts it.
 */
export interface RoutineChangeApplied {
  undoId: string;
  change: 'create' | 'update' | 'pause';
  changed: RoutineChangedField[];
}

export interface BotRoutineUndoRequest {
  chatId: string;
  undoId: string;
}

/**
 * Whether that change can be taken back here: `open` a paused routine the
 * person turns on in its own settings, null nothing kept (over a day old).
 * `error` is why the person's click wrote nothing; `try_again` may have.
 */
export interface BotRoutineUndoView {
  state: 'available' | 'open' | 'undone' | null;
  error: 'try_again' | 'unavailable' | 'undo_changed' | 'undo_gone' | null;
}

export interface BotProposalsApi {
  get(request: BotProposalGetRequest): Promise<BotProposalView | null>;
  answer(request: BotProposalAnswerRequest): Promise<BotProposalAnswerResponse>;
  /** CAN-9953: the same two routes, for a Bot's routine change. */
  readRoutineUndo(request: BotRoutineUndoRequest): Promise<BotRoutineUndoView>;
  undoRoutineChange(
    request: BotRoutineUndoRequest,
  ): Promise<BotRoutineUndoView>;
  /** CAN-10156: Override on a Bot's Decided row. */
  overrideDecision(request: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    toolUseId: string;
  }): Promise<BotDecisionOverrideResult>;
}

export interface BotsEventsApi {
  /**
   * Called after main commits a Bot registry change while Bots is on, from
   * any writer (the proposal card, an agent action, Primary provisioning).
   * Carries nothing: listeners re-read `core.bots.list`. Returns an
   * unsubscribe function.
   */
  onChanged(listener: () => void): () => void;
}

/**
 * The person's New Bot dialog (CAN-7405, BOTS-26). `instructions` is sent
 * only when the person changed the prefilled template.
 */
export interface BotCreateRequest {
  idempotencyKey: string;
  name: string;
  description: string | null;
  glyph?: BotGlyph;
  pins: string[];
  instructions?: string;
}

/**
 * New Bot's own request (CAN-10491): `template` names the built-in template
 * the Bot starts from. Main checks it against the closed list and records it
 * once; the window sends only its id and version.
 */
export interface NewBotCreateRequest extends BotCreateRequest {
  template?: BotTemplateRef;
}

/** Why main refused or could not finish a New Bot create. */
export type BotCreateFailureReason =
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'experiment_off'
  | 'storage_failed'
  /** The outcome is unknown: replay the same request (same key). */
  | 'offline';

export type BotCreateResponse =
  | {
      ok: true;
      bot: BotRecord;
      /** False when the Bot exists but the edited instructions weren't saved. */
      instructionsSaved: boolean;
      /**
       * CAN-10491: only when the request named a template. False when the
       * Bot exists but doesn't record that template yet; replaying the same
       * request records it once.
       */
      templateSetupSaved?: boolean;
    }
  | { ok: false; reason: BotCreateFailureReason };

/**
 * Moves a legacy Orchestrator task into a new Bot (CAN-9530): creates the
 * Bot, makes sure its Primary exists, then archives the task. Nothing is
 * sent: `done` names the Primary chat, where the dialog leaves the handoff as
 * a draft (CAN-9556). Each call names what the caller saw (Rule M): `start`
 * asserts main holds no journal for the task and carries the fields;
 * `resume` names the journal by its key. Main refuses a mismatch with no
 * effect (`journal_exists`, `journal_changed`). Main keeps the journal after
 * `done` until `delivered` names its Bot, sent once the Bot renderer's inbox
 * holds the handoff (Rule A).
 */
export type LegacyTaskMigrationRequest =
  | {
      taskId: string;
      mode: 'start';
      handoffText: string;
      bot: Omit<BotCreateRequest, 'idempotencyKey'>;
    }
  | { taskId: string; mode: 'resume'; key: string }
  | { taskId: string; mode: 'delivered'; botId: BotRecord['botId'] };

/** The step a migration reached; `accept` admits the archive. */
export type LegacyTaskMigrationStepName =
  | 'admission'
  | 'create'
  | 'primary'
  | 'accept'
  | 'archive';

export type LegacyTaskMigrationResponse =
  /**
   * `chatId` is the Bot's Primary chat, for the handoff draft. `handoffText`
   * is the journal's summary (Rule B): draft exactly this text.
   */
  | {
      status: 'done';
      botId: BotRecord['botId'];
      chatId: string;
      handoffText: string;
    }
  /** Main no longer holds the journal: the handoff needs nothing more. */
  | { status: 'delivered' }
  /**
   * At `admission`, `experiment_off` (Bots are off), `invalid_request` (the
   * request cannot be journaled), `journal_exists` or `journal_changed`
   * (Rule M). Other steps name the service's refusal as is: at `accept`, for
   * example, `task_not_listed`, `bot_inactive`, `source_removed` or an
   * admission refusal such as `task_busy`; at `archive`, `archive_failed`.
   */
  | { status: 'failed'; step: LegacyTaskMigrationStepName; reason: string }
  /** The outcome is unknown: call again with the same `taskId`. */
  | { status: 'pending'; step: LegacyTaskMigrationStepName };

/**
 * When a chat with history was last used, from what every listed chat
 * carries: a task's list loads messages for its active chat only, and every
 * other chat comes with its transcript descriptor and no messages. Null for
 * a chat without history.
 *
 * With a descriptor, this never touches `messages`: main's stored-tabs read
 * gives an unloaded chat a `messages` getter that throws. Only a chat
 * without a descriptor reads `messages`.
 */
function lastUsedAt(tab: PersistedChatTab): number | null {
  const transcript = tab.transcript;
  const count =
    transcript === undefined
      ? tab.messages.length
      : (transcript.messageCount ?? transcript.committedMessageCount);
  if (count === 0) return null;
  const at =
    transcript === undefined
      ? tab.messages.reduce(
          (newest, message) => Math.max(newest, message.timestamp),
          Number.NEGATIVE_INFINITY,
        )
      : (transcript.lastMessageAt ?? Number.NEGATIVE_INFINITY);
  if (at !== Number.NEGATIVE_INFINITY) return at;
  // A chat stored before its descriptor kept times: when it was made.
  const created = Date.parse(tab.createdAt);
  return Number.isNaN(created) ? Number.NEGATIVE_INFINITY : created;
}

/** The chat with history a person last used in a legacy task (CAN-9530). */
export function latestTaskChatId(
  tabs: readonly PersistedChatTab[],
): string | null {
  let latest: { readonly id: string; readonly at: number } | null = null;
  for (const tab of tabs) {
    if (tab.kind === 'file') continue;
    const at = lastUsedAt(tab);
    if (at === null) continue;
    if (latest === null || at > latest.at) latest = { id: tab.id, at };
  }
  return latest?.id ?? null;
}

/**
 * A task's migration journal as main reads it, without effects (CAN-9556):
 * none, unreadable (the next call refuses it), or the journal's key, the
 * request main resumes with and, once created, its Bot (Rule 2). A `resume`
 * call names that key.
 */
export type LegacyTaskMigrationState =
  | { state: 'none' }
  | { state: 'unreadable' }
  | {
      state: 'journal';
      key: string;
      handoffText: string;
      bot: Omit<BotCreateRequest, 'idempotencyKey'>;
      /** Rule 2: the Bot this task migrates into, once created. */
      botId?: BotRecord['botId'];
    };

/**
 * A task main holds a readable migration journal for, and the name of the
 * Bot it migrates into (CAN-9556 Rule P): a window lists these so a
 * migration stays resumable after its task row is gone.
 */
export interface LegacyTaskMigrationListing {
  readonly taskId: string;
  /** The name the migration asked for; a window shows the Bot's current one once it exists. */
  readonly botName: string;
  /** The Bot core made for it, once the journal records one (Rule N). */
  readonly botId?: string;
}

/**
 * The person's Bot settings Save for a custom Bot (CAN-7405, BOTS-26): only
 * the identity fields and pins that changed, at the revision the dialog
 * shows. Never the default Bot, whose name is fixed (D3).
 */
export interface BotEditRequest {
  botId: string;
  expectedRevision: number;
  idempotencyKey: string;
  name?: string;
  description?: string | null;
  glyph?: BotGlyph;
  pins?: string[];
  /** CAN-10684: move the Bot here; sent alone. */
  ownerScope?:
    | { kind: 'personal' }
    | { kind: 'organization'; organizationId: string };
}

export type BotEditFailureReason =
  | 'unknown_bot'
  | 'revision_conflict'
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'default_bot_protected'
  | 'experiment_off'
  | 'storage_failed'
  /** The outcome is unknown: the dialog re-reads the Bot before a retry. */
  | 'offline';

export type BotEditResponse =
  | { ok: true; bot: BotRecord }
  | { ok: false; reason: BotEditFailureReason };

/** The person's Delete in Bot settings; never the default Bot. */
export interface BotDeleteRequest {
  botId: string;
}

export type BotDeleteFailureReason =
  | 'unknown_bot'
  | 'revision_conflict'
  | 'default_bot_protected'
  /** Some activity could not be stopped; the Bot is not deleted. */
  | 'archive_incomplete'
  /** BOTS-27: the Bot has a running chat; nothing was changed. */
  | 'turns_running'
  /** BOTS-27: the Bot is archived, but some Tasks are not archived yet. */
  | 'tasks_incomplete'
  /** CAN-9594: its share couldn't be stopped; the Bot is not deleted. */
  | 'sharing_not_stopped'
  /**
   * CAN-9594: its share couldn't be read or confirmed gone, or another
   * account made it. Nothing changed; the person may forget it and delete.
   */
  | 'share_unconfirmed'
  | 'archive_in_progress'
  | 'experiment_off'
  | 'storage_failed'
  | 'offline';

export type BotDeleteResponse =
  | { ok: true; bot: BotRecord }
  | {
      ok: false;
      reason: BotDeleteFailureReason;
      /**
       * The host's own sentence for an incomplete archive, a running chat,
       * Tasks not yet archived or a share it couldn't stop.
       */
      message: string | null;
    };

/** A custom Bot's settings beside its home (BOTS-03), as Bot settings shows them. */
export interface BotSettingsView {
  instructions: { content: string; revision: string };
  archiveRetentionDays: number | null;
  autoArchiveDays: number | null;
  pluginSelections: ChatTabPluginSelections;
  /** CAN-10100: how many tasks the Bot runs at once, 1-3. */
  workAtOnce: 1 | 2 | 3;
  /** CAN-10151: the Bot's own mode, or `null` to use the default. */
  botMode: BotMode | null;
  /** CAN-10161: when the one-time Autopilot card first showed, or `null`. */
  botModeIntroSeenAt: string | null;
  /** CAN-10174: whether the Bot continues on its own after a usage limit. */
  resumeAfterUsageLimits: boolean;
  /** CAN-10216: what starts the Bot from Linear, GitHub or a webhook. */
  triggers: BotTriggerSettings;
  /** CAN-10495: whether the Bot answers Telegram messages that name it. */
  answersTelegram: boolean;
  /**
   * CAN-10493: the template the Bot was created from, as recorded then
   * (its trigger suggestions show in the Triggers tab), or `null`.
   */
  createdFromTemplate: BotTemplateProvenance | null;
  /** Whether the Bot checks in on due work, and when Not now was chosen. */
  checkIns: BotCheckInsSetting;
  /** When the Bot may check in or suggest; `null` is any time. */
  activeHours: BotActiveHours | null;
  /** Unprompted suggestions a check-in may offer per rolling 24 hours. */
  suggestionsPerDay: BotSuggestionsPerDay;
}

/**
 * CAN-10646: any live Bot's triggers, the default Bot's included
 * (`core.bots.triggers.get`). `answersTelegram` is absent for the default
 * Bot, which has no such switch.
 */
export type BotTriggersView = BotTriggersGetResult;

/** CAN-9953: the person's Always allow Bot changes, for every Bot. */
export interface BotAlwaysAllowView {
  enabled: boolean;
}

/** CAN-10682: one Bot paused with Hide and pause. */
export interface PausedBotView {
  botId: string;
  /** `false` while the pause hasn't finished turning its schedules off. */
  complete: boolean;
}

/** CAN-10682: every paused Bot on this computer. */
export interface BotPausedView {
  paused: PausedBotView[];
}

/**
 * One part of a custom Bot's settings, saved on its own. The Orchestrator
 * takes `botMode` only, with a mode (CAN-10427).
 */
export type BotSettingsSaveRequest =
  | { botId: string; kind: 'instructions'; content: string; revision: string }
  | {
      botId: string;
      kind: 'retention';
      archiveRetentionDays?: number | null;
      autoArchiveDays?: number | null;
    }
  | {
      botId: string;
      kind: 'plugins';
      pluginSelections: ChatTabPluginSelections;
    }
  | { botId: string; kind: 'workAtOnce'; workAtOnce: 1 | 2 | 3 }
  /** CAN-10151: `null` is "use default". */
  | { botId: string; kind: 'botMode'; botMode: BotMode | null }
  /** CAN-10161: records that the one-time Autopilot card showed. */
  | { botId: string; kind: 'botModeIntroSeen' }
  /** CAN-10174: Resume after usage limits. */
  | {
      botId: string;
      kind: 'resumeAfterUsageLimits';
      resumeAfterUsageLimits: boolean;
    }
  /** CAN-10216: one change to the Bot's triggers. */
  | { botId: string; kind: 'triggers'; change: BotTriggerChange }
  /** CAN-10495: Answer Telegram messages. */
  | { botId: string; kind: 'answersTelegram'; answersTelegram: boolean }
  /**
   * Check-ins on or off, or Not now on the chat's offer. These three kinds
   * apply to the Orchestrator too.
   */
  | {
      botId: string;
      kind: 'checkIns';
      enabled?: boolean;
      dismissOffer?: true;
      /** Where the person changed it, for telemetry only. */
      surface?: 'chat_card' | 'item' | 'settings';
    }
  | { botId: string; kind: 'activeHours'; activeHours: BotActiveHours | null }
  | {
      botId: string;
      kind: 'suggestionsPerDay';
      suggestionsPerDay: BotSuggestionsPerDay;
    }
  /**
   * CAN-10682: pause (Hide and pause) or resume the Bot's routines and
   * triggers. Idempotent.
   */
  | { botId: string; kind: 'pause' | 'resume' }
  /** CAN-9953: Settings' Always allow Bot changes, for every Bot. */
  | { kind: 'always_allow'; enabled: boolean };

export type BotSettingsSaveResponse =
  | { kind: 'instructions'; revision: string }
  | {
      kind: 'retention';
      archiveRetentionDays: number | null;
      autoArchiveDays: number | null;
    }
  | { kind: 'plugins'; pluginSelections: ChatTabPluginSelections }
  | { kind: 'workAtOnce'; workAtOnce: 1 | 2 | 3 }
  | { kind: 'botMode'; botMode: BotMode | null }
  | { kind: 'resumeAfterUsageLimits'; resumeAfterUsageLimits: boolean }
  /** CAN-10161: `recorded` only when this save stored the first time. */
  | { kind: 'botModeIntroSeen'; botModeIntroSeenAt: string; recorded: boolean }
  | { kind: 'always_allow'; enabled: boolean }
  /** CAN-10216: every trigger as saved. */
  | { kind: 'triggers'; triggers: BotTriggerSettings }
  | { kind: 'answersTelegram'; answersTelegram: boolean }
  | { kind: 'checkIns'; checkIns: BotCheckInsSetting }
  | { kind: 'activeHours'; activeHours: BotActiveHours | null }
  | { kind: 'suggestionsPerDay'; suggestionsPerDay: BotSuggestionsPerDay }
  /** CAN-10682: every paused Bot after a pause or resume. */
  | { kind: 'paused'; paused: PausedBotView[] }
  /**
   * CAN-9525: a retention, plugins or Work at once save refused because the settings file
   * couldn't be read (it may hold a share record). Nothing was written.
   */
  | { kind: 'refused'; reason: 'settings_unreadable' };

export interface BotsApi extends BotsEventsApi, BotShareApi {
  /** Creates a Bot as this computer's person; never reachable remotely. */
  create(request: NewBotCreateRequest): Promise<BotCreateResponse>;
  /** Moves a legacy Orchestrator task into a new Bot; never reachable remotely. */
  migrateLegacyTask(
    request: LegacyTaskMigrationRequest,
  ): Promise<LegacyTaskMigrationResponse>;
  /** Reads a task's migration journal, if any; no effects. Never remote. */
  migrationState(request: {
    taskId: string;
  }): Promise<LegacyTaskMigrationState>;
  /**
   * The tasks main holds a migration journal for, so each can be finished
   * after its row is gone; no effects. Never remote.
   */
  pendingMigrations(): Promise<readonly LegacyTaskMigrationListing[]>;
  /** Edits a custom Bot as this computer's person; never reachable remotely. */
  edit(request: BotEditRequest): Promise<BotEditResponse>;
  /** Stops a custom Bot's activity, then deletes it; never reachable remotely. */
  delete(request: BotDeleteRequest): Promise<BotDeleteResponse>;
  /** A custom Bot's instructions, retention and plugins. Rejects on failure. */
  loadSettings(request: { botId: string }): Promise<BotSettingsView>;
  /** CAN-9953: whether Always allow Bot changes is on. Rejects on failure. */
  loadAlwaysAllow(): Promise<BotAlwaysAllowView>;
  /** CAN-10682: the Bots paused with Hide and pause. Rejects on failure. */
  loadPausedBots(): Promise<BotPausedView>;
  /** CAN-10646: any live Bot's triggers. Rejects on failure. */
  loadTriggers(request: { botId: string }): Promise<BotTriggersView>;
  /**
   * Saves one part of a custom Bot's settings (the Orchestrator's own mode
   * too), or Always allow Bot changes. Rejects on failure.
   */
  saveSettings(
    request: BotSettingsSaveRequest,
  ): Promise<BotSettingsSaveResponse>;
  /**
   * CAN-10506: the Gmail poller's last outcome, with this computer's
   * switches as they are now. Never rejects; never remote.
   */
  gmailTriggerStatus(): Promise<GmailTriggerStatusReply>;
  /**
   * CAN-10506: check now: one poll at most (joined with any poll under way,
   * none within 2 minutes of the last), then the status. Never remote.
   */
  checkGmailTriggers(): Promise<GmailTriggerStatusReply>;
  /**
   * CAN-9946: asks this computer's small-tasks model for an avatar SVG for
   * the description; the window's previous request is cancelled. Never
   * remote. The SVG is untrusted: sanitize before drawing.
   */
  generateAvatar(
    request: BotAvatarGenerateRequest,
  ): Promise<BotAvatarGenerateResponse>;
  /** Cancels the window's generation when its request id matches. */
  cancelGenerateAvatar(request: { requestId: string }): Promise<void>;
  /**
   * CAN-10625: asks this computer's small-tasks model to describe a typed
   * New Bot job as a template would; the window's previous request is
   * cancelled. Never remote. The reply is input to check, never authority.
   */
  suggestJob(
    request: BotJobSuggestionRequest,
  ): Promise<BotJobSuggestionResponse>;
}
