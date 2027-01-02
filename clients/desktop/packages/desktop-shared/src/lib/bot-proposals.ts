import type {
  BotAvatarGenerateRequest,
  BotAvatarGenerateResponse,
} from '@canopy/protocol/bot-avatar-generation';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type {
  BotCheckInsGetResult,
  BotTriggersGetResult,
} from '@canopy/protocol/canopy-core';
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
  'unknown_routine',
  'not_own_routine',
  'routine_changed',
  'wake_check_secret',
  'wake_check_invisible',
  'wake_check_blank',
  'wake_check_too_long',
  'unknown_browser_profile',
  'browser_profile_agent_access_off',
  'browser_profile_not_created',
] as const;
export type BotProposalRefusalReason =
  (typeof BOT_PROPOSAL_REFUSAL_REASONS)[number];

export const BOT_PROPOSAL_BRIEF_STATES = [
  'pending',
  'sent',
  'not_delivered',
  'unknown',
] as const;
export type BotProposalBriefState = (typeof BOT_PROPOSAL_BRIEF_STATES)[number];

export type BotProposalInstructionsEdit =
  | { op: 'append'; text: string }
  | { op: 'replace'; find: string; replaceWith: string }
  | { op: 'remove'; find: string };

export type BotProposalWakeCheckHidden = 'secret' | 'changed';

export interface BotProposalWakeCheckView {
  routineName: string | null;
  command: string | null;
  replacesCheck: boolean;
  previousCommand: string | null;
  previousCommandHidden: BotProposalWakeCheckHidden | null;
}

export interface BotProposalBrowserProfileView {
  choice: 'own' | 'named' | 'new' | 'per_task';
  profileName: string | null;
  profileUnchecked?: true;
  newProfileKept?: true;
}

export interface BotProposalView {
  proposalId: string;
  kind: 'create' | 'update' | 'instructions' | 'wake_check' | 'browser_profile';
  state: 'open' | 'accepted' | 'declined' | 'expired';
  botName: string | null;
  name?: string;
  description?: string | null;
  glyph?: BotGlyph;
  pinsAdded: string[];
  pinIds?: string[];
  pinsRemoved: string[];
  showInSidebar?: boolean;
  pinnedToTop?: boolean;
  instructions?: string;
  brief?: string;
  briefState?: BotProposalBriefState;
  instructionsEdit?: BotProposalInstructionsEdit;
  wakeCheck?: BotProposalWakeCheckView;
  browserProfile?: BotProposalBrowserProfileView;
  expiresAt: string;
  acceptInterrupted: boolean;
  refusal: BotProposalRefusalReason | null;
  appliedWithoutAsking?: boolean;
  undo?: 'available' | 'undone';
  offersAlwaysAllow?: boolean;
  createdBotId?: string;
  savedPart?: BotProposalSavedPart;
}

export interface BotProposalGetRequest {
  chatId: string;
  proposalId: string;
}

export type BotProposalAnswerRequest =
  | {
      chatId: string;
      proposalId: string;
      answer: 'accept';
      alwaysAllow?: boolean;
    }
  | { chatId: string; proposalId: string; answer: 'decline' }
  | { chatId: string; proposalId: string; answer: 'set_up' }
  | { chatId: string; proposalId: string; answer: 'undo' };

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

export type RoutineChangedField =
  | 'name'
  | 'schedule'
  | 'prompt'
  | 'settings'
  | 'enabled';

export interface RoutineChangeApplied {
  undoId: string;
  change: 'create' | 'update' | 'pause';
  changed: RoutineChangedField[];
}

export interface BotRoutineUndoRequest {
  chatId: string;
  undoId: string;
}

export interface BotRoutineUndoView {
  state: 'available' | 'open' | 'undone' | null;
  error: 'try_again' | 'unavailable' | 'undo_changed' | 'undo_gone' | null;
}

