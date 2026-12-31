import type { LedgerFileRef } from '@canopy/protocol/canopy-core';
import type {
  LedgerFeedEntryRequest,
  LedgerFeedPage,
  LedgerFeedRequest,
  LedgerFeedWorkPage,
  LedgerFeedWorkRequest,
  LedgerTaskViewScope,
  LedgerViewAddRequest,
  LedgerViewChangedEvent,
  LedgerViewEntry,
  LedgerViewEntryRequest,
  LedgerViewFileCandidate,
  LedgerViewOpenResult,
  LedgerViewOwnerPage,
  LedgerViewOwnersRequest,
  LedgerViewReceipt,
  LedgerViewResult,
  LedgerViewScope,
  LedgerViewActorHost,
  LedgerViewSearchRequest,
  LedgerViewSourceTarget,
  LedgerViewUpdateRequest,
} from '@canopy/protocol/ledger-view';
import type { LedgerEntriesSearchResult } from '@canopy/protocol/canopy-core';
import type { RemoteControlQuestionControl } from '@canopy/protocol/remote-control/shell';
import type { Unsubscribe } from '../events/domain-events';

export interface LedgerClient {
  searchEntries(
    request: LedgerViewSearchRequest,
  ): Promise<LedgerViewResult<LedgerEntriesSearchResult>>;
  getEntry(
    request: LedgerViewEntryRequest,
  ): Promise<LedgerViewResult<LedgerViewEntry>>;
  addEntry(
    request: LedgerViewAddRequest,
  ): Promise<LedgerViewResult<LedgerViewReceipt>>;
  updateEntry(
    request: LedgerViewUpdateRequest,
  ): Promise<LedgerViewResult<LedgerViewReceipt>>;
  listOwners(
    request: LedgerViewOwnersRequest,
  ): Promise<LedgerViewResult<LedgerViewOwnerPage>>;
  subscribeChanges(
    handler: (event: LedgerViewChangedEvent) => void,
  ): Unsubscribe;
}

export interface LedgerNavigator {
  openSource(
    scope: LedgerViewScope,
    target: LedgerViewSourceTarget,
  ): Promise<LedgerViewOpenResult>;
  openFile(
    scope: LedgerTaskViewScope,
    file: LedgerFileRef,
  ): Promise<LedgerViewOpenResult>;
}

export interface LedgerFilePicker {
  searchFiles(
    scope: LedgerTaskViewScope,
    query: string,
    limit: number,
  ): Promise<readonly LedgerViewFileCandidate[]>;
}

export interface LedgerFeedClient {
  searchFeed(
    request: LedgerFeedRequest,
  ): Promise<LedgerViewResult<LedgerFeedPage>>;
  getFeedEntry(
    request: LedgerFeedEntryRequest,
  ): Promise<LedgerViewResult<LedgerViewEntry>>;
  listFeedWork(
    request: LedgerFeedWorkRequest,
  ): Promise<LedgerViewResult<LedgerFeedWorkPage>>;
}

export const LEDGER_AGENT_WAIT_KINDS = [
  'question',
  'plan',
  'approval',
  'failed_run',
] as const;

export type LedgerAgentWaitKind = (typeof LEDGER_AGENT_WAIT_KINDS)[number];

export interface LedgerLiveQuestion {
  readonly id?: string;
  readonly header?: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly optionDescriptions?: readonly string[];
  readonly multiSelect: boolean;
  readonly allowOther: boolean;
  readonly secret: boolean;
  readonly control?: RemoteControlQuestionControl['control'];
  readonly required?: boolean;
  readonly placeholder?: string;
}

export interface LedgerLiveQuestionAnswer {
  readonly questionId?: string;
  readonly question: string;
  readonly selectedOptions: readonly string[];
  readonly freeformText?: string;
}

export interface LedgerLiveWait {
  readonly kind: LedgerAgentWaitKind;
  readonly id: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string | null;
  readonly executionId?: string;
  readonly actorId: string | null;
  readonly title: string;
  readonly since: string | null;
  readonly questions?: readonly LedgerLiveQuestion[];
  readonly detail?: string;
}

export interface LedgerAgentLiveState {
  readonly phase: 'working' | 'background' | 'waiting' | 'idle';
  readonly waitingOn: LedgerAgentWaitKind | null;
  readonly backgroundTasks: number;
  readonly unread: boolean;
  readonly catchingUp: boolean;
  readonly ancestry?: LedgerAgentAncestryState;
}

export interface LedgerAgentAncestryState {
  readonly idle: boolean;
  readonly lastActiveAt?: string;
}

export interface LedgerLiveSnapshot {
  readonly agents: Readonly<Record<string, LedgerAgentLiveState>>;
  readonly waits: readonly LedgerLiveWait[];
}

export interface LedgerLiveStateSource {
  subscribe(listener: () => void): Unsubscribe;
  getSnapshot(
    actorHosts: Readonly<Record<string, LedgerViewActorHost>>,
  ): LedgerLiveSnapshot;
}

export interface LedgerChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface LedgerFeedPlanAnswers {
  readonly implement: boolean;
  readonly workflow: boolean;
}

export interface LedgerFeedAnswerActions {
  answerQuestion(
    wait: LedgerLiveWait,
    answers: readonly LedgerLiveQuestionAnswer[],
  ): Promise<LedgerViewOpenResult>;
  approvePlan(wait: LedgerLiveWait): Promise<LedgerViewOpenResult>;
  rejectPlan(
    wait: LedgerLiveWait,
    reply: string,
  ): Promise<LedgerViewOpenResult>;
  planAnswers?(wait: LedgerLiveWait): LedgerFeedPlanAnswers;
  runPlanAsWorkflow?(wait: LedgerLiveWait): Promise<LedgerViewOpenResult>;
  retryRun(wait: LedgerLiveWait): Promise<LedgerViewOpenResult>;
  sendMessage(
    target: LedgerChatTarget,
    text: string,
  ): Promise<LedgerViewOpenResult>;
  openWait(wait: LedgerLiveWait): Promise<LedgerViewOpenResult>;
  openChat(target: LedgerChatTarget): Promise<LedgerViewOpenResult>;
}
