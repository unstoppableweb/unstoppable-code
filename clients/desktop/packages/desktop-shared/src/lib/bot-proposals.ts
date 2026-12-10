import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import type { ChatTabPluginSelections, PersistedChatTab } from '../types';
import type { BotShareApi } from './bot-share';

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
 * The kinds of change a person may stop being asked about, per Bot
 * (CAN-8702, CAN-8925): `placement` its pins and sidebar placement,
 * `instructions` its instructions, `details` its name, description and
 * avatar. A new Bot, and a change mixing placement with details, always ask.
 */
export const BOT_PROPOSAL_STANDING_SCOPES = [
  'placement',
  'instructions',
  'details',
] as const;
export type BotProposalStandingScope =
  (typeof BOT_PROPOSAL_STANDING_SCOPES)[number];

/** An instructions change as its card shows it (CAN-8696). */
export type BotProposalInstructionsEdit =
  | { op: 'append'; text: string }
  | { op: 'replace'; find: string; replaceWith: string }
  | { op: 'remove'; find: string };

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
  pinsRemoved: string[];
  showInSidebar?: boolean;
  pinnedToTop?: boolean;
  /** A create's starting instructions (CAN-8696). */
  instructions?: string;
  /** An instructions change: what it adds, replaces or removes (CAN-8696). */
  instructionsEdit?: BotProposalInstructionsEdit;
  expiresAt: string;
  /** An accept started and its outcome is not known; Try again finishes it. */
  acceptInterrupted: boolean;
  /** Why the last accept was refused, while it still applies. */
  refusal: BotProposalRefusalReason | null;
  /**
   * CAN-8702, CAN-8925: applied at once because the person chose not to be
   * asked again about this kind of change to this Bot.
   */
  appliedWithoutAsking?: boolean;
  /**
   * CAN-8702: the changed Bot never takes "Don't ask again" (the default
   * Bot), so its card shows no checkbox.
   */
  noStandingChoice?: boolean;
}

/** Reads one proposal for the card in the chat that made it. */
export interface BotProposalGetRequest {
  chatId: string;
  proposalId: string;
}

/**
 * The person's answer from the card in the chat that made it.
 * `dontAskAgain` (CAN-8702, CAN-8925): the card's checkbox, only with Apply
 * on a change of one standing scope; later proposals of that kind for that
 * Bot apply at once.
 */
export type BotProposalAnswerRequest =
  | {
      chatId: string;
      proposalId: string;
      answer: 'accept';
      dontAskAgain?: boolean;
    }
  | { chatId: string; proposalId: string; answer: 'decline' };

/**
 * `view` is the proposal after the answer (null when it is gone or Bots are
 * off). `error` is a failure that is not about the proposal: `try_again`
 * nothing changed; `outcome_unknown` the Bot may have been written and Try
 * again finishes it; `unavailable` the proposal can't be answered here.
 */
export interface BotProposalAnswerResponse {
  view: BotProposalView | null;
  error: 'try_again' | 'outcome_unknown' | 'unavailable' | null;
}

export interface BotProposalsApi {
  get(request: BotProposalGetRequest): Promise<BotProposalView | null>;
  answer(request: BotProposalAnswerRequest): Promise<BotProposalAnswerResponse>;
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
       * The host's own sentence for an incomplete archive, a running chat or
       * Tasks not yet archived.
       */
      message: string | null;
    };

/** A custom Bot's settings beside its home (BOTS-03), as Bot settings shows them. */
export interface BotSettingsView {
  instructions: { content: string; revision: string };
  archiveRetentionDays: number | null;
  autoArchiveDays: number | null;
  pluginSelections: ChatTabPluginSelections;
  /**
   * CAN-8702, CAN-8925: per kind, whether agents' proposals of that kind for
   * this Bot apply without asking. Turned on only from a proposal card; Bot
   * settings turn each off.
   */
  proposalAutoApply: Record<BotProposalStandingScope, boolean>;
}

/** One part of a custom Bot's settings, saved on its own. */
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
  /** CAN-8702: Ask again. Turning it on is only the proposal card's. */
  | {
      botId: string;
      kind: 'proposal_auto_apply';
      scope: BotProposalStandingScope;
      enabled: false;
    };

export type BotSettingsSaveResponse =
  | { kind: 'instructions'; revision: string }
  | {
      kind: 'retention';
      archiveRetentionDays: number | null;
      autoArchiveDays: number | null;
    }
  | { kind: 'plugins'; pluginSelections: ChatTabPluginSelections }
  | {
      kind: 'proposal_auto_apply';
      scope: BotProposalStandingScope;
      enabled: boolean;
    }
  /**
   * CAN-9525: a retention or plugins save refused because the settings file
   * couldn't be read (it may hold a share record). Nothing was written.
   */
  | { kind: 'refused'; reason: 'settings_unreadable' };

export interface BotsApi extends BotsEventsApi, BotShareApi {
  /** Creates a Bot as this computer's person; never reachable remotely. */
  create(request: BotCreateRequest): Promise<BotCreateResponse>;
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
  /** Saves one part of a custom Bot's settings. Rejects on failure. */
  saveSettings(
    request: BotSettingsSaveRequest,
  ): Promise<BotSettingsSaveResponse>;
}