export interface BotProposalsApi {
  get(request: BotProposalGetRequest): Promise<BotProposalView | null>;
  answer(request: BotProposalAnswerRequest): Promise<BotProposalAnswerResponse>;
  readRoutineUndo(request: BotRoutineUndoRequest): Promise<BotRoutineUndoView>;
  undoRoutineChange(
    request: BotRoutineUndoRequest,
  ): Promise<BotRoutineUndoView>;
  overrideDecision(request: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    toolUseId: string;
  }): Promise<BotDecisionOverrideResult>;
}

export interface BotsEventsApi {
  onChanged(listener: () => void): () => void;
}

export interface BotCreateRequest {
  idempotencyKey: string;
  name: string;
  description: string | null;
  glyph?: BotGlyph;
  pins: string[];
  instructions?: string;
}

export interface NewBotCreateRequest extends BotCreateRequest {
  template?: BotTemplateRef;
}

export type BotCreateFailureReason =
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'experiment_off'
  | 'storage_failed'
  | 'offline';

export type BotCreateResponse =
  | {
      ok: true;
      bot: BotRecord;
      instructionsSaved: boolean;
      templateSetupSaved?: boolean;
    }
  | { ok: false; reason: BotCreateFailureReason };

export type LegacyTaskMigrationRequest =
  | {
      taskId: string;
      mode: 'start';
      handoffText: string;
      bot: Omit<BotCreateRequest, 'idempotencyKey'>;
    }
  | { taskId: string; mode: 'resume'; key: string }
  | { taskId: string; mode: 'delivered'; botId: BotRecord['botId'] };

export type LegacyTaskMigrationStepName =
  | 'admission'
  | 'create'
  | 'primary'
  | 'accept'
  | 'archive';

export type LegacyTaskMigrationResponse =
  | {
      status: 'done';
      botId: BotRecord['botId'];
      chatId: string;
      handoffText: string;
    }
  | { status: 'delivered' }
  | { status: 'failed'; step: LegacyTaskMigrationStepName; reason: string }
  | { status: 'pending'; step: LegacyTaskMigrationStepName };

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
  const created = Date.parse(tab.createdAt);
  return Number.isNaN(created) ? Number.NEGATIVE_INFINITY : created;
}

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

export type LegacyTaskMigrationState =
  | { state: 'none' }
  | { state: 'unreadable' }
  | {
      state: 'journal';
      key: string;
      handoffText: string;
      bot: Omit<BotCreateRequest, 'idempotencyKey'>;
      botId?: BotRecord['botId'];
    };

export interface LegacyTaskMigrationListing {
  readonly taskId: string;
  readonly botName: string;
  readonly botId?: string;
}

export interface BotEditRequest {
  botId: string;
  expectedRevision: number;
  idempotencyKey: string;
  name?: string;
  description?: string | null;
  glyph?: BotGlyph;
  pins?: string[];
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
  | 'offline';

export type BotEditResponse =
  | { ok: true; bot: BotRecord }
  | { ok: false; reason: BotEditFailureReason };

export interface BotDeleteRequest {
  botId: string;
}

export type BotDeleteFailureReason =
  | 'unknown_bot'
  | 'revision_conflict'
  | 'default_bot_protected'
  | 'archive_incomplete'
  | 'turns_running'
  | 'tasks_incomplete'
  | 'sharing_not_stopped'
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
      message: string | null;
    };

export interface BotSettingsView {
  instructions: { content: string; revision: string };
  archiveRetentionDays: number | null;
  autoArchiveDays: number | null;
  pluginSelections: ChatTabPluginSelections;
  workAtOnce: 1 | 2 | 3;
  botMode: BotMode | null;
  botModeIntroSeenAt: string | null;
  resumeAfterUsageLimits: boolean;
  triggers: BotTriggerSettings;
  answersTelegram: boolean;
  createdFromTemplate: BotTemplateProvenance | null;
  checkIns: BotCheckInsSetting;
  activeHours: BotActiveHours | null;
  suggestionsPerDay: BotSuggestionsPerDay;
}

