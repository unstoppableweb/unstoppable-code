import type {
  BotArchiveParams,
  BotArchiveProgressParams,
  BotArchiveStep,
  BotCreateParams,
  BotDeleteParams,
  BotHeldTask,
  BotMonitor,
  BotMonitorStopParams,
  BotOperationErrorReason,
  BotPlacementPinsSetParams,
  BotPlacementUpdateParams,
  BotRecord,
  BotSetPinsParams,
  BotUnarchiveParams,
  BotUpdateParams,
} from '@canopy/protocol/canopy-core/core';

import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type {
  BotActiveHours,
  BotDecisionAnswer,
  BotDecisionView,
  BotWorkDecisionWaits,
  BotWorkItem,
  BotWorkPersonStatus,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { BotTemplateRef } from '@canopy/protocol/bots/bot-templates';
import type {
  RemoteSuggestedBotsReply,
  RemoteSuggestedBotsRequest,
} from '@canopy/protocol/remote-control/suggested-bots';
import type { RemoteBotTriggersReadReply } from '@canopy/protocol/remote-control/bot-triggers-read';
import type { GmailTriggerStatusReply } from '@canopy/protocol/bots/gmail-trigger-status';
import type { RemoteBotModeReadReply } from '@canopy/protocol/remote-control/bot-mode-read';
import type { RemoteBotSchedulesReadReply } from '@canopy/protocol/remote-control/bot-schedules-read';
import type { RemoteBotSignInItem } from '@canopy/protocol/remote-control/bot-sign-ins';

import type { Unsubscribe } from '../events/domain-events';
import type { OrchestratorSettingsDraftClient } from './orchestrator-settings';

export type BotsSnapshot =
  | { readonly status: 'unavailable' }
  | { readonly status: 'failed' }
  | {
      readonly status: 'ready';
      readonly bots: readonly BotRecord[];
      readonly writable: boolean;
      readonly stale?: true;
    };

export type BotsWriteFailureReason =
  | BotOperationErrorReason
  | 'offline'
  | 'unavailable'
  | 'settings_unreadable';

export class BotsWriteRefusedError extends Error {
  constructor(readonly reason: BotsWriteFailureReason) {
    super(`The Bot settings save was refused (${reason}).`);
    this.name = 'BotsWriteRefusedError';
  }
}

export type BotsWriteResult =
  | { readonly ok: true; readonly bot: BotRecord }
  | { readonly ok: false; readonly reason: BotsWriteFailureReason };

export interface BotsNewBotRequest {
  readonly idempotencyKey: string;
  readonly name: string;
  readonly description: string | null;
  readonly glyph?: BotGlyph;
  readonly pins: readonly string[];
  readonly instructions?: string;
  readonly template?: BotTemplateRef;
}

export type BotsNewBotResult =
  | {
      readonly ok: true;
      readonly bot: BotRecord;
      readonly instructionsSaved: boolean;
      readonly templateSetupSaved?: boolean;
    }
  | { readonly ok: false; readonly reason: BotsWriteFailureReason };

export interface BotsEditRequest {
  readonly botId: string;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly glyph?: BotGlyph;
  readonly pins?: readonly string[];
  readonly ownerScope?: WorkspaceContext;
}

export type BotsArchiveResult =
  | { readonly ok: true; readonly bot: BotRecord }
  | {
      readonly ok: false;
      readonly reason: BotsArchiveFailureReason;
      readonly message: string | null;
    };

export type BotsArchiveFailureReason =
  | BotsWriteFailureReason
  | 'sharing_not_stopped'
  | 'share_unconfirmed';

export type BotsDeleteFailureReason =
  | BotsWriteFailureReason
  | 'turns_running'
  | 'tasks_incomplete'
  | 'sharing_not_stopped'
  | 'share_unconfirmed';

export type BotsDeleteResult =
  | { readonly ok: true; readonly bot: BotRecord }
  | {
      readonly ok: false;
      readonly reason: BotsDeleteFailureReason;
      readonly message: string | null;
    };

export type BotsArchiveProgress =
  | { readonly status: 'running'; readonly steps: readonly BotArchiveStep[] }
  | { readonly status: 'idle' }
  | { readonly status: 'unavailable' };

export type BotMonitorsSnapshot =
  | { readonly status: 'unavailable' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly monitors: readonly BotMonitor[] };

export type BotHeldTasksSnapshot =
  | { readonly status: 'unavailable' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly tasks: readonly BotHeldTask[] };

export interface BotMonitoredTask {
  readonly projectId: string;
  readonly taskId: string;
}

export type BotMonitorStopOutcome =
  | { readonly ok: true; readonly state: 'stopped' | 'not_monitoring' }
  | { readonly ok: false; readonly reason: BotsWriteFailureReason };

export interface BotsClient {
  list(): Promise<BotsSnapshot>;
  create(params: BotCreateParams): Promise<BotsWriteResult>;
  readonly newBot?: (request: BotsNewBotRequest) => Promise<BotsNewBotResult>;
  readonly editBot?: (request: BotsEditRequest) => Promise<BotsWriteResult>;
  readonly deleteBot?: (botId: string) => Promise<BotsDeleteResult>;
  readonly botSettings?: (botId: string) => OrchestratorSettingsDraftClient;
  readonly servesPlacement?: true;
  update(params: BotUpdateParams): Promise<BotsWriteResult>;
  setPins(params: BotSetPinsParams): Promise<BotsWriteResult>;
  updatePlacement(params: BotPlacementUpdateParams): Promise<BotsWriteResult>;
  setPlacementPins(params: BotPlacementPinsSetParams): Promise<BotsWriteResult>;
  delete(params: BotDeleteParams): Promise<BotsWriteResult>;
  archive(params: BotArchiveParams): Promise<BotsArchiveResult>;
  unarchive(params: BotUnarchiveParams): Promise<BotsArchiveResult>;
  archiveProgress(
    params: BotArchiveProgressParams,
  ): Promise<BotsArchiveProgress>;
  monitors?(): Promise<BotMonitorsSnapshot>;
  heldTasks?(): Promise<BotHeldTasksSnapshot>;
  stopMonitor?(params: BotMonitorStopParams): Promise<BotMonitorStopOutcome>;
  openMonitoredTask?(target: BotMonitoredTask): void;
  suggestedBots?(
    request: RemoteSuggestedBotsRequest,
  ): Promise<RemoteSuggestedBotsReply['bots'] | null>;
  subscribeSuggestedBots?(listener: () => void): Unsubscribe;
  botTriggers?(botId: string): Promise<BotTriggersRead | null>;
  gmailTriggerStatus?(): Promise<GmailTriggerStatusReply>;
  checkGmailTriggers?(): Promise<GmailTriggerStatusReply>;
  botSchedules?(botId: string): Promise<BotSchedulesRead | null>;
  botMode?(botId: string): Promise<BotModeRead | null>;
  botWork?(botId: string): Promise<BotWorkRead | null>;
  applyBotWork?(
    botId: string,
    change: BotWorkPersonChange,
  ): Promise<BotWorkApplyOutcome>;
  setBotCheckIns?(botId: string, change: BotCheckInsChange): Promise<boolean>;
  botDecisions?(): Promise<BotDecisionsRead | null>;
  answerBotDecision?(
    request: BotDecisionAnswerInput,
  ): Promise<BotDecisionAnswerOutcome>;
  readBotDecisionArtifact?(
    request: BotDecisionArtifactInput,
  ): Promise<BotDecisionArtifactRead>;
  readonly botSignIns?: (botId: string) => Promise<BotSignInsRead | null>;
  readonly resolveBotSignIn?: (
    notice: BotSignInNotice,
    resolution: BotSignInResolution,
  ) => Promise<BotSignInResolveOutcome>;
  readonly openBotSignIn?: (notice: BotSignInNotice) => void;
  subscribe(listener: () => void): Unsubscribe;
}

export type BotDecisionsRead =
  | { readonly status: 'ok'; readonly decisions: readonly BotDecisionView[] }
  | { readonly status: 'unsupported' };

export interface BotDecisionAnswerInput {
  readonly botId: string;
  readonly decisionId: string;
  readonly expectedRevision: number;
  readonly answer: BotDecisionAnswer;
}

export type BotDecisionAnswerOutcome =
  | {
      readonly ok: true;
      readonly decision: BotDecisionView;
      readonly delivery: 'delivered' | 'pending' | 'undeliverable';
    }
  | {
      readonly ok: false;
      readonly reason: 'changed' | 'refused' | 'failed' | 'unknown';
    };

export interface BotDecisionArtifactInput {
  readonly botId: string;
  readonly decisionId: string;
  readonly path: string;
}

export type BotDecisionArtifactRead =
  | {
      readonly status: 'ok';
      readonly format: 'html' | 'markdown' | 'text';
      readonly content: string;
    }
  | {
      readonly status: 'unreadable';
      readonly reason: 'not_found' | 'too_large' | 'unsupported' | 'failed';
    };

export type BotSignInNotice = RemoteBotSignInItem;

export type BotSignInResolution = 'done' | 'dismissed';

export type BotSignInsRead =
  | { readonly status: 'ok'; readonly items: readonly BotSignInNotice[] }
  | { readonly status: 'unsupported' };

export type BotSignInResolveOutcome = 'resolved' | 'not_found' | 'failed';

export type BotWorkRead =
  | {
      readonly status: 'ok';
      readonly items: readonly BotWorkItem[];
      readonly checkIns: BotWorkCheckIns;
      readonly decisionWaits?: BotWorkDecisionWaits;
    }
  | { readonly status: 'unsupported' };

export interface BotWorkCheckIns {
  readonly enabled: boolean;
  readonly offerDismissed: boolean;
  readonly activeHours: BotActiveHours | null;
}

export type BotWorkPersonChange =
  | {
      readonly kind: 'set_status';
      readonly itemId: string;
      readonly status: BotWorkPersonStatus;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'delete';
      readonly itemId: string;
      readonly expectedRevision: number;
    };

export type BotWorkApplyOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'changed' | 'failed';
    };

export interface BotCheckInsChange {
  readonly enabled?: boolean;
  readonly dismissOffer?: true;
  readonly surface?: 'chat_card' | 'item' | 'settings';
}

export type BotModeRead =
  | RemoteBotModeReadReply
  | { readonly status: 'unsupported' };

export type BotSchedulesRead =
  | RemoteBotSchedulesReadReply
  | { readonly status: 'unsupported' };

export type BotTriggersRead =
  | RemoteBotTriggersReadReply
  | { readonly status: 'unsupported' };