export type BotCheckInsView = BotCheckInsGetResult;

export type BotTriggersView = BotTriggersGetResult;

export interface BotAlwaysAllowView {
  enabled: boolean;
}

export interface PausedBotView {
  botId: string;
  complete: boolean;
}

export interface BotPausedView {
  paused: PausedBotView[];
}

export interface BotModeInForceView {
  mode: BotMode;
}

export interface BotModeLimitView {
  known: boolean;
}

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
  | { botId: string; kind: 'botMode'; botMode: BotMode | null }
  | { botId: string; kind: 'botModeIntroSeen' }
  | {
      botId: string;
      kind: 'resumeAfterUsageLimits';
      resumeAfterUsageLimits: boolean;
    }
  | { botId: string; kind: 'triggers'; change: BotTriggerChange }
  | { botId: string; kind: 'answersTelegram'; answersTelegram: boolean }
  | {
      botId: string;
      kind: 'checkIns';
      enabled?: boolean;
      dismissOffer?: true;
      surface?: 'chat_card' | 'item' | 'settings';
    }
  | { botId: string; kind: 'activeHours'; activeHours: BotActiveHours | null }
  | {
      botId: string;
      kind: 'suggestionsPerDay';
      suggestionsPerDay: BotSuggestionsPerDay;
    }
  | { botId: string; kind: 'pause' | 'resume' }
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
  | { kind: 'botModeIntroSeen'; botModeIntroSeenAt: string; recorded: boolean }
  | { kind: 'always_allow'; enabled: boolean }
  | { kind: 'triggers'; triggers: BotTriggerSettings }
  | { kind: 'answersTelegram'; answersTelegram: boolean }
  | { kind: 'checkIns'; checkIns: BotCheckInsSetting }
  | { kind: 'activeHours'; activeHours: BotActiveHours | null }
  | { kind: 'suggestionsPerDay'; suggestionsPerDay: BotSuggestionsPerDay }
  | { kind: 'paused'; paused: PausedBotView[] }
  | { kind: 'refused'; reason: 'settings_unreadable' };

export interface BotsApi extends BotsEventsApi, BotShareApi {
  create(request: NewBotCreateRequest): Promise<BotCreateResponse>;
  migrateLegacyTask(
    request: LegacyTaskMigrationRequest,
  ): Promise<LegacyTaskMigrationResponse>;
  migrationState(request: {
    taskId: string;
  }): Promise<LegacyTaskMigrationState>;
  pendingMigrations(): Promise<readonly LegacyTaskMigrationListing[]>;
  edit(request: BotEditRequest): Promise<BotEditResponse>;
  delete(request: BotDeleteRequest): Promise<BotDeleteResponse>;
  loadSettings(request: { botId: string }): Promise<BotSettingsView>;
  loadAlwaysAllow(): Promise<BotAlwaysAllowView>;
  loadPausedBots(): Promise<BotPausedView>;
  loadModeLimit(request: { botId: string }): Promise<BotModeLimitView>;
  loadModeInForce(request: { botId: string }): Promise<BotModeInForceView>;
  loadCheckIns(request: { botId: string }): Promise<BotCheckInsView>;
  loadTriggers(request: { botId: string }): Promise<BotTriggersView>;
  saveSettings(
    request: BotSettingsSaveRequest,
  ): Promise<BotSettingsSaveResponse>;
  gmailTriggerStatus(): Promise<GmailTriggerStatusReply>;
  checkGmailTriggers(): Promise<GmailTriggerStatusReply>;
  generateAvatar(
    request: BotAvatarGenerateRequest,
  ): Promise<BotAvatarGenerateResponse>;
  cancelGenerateAvatar(request: { requestId: string }): Promise<void>;
  suggestJob(
    request: BotJobSuggestionRequest,
  ): Promise<BotJobSuggestionResponse>;
}
