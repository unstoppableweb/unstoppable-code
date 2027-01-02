/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { standIn } from '@canopy/core-runtime/platform/testing';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type {
  ChatHookAction,
  ChatTabPluginSelections,
  HookChatTabStartedEvent,
  FileReference,
  HookCompleteEvent,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import type * as SharedTypes from '@canopy/desktop-shared/types';
import type * as HookRunAdapterModule from '../canopy-runtime/core-initiated-work-hook-run-adapter';
import type * as HooksRouteModule from '../canopy-runtime/daemon-hooks-route';
import type * as HooksIpcModule from '../ipc/hooks';
import type * as RetryModule from '../lib/hook-queue-retry';
import type * as LayerModule from '../lib/source-layer-resolution';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { createDaemonHookQueueRoute } from '../canopy-runtime/daemon-hook-queue-route';
import type * as ApprovalRoute from '../canopy-runtime/daemon-approvals-route';
import type * as LiveApprovalModes from '../approvals/live-approval-modes';
import type * as ApprovalsIpc from '../ipc/approvals';
import type * as ChatIpc from '../ipc/chat';
import type * as CommandAdapterModule from '../canopy-runtime/core-chat-command-adapter';
import type * as SendLaunchModule from '../canopy-runtime/daemon-chat-send-launch';
import type * as HookChatModule from '../lib/hook-chat';
import type * as HookChatWaitingModule from '../lib/hook-chat-waiting';
import type * as SplitLockServiceModule from '../services/split-lock-service';
import type * as DaemonChatCommitsModule from '../canopy-runtime/daemon-chat-commits';
import type * as DaemonChatWorkModule from '../canopy-runtime/daemon-chat-work';
import type * as HookQueueRouteModule from '../canopy-runtime/daemon-hook-queue-route';
import type * as ChatControlsRouteModule from '../canopy-runtime/daemon-hook-queue-chat-controls-route';
import type * as RecoveryModule from '../lib/hook-recovery';
import type * as TargetExclusionModule from '../lib/workspace-target-exclusion';
import type * as PlaceholderModule from '../lib/hook-chat-placeholders';
import type * as PathsModule from '../lib/paths';
import type * as HooksServiceModule from '../services/hooks-service';
import type * as PrHookStateModule from '../lib/github-pr-hook-state';
import type * as WorkspacePersistenceModule from '../lib/workspace-persistence';
import type * as W5FileStoreModule from '../lib/w5-file-store';
import type * as W5CommitLogStoreModule from '../lib/w5-commit-log-file-store';
import {
  CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
  InitiatedWorkHookOriginContextSchema,
  type CanopyCallerDescriptor,
  type HookRunCause,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import {
  createCanopyClient,
  type CanopyJsonRpcMessage,
} from '@canopy/core-client';
import {
  HookFiring,
  HookQueueChatControls,
  HookQueuePayloadStore,
  pullRequestHookCause,
  readHookRunCause,
  type HookFireRequest,
  type HookQueueHost,
} from '@canopy/core-runtime/node/initiated-work';
import {
  buildUserMessage as mockBuildUserMessage,
  shouldCancelSplitRefusedPrompt as mockShouldCancelSplitRefusedPrompt,
} from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type * as WorkspaceRegistryModule from '../lib/workspace-registry';
import type * as ResolveWorktreeModule from '../lib/resolve-worktree';
import type * as DaemonChatSessionModule from '../canopy-runtime/daemon-chat-session';
import type * as MainLoggingModule from '../lib/main-process-logging';
import type * as TerminalDrivenChatModule from '../lib/terminal-driven-chat';
import type * as ProviderEventRouteModule from '../canopy-runtime/daemon-chat-provider-event-route';
import type * as OfferWireModule from '../canopy-runtime/daemon-chat-main-hosted-offer-wire';
import type * as DaemonChatSendLaunchModule from '../canopy-runtime/daemon-chat-send-launch';
import type * as MainHostedTurnModule from '../canopy-runtime/daemon-chat-main-hosted-turn';
import type * as HostedTurnSettingsModule from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import type * as MainHostedSendChecksModule from '../services/main-hosted-send-checks';
import type * as AuthPreflightModule from '../lib/auth-preflight';
import type * as ModelGatewayTurnModule from '../lib/model-gateway-turn';
import type * as BackgroundServiceRefusalModule from '../agent-runs/background-service-refusal';
import type * as BotModesRolloutModule from '../bots/bot-modes-rollout';
import type * as BotServicesRuntimeModule from '../bots/bot-services-runtime';
import type * as BotOwnerScopeModule from '../bots/bot-owner-scope';
import type * as DaemonBotsRouteModule from '../lib/daemon-bots-route';
import type { BotId } from '@canopy/protocol/chat-targets';
import type * as WorkOwnerModule from '../agents/work-owner';
import type * as BackgroundContextModule from '../services/background-execution-context';
import type * as WorkspaceContextServiceModule from '../lib/workspace-context-service';
import type * as FreshPinHarnessModule from '../models/fresh-pin-harness';
import type * as ScopeContextRouteModule from '../canopy-runtime/daemon-chat-scope-context-route';
import type * as TerminalChatRouteModule from '../terminal/daemon-claude-terminal-chat-route';
import type * as ChatServiceModule from '../services/chat-service';
import type * as ChatSendAdmissionModule from '../services/chat-send-admission';
import { buildHookCompletionToast } from '../../renderer/src/lib/hook-completion-toast';
import {
  createTestInitiatedWork,
  type TestInitiatedWork,
} from './helpers/initiated-work-runtime';
import { resolveHookForRun } from '../services/hooks-service';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktreesDetailed,
} from '../lib/workspace-persistence';
import { getProjectConfigFileCandidates } from '../lib/canopy-json';
import { registerMainPromptRouteSuite } from './main-prompt-route-suite';
import {
  MAIN_PROMPT_OTHER_ORGANIZATION,
  MAIN_PROMPT_SIDEBAR_ORGANIZATION,
  registerMainPromptKindsSuite,
  type MainPromptTerminalFault,
  type MainPromptTerminalLaunch,
  type MainPromptWorkspaceOwner,
} from './main-prompt-kinds-suite';

type HookRun = HookChatModule.HookChatLaunchIdentity;
type SavedJson = z.infer<ReturnType<typeof z.json>>;

jest.mock('@canopy/desktop-instrumentation/client', () => ({
  reportClientAppError: jest.fn(),
}));
const mockPairingGuard = jest.fn<(() => boolean) | undefined, []>();
jest.mock('../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<object>('../remote-control/host/bridge-window'),
  remoteBridgeCommitGuard: (): (() => boolean) | undefined =>
    mockPairingGuard(),
}));
const mockChatBackend = jest.fn();
const mockForceHook = jest.fn();
const mockAddToast = jest.fn();
jest.mock('../../renderer/src/stores/chat/backend', () => ({
  chatBackendFor: (...args: unknown[]): unknown => mockChatBackend(...args),
  isCapabilityUnavailable: (): boolean => false,
  localChatBackend: (): unknown => ({
    chat: {
      forceQueuedHookChat: (...args: unknown[]): unknown =>
        mockForceHook(...args),
    },
  }),
}));
jest.mock('../../renderer/src/stores/toastStore', () => ({
  addToast: (...args: unknown[]): unknown => mockAddToast(...args),
}));
jest.mock('../../renderer/src/stores/chat/notifications', () => ({
  getChatToastAttribution: (): unknown => ({ meta: {}, onClick: jest.fn() }),
}));
jest.mock('../../renderer/src/stores/chat/persisted-tabs', () => ({
  fromPersistedTab: (tab: unknown): unknown => tab,
  relabelFileTabs: (tabs: unknown): unknown => tabs,
}));
jest.mock('../../renderer/src/stores/chat/hydration', () => ({
  pendingEagerChatCreation: (): undefined => undefined,
}));
jest.mock('../../renderer/src/stores/chat/paired-computer', () => ({
  onPairedOneWindowOff: jest.fn(),
}));
jest.mock('@canopy/ui-shared/components', () => ({}));
jest.mock('../../renderer/src/stores/chat/defaults', () => ({}));
jest.mock(
  '../../renderer/src/stores/chat/web-core/queue-unconfirmed',
  () => ({}),
);
jest.mock(
  '../../renderer/src/stores/chat/paired-computer/dispatch-fence',
  () => ({}),
);
jest.mock('../../renderer/src/stores/claudeTerminalStore', () => ({}));
jest.mock('../../renderer/src/stores/githubStore', () => ({}));
jest.mock('../../renderer/src/stores/chat/surface', () => ({}));
jest.mock('../../renderer/src/stores/chat/tab-utils', () => ({}));
jest.mock('../../renderer/src/stores/chat/event-transforms', () => ({}));

let mockWatchRemoval: string | undefined;
const mockRemovals: {
  queueId: string;
  status?: Promise<OperationRecord['status']>;
}[] = [];
const mockStartedEvents: HookChatTabStartedEvent[] = [];
const mockChatEvents: unknown[] = [];
const mockTerminalRequests: Array<{ chatId: string }> = [];
const mockActivityListeners = new Set<() => void>();
const mockMemoryListeners = new Set<() => void>();
const mockSessionHostDetachers = new Set<() => void>();
let mockMemoryHeld = false;
let mockMemoryEngaged = false;
function holdMemory(): void {
  mockMemoryHeld = true;
  mockMemoryEngaged = true;
}
let mockWindowGone = false;
let mockActiveTargets = new Set<string>();
const mockDaemonTurns = new Map<string, string[]>();
let mockPreferences: PreferencesData;
let mockFileReferences: FileReference[] | undefined;
let mockReferencedPluginSelections: unknown;
const mockPromptWorktreeIds: string[] = [];
let mockBeforePrepare: (() => Promise<void>) | undefined;
let mockRuntime: TestInitiatedWork;
let mockOwnKey = false;
let mockAppToken = false;
let mockMissesVariables = false;
let mockReadsHookVersion = false;
let mockWorkspaceDefaultMode: string | undefined;
let mockApprovalsUnreadable = false;
const mockServiceRevisions = new Map<string, number>();
let mockWorkerRoot: { id: string } | null = { id: 'root-w' };
let mockCreateOutcome = 'applied';
let mockCreateReason: string | undefined;
let mockSendError: Error | undefined;
let mockLaunchDisposition: 'accepted' | 'rejected' = 'accepted';
let mockSplitLocked = false;
let mockOnCreate: (() => void) | undefined;
let mockMainRoute = false;
let mockPolicyTier = 1;
type MockMainDispatch = {
  request: Record<string, unknown>;
  hostFeature: string | undefined;
  owner: string | undefined;
  account: string | undefined;
  workOwner: unknown;
};
const mockMainDispatches: MockMainDispatch[] = [];
const mockMainRuns: Record<string, unknown>[] = [];
const mockHostedPrompts = new Map<string, 'stored' | 'claimed' | 'settled'>();
const mockUnsentPrompts = new Set<string>();
const mockUnconfirmedPrompts = new Set<string>();
const mockPressedStops = new Set<string>();
let mockOffersServed: boolean | undefined;
const mockWorkOwners = new Map<string, string | undefined>();
let mockWorkspaceOwner: MainPromptWorkspaceOwner = 'named';
let mockOwnerAtTurn: MainPromptWorkspaceOwner | undefined;
let mockMemberships: readonly string[] | undefined;
let mockSignedIn = true;
const mockOwnerOf = (context: unknown, owner = mockWorkspaceOwner): unknown => {
  if (owner === 'unread')
    throw Object.assign(new Error('Workspace target unavailable'), {
      transient: true,
    });
  if (owner === 'unreadable') throw new Error('No readable owner.');
  if (owner === 'named') return context;
  return owner === 'other'
    ? { kind: 'organization', organizationId: MAIN_PROMPT_OTHER_ORGANIZATION }
    : { kind: 'personal' };
};
const mockSessionOwner = (executionContext: string | undefined): unknown => {
  if (executionContext === undefined)
    return {
      kind: 'organization',
      organizationId: MAIN_PROMPT_SIDEBAR_ORGANIZATION,
    };
  const { parseWorkspaceContext } = jest.requireActual<typeof SharedTypes>(
    '@canopy/desktop-shared/types',
  );
  const context = parseWorkspaceContext(executionContext);
  if (!context) return undefined;
  const owner = mockOwnerAtTurn ?? mockWorkspaceOwner;
  return owner === 'unread' || owner === 'unreadable'
    ? undefined
    : mockOwnerOf(context, owner);
};
let mockAssignedHarness: 'claude' | 'codex' | undefined;
let mockLoadedPins: typeof FreshPinHarnessModule;
const mockStoredAccounts = new Map<string, string>();
const mockTerminalLaunches: MainPromptTerminalLaunch[] = [];
const mockTerminalRuns: string[] = [];
const mockTerminalCleanups: string[] = [];
const mockTerminalSessions = new Map<
  string,
  {
    state: { turnState: string; sessionKey: string };
    hookTerminalPrompt?: {
      messageId: string;
      sessionKey: string;
      handedOver: boolean;
    };
  }
>();
let mockTerminalFault: MainPromptTerminalFault | undefined;
let mockDuringTerminalLaunch: (() => void) | undefined;
let mockAfterTerminalStart: (() => void) | undefined;
type MockMainFault =
  | 'dies_before_send'
  | 'dies_after_send'
  | 'dies_after_claim'
  | 'send_reply_lost'
  | 'claim_reply_lost'
  | 'claim_away'
  | 'claim_timed_out'
  | 'claim_unconfirmed'
  | 'withdrawal_unconfirmed'
  | 'setup_failed'
  | 'setup_cancelled'
  | 'stopped'
  | 'stopped_by_run'
  | 'fails_after_prompt';
let mockMainFault: { kind: MockMainFault; times: number } | undefined;
let mockMainDispatchError: Error | undefined;
let mockMainAdmissionError: Error | undefined;
type MockTurnCheck = 'sign-in' | 'gateway' | 'service';
let mockTurnRefusal:
  | ((check: MockTurnCheck, chatId?: string) => Error | undefined)
  | undefined;
const mockAskTurn = (check: MockTurnCheck, chatId?: string): Promise<void> => {
  const refusal = mockTurnRefusal?.(check, chatId);
  return refusal ? Promise.reject(refusal) : Promise.resolve();
};
const mockGatewayAsks: {
  owner: Parameters<
    typeof ModelGatewayTurnModule.assertTurnModelGatewayRoute
  >[2];
  created: number;
}[] = [];
let mockBeforeMainTurn: (() => void) | undefined;
let mockHooksHeld = false;
let mockShutdown = new AbortController();
const mockStoredCreates = new Map<string, string>();
const mockRequestKey = stableStringify;
const MockOperationError = CanopyOperationError;
const mockUnavailable = (): CanopyOperationError =>
  new MockOperationError({
    kind: 'unavailable',
    message: 'The desktop daemon is not reachable now.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
const mockTimedOut = (): CanopyOperationError =>
  new MockOperationError({
    kind: 'deadline_exceeded',
    message: 'Desktop connection setup timed out.',
    retry: { kind: 'never' },
  });
const mockStoredSends = new Map<string, string>();
const mockSavedPrompts = new Map<
  string,
  ReturnType<typeof mockBuildUserMessage>
>();
const mockCancelledPrompts = new Set<string>();
let mockLaunchSplitLocked = false;
const mockTurnsRun: string[] = [];
const mockOpenChats = new Set<string>();
const mockPlanChats = new Set<string>();
type MockFault = {
  operation: string;
  kind: 'dies_before' | 'dies_after' | 'reply_lost' | 'away' | 'timed_out';
  times: number;
  during?: () => void;
};
let mockFault: MockFault | undefined;
const mockLoggedErrors: unknown[] = [];
const mockWarnings: string[] = [];
const mockNotices: HookCompleteEvent[] = [];
const mockChatStartedAfter: string[][] = [];
const mockStep = async <T>(operation: string, effect: () => T): Promise<T> => {
  const fault =
    mockFault?.operation === operation && mockFault.times > 0
      ? mockFault
      : undefined;
  if (fault) fault.times -= 1;
  fault?.during?.();
  if (fault?.kind === 'dies_before') return new Promise<T>(() => undefined);
  if (fault?.kind === 'away') throw mockUnavailable();
  if (fault?.kind === 'timed_out') throw mockTimedOut();
  const answer = effect();
  if (fault?.kind === 'dies_after') return new Promise<T>(() => undefined);
  if (fault) {
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    throw new CanopyOutcomeUnknownError();
  }
  return answer;
};
type MockDaemonCall = {
  operation: string;
  params: Record<string, unknown>;
  caller?: { clientInstanceId: string };
};
const mockDaemonCalls: MockDaemonCall[] = [];
jest.mock('@canopy/desktop-shared/node/agent-host-route/selector', () => ({
  selectAgentHostRoute: (): string => 'daemon',
}));
jest.mock('../services/split-lock-service', () => ({
  ...jest.requireActual<typeof SplitLockServiceModule>(
    '../services/split-lock-service',
  ),
  isSplitLocked: (): boolean => mockSplitLocked,
}));
jest.mock('../lib/main-process-logging', () => ({
  ...jest.requireActual<typeof MainLoggingModule>(
    '../lib/main-process-logging',
  ),
  logMainProcessWarn: (message: string, error?: unknown): void => {
    mockWarnings.push(message);
    mockLoggedErrors.push(error);
  },
}));
jest.mock('../canopy-runtime/desktop-runtime-access', () => ({
  getDesktopCanopyRuntime: (): unknown => ({
    instruction: (
      operation: string,
      params: Record<string, unknown>,
      options: { caller: { clientInstanceId: string } },
    ): Promise<unknown> => {
      mockDaemonCalls.push({ operation, params, caller: options.caller });
      const commandId = String(params.commandId);
      if (operation === 'core.chat.create')
        return mockStep(operation, () => {
          mockOnCreate?.();
          const request = mockRequestKey(params) ?? '';
          const stored = mockStoredCreates.get(commandId);
          if (stored === undefined && mockCreateOutcome === 'applied') {
            mockStoredCreates.set(commandId, request);
            const created = z
              .object({ tabId: z.string(), planMode: z.boolean().optional() })
              .parse(params.action);
            mockOpenChats.add(created.tabId);
            if (created.planMode === true) mockPlanChats.add(created.tabId);
          }
          return {
            commandId,
            revision: 1,
            outcome:
              stored === undefined
                ? mockCreateOutcome
                : stored === request
                  ? 'already_applied'
                  : 'conflict',
            ...(stored === undefined &&
              mockCreateReason !== undefined && { reason: mockCreateReason }),
          };
        });
      if (operation === 'core.chat.update')
        return Promise.resolve({ commandId, revision: 2, outcome: 'applied' });
      if (mockSendError) return Promise.reject(mockSendError);
      return mockStep(operation, () => {
        const outcome = mockStoredSends.has(commandId)
          ? 'already_applied'
          : 'applied';
        if (!mockStoredSends.has(commandId)) {
          const userMessageId = String(params.messageId);
          mockSavedPrompts.set(
            userMessageId,
            mockBuildUserMessage(
              {
                userMessageId,
                text: String(params.text),
                ...((params.initiationSource === 'hook' ||
                  Reflect.get(Object(params.hostSend), 'initiationSource') ===
                    'hook') && {
                  initiationSource: 'hook' as const,
                }),
              },
              Date.now(),
            ),
          );
          mockStoredSends.set(
            commandId,
            mockRequestKey([params.messageId, params.launchIntent]) ?? '',
          );
        }
        return {
          commandId,
          revision: 2,
          outcome,
          messageId: params.messageId,
          launchReceipt: { attemptRef: 'att-1', admissionGeneration: 1 },
        };
      });
    },
  }),
}));
jest.mock('../canopy-runtime/daemon-chat-session', () => ({
  ...jest.requireActual<typeof DaemonChatSessionModule>(
    '../canopy-runtime/daemon-chat-session',
  ),
  openDaemonChatSession: (): Promise<unknown> =>
    Promise.resolve({
      runtime: {},
      manifest: { schemaRevisions: mockServiceRevisions },
      query: (operation: string): Promise<unknown> =>
        operation === 'core.chat.hostedTurnSettings.get'
          ? Promise.resolve({ chat: null })
          : Promise.reject(new Error(`No answer for ${operation}.`)),
      instruction: (
        operation: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        mockDaemonCalls.push({ operation, params });
        return mockStep(operation, () => {
          const messageId = String(params.messageId);
          if (mockLaunchSplitLocked) {
            const saved = mockSavedPrompts.get(messageId);
            if (
              saved &&
              !mockTurnsRun.includes(messageId) &&
              mockShouldCancelSplitRefusedPrompt([saved], messageId)
            )
              mockCancelledPrompts.add(messageId);
            throw new MockOperationError({
              kind: 'failed_precondition',
              message:
                'This worktree is locked while a Split PR is in progress.',
              details: { reason: 'split_locked' },
              retry: { kind: 'never' },
            });
          }
          if (mockCancelledPrompts.has(messageId))
            throw new MockOperationError({
              kind: 'failed_precondition',
              message: 'The turn did not start.',
              details: { reason: 'stopped_before_handoff' },
              retry: { kind: 'never' },
            });
          if (
            ![...mockStoredSends.values()].includes(
              mockRequestKey([messageId, params.intent]) ?? '',
            )
          )
            throw new MockOperationError({
              kind: 'failed_precondition',
              message: 'The turn did not start.',
              details: mockTurnsRun.includes(messageId)
                ? { reason: 'intent_changed', claimState: 'accepted' }
                : { reason: 'not_admitted' },
              retry: { kind: 'never' },
            });
          if (
            mockLaunchDisposition === 'accepted' &&
            !mockTurnsRun.includes(messageId)
          )
            mockTurnsRun.push(messageId);
          return {
            disposition: mockLaunchDisposition,
            ...(mockLaunchDisposition === 'rejected'
              ? { reason: 'harness_unavailable' }
              : {}),
            attemptRef: 'att-1',
            admissionGeneration: 1,
            turnRunId: 'run-1',
            durableRevision: 2,
          };
        });
      },
    }),
}));
jest.mock('../agent-runs/turn-runs', () => ({
  findWorkerRoot: (): Promise<{ id: string } | null> =>
    Promise.resolve(mockWorkerRoot),
}));
jest.mock('../agent-runs/turn-approval-revision', () => ({
  chatTurnApprovalRevision: (): number => 3,
  chatTurnPolicyTierRevision: (): number => mockPolicyTier,
}));
jest.mock('../canopy-runtime/daemon-chat-main-hosted-offer-wire', () => {
  const actual = jest.requireActual<typeof OfferWireModule>(
    '../canopy-runtime/daemon-chat-main-hosted-offer-wire',
  );
  return {
    ...actual,
    get takesMainHostedOffers(): boolean {
      return mockOffersServed ?? actual.takesMainHostedOffers;
    },
  };
});
jest.mock('../canopy-runtime/daemon-chat-provider-event-route', () => {
  const actual = jest.requireActual<typeof ProviderEventRouteModule>(
    '../canopy-runtime/daemon-chat-provider-event-route',
  );
  const overrides = {
    isMainHostedForwardRoute: (
      ...args: Parameters<typeof actual.isMainHostedForwardRoute>
    ): boolean => mockMainRoute && actual.isMainHostedForwardRoute(...args),
    unsentMainHostedPrompt: (target: {
      userMessageId: string;
    }): Error | undefined => {
      if (mockUnconfirmedPrompts.has(target.userMessageId))
        return new Error('This message may still be waiting.');
      return mockUnsentPrompts.has(target.userMessageId)
        ? new actual.MainHostedPromptNotSentError('Send it as a new message.')
        : undefined;
    },
    unsentPromptOf: (target: {
      userMessageId: string;
    }): ProviderEventRouteModule.UnsentPrompt | undefined =>
      mockUnsentPrompts.has(target.userMessageId)
        ? {
            claimed: true,
            stopped: mockPressedStops.has(target.userMessageId),
            ...(mockPressedStops.has(target.userMessageId) && {
              pressed: true as const,
            }),
          }
        : undefined,
  };
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(actual),
      ...Object.getOwnPropertyDescriptors(overrides),
    },
  );
});
jest.mock('../canopy-runtime/daemon-chat-hosted-turn-settings', () => ({
  ...jest.requireActual<typeof HostedTurnSettingsModule>(
    '../canopy-runtime/daemon-chat-hosted-turn-settings',
  ),
  readHostedTurnSettings: (target: {
    chatId: string;
  }): Promise<HostedTurnSettingsModule.HostedTurnSettings> =>
    Promise.resolve(
      mockOpenChats.has(target.chatId)
        ? {
            status: 'read',
            stored: {},
            answered: ['sessionApprovalRules'],
            unreadable: [],
          }
        : { status: 'missing' },
    ),
}));
jest.mock('../services/main-hosted-send-checks', () => ({
  ...jest.requireActual<typeof MainHostedSendChecksModule>(
    '../services/main-hosted-send-checks',
  ),
  assertMainHostedSendAdmitted: (): Promise<void> =>
    mockMainAdmissionError
      ? Promise.reject(mockMainAdmissionError)
      : Promise.resolve(),
}));
jest.mock('../lib/auth-preflight', () => ({
  ...jest.requireActual<typeof AuthPreflightModule>('../lib/auth-preflight'),
  assertTurnAuthDependencies: ({
    target,
  }: AuthPreflightModule.TurnAuthPreflightInput): Promise<void> =>
    mockAskTurn('sign-in', target.chatId),
}));
jest.mock('../lib/model-gateway-turn', () => ({
  ...jest.requireActual<typeof ModelGatewayTurnModule>(
    '../lib/model-gateway-turn',
  ),
  assertTurnModelGatewayRoute: (
    ...[, , owner]: Parameters<
      typeof ModelGatewayTurnModule.assertTurnModelGatewayRoute
    >
  ): Promise<void> => {
    mockGatewayAsks.push({ owner, created: mockStoredCreates.size });
    return mockAskTurn('gateway');
  },
}));
jest.mock('../agent-runs/background-service-refusal', () => ({
  ...jest.requireActual<typeof BackgroundServiceRefusalModule>(
    '../agent-runs/background-service-refusal',
  ),
  assertBackgroundServiceReachable: (): Promise<void> => mockAskTurn('service'),
}));
let mockBotPolicy:
  | 'person'
  | 'authorized'
  | 'denied'
  | 'unavailable'
  | 'unknown'
  | undefined;
const HOOK_BOT: BotId = `bot_${'0'.repeat(26)}`;
const mockBotReads: string[] = [];
jest.mock('../bots/bot-modes-rollout', () => ({
  ...jest.requireActual<typeof BotModesRolloutModule>(
    '../bots/bot-modes-rollout',
  ),
  isBotModesEnabled: (): boolean => mockBotPolicy !== undefined,
  isBotModesShellEnabled: (): boolean => mockBotPolicy !== undefined,
}));
jest.mock('../bots/bot-services-runtime', () => {
  const actual = jest.requireActual<typeof BotServicesRuntimeModule>(
    '../bots/bot-services-runtime',
  );
  return {
    ...actual,
    assertBotTurnHomeAvailable: (projectId: string): Promise<BotId> =>
      mockBotPolicy === undefined
        ? actual.assertBotTurnHomeAvailable(projectId)
        : Promise.resolve(HOOK_BOT),
  };
});
jest.mock('../bots/bot-owner-scope', () => {
  const actual = jest.requireActual<typeof BotOwnerScopeModule>(
    '../bots/bot-owner-scope',
  );
  return {
    ...actual,
    readBotModeContext: (
      ...args: Parameters<typeof actual.readBotModeContext>
    ): ReturnType<typeof actual.readBotModeContext> =>
      mockBotPolicy === undefined
        ? actual.readBotModeContext(...args)
        : Promise.resolve({ kind: 'personal' }),
  };
});
jest.mock('../lib/daemon-bots-route', () => {
  const actual = jest.requireActual<typeof DaemonBotsRouteModule>(
    '../lib/daemon-bots-route',
  );
  return {
    ...actual,
    getBotSettingsInDaemon: async (
      params: Parameters<typeof actual.getBotSettingsInDaemon>[0],
    ): Promise<
      Pick<Awaited<ReturnType<typeof actual.getBotSettingsInDaemon>>, 'botMode'>
    > => {
      if (mockBotPolicy === undefined)
        return actual.getBotSettingsInDaemon(params);
      mockBotReads.push(params.botId);
      if (mockBotPolicy === 'unavailable') throw mockUnavailable();
      return {
        botMode: mockBotPolicy === 'authorized' ? 'autopilot' : 'read-only',
      };
    },
  };
});
jest.mock('../agents/work-owner', () => ({
  ...jest.requireActual<typeof WorkOwnerModule>('../agents/work-owner'),
  prepareSessionWorkOwner: (session: {
    chatId: string;
    executionContext?: string;
  }): { owner: Promise<unknown>; commit: () => boolean } => ({
    owner: Promise.resolve(mockSessionOwner(session.executionContext)),
    commit: (): boolean => {
      mockWorkOwners.set(session.chatId, session.executionContext);
      return true;
    },
  }),
  captureSessionWorkOwner: (session: {
    chatId: string;
    executionContext?: string;
  }): void => {
    mockWorkOwners.set(session.chatId, session.executionContext);
  },
  resolveWorkOwner: (_target: unknown, context: unknown): Promise<unknown> =>
    new Promise((resolve) => {
      resolve(mockOwnerOf(context));
    }),
  resolveSessionWorkOwner: (session: { chatId: string }): Promise<unknown> =>
    Promise.resolve(mockSessionOwner(mockWorkOwners.get(session.chatId))),
}));
jest.mock('../services/background-execution-context', () => ({
  ...jest.requireActual<typeof BackgroundContextModule>(
    '../services/background-execution-context',
  ),
  accountMayRunIn: (context: { organizationId?: string }): Promise<boolean> =>
    Promise.resolve(
      context.organizationId === undefined ||
        mockMemberships === undefined ||
        mockMemberships.includes(context.organizationId),
    ),
}));
jest.mock('../lib/workspace-context-service', () => {
  const actual = jest.requireActual<typeof WorkspaceContextServiceModule>(
    '../lib/workspace-context-service',
  );
  return {
    ...actual,
    getWorkspaceContextService: (): unknown => ({
      ...actual.getWorkspaceContextService(),
      accountId: (): string | null => (mockSignedIn ? 'account-1' : null),
    }),
  };
});
jest.mock('../models/fresh-pin-harness', () => ({
  ...jest.requireActual<typeof FreshPinHarnessModule>(
    '../models/fresh-pin-harness',
  ),
  resolveFreshPinHarness: (
    ...args: Parameters<typeof FreshPinHarnessModule.resolveFreshPinHarness>
  ): ReturnType<typeof FreshPinHarnessModule.resolveFreshPinHarness> =>
    mockAssignedHarness ?? mockLoadedPins.resolveFreshPinHarness(...args),
}));
jest.mock('../canopy-runtime/daemon-chat-scope-context-route', () => ({
  ...jest.requireActual<typeof ScopeContextRouteModule>(
    '../canopy-runtime/daemon-chat-scope-context-route',
  ),
  setDaemonChatExecutionContext: (
    _scope: unknown,
    id: string,
    account: string,
    _fences: unknown,
    _beforePublish: unknown,
    _deadline: string,
    intent?: 'hookStart',
  ): Promise<void> => {
    const stored = mockStoredAccounts.get(id);
    if (intent === 'hookStart' && stored !== undefined && stored !== account)
      return Promise.reject(new Error('The chat account changed.'));
    mockStoredAccounts.set(id, account);
    return Promise.resolve();
  },
}));
jest.mock('../terminal/daemon-claude-terminal-chat-route', () => ({
  ...jest.requireActual<typeof TerminalChatRouteModule>(
    '../terminal/daemon-claude-terminal-chat-route',
  ),
  readClaudeTerminalChatOnDaemon: (
    target: { chatId: string },
    selection?: { includeHookPrompt?: boolean },
  ): Promise<unknown> => {
    const session = mockTerminalSessions.get(target.chatId);
    return Promise.resolve(
      selection?.includeHookPrompt
        ? (session ?? {})
        : { state: session?.state },
    );
  },
}));
jest.mock('../services/chat-service', () => ({
  ...jest.requireActual<typeof ChatServiceModule>('../services/chat-service'),
  dispatchLocalWorktreeChatMessage: async (
    request: Record<string, unknown> & {
      projectId: string;
      worktreeId: string;
      chatId: string;
      userMessageId: string;
    },
    _canCommit: unknown,
    _remoteSend: unknown,
    _startNowOnly: unknown,
    hostFeature: string | undefined,
    _hosted: unknown,
    _accountProxyPin: unknown,
    account: string | undefined,
  ): Promise<void> => {
    const { chatSendAdmissionCheck, ChatSendAdmissionRefusedError } =
      jest.requireActual<typeof ChatSendAdmissionModule>(
        '../services/chat-send-admission',
      );
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const id = request.userMessageId;
    const fault =
      mockMainFault && mockMainFault.times > 0 ? mockMainFault.kind : undefined;
    if (mockMainFault) mockMainFault.times -= 1;
    const dead = (): Promise<never> => new Promise<never>(() => undefined);
    mockMainDispatches.push({
      request,
      hostFeature,
      owner: mockWorkOwners.get(request.chatId),
      account,
      workOwner: mockSessionOwner(mockWorkOwners.get(request.chatId)),
    });
    if (mockMainDispatchError) throw mockMainDispatchError;
    if (fault === 'dies_before_send') return dead();
    if (mockUnconfirmedPrompts.has(id))
      throw new Error('This message may still be waiting.');
    const earlier = mockHostedPrompts.get(id);
    const first = mockMainDispatches.find(
      ({ request: sent }) =>
        sent.projectId === request.projectId &&
        sent.worktreeId === request.worktreeId &&
        sent.chatId === request.chatId &&
        sent.userMessageId === id,
    );
    if (
      earlier === 'settled' ||
      (earlier !== undefined &&
        hostFeature === 'hook-chat' &&
        mockRequestKey(first?.request.botModeOrigins) !==
          mockRequestKey(request.botModeOrigins))
    ) {
      const { replayNotSent } = jest.requireActual<
        typeof DaemonChatSendLaunchModule
      >('../canopy-runtime/daemon-chat-send-launch');
      throw replayNotSent('unknown');
    }
    if (earlier === undefined) mockHostedPrompts.set(id, 'stored');
    if (fault === 'dies_after_send') return dead();
    if (fault === 'send_reply_lost') throw new CanopyOutcomeUnknownError();
    if (hostFeature && earlier === 'claimed') return;
    if (fault === 'setup_failed' || fault === 'setup_cancelled') {
      mockUnsentPrompts.add(id);
      if (fault === 'setup_failed' && hostFeature)
        throw new MockOperationError({
          kind: 'failed_precondition',
          message: "Couldn't send the message because Git setup failed.",
          details: { reason: 'withdrawn', setup: 'failed' },
          retry: { kind: 'never' },
        });
      return;
    }
    if (fault === 'withdrawal_unconfirmed') {
      mockUnconfirmedPrompts.add(id);
      return;
    }
    mockHostedPrompts.set(id, 'claimed');
    if (fault === 'dies_after_claim') return dead();
    if (fault === 'claim_away' || fault === 'claim_timed_out') {
      mockUnsentPrompts.add(id);
      throw fault === 'claim_away' ? mockUnavailable() : mockTimedOut();
    }
    if (fault === 'claim_reply_lost') {
      mockUnsentPrompts.add(id);
      throw new CanopyOutcomeUnknownError();
    }
    if (fault === 'claim_unconfirmed') {
      mockUnconfirmedPrompts.add(id);
      const { MainHostedForwardAbortedError } = jest.requireActual<
        typeof MainHostedTurnModule
      >('../canopy-runtime/daemon-chat-main-hosted-turn');
      throw new MainHostedForwardAbortedError(
        'claim',
        new CanopyOutcomeUnknownError(),
      );
    }
    mockBeforeMainTurn?.();
    const refusal = chatSendAdmissionCheck(request)?.({
      approvalMode: undefined,
    });
    if (refusal !== undefined) {
      mockUnsentPrompts.add(id);
      throw new ChatSendAdmissionRefusedError(refusal);
    }
    if (fault === 'stopped' || fault === 'stopped_by_run') {
      mockUnsentPrompts.add(id);
      if (fault === 'stopped') mockPressedStops.add(id);
      const { MainHostedSendStoppedError } = jest.requireActual<
        typeof ProviderEventRouteModule
      >('../canopy-runtime/daemon-chat-provider-event-route');
      throw new MainHostedSendStoppedError(true);
    }
    mockMainRuns.push(request);
    if (fault === 'fails_after_prompt')
      throw new Error('The turn stopped: the daemon did not take its output.');
  },
}));
jest.mock('../canopy-runtime/settings-agent-variables', () => ({
  variablesNeedApp: (): Promise<boolean> =>
    Promise.resolve(mockMissesVariables),
  daemonSendsOlderThan: (): Promise<boolean> =>
    mockReadsHookVersion
      ? Promise.resolve(false)
      : Promise.reject(new Error('Version unread')),
}));
jest.mock('../lib/resolve-worktree', () => {
  const actual = jest.requireActual<typeof ResolveWorktreeModule>(
    '../lib/resolve-worktree',
  );
  return {
    ...actual,
    resolveWorktreeCwd: (): string => '/host/only/w',
  };
});
jest.mock('../lib/workspace-registry', () => {
  const actual = jest.requireActual<typeof WorkspaceRegistryModule>(
    '../lib/workspace-registry',
  );
  return {
    ...actual,
    getWorkspaceType: (
      projectId: string,
    ): ReturnType<typeof actual.getWorkspaceType> =>
      projectId === 'p' ? 'single-repo' : projectId === 'cw' ? 'cowork' : null,
    isCoworkWorkspace: (projectId: string): boolean =>
      projectId === 'cw' || actual.isCoworkWorkspace(projectId),
    hasCompleteWorkspaceRegistryIndex: (): boolean => true,
  };
});
jest.mock('../lib/chat-snapshot-reader', () => ({
  desktopChatReader: (feature: string): unknown => ({ feature }),
  readChatSnapshot: (scope: {
    projectId: string;
    worktreeId: string;
  }): Promise<unknown> =>
    Promise.resolve({
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
      tabs: {
        items: [
          { chatId: 'open', kind: 'chat' },
          { chatId: 'archived', kind: 'chat', readOnly: true },
          ...[...mockOpenChats].map((id) => ({
            chatId: id,
            kind: 'chat',
            settings: { planMode: mockPlanChats.has(id) },
            facts: {
              userMessageCount: Number(
                mockSavedPrompts.has(id.replace(/^chat-hook-/, 'msg-hook-')),
              ),
            },
          })),
        ],
      },
      runtimeByChatId: {},
      queue: [],
    }),
}));
jest.mock('../lib/terminal-driven-chat', () => ({
  ...jest.requireActual<typeof TerminalDrivenChatModule>(
    '../lib/terminal-driven-chat',
  ),
  claudeTerminalTurnStates: (): Promise<() => undefined> =>
    Promise.resolve(() => undefined),
}));
const mockRevalidate = jest.fn<
  ReturnType<typeof RecoveryModule.revalidateQueuedHookWork>,
  Parameters<typeof RecoveryModule.revalidateQueuedHookWork>
>();
jest.mock('../canopy-runtime/desktop-runtime', () => ({
  getActiveDesktopRuntime: (): unknown => ({
    initiatedWork: mockRuntime.engine,
    hookChatClaims: mockRuntime.hookChatClaims,
    hookQueue: mockRuntime.hookQueue,
  }),
  getActiveDesktopRuntimeIfAccepting: (): unknown => ({
    initiatedWork: mockRuntime.engine,
  }),
}));
jest.mock('../lib/hook-recovery', () => ({
  hookPromptDigest: (text: string): string =>
    jest
      .requireActual<typeof RecoveryModule>('../lib/hook-recovery')
      .hookPromptDigest(text),
  readRecoveredChatAction: (
    ...args: Parameters<typeof RecoveryModule.readRecoveredChatAction>
  ): ReturnType<typeof RecoveryModule.readRecoveredChatAction> =>
    jest
      .requireActual<typeof RecoveryModule>('../lib/hook-recovery')
      .readRecoveredChatAction(...args),
  readWaitingHookActions: (
    ...args: Parameters<typeof RecoveryModule.readWaitingHookActions>
  ): ReturnType<typeof RecoveryModule.readWaitingHookActions> =>
    jest
      .requireActual<typeof RecoveryModule>('../lib/hook-recovery')
      .readWaitingHookActions(...args),
  readWorktreesAuthoritatively: (
    ...args: Parameters<typeof RecoveryModule.readWorktreesAuthoritatively>
  ): ReturnType<typeof RecoveryModule.readWorktreesAuthoritatively> =>
    jest
      .requireActual<typeof RecoveryModule>('../lib/hook-recovery')
      .readWorktreesAuthoritatively(...args),
  revalidateQueuedHookWork: (
    ...args: Parameters<typeof RecoveryModule.revalidateQueuedHookWork>
  ): ReturnType<typeof RecoveryModule.revalidateQueuedHookWork> =>
    mockRevalidate(...args),
}));
jest.mock('../lib/hook-shutdown', () => ({
  get hookShutdownSignal(): AbortSignal {
    return mockShutdown.signal;
  },
}));
jest.mock('../lib/hook-runner', () => ({
  resumedHookRunBody: jest.fn(),
  isHooksHeldForShutdown: (): boolean =>
    mockHooksHeld || mockShutdown.signal.aborted,
  launchDaemonHookAction: jest.fn(),
  notifyExternalActiveHookRunsChanged: jest.fn(),
  registerDaemonHookExecutor: jest.fn(),
  registerDaemonHookTeardown: jest.fn(),
  registerExternalActiveHookRunProvider: jest.fn(),
  serializeHookTargetExecution: (
    _target: unknown,
    run: () => Promise<unknown>,
  ): Promise<unknown> => run(),
}));
jest.mock('../services/hooks-service', () => ({
  resolveHookForRun: jest.fn(),
}));
jest.mock('../agents/user-supplied-credential', () => ({
  hasUserSuppliedProviderCredential: (): boolean => mockOwnKey,
  holdsClaudeSignInToken: (): boolean => mockAppToken,
}));
jest.mock('../agents/ai-credits-routing', () => ({
  __esModule: true,
  ...jest.requireActual<object>('../agents/ai-credits-routing'),
  resolveAiCreditsRoutingOverride: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../lib/workspace-persistence', () => ({
  readWorkspaceConfigDetailed: jest.fn(),
  readWorkspaceWorktreesDetailed: jest.fn(() =>
    Promise.resolve({ authority: 'ok', worktrees: [] }),
  ),
  readWorkspaceWorktrees: (): Promise<unknown[]> => Promise.resolve([]),
  readProjectPluginDefaults: (): Promise<undefined> =>
    Promise.resolve(undefined),
}));
jest.mock('../lib/window-send', () => ({
  sendToWindow: (
    _window: unknown,
    ...[channel, payload]:
      | ['chat:event', unknown]
      | ['hook:complete', HookCompleteEvent]
      | ['chat:hook-queue-removed', { queueId: string }]
      | ['chat:hook-tab-started', HookChatTabStartedEvent]
  ): boolean => {
    if (channel === 'chat:event') {
      mockChatEvents.push(payload);
      return true;
    }
    if (channel === 'hook:complete') {
      mockNotices.push(payload);
      return true;
    }
    if (channel === 'chat:hook-queue-removed') {
      const status =
        mockWatchRemoval === payload.queueId
          ? queueOperation(payload.queueId).then(
              (operation): OperationRecord['status'] => operation.status,
            )
          : undefined;
      mockRemovals.push({ queueId: payload.queueId, status });
      return true;
    }
    if (mockWindowGone) return false;
    mockStartedEvents.push(payload);
    return true;
  },
}));
jest.mock('../lib/chat-tab-dispatch-utils', () => ({}));
jest.mock('../lib/worktree-chat-turn', () => ({}));
jest.mock('../services/chat-queue-service', () => ({}));
jest.mock('../services/chat-state-service', () => ({
  getAdmittedChatStateService: (): null => null,
  getChatStateService: (): never => {
    throw new Error(
      'Storage write to chat_storage_v2 by electron_main refused: daemon_owned',
    );
  },
}));
let mockAnswersTabCommands = false;
const mockTabCommand = jest.fn().mockResolvedValue({ outcome: 'not_found' });
jest.mock(
  '../canopy-runtime/core-chat-command-adapter',
  () =>
    new Proxy(
      jest.requireActual<typeof CommandAdapterModule>(
        '../canopy-runtime/core-chat-command-adapter',
      ),
      {
        get: (actual, name): unknown =>
          name === 'dispatchTrustedChatCommand' && mockAnswersTabCommands
            ? (request: unknown): unknown => mockTabCommand(request)
            : Reflect.get(actual, name),
      },
    ),
);
jest.mock('../services/active-chat-input', () => ({
  notifyCanonicalChatStarted: (): Promise<void> => {
    mockChatStartedAfter.push(mockDaemonCalls.map((entry) => entry.operation));
    return Promise.resolve();
  },
}));
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
jest.mock('@canopy/core-runtime/node/agent/session', () => ({
  ...jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
  onAgentSessionHostPortConfigured: (
    ...[onValue, onReset]: Parameters<
      typeof AgentSessionModule.onAgentSessionHostPortConfigured
    >
  ): (() => void) => {
    const detach = jest
      .requireActual<typeof AgentSessionModule>(
        '@canopy/core-runtime/node/agent/session',
      )
      .onAgentSessionHostPortConfigured(onValue, onReset);
    mockSessionHostDetachers.add(() => {
      detach();
      onReset?.();
    });
    return detach;
  },
  getSession: (): undefined => undefined,
  hasActiveChatTurnsForWorktree: (
    projectId: string,
    worktreeId: string,
  ): boolean => mockActiveTargets.has(`${projectId}/${worktreeId}`),
  subscribeChatSessionActivity: (listener: () => void): (() => void) => {
    mockActivityListeners.add(listener);
    return (): void => {
      mockActivityListeners.delete(listener);
    };
  },
}));
jest.mock('../lib/memory-hold', () => ({
  MEMORY_RELEASE_STAGGER_MS: 2_000,
  isMemoryHoldActive: (): boolean => mockMemoryHeld,
  hasMemoryHoldEngaged: (): boolean => mockMemoryEngaged,
  subscribeMemoryHold: (listener: () => void): (() => void) => {
    mockMemoryListeners.add(listener);
    return (): void => {
      mockMemoryListeners.delete(listener);
    };
  },
}));
jest.mock('../lib/preferences-store', () => ({
  readPreferencesFileDetailed: async (): Promise<unknown> => {
    await mockBeforePrepare?.();
    return { preferences: mockPreferences, authority: 'ok' };
  },
  peekPreferencesLoadError: (): null => null,
  readPreferencesFile: (): Promise<PreferencesData> =>
    Promise.resolve(mockPreferences),
}));
const mockWorkspaceApprovals = (): object => ({
  version: 1,
  rules: [],
  ...(mockWorkspaceDefaultMode && { defaultMode: mockWorkspaceDefaultMode }),
});
jest.mock('../lib/approvals-persistence', () => ({
  readWorkspaceApprovals: (): Promise<unknown> =>
    Promise.resolve(mockWorkspaceApprovals()),
  readWorkspaceApprovalsResult: (): Promise<unknown> =>
    Promise.resolve({
      status: mockApprovalsUnreadable ? 'unreadable' : 'ok',
      file: mockWorkspaceApprovals(),
    }),
}));
jest.mock('../lib/workspace-approvals-manifest', () => ({
  readWorkspaceApprovalsManifest: (): Promise<unknown> =>
    Promise.resolve({ rules: [] }),
}));
jest.mock('../lib/sidebar-items', () => ({
  readAllSidebarItems: (): Promise<unknown> =>
    Promise.resolve({
      version: 1,
      items: [
        {
          id: 'p',
          name: 'Project',
          repoPath: '/tmp/project',
          color: '#000000',
          worktrees: [],
          collapsed: false,
          order: 0,
          type: 'single-repo',
        },
      ],
    }),
}));
jest.mock('../lib/configured-prompt-resolution', () => ({
  resolveConfiguredPrompt: (args: {
    prompt: string;
    worktreeId: string;
  }): Promise<unknown> => {
    mockPromptWorktreeIds.push(args.worktreeId);
    return Promise.resolve({
      prompt: args.prompt,
      fileReferences: mockFileReferences,
      referencedPluginSelections: mockReferencedPluginSelections,
    });
  },
}));
jest.mock('../integration/claude-terminal-session-service', () => ({
  getClaudeTerminalSessionService: (): unknown => ({
    setApprovalMode: (): Promise<void> => Promise.resolve(),
    launch: async (
      request: { chatId: string; initialPrompt?: string },
      options: {
        executionContext?: string;
        initialPromptOrigin: string;
        hookPromptMessageId?: string;
        pluginSelections?: unknown;
        approvalCeiling?: () => Promise<string>;
        beforeSpawn?: () => void;
      },
    ): Promise<unknown> => {
      mockTerminalRequests.push(request);
      const fault = mockTerminalFault;
      mockTerminalFault = undefined;
      const { executionContext, initialPromptOrigin } = options;
      const launched: MainPromptTerminalLaunch = {
        request,
        executionContext,
        workOwner: mockSessionOwner(mockWorkOwners.get(request.chatId)),
        initialPromptOrigin,
        ceiling: undefined,
        pluginSelections: options.pluginSelections,
      };
      mockTerminalLaunches.push(launched);
      if (fault === 'window_came_first')
        return { initialPromptSubmitted: false };
      if (fault === 'dies_before_session')
        return new Promise<never>(() => undefined);
      const sessionKey = 'session-' + mockTerminalLaunches.length;
      const hookTerminalPrompt =
        options.hookPromptMessageId && fault !== 'legacy_starting'
          ? {
              messageId:
                fault === 'other_prompt'
                  ? 'other'
                  : options.hookPromptMessageId,
              sessionKey,
              handedOver: false,
            }
          : undefined;
      mockTerminalSessions.set(request.chatId, {
        state: { turnState: 'starting', sessionKey },
        hookTerminalPrompt,
      });
      if (
        fault === 'dies_after_prepare' ||
        fault === 'legacy_starting' ||
        fault === 'other_prompt'
      )
        return new Promise<never>(() => undefined);
      if (fault === 'signed_out') throw new Error('Sign in to Claude first.');
      launched.ceiling = await options.approvalCeiling?.();
      mockDuringTerminalLaunch?.();
      if (hookTerminalPrompt) hookTerminalPrompt.handedOver = true;
      if (fault === 'superseded_before_spawn') {
        const { HookTerminalLaunchSupersededError } =
          await import('../terminal/hook-terminal-launch-error');
        throw new HookTerminalLaunchSupersededError();
      }
      options.beforeSpawn?.();
      mockTerminalRuns.push(request.initialPrompt ?? '');
      if (fault === 'dies_after_start')
        return new Promise<never>(() => undefined);
      if (fault === 'start_unanswered') throw new Error('socket hang up');
      mockAfterTerminalStart?.();
      return { initialPromptSubmitted: true };
    },
    cleanup: (request: { chatId: string }): Promise<void> => {
      mockTerminalCleanups.push(request.chatId);
      return Promise.resolve();
    },
  }),
}));
jest.mock('../feature-flags', () => ({
  getFeatureFlagService: (): unknown => ({ isEnabled: (): boolean => true }),
}));
jest.mock('../observability', () => ({
  getObservabilityService: (): unknown => ({ completeChatTurn: jest.fn() }),
}));

function preferences(): PreferencesData {
  const base = {
    defaultWorktreeProvider: 'codex',
    defaultWorktreeModelByProvider: {
      claude: { model: 'claude-sonnet-4-6', thinkingLevel: 'high' },
      codex: { model: 'gpt-5.5', thinkingLevel: 'medium' },
      ollama: null,
    },
    approvalDefaults: { worktree: 'ask', cowork: 'ask', appAdvisor: 'ask' },
    defaultChatInterfaceMode: 'canopy',
    scriptTimeoutMinutes: 5,
  };
  return standIn<PreferencesData>(base);
}

const LOCAL_MODEL = {
  id: 'ollama-qwen3',
  rawModelId: 'qwen3',
  label: 'Qwen 3',
  show: { capabilities: ['completion', 'tools'] },
};

let replayPlaceholders: typeof PlaceholderModule.replayHookChatPlaceholders;
let dir: string;
let hookChat: typeof HookChatModule;
let models: typeof SharedTypes;
let offerModels: ((types: typeof SharedTypes) => void) | undefined;
let hasWaitingHookChat: typeof HookChatWaitingModule.hasWaitingHookChat;
let stopFromComposer: typeof SendLaunchModule.stopDaemonLaunchedTurn;
let daemonCommits: typeof DaemonChatCommitsModule;
let controlsRoute: typeof ChatControlsRouteModule;
let chatHost: HookQueueHost;
let controls: HookQueueChatControls;

interface ApprovalSetter {
  apply: ApprovalRoute.ApprovalModeApplier;
  route: typeof ApprovalRoute.setApprovalModeInDaemon;
  live: typeof LiveApprovalModes;
}
let approvals: ApprovalSetter;
function readApprovalSetter(): ApprovalSetter {
  const setter = jest.spyOn(
    jest.requireActual<typeof ApprovalsIpc>('../ipc/approvals'),
    'setApprovalModeSetter',
  );
  const { registerChatHandlers } =
    jest.requireActual<typeof ChatIpc>('../ipc/chat');
  Reflect.apply(registerChatHandlers, undefined, [
    {
      getMainWindow: (): null => null,
      getAppAdvisorWindow: (): null => null,
    },
    {
      dispatcher: {
        daemonChatStatePort: {
          getState: (): Promise<{ tabsFile: { tabs: never[] } }> =>
            Promise.resolve({ tabsFile: { tabs: [] } }),
        },
      },
    },
  ]);
  const apply = setter.mock.calls.at(-1)?.[0];
  if (!apply) throw new Error('No approval mode setter was registered.');
  return {
    apply,
    route: jest.requireActual<typeof ApprovalRoute>(
      '../canopy-runtime/daemon-approvals-route',
    ).setApprovalModeInDaemon,
    live: jest.requireActual<typeof LiveApprovalModes>(
      '../approvals/live-approval-modes',
    ),
  };
}

function loadChat(withApprovals = false): void {
  mockAnswersTabCommands = withApprovals;
  for (const detach of mockSessionHostDetachers) detach();
  mockSessionHostDetachers.clear();
  mockActivityListeners.clear();
  mockMemoryListeners.clear();
  let registered: HookQueueHost | undefined;
  const registerHost = mockRuntime.hookQueue.registerHost.bind(
    mockRuntime.hookQueue,
  );
  const registerSpy = jest
    .spyOn(mockRuntime.hookQueue, 'registerHost')
    .mockImplementation((kind, host) => {
      if (kind === 'chat') registered = host;
      registerHost(kind, host);
    });
  try {
    jest.isolateModules(() => {
      jest
        .requireActual<typeof PathsModule>('../lib/paths')
        .installDesktopWorktreeRowSource();
      const types = jest.requireActual<typeof SharedTypes>(
        '@canopy/desktop-shared/types',
      );
      models = types;
      types.initClaudeModels([{ id: 'claude-sonnet-4-6', label: 'Sonnet' }]);
      types.initCodexModels([
        { id: 'gpt-5.5', label: 'GPT 5.5' },
        { id: 'gpt-5.4', label: 'GPT 5.4' },
      ]);
      types.initOllamaModels([LOCAL_MODEL]);
      offerModels?.(types);
      mockLoadedPins = jest.requireActual<typeof FreshPinHarnessModule>(
        '../models/fresh-pin-harness',
      );
      jest
        .requireActual<typeof DaemonChatWorkModule>(
          '../canopy-runtime/daemon-chat-work',
        )
        .setDaemonChatWorkSourceForTests({
          hostsChats: () => true,
          routesToDaemon: () => true,
          runningWork: ({ worktreeId }) =>
            Promise.resolve({
              runningChatIds: mockDaemonTurns.get(worktreeId) ?? [],
              backgroundWorkChatIds: [],
            }),
          queuedChats: () => Promise.resolve([]),
          runnableQueuedChats: () => Promise.resolve([]),
          startingTurns: ({ worktreeId }) =>
            Promise.resolve({
              runningChatIds: mockDaemonTurns.get(worktreeId) ?? [],
              backgroundWorkChatIds: [],
              launchingChatIds: [],
              anyChatLaunching: false,
            }),
          savedHookChats: () =>
            jest
              .requireActual<typeof HookQueueRouteModule>(
                '../canopy-runtime/daemon-hook-queue-route',
              )
              .listOpenHookChats(mockRuntime.operations),
        });
      daemonCommits = jest.requireActual<typeof DaemonChatCommitsModule>(
        '../canopy-runtime/daemon-chat-commits',
      );
      stopFromComposer = jest.requireActual<typeof SendLaunchModule>(
        '../canopy-runtime/daemon-chat-send-launch',
      ).stopDaemonLaunchedTurn;
      hookChat = jest.requireActual<typeof HookChatModule>('../lib/hook-chat');
      if (withApprovals) approvals = readApprovalSetter();
      ({ hasWaitingHookChat } = jest.requireActual<
        typeof HookChatWaitingModule
      >('../lib/hook-chat-waiting'));
      controlsRoute = jest.requireActual<typeof ChatControlsRouteModule>(
        '../canopy-runtime/daemon-hook-queue-chat-controls-route',
      );
      const placeholders = jest.requireActual<typeof PlaceholderModule>(
        '../lib/hook-chat-placeholders',
      );
      replayPlaceholders = placeholders.replayHookChatPlaceholders;
    });
    hookChat.registerHookChatQueueHost(() => null);
  } finally {
    registerSpy.mockRestore();
  }
  if (!registered) throw new Error('No hook chat host was registered.');
  const host = registered;
  chatHost = host;
  controls = new HookQueueChatControls({
    operations: mockRuntime.operations,
    payloads: new HookQueuePayloadStore({
      directory: (): string => join(dir, 'hook-queue'),
      writeFileAtomically: (path, text): Promise<void> => writeFile(path, text),
      quarantine: (path): Promise<void> =>
        rename(path, `${path}.damaged-${Date.now()}`),
    }),
    queue: mockRuntime.hookQueue,
    checkoutDir: (): Promise<string | null> => Promise.resolve('/project'),
    host: {
      forceStart: (ref): Promise<{ forced: boolean }> =>
        host.forceStart?.(ref) ?? Promise.resolve({ forced: false }),
      syncChatEdit: (ref, update): Promise<{ applied: boolean }> =>
        Promise.resolve({
          applied: host.syncChatEdit?.(ref, update) ?? false,
        }),
    },
  });
}
async function hookRun(
  pullRequest?: { repository: string; number: number },
  status: 'queued' | 'running' = 'running',
): Promise<HookRun> {
  const run = await mockRuntime.operations.admit({
    kind: 'core.initiatedWork.run',
    status,
    origin: {
      kind: 'hook',
      sourceId: 'project:pr:create',
      context: {
        triggerName: 'pr:create',
        target: 'project',
        invocation: 'automatic',
        projectOwner: { kind: 'personal' },
        ...(pullRequest && { pullRequest }),
      },
    },
    owner: { kind: 'principal', id: 'local' },
    scope: { workspaceId: 'p', worktreeId: 'w' },
  });
  return { operationId: run.operation.operationId, actionIndex: 0 };
}
async function queueOperation(queueId: string): Promise<OperationRecord> {
  const listed = await mockRuntime.operations.list({
    kinds: ['core.initiatedWork.queuedHookChat'],
    limit: 50,
  });
  const found = listed.items.find(
    (operation) => operation.receipt.idempotencyKey === queueId,
  );
  if (!found) throw new Error('Queue operation missing');
  return found;
}
const SETTLE_TIMEOUT_MS = 20_000;
async function until(
  check: () => boolean | Promise<boolean>,
  label = 'the hook queue',
  timeoutMs = SETTLE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error(`Hook queue did not settle: waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}
const RESTART_CASE_TIMEOUT_MS = 60_000;
jest.setTimeout(RESTART_CASE_TIMEOUT_MS);
async function restart(
  which: 'main' | 'both' = 'main',
  withApprovals = false,
): Promise<void> {
  if (which === 'both')
    for (const [id, state] of mockHostedPrompts)
      if (state === 'stored') mockHostedPrompts.set(id, 'settled');
  reopen(withApprovals);
  await mockRuntime.operations.whenReconciled();
  await mockRuntime.hookQueue.sweep();
}
function reopen(withApprovals = false): void {
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  mockUnsentPrompts.clear();
  mockUnconfirmedPrompts.clear();
  mockPressedStops.clear();
  mockWorkOwners.clear();
  loadChat(withApprovals);
}
function clearActivity(): void {
  mockActiveTargets.clear();
  for (const listener of mockActivityListeners) listener();
}
async function finished(run: HookRun, folder?: string): Promise<void> {
  await until(
    async () => (await record(run)).status === 'completed',
    'the hook chat to start',
  );
  await until(
    () => !existsSync(savedPath(run, folder)),
    'its saved entry to go',
  );
}
function queueId(identity: HookRun): string {
  return `queued-hook-${identity.operationId}-${identity.actionIndex}`;
}
function chatId(identity: HookRun): string {
  return `chat-hook-${identity.operationId}-${identity.actionIndex}`;
}
const LEGACY_UUID = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
const legacyRow = {
  uuid: LEGACY_UUID,
  displayName: 'renamed',
  storageKey: 'w',
  branchName: 'feature',
  createdAt: '2026-11-05T10:00:00Z',
};
const manifestSnapshot = {
  authority: 'ok' as const,
  config: {
    version: 1 as const,
    type: 'multi-repo' as const,
    repos: [],
    alwaysShow: true,
  },
  ownerMalformed: false,
  memoryMalformed: false,
};
function configureHook(
  action: ChatHookAction,
  ...before: ChatHookAction[]
): void {
  const hook = {
    hookKey: 'project:pr:create',
    triggerName: 'pr:create' as const,
    label: 'PR created',
    target: 'project' as const,
    definitionSource: 'repo-canopy' as const,
    actions: [...before, action],
  };
  mockRevalidate.mockResolvedValue({
    status: 'valid',
    cwd: '/project',
    action,
    hook,
  });
  jest.mocked(resolveHookForRun).mockResolvedValue({
    cwd: '/project',
    workspaceId: 'p',
    repoStorageKey: 'project',
    hook,
  });
}
function setWorktrees(
  ...worktrees: Awaited<
    ReturnType<typeof readWorkspaceWorktreesDetailed>
  >['worktrees'][number][]
): void {
  jest
    .mocked(readWorkspaceWorktreesDetailed)
    .mockResolvedValue({ authority: 'ok', worktrees });
}
const recovery = (): typeof RecoveryModule =>
  jest.requireActual<typeof RecoveryModule>('../lib/hook-recovery');
async function ownProject(account: string): Promise<void> {
  jest
    .spyOn(await import('../lib/project-owner'), 'resolveProjectSavedOwner')
    .mockResolvedValue(
      account.startsWith('org:')
        ? { kind: 'organization', organizationId: account.slice('org:'.length) }
        : { kind: 'personal' },
    );
}

type HookChatLaunch = Parameters<typeof HookChatModule.launchHookChat>[0];
const HOOK_KEY = 'project:pr:create';
const HOOK_LAUNCH = {
  definitionSource: 'repo-canopy',
  projectId: 'p',
  worktreeId: 'w',
  prompt: 'Review',
  triggerName: 'pr:create',
  getWindow: () => null,
} as const;
const REVIEW: ChatHookAction = {
  type: 'chat',
  prompt: 'Review',
  model: 'gpt-5.5',
};
const CLAUDE_REVIEW: ChatHookAction = { ...REVIEW, model: 'claude-sonnet-4-6' };
const ROW = { ...legacyRow, uuid: 'w', storageKey: undefined };
const KEPT_PLUGINS = {
  collectionIds: ['kept'],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
} satisfies ChatTabPluginSelections;

async function checkHook(...actions: ChatHookAction[]): Promise<void> {
  configureHook(REVIEW);
  const hook = {
    hookKey: HOOK_KEY,
    triggerName: 'pr:create' as const,
    label: 'PR created',
    target: 'project' as const,
    definitionSource: 'repo-canopy' as const,
    actions,
  };
  jest.mocked(resolveHookForRun).mockResolvedValue({
    cwd: '/project',
    workspaceId: 'p',
    repoStorageKey: 'project',
    hook,
  });
  mockRevalidate.mockImplementation(recovery().revalidateQueuedHookWork);
  await ownProject('personal');
}
async function hookIs(
  actions: SharedTypes.HookAction[],
  definitionSource: SharedTypes.HookDescriptor['definitionSource'] = 'repo-canopy',
): Promise<void> {
  await checkHook(REVIEW);
  jest.mocked(resolveHookForRun).mockResolvedValue({
    cwd: '/project',
    workspaceId: 'p',
    repoStorageKey: 'project',
    hook: {
      hookKey: HOOK_KEY,
      triggerName: 'pr:create',
      label: 'PR created',
      target: 'project',
      definitionSource,
      actions,
    },
  });
}
function launch(
  identity: HookRun,
  action = REVIEW,
  options: Partial<HookChatLaunch> = {},
): Promise<HookChatModule.HookChatLaunchResult> {
  return hookChat.launchHookChat({
    ...HOOK_LAUNCH,
    identity,
    actions: [action],
    action,
    hookSource: {
      hookKey: HOOK_KEY,
      triggerName: 'pr:create',
      target: 'project',
      pause: 'enforce',
    },
    ...options,
  });
}
async function queued(
  action = REVIEW,
  options: Partial<HookChatLaunch> = {},
): Promise<HookRun> {
  await checkHook(action);
  holdWorktree();
  const run = await hookRun();
  expect(await launch(run, action, options)).toEqual({
    status: 'queued',
    queueId: queueId(run),
    chatId: chatId(run),
  });
  return run;
}
function holdWorktree(): void {
  mockActiveTargets = new Set(['p/w']);
}
function chatOf(run: HookRun): {
  projectId: string;
  worktreeId: string;
  chatId: string;
} {
  return { projectId: 'p', worktreeId: 'w', chatId: chatId(run) };
}
function record(run: HookRun): Promise<OperationRecord> {
  return queueOperation(queueId(run));
}
function savedPath(run: HookRun, folder = join(dir, 'hook-queue')): string {
  return join(folder, `${queueId(run)}.json`);
}
function saved(run: HookRun): {
  revision: number;
  payload: Record<string, SavedJson>;
} {
  const value: unknown = JSON.parse(readFileSync(savedPath(run), 'utf8'));
  return z
    .object({ revision: z.number(), payload: z.record(z.string(), z.json()) })
    .parse(value);
}
async function editSaved(
  run: HookRun,
  edit: Record<string, SavedJson>,
): Promise<void> {
  const { revision, payload } = saved(run);
  await mockRuntime.hookQueue.saveEdit({
    version: 1,
    kind: 'chat',
    queueId: queueId(run),
    runOperationId: run.operationId,
    actionIndex: run.actionIndex,
    revision: revision + 1,
    savedAt: new Date().toISOString(),
    payload: { ...payload, ...edit },
  });
}
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
const never = (): Promise<never> => new Promise(() => undefined);
function startedChats(): unknown[] {
  return mockMainRoute
    ? mockMainRuns.map((run) => run.chatId)
    : mockDaemonCalls
        .filter(({ operation }) => operation === 'core.chat.message.send')
        .map(({ params }) => params.chatId);
}
async function cancelFromPortal(run: HookRun): Promise<void> {
  const { operationId } = await record(run);
  await mockRuntime.operations.cancel(operationId, {
    requestedBy: 'portal-client',
    reason: 'stop',
  });
}
const WINDOW_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop' as const,
  grants: ['core.chat.read' as const, 'core.chat.write' as const],
};
async function launchRebase({
  model = 'gpt-5.5',
  open = true,
  caller = WINDOW_CALLER,
}: {
  model?: string;
  open?: boolean;
  caller?: typeof WINDOW_CALLER;
} = {}): Promise<{ chatId: string }> {
  const types = await import('@canopy/desktop-shared/types');
  types.initClaudeModels([{ id: 'claude-sonnet-4-6', label: 'Sonnet' }]);
  types.initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
  const { launchRebaseResolutionChat } =
    await import('../lib/rebase-resolution-chat');
  const window = { isDestroyed: (): boolean => false };
  const launched: unknown = await Reflect.apply(
    launchRebaseResolutionChat,
    undefined,
    [
      {
        projectId: 'p',
        worktreeId: 'w',
        prefs: { ...preferences(), agentRebaseResolutionModel: model },
        context: {
          kind: 'rebase_conflict',
          repoName: 'canopy',
          branchName: 'feature/x',
          repoPath: '/host/only/w',
          errorMessage: 'CONFLICT (content)',
        },
        getWindow: () => (open ? window : null),
        caller,
      },
    ],
  );
  return z.object({ chatId: z.string() }).parse(launched);
}

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(readWorkspaceConfigDetailed)
    .mockReset()
    .mockResolvedValue(manifestSnapshot);
  jest
    .mocked(readWorkspaceWorktreesDetailed)
    .mockReset()
    .mockResolvedValue({
      authority: 'ok',
      worktrees: [{ ...legacyRow, uuid: 'w' }],
    });
  dir = mkdtempSync(join(tmpdir(), 'hook-chat-durability-'));
  mockRuntime = createTestInitiatedWork(dir);
  mockStartedEvents.length = 0;
  mockWatchRemoval = undefined;
  mockRemovals.length = 0;
  mockTerminalRequests.length = 0;
  mockActiveTargets = new Set(['p/w']);
  mockDaemonTurns.clear();
  mockMemoryHeld = false;
  mockMemoryEngaged = false;
  mockWindowGone = false;
  mockPairingGuard.mockReset();
  mockPreferences = preferences();
  mockFileReferences = undefined;
  mockReferencedPluginSelections = undefined;
  mockPromptWorktreeIds.length = 0;
  mockBeforePrepare = undefined;
  mockOwnKey = false;
  mockAppToken = false;
  mockMissesVariables = false;
  mockReadsHookVersion = false;
  mockWorkspaceDefaultMode = undefined;
  mockApprovalsUnreadable = false;
  mockServiceRevisions.clear();
  mockBotPolicy = undefined;
  mockBotReads.length = 0;
  mockTabCommand.mockReset().mockResolvedValue({ outcome: 'not_found' });
  mockWorkerRoot = { id: 'root-w' };
  mockCreateOutcome = 'applied';
  mockCreateReason = undefined;
  mockSendError = undefined;
  mockLaunchDisposition = 'accepted';
  mockSplitLocked = false;
  mockOnCreate = undefined;
  mockMainRoute = false;
  mockPolicyTier = 1;
  mockMainDispatches.length = 0;
  mockMainRuns.length = 0;
  mockHostedPrompts.clear();
  mockUnsentPrompts.clear();
  mockUnconfirmedPrompts.clear();
  mockPressedStops.clear();
  mockOffersServed = undefined;
  mockWorkOwners.clear();
  mockWorkspaceOwner = 'named';
  mockOwnerAtTurn = undefined;
  mockMemberships = undefined;
  mockSignedIn = true;
  mockAssignedHarness = undefined;
  mockStoredAccounts.clear();
  mockTerminalLaunches.length = 0;
  mockTerminalRuns.length = 0;
  mockTerminalCleanups.length = 0;
  mockTerminalSessions.clear();
  mockTerminalFault = undefined;
  mockDuringTerminalLaunch = undefined;
  mockAfterTerminalStart = undefined;
  mockMainFault = undefined;
  mockMainDispatchError = undefined;
  mockMainAdmissionError = undefined;
  mockTurnRefusal = undefined;
  mockGatewayAsks.length = 0;
  mockBeforeMainTurn = undefined;
  mockHooksHeld = false;
  mockShutdown = new AbortController();
  mockDaemonCalls.length = 0;
  mockChatEvents.length = 0;
  mockStoredCreates.clear();
  mockStoredSends.clear();
  mockSavedPrompts.clear();
  mockCancelledPrompts.clear();
  mockLaunchSplitLocked = false;
  mockTurnsRun.length = 0;
  mockOpenChats.clear();
  mockPlanChats.clear();
  mockFault = undefined;
  mockLoggedErrors.length = 0;
  mockWarnings.length = 0;
  mockNotices.length = 0;
  mockChatStartedAfter.length = 0;
  jest.mocked(resolveHookForRun).mockResolvedValue({
    cwd: '/project',
    workspaceId: 'p',
    repoStorageKey: 'project',
    hook: {
      hookKey: 'project:pr:create',
      triggerName: 'pr:create',
      label: 'PR created',
      target: 'project',
      definitionSource: 'repo-canopy',
      actions: [{ type: 'chat', prompt: 'Review' }],
    },
  });
  mockRevalidate.mockResolvedValue({
    status: 'valid',
    cwd: '/project',
    action: { type: 'chat', prompt: 'Review' },
    hook: {
      hookKey: 'project:pr:create',
      triggerName: 'pr:create',
      label: 'PR created',
      target: 'project',
      definitionSource: 'repo-canopy',
      actions: [{ type: 'chat', prompt: 'Review' }],
    },
  });
  loadChat();
});
afterEach(() => {
  mockRuntime.operations.close();
  rmSync(dir, { recursive: true, force: true });
  if (process.env.CANOPY_DATA_DIR)
    rmSync(join(process.env.CANOPY_DATA_DIR, 'agent-secrets'), {
      recursive: true,
      force: true,
    });
  jest.restoreAllMocks();
});

const mainPromptHarness: Parameters<typeof registerMainPromptRouteSuite>[0] = {
  calls: () => mockDaemonCalls,
  mainDispatches: () => mockMainDispatches,
  mainRuns: () => mockMainRuns,
  payWithOwnKey: (): void => {
    mockOwnKey = true;
  },
  payWithAppToken: (): void => {
    mockAppToken = true;
  },
  missVariables: (): void => {
    mockMissesVariables = true;
  },
  inheritPlugins: (pluginSelections): void => {
    mockPreferences = {
      ...preferences(),
      globalPluginSelections: pluginSelections,
    };
  },
  chatErrors: () =>
    mockChatEvents.flatMap((event) => {
      const shown = z
        .object({
          data: z.object({ type: z.literal('error'), error: z.string() }),
        })
        .safeParse(event);
      return shown.success ? [shown.data.data.error] : [];
    }),
  notices: () =>
    mockNotices.map((event) => buildHookCompletionToast(event)?.message),
  openWindow: () => replayPlaceholders(null),
  useMainRoute: (): void => {
    mockMainRoute = true;
    mockOffersServed = true;
  },
  serveOffers: (served): void => {
    mockOffersServed = served;
  },
  setWorkspaceDefaultMode: (mode): void => {
    mockWorkspaceDefaultMode = mode;
  },
  onCreate: (run): void => {
    mockOnCreate = run;
  },
  beforeMainTurn: (run): void => {
    mockBeforeMainTurn = run;
  },
  movePolicy: (): void => {
    mockPolicyTier += 1;
  },
  setFault: (fault): void => {
    mockFault = fault && { ...fault };
  },
  setMainFault: (kind, times = 1): void => {
    mockMainFault = { kind, times };
  },
  setMainDispatchError: (error): void => {
    mockMainDispatchError = error;
  },
  setMainAdmissionError: (error): void => {
    mockMainAdmissionError = error;
  },
  holdWorktree: (): void => {
    mockActiveTargets = new Set(['p/w']);
  },
  releaseWorktree: clearActivity,
  runIdentity: hookRun,
  launchHookChat: (identity, action) =>
    hookChat.launchHookChat({
      ...HOOK_LAUNCH,
      identity,
      actions: [{ type: 'chat', prompt: 'Review', ...action }],
      action: { type: 'chat', prompt: 'Review', ...action },
    }),
  storeSecrets: (contents): void => {
    const folder = join(process.env.CANOPY_DATA_DIR ?? dir, 'agent-secrets');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'chat-secrets.json'), contents);
  },
  mainReason: async (source, tab, projectId = 'p') => {
    const { mainPromptMainReason } =
      await import('../lib/main-prompt-daemon-turn');
    return mainPromptMainReason(
      {
        projectId,
        worktreeId: 'w',
        tab: {
          id: 'chat-reason',
          title: 'Reason',
          createdAt: '2026-12-26T00:00:00.000Z',
          messages: [],
          model: 'claude-sonnet-4-6',
          providerType: 'claude',
          executionHarness: 'claude',
          executionContext: 'personal',
          deferredToolsAllowed: false,
          ...tab,
        },
      },
      source,
    );
  },
  setQueuedHookChatTools: (identity, allowed): void => {
    hookChat.updateQueuedHookChatPluginSelections({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
      deferredToolsAllowed: allowed,
    });
  },
  launchRebaseChat: (model) => launchRebase({ model }),
  restart: (which) => restart(which),
  finished: (identity) => finished(identity),
  queueStatus: async (identity) =>
    (await queueOperation(queueId(identity))).status,
  until: (check, label) => until(check, label),
  restartTimeoutMs: RESTART_CASE_TIMEOUT_MS,
};
registerMainPromptRouteSuite(mainPromptHarness);

registerMainPromptKindsSuite({
  ...mainPromptHarness,
  openChatsInTerminal: (mode): void => {
    mockPreferences = { ...preferences(), defaultChatInterfaceMode: mode };
  },
  mentionFiles: (files): void => {
    mockFileReferences = [...files];
  },
  setWorkspaceOwner: (owner): void => {
    mockWorkspaceOwner = owner;
  },
  setOwnerAtTurn: (owner): void => {
    mockOwnerAtTurn = owner;
  },
  setMembership: ({ signedIn, organizations }): void => {
    mockSignedIn = signedIn;
    mockMemberships = organizations;
  },
  assignHarness: async (harness): Promise<void> => {
    mockAssignedHarness = harness;
    const types = await import('@canopy/desktop-shared/types');
    types.initOllamaModels([LOCAL_MODEL]);
  },
  roundTripQueue: async (identity) => {
    const {
      toPortableHookQueuePayload,
      fromPortableHookQueuePayload,
      savedHookQueuePayload,
    } =
      await import('@canopy/core-runtime/node/initiated-work/hook-queue-portable');
    const path = join(dir, 'hook-queue', queueId(identity) + '.json');
    const entry = z
      .record(z.string(), z.json())
      .parse(JSON.parse(await readFile(path, 'utf8')));
    const wire = toPortableHookQueuePayload('chat', entry.payload, dir);
    expect(wire).toMatchObject({
      kind: 'chat',
      chat: { providerType: 'antigravity', executionHarness: 'antigravity' },
    });
    if (wire?.kind !== 'chat') throw new Error('Expected a portable hook chat');
    const recovered = await savedHookQueuePayload('chat', wire.chat, () =>
      Promise.resolve(dir),
    );
    if (!recovered) throw new Error('Could not reload portable hook chat');
    const payload = fromPortableHookQueuePayload(recovered, dir);
    expect(payload).toEqual(entry.payload);
    await writeFile(path, JSON.stringify({ ...entry, payload }));
  },
  restrictHook: () =>
    configureHook({ type: 'chat', prompt: 'Review', approvalMode: 'ask' }),
  terminalLaunches: () => mockTerminalLaunches,
  terminalRuns: () => mockTerminalRuns,
  terminalCleanups: () => mockTerminalCleanups,
  setTerminalFault: (fault): void => {
    mockTerminalFault = fault;
  },
  duringTerminalLaunch: (run): void => {
    mockDuringTerminalLaunch = run;
  },
  afterTerminalStart: (run): void => {
    mockAfterTerminalStart = run;
  },
  storedAccount: (id) => mockStoredAccounts.get(id),
  startedChats: () =>
    mockStartedEvents.filter(({ queuedMessage }) => !queuedMessage),
  readyStop: async (id): Promise<() => void> => {
    const { noteMainPromptStop } =
      await import('../services/main-prompt-stop-watch');
    return () => {
      noteMainPromptStop(
        { projectId: 'p', worktreeId: 'w', chatId: id },
        undefined,
        true,
      );
    };
  },
});

it('shows no queued chat until it is saved, and lets a hook whose save failed queue it again', async () => {
  const run = await hookRun();
  const admission = Promise.withResolvers<never>();
  const enqueue = jest
    .spyOn(mockRuntime.hookQueue, 'enqueue')
    .mockImplementationOnce(() => admission.promise);
  const launches = Promise.allSettled([launch(run), launch(run)]);
  await until(() => enqueue.mock.calls.length === 1, 'the save');
  replayPlaceholders(null);
  expect(mockStartedEvents).toEqual([]);
  admission.reject(new Error('Ledger unavailable'));
  expect((await launches).map(({ status }) => status)).toEqual([
    'rejected',
    'rejected',
  ]);
  replayPlaceholders(null);
  expect(mockStartedEvents).toEqual([]);
  expect(hookChat.hasQueuedHookChat(chatOf(run))).toBe(false);
  expect(await launch(run)).toMatchObject({ status: 'queued' });
  expect(mockStartedEvents).toHaveLength(1);
});

it('starts one chat when the same hook run launches it twice at once', async () => {
  const run = await hookRun();
  clearActivity();
  const results = await Promise.all([launch(run), launch(run)]);
  expect(results.map(({ status }) => status).sort()).toEqual([
    'already_started',
    'started',
  ]);
  expect(mockStoredCreates.size).toBe(1);
  expect(startedChats()).toEqual([chatId(run)]);
});

function releaseMemory(): void {
  mockMemoryHeld = false;
  for (const listener of mockMemoryListeners) listener();
}

it('holds hook chats while memory is high, in a busy or idle worktree, and starts them two seconds apart afterwards', async () => {
  holdMemory();
  const first = await queued();
  const second = await queued({ ...REVIEW, allowChatConcurrency: true });
  const third = await queued({ ...REVIEW, allowChatConcurrency: false });
  clearActivity();
  await pause(100);
  expect(startedChats()).toEqual([]);
  const releasedAt = Date.now();
  releaseMemory();
  await finished(first);
  await pause(500);
  expect(startedChats()).toEqual([chatId(first)]);
  await finished(second);
  expect(Date.now() - releasedAt).toBeGreaterThanOrEqual(1_900);
  expect(startedChats()).toEqual([chatId(first), chatId(second)]);
  await finished(third);
  expect(startedChats()).toEqual([first, second, third].map(chatId));
});

it('starts queued chats once each after a restart, ahead of newer ones, with the files their prompts name', async () => {
  mainPromptHarness.useMainRoute();
  mockFileReferences = [
    {
      displayPath: 'review.txt',
      absolutePath: '/project/review.txt',
      repoName: 'Project',
      kind: 'text',
      textStart: 7,
    },
  ];
  const first = await queued();
  const second = await queued();
  expect(JSON.stringify(await record(first))).not.toContain('review.txt');
  const release = Promise.withResolvers<void>();
  mockRevalidate.mockImplementation(async (...args) => {
    await release.promise;
    return recovery().revalidateQueuedHookWork(...args);
  });
  reopen();
  await mockRuntime.operations.ready();
  clearActivity();
  const third = await hookRun();
  expect(await launch(third)).toMatchObject({ status: 'queued' });
  release.resolve();
  await mockRuntime.operations.whenReconciled();
  await finished(third);
  expect(startedChats()).toEqual([first, second, third].map(chatId));
  expect(mockStoredCreates.size).toBe(3);
  expect(mockMainRuns[0]).toMatchObject({
    fileReferences: mockFileReferences,
  });
  expect((await record(first)).outcome).toMatchObject({
    kind: 'chat',
    result: 'started',
  });
});

it('keeps every edit made to a queued chat across a restart', async () => {
  mainPromptHarness.useMainRoute();
  const run = await queued();
  const chat = chatOf(run);
  const pluginSelections = { ...KEPT_PLUGINS, collectionIds: ['collection'] };
  const edits: [() => unknown, object][] = [
    [
      () =>
        hookChat.updateQueuedHookChatModel({
          ...chat,
          model: 'claude-sonnet-4-6',
        }),
      { model: 'claude-sonnet-4-6' },
    ],
    [
      () =>
        controls.setInterfaceMode({
          workspaceId: 'p',
          worktreeId: 'w',
          chatId: chat.chatId,
          interfaceMode: 'claude-code',
        }),
      { interfaceMode: 'claude-code' },
    ],
    [
      () =>
        hookChat.updateQueuedHookChatCodexFastMode({ ...chat, enabled: true }),
      { retainedCodexSpeed: 'fast' },
    ],
    [
      () => hookChat.updateQueuedHookChatModel({ ...chat, model: 'gpt-5.4' }),
      { model: 'gpt-5.4', retainedCodexSpeed: 'fast' },
    ],
    [
      () =>
        hookChat.updateQueuedHookChatThinkingLevel({ ...chat, level: 'low' }),
      { thinkingLevel: 'low' },
    ],
    [
      () => hookChat.updateQueuedHookChatPlanMode({ ...chat, enabled: true }),
      { planMode: true },
    ],
    [
      () =>
        hookChat.updateQueuedHookChatApprovalMode({ ...chat, mode: 'auto' }),
      { approvalMode: 'auto' },
    ],
    [
      () =>
        hookChat.updateQueuedHookChatPluginSelections({
          ...chat,
          pluginSelections,
          deferredToolsAllowed: false,
        }),
      { pluginSelections, deferredToolsAllowed: false },
    ],
  ];
  for (const [edit, expected] of edits) {
    await edit();
    await hookChat.flushPendingQueuedHookChatWrites(chat);
    expect(saved(run).payload).toMatchObject(expected);
  }
  await restart();
  clearActivity();
  await finished(run);
  expect(mockMainRuns[0]).toMatchObject({
    model: 'gpt-5.4',
    planMode: true,
    approvalMode: 'ask',
    thinkingLevel: 'low',
    modelConfig: { speed: 'fast', fastMode: true, thinkingLevel: 'low' },
    deferredToolsAllowed: false,
  });
  expect(mockMainRuns[0]).not.toHaveProperty('pluginSelections');
  expect(
    mockStartedEvents.find(({ queuedMessage }) => !queuedMessage)?.tab,
  ).toMatchObject({ interfaceMode: 'claude-code' });
});

describe('a queued chat resumed after a restart', () => {
  beforeEach(() => mainPromptHarness.useMainRoute());

  it.each<{
    name: string;
    prepared?: ChatHookAction;
    today?: ChatHookAction;
    edit?: Record<string, SavedJson>;
    approvalMode: string;
    collectionIds?: string[];
    deferredToolsAllowed?: boolean;
  }>([
    {
      name: 'drops access its saved file adds',
      prepared: { ...REVIEW, pluginSelections: KEPT_PLUGINS },
      edit: {
        approvalMode: 'full-access',
        pluginSelections: { ...KEPT_PLUGINS, collectionIds: ['kept', 'added'] },
        deferredToolsAllowed: true,
      },
      approvalMode: 'auto',
      collectionIds: ['kept'],
    },
    {
      name: 'keeps access its saved file gives up',
      prepared: { ...REVIEW, pluginSelections: KEPT_PLUGINS },
      edit: {
        approvalMode: 'ask',
        pluginSelections: { ...KEPT_PLUGINS, collectionIds: [] },
        deferredToolsAllowed: false,
      },
      approvalMode: 'ask',
      collectionIds: [],
      deferredToolsAllowed: false,
    },
    {
      name: 'follows a hook that is stricter now',
      today: { ...REVIEW, approvalMode: 'ask' },
      approvalMode: 'ask',
    },
  ])('$name', async (row) => {
    mockWorkspaceDefaultMode = 'auto';
    const run = await queued(row.prepared);
    expect(saved(run).payload.approvalMode).toBe('auto');
    if (row.edit) await editSaved(run, row.edit);
    if (row.today) await checkHook(row.today);
    await restart();
    clearActivity();
    await finished(run);
    const [dispatch] = mockMainRuns;
    expect(dispatch?.approvalMode).toBe(row.approvalMode);
    expect(dispatch?.deferredToolsAllowed).toBe(row.deferredToolsAllowed);
    if (row.collectionIds)
      expect(dispatch?.pluginSelections ?? { collectionIds: [] }).toMatchObject(
        { collectionIds: row.collectionIds },
      );
  });

  it('runs by its UUID, with the access it was queued with, when it was queued under the worktree’s old name', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const reviewer = { marketplaceId: 'team-market', pluginName: 'reviewer' };
    mockReferencedPluginSelections = {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [{ kind: 'plugin', ...reviewer }],
    };
    const run = await queued();
    const dataRoot = process.env.CANOPY_DATA_DIR;
    if (!dataRoot) throw new Error('Jest sets a private data root.');
    const listPath = join(dataRoot, 'workspaces', 'p', 'worktrees.json');
    mkdirSync(dirname(listPath), { recursive: true });
    writeFileSync(
      listPath,
      JSON.stringify({ version: 2, worktrees: [legacyRow] }),
    );
    setWorktrees(legacyRow);
    try {
      await restart();
      clearActivity();
      await finished(run);
      expect(mockPromptWorktreeIds.at(-1)).toBe(LEGACY_UUID);
      expect(mockStartedEvents.at(-1)).toMatchObject({
        worktreeId: LEGACY_UUID,
      });
      const pluginSelections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [reviewer],
        mcpServerRefs: [],
        mcpHttpAuthPreferences: [],
      };
      expect(mockMainRuns).toEqual([
        expect.objectContaining({
          worktreeId: LEGACY_UUID,
          approvalMode: 'auto',
          pluginSelections,
        }),
      ]);
    } finally {
      rmSync(listPath, { force: true });
    }
  });

  const mismatch =
    "This queued hook chat's saved details do not match its record, so it was not run.";
  it.each<[string, string, (run: HookRun) => Promise<void> | undefined]>([
    [
      'its worktree is gone',
      'This worktree no longer exists.',
      (): undefined => {
        setWorktrees();
      },
    ],
    [
      'its saved file is damaged',
      "This queued hook work's saved details could not be read, so it was not run.",
      (run): Promise<void> => editSaved(run, { prompt: 17 }),
    ],
    [
      'its saved file names another worktree',
      mismatch,
      (run): Promise<void> => editSaved(run, { worktreeId: 'w2' }),
    ],
    [
      'its saved file names another project',
      mismatch,
      (run): Promise<void> => editSaved(run, { projectId: 'p2' }),
    ],
  ])('is not run when %s, and says why', async (_name, message, change) => {
    const run = await queued();
    await change(run);
    await restart();
    clearActivity();
    expect(await record(run)).toMatchObject({
      status: 'failed',
      error: {
        code: 'core.initiatedWork.hookQueue.invalidated',
        message,
      },
    });
    expect(mockDaemonCalls).toEqual([]);
    expect(startedChats()).toEqual([]);
  });

  it.each([
    ['after its start was claimed', true],
    ['before', false],
  ])('is started once when the crash came %s', async (_name, claimed) => {
    const run = await queued();
    if (claimed)
      mockFault = {
        operation: 'core.chat.create',
        kind: 'dies_before',
        times: 1,
      };
    else
      jest
        .spyOn(mockRuntime.hookChatClaims, 'claim')
        .mockImplementationOnce(never);
    clearActivity();
    await until(async () => {
      if ((await record(run)).status !== 'running') return false;
      const claim = await mockRuntime.hookChatClaims.lookup({
        runOperationId: run.operationId,
        chatId: chatId(run),
        userMessageId: `msg-hook-${run.operationId}-0`,
        scope: { workspaceId: 'p', worktreeId: 'w' },
      });
      return !claimed || claim !== null;
    }, 'the start to be under way');
    holdWorktree();
    await restart();
    clearActivity();
    await finished(run);
    expect(startedChats()).toEqual([chatId(run)]);
    expect(mockStoredCreates.size).toBe(1);
  });
});

describe('cancelling a queued chat', () => {
  it('is only reported once it is recorded, and then holds after a restart', async () => {
    const run = await queued();
    mockWatchRemoval = queueId(run);
    const ledger = await mockRuntime.operations.ready();
    jest.spyOn(ledger, 'finish').mockImplementationOnce(() => {
      throw new Error('Terminal ledger write failed');
    });
    await expect(cancelFromPortal(run)).rejects.toThrow(
      'Terminal ledger write failed',
    );
    expect(hookChat.hasQueuedHookChat(chatOf(run))).toBe(true);
    expect(mockRemovals).toEqual([]);
    clearActivity();
    expect(await controls.force(queueId(run))).toEqual({ forced: false });

    await cancelFromPortal(run);
    expect(hookChat.hasQueuedHookChat(chatOf(run))).toBe(false);
    expect(mockRemovals.map((removal) => removal.queueId)).toEqual([
      queueId(run),
    ]);
    expect(await mockRemovals[0]?.status).toBe('cancelled');
    await restart();
    clearActivity();
    expect(await launch(run)).toEqual({
      status: 'removed',
      chatId: chatId(run),
    });
    expect(mockDaemonCalls).toEqual([]);
  });

  it('is possible while its saved file cannot be read, and holds once it can', async () => {
    const run = await queued();
    const file = savedPath(run);
    await rename(file, `${file}.backup`);
    mkdirSync(file);
    reopen();
    await mockRuntime.operations.whenReconciled();
    expect((await record(run)).status).toBe('paused');
    replayPlaceholders(null);
    expect(
      mockNotices.map(
        (event): string | undefined => buildHookCompletionToast(event)?.message,
      ),
    ).toEqual([expect.stringContaining('it may still run')]);
    await expect(controls.force(queueId(run))).rejects.toMatchObject({
      code: 'EISDIR',
    });
    expect(await controls.cancel(queueId(run), 'local')).toEqual({
      cancelled: true,
    });
    rmSync(file, { recursive: true, force: true });
    await rename(`${file}.backup`, file);
    await restart();
    clearActivity();
    await pause(20);
    expect((await record(run)).status).toBe('cancelled');
    expect(startedChats()).toEqual([]);
  });

  it('leaves the chat queued to run when the cancel could not be sent', async () => {
    const run = await queued();
    jest
      .spyOn(mockRuntime.operations, 'cancel')
      .mockRejectedValueOnce(new Error('Ledger unavailable'));
    await expect(controls.cancel(queueId(run), 'local')).rejects.toThrow(
      'Ledger unavailable',
    );
    expect(hookChat.hasQueuedHookChat(chatOf(run))).toBe(true);
    clearActivity();
    await finished(run);
    expect(startedChats()).toEqual([chatId(run)]);
  });

  it('stops a chat that is starting, and is not confirmed until that is recorded', async () => {
    const run = await queued();
    const { hookQueue, operations } = mockRuntime;
    const release = Promise.withResolvers<void>();
    const markStarting = hookQueue.markStarting.bind(hookQueue);
    jest.spyOn(hookQueue, 'markStarting').mockImplementationOnce(async (id) => {
      const marked = await markStarting(id);
      await release.promise;
      return marked;
    });
    clearActivity();
    await until(
      async () => (await record(run)).status === 'running',
      'the start',
    );
    const { operationId } = await record(run);
    const ledger = await operations.ready();
    const realFinish = ledger.finish.bind(ledger);
    const finish = jest
      .spyOn(ledger, 'finish')
      .mockImplementation((id, ...rest) => {
        if (id === operationId) throw new Error('Cancel write failed');
        return realFinish(id, ...rest);
      });
    const cancelling = cancelFromPortal(run);
    release.resolve();
    await expect(cancelling).rejects.toThrow('Cancel write failed');
    expect((await record(run)).status).toBe('running');
    finish.mockRestore();
    expect(await controls.cancel(queueId(run), 'local')).toEqual({
      cancelled: true,
    });
    await restart();
    clearActivity();
    expect((await record(run)).status).toBe('cancelled');
    expect(mockDaemonCalls).toEqual([]);
  });

  it('wins over a start that fails at the same moment', async () => {
    const run = await queued();
    const finishFailed = jest.spyOn(mockRuntime.hookQueue, 'finishFailed');
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    mockBeforePrepare = (): Promise<void> => {
      preparing.resolve();
      return prepared.promise;
    };
    const cancelReached = Promise.withResolvers<void>();
    const hostCancel = chatHost.cancel.bind(chatHost);
    jest.spyOn(chatHost, 'cancel').mockImplementation(async (ref) => {
      const pending = hostCancel(ref);
      cancelReached.resolve();
      await pending;
    });
    clearActivity();
    await preparing.promise;
    const cancelling = controls.cancel(queueId(run), 'local');
    await cancelReached.promise;
    prepared.reject(new Error('The approval mode could not be read'));
    await expect(cancelling).resolves.toEqual({ cancelled: true });
    expect(finishFailed).not.toHaveBeenCalled();
    expect((await record(run)).status).toBe('cancelled');
    expect(mockDaemonCalls).toEqual([]);
  });
});

it('keeps a chat whose start cannot be recorded queued, and starts it before newer ones at the next chance', async () => {
  const first = await queued();
  const mark = jest
    .spyOn(mockRuntime.hookQueue, 'markStarting')
    .mockRejectedValueOnce(new Error('Writer unavailable'))
    .mockRejectedValueOnce(new Error('Writer unavailable'));
  await expect(controls.force(queueId(first))).rejects.toThrow(
    "Couldn't start this chat now. It's still waiting",
  );
  expect((await record(first)).status).toBe('queued');
  clearActivity();
  await until(() => mark.mock.calls.length === 2, 'the second try');
  await pause(20);
  const second = await queued();
  await pause(20);
  expect(startedChats()).toEqual([]);
  clearActivity();
  await finished(first);
  await finished(second);
  expect(startedChats()).toEqual([chatId(first), chatId(second)]);
});

describe('through the background service', () => {
  it('saves a pending model change before a control reaches the queued chat', async () => {
    const run = await queued();
    await hookChat.updateQueuedHookChatModel({
      ...chatOf(run),
      model: 'claude-sonnet-4-6',
    });
    const sent: { name: string; params: unknown }[] = [];
    let savedModel: unknown;
    const answers = new Map([
      ['core.initiatedWork.queue.chat.setInterfaceMode', { updated: true }],
      ['core.initiatedWork.queue.chat.force', { forced: true }],
      ['core.initiatedWork.queue.chat.cancel', { cancelled: true }],
    ]);
    Object.assign(mockRuntime.hookQueue, {
      attachedOwnerClient: () =>
        Promise.resolve({
          instruction: (name: string, params: unknown) => {
            sent.push({ name, params });
            savedModel ??= saved(run).payload.model;
            return Promise.resolve(answers.get(name));
          },
        }),
    });
    const id = queueId(run);
    const interfaceMode = 'claude-code';
    await expect(
      controlsRoute.setQueuedHookChatInterfaceModeInDaemon({
        ...chatOf(run),
        interfaceMode,
      }),
    ).resolves.toEqual({ updated: true });
    expect(savedModel).toBe('claude-sonnet-4-6');
    await expect(
      controlsRoute.forceQueuedHookChatInDaemon(id),
    ).resolves.toEqual({ forced: true });
    await expect(
      controlsRoute.cancelQueuedHookChatInDaemon(id),
    ).resolves.toEqual({ cancelled: true });
    const params = [
      {
        workspaceId: 'p',
        worktreeId: 'w',
        chatId: chatId(run),
        interfaceMode,
      },
      { queueId: id },
      { queueId: id },
    ];
    expect(sent).toEqual(
      Array.from(answers.keys(), (name, index) => ({
        name,
        params: params[index],
      })),
    );
  });

  it('applies only a newer interface change, then starts the chat with it and with an edit whose save had failed', async () => {
    const { createDaemonHookQueueRoute } =
      await import('../canopy-runtime/daemon-hook-queue-route');
    const answers: unknown[] = [];
    let opened: unknown;
    let pushFrame: (item: unknown) => void = () => undefined;
    const client = {
      signal: new AbortController().signal,
      manifest: {
        schemaRevisions: new Map([
          ['core.initiatedWork.queue.hostRequests', 5],
          ['core.initiatedWork.queue.resume', 5],
        ]),
      },
      openStream: (
        _name: string,
        params: unknown,
        handlers: { onFrame(frame: unknown): void },
      ): Promise<{ close(): void }> => {
        opened = params;
        pushFrame = (item): void => handlers.onFrame({ kind: 'item', item });
        return Promise.resolve({ close: (): void => undefined });
      },
      instruction: (
        _name: string,
        params: { answer: unknown },
      ): Promise<unknown> => {
        answers.push(params.answer);
        return Promise.resolve({ status: 'ack' });
      },
    };
    const route = createDaemonHookQueueRoute({
      client: () => Promise.resolve(standIn(client)),
      base: () => Promise.resolve('/project'),
      getOperation: (operationId) => mockRuntime.operations.get(operationId),
      cancelQueuedPipeline: () => Promise.resolve(false),
      onError: (): void => undefined,
    });
    route.queue.registerHost('chat', chatHost);
    await until(() => opened !== undefined, 'the host stream');
    expect(opened).toMatchObject({ chatControls: true });
    const ask = async (
      run: HookRun,
      request: { step: string; revision?: number; interfaceMode?: string },
    ): Promise<unknown> => {
      const operation = await record(run);
      const asked = answers.length;
      pushFrame({
        ...request,
        kind: 'chat',
        operationId: operation.operationId,
        queueId: queueId(run),
        operation,
        requestId: `request-${asked}`,
        generation: 1,
      });
      await until(() => answers.length > asked, 'the answer');
      return answers.at(-1);
    };

    const run = await queued();
    const chat = chatOf(run);
    await hookChat.updateQueuedHookChatModel({
      ...chat,
      model: 'claude-sonnet-4-6',
    });
    await hookChat.flushPendingQueuedHookChatWrites(chat);
    jest
      .spyOn(mockRuntime.hookQueue, 'saveEdit')
      .mockRejectedValueOnce(new Error('Transient edit failure'));
    hookChat.updateQueuedHookChatPlanMode({ ...chat, enabled: true });
    await hookChat.flushPendingQueuedHookChatWrites(chat);
    const change = { step: 'syncChatEdit', interfaceMode: 'claude-code' };
    expect(await ask(run, { ...change, revision: 1 })).toEqual({
      status: 'synced',
      applied: false,
    });
    expect(await ask(run, { ...change, revision: 4 })).toEqual({
      status: 'synced',
      applied: true,
    });
    expect(saved(run).payload.planMode).toBe(false);
    const edits = jest.spyOn(mockRuntime.hookQueue, 'saveEdit');
    expect(await ask(run, { step: 'forceStart' })).toEqual({
      status: 'forced',
      forced: true,
    });
    expect(edits.mock.calls.at(-1)?.[0].payload).toMatchObject({
      planMode: true,
      interfaceMode: 'claude-code',
    });
    expect(mockTerminalRequests).toEqual([
      expect.objectContaining({
        chatId: chat.chatId,
        interfaceMode: 'claude-code',
      }),
    ]);

    const starting = await queued();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const markStarting = mockRuntime.hookQueue.markStarting.bind(
      mockRuntime.hookQueue,
    );
    jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockImplementationOnce(async (id) => {
        entered.resolve();
        await release.promise;
        return markStarting(id);
      });
    clearActivity();
    await entered.promise;
    expect(await ask(starting, { ...change, revision: 2 })).toEqual({
      status: 'synced',
      applied: false,
    });
    release.resolve();
    await finished(starting);
    route.close();
  });
});
describe('the check before queued hook work runs', () => {
  const WORKFLOW = { type: 'pipeline', source: 'local', id: 'review' } as const;
  const waits = (reason: string): object => {
    const message: unknown = expect.stringContaining(reason);
    return { name: 'OperationRecoveryUnavailableError', message };
  };
  const failure = (code: string, message = 'Read failed'): Error =>
    Object.assign(new Error(message), { code });
  const check = async (
    run: HookRun,
    kind: 'chat' | 'pipeline' = 'pipeline',
  ): Promise<RecoveryModule.QueuedHookRevalidation> =>
    recovery().revalidateQueuedHookWork(
      await record(run),
      0,
      kind,
      new AbortController().signal,
      'Review',
    );
  async function waitingWorkflow(): Promise<HookRun> {
    const run = await queued();
    await hookIs([WORKFLOW]);
    return run;
  }
  const skipPause = (): jest.SpyInstance =>
    jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());

  it.each<[string, () => void]>([
    [
      'is unreadable',
      (): void => {
        jest
          .mocked(readWorkspaceWorktreesDetailed)
          .mockResolvedValueOnce({ authority: 'unreadable', worktrees: [] });
      },
    ],
    [
      'cannot be opened',
      (): void => {
        jest
          .mocked(readWorkspaceWorktreesDetailed)
          .mockRejectedValueOnce(failure('EIO'));
      },
    ],
  ])(
    'reads the worktree list again a second later when it %s, and never takes it as empty',
    async (_name, fail) => {
      setWorktrees(legacyRow);
      fail();
      const pauses = skipPause();
      await expect(
        recovery().readWorktreesAuthoritatively(
          'p',
          new AbortController().signal,
        ),
      ).resolves.toEqual([legacyRow]);
      expect(pauses.mock.calls).toEqual([[1_000]]);
    },
  );

  it('takes a missing worktree list as empty, and stops waiting for an unreadable one when cancelled', async () => {
    const list = jest.mocked(readWorkspaceWorktreesDetailed);
    const { readWorktreesAuthoritatively } = recovery();
    list.mockResolvedValue({ authority: 'absent', worktrees: [] });
    await expect(
      readWorktreesAuthoritatively('p', new AbortController().signal),
    ).resolves.toEqual([]);
    list.mockResolvedValue({ authority: 'unreadable', worktrees: [] });
    const cancel = new AbortController();
    const reading = readWorktreesAuthoritatively('p', cancel.signal);
    cancel.abort(new Error('Cancelled'));
    await expect(reading).rejects.toThrow('Cancelled');
  });

  it('saves why work ended again when that failed, and logs neither the reason nor the text of the error', async () => {
    const run = await queued();
    const { operationId } = await record(run);
    jest
      .spyOn(mockRuntime.hookQueue, 'finishFailed')
      .mockRejectedValueOnce(failure('EIO', 'EIO: /private/prompt.json'));
    skipPause();
    mockWarnings.length = 0;
    mockLoggedErrors.length = 0;
    const { saveQueuedStop } = jest.requireActual<typeof RetryModule>(
      '../lib/hook-queue-retry',
    );
    await saveQueuedStop(
      new AbortController().signal,
      operationId,
      queueId(run),
      'Private stop reason',
    );
    expect((await record(run)).status).toBe('failed');
    expect(mockWarnings).toEqual([
      '[hook-queue] Could not save why queued hook work ended. Trying again.',
    ]);
    expect(mockLoggedErrors).toEqual([
      { operationId, error: 'Error', code: 'EIO' },
    ]);
  });

  it('ends a workflow whose canopy.json is unsafe to read, and keeps a chat waiting', async () => {
    const { CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG } =
      await import('@canopy/protocol/canopy-core');
    const run = await waitingWorkflow();
    const message = 'The repository canopy.json cannot be read safely.';
    jest.mocked(resolveHookForRun).mockRejectedValue(
      new CanopyOperationError({
        kind: 'failed_precondition',
        code: CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG,
        message,
        retry: { kind: 'never' },
      }),
    );
    await expect(check(run)).resolves.toMatchObject({
      status: 'invalidated',
      message,
    });
    await expect(check(run, 'chat')).rejects.toThrow('safely');
  });

  it('ends a paused workflow even while the hook settings cannot be read', async () => {
    const run = await waitingWorkflow();
    jest
      .mocked(readWorkspaceConfigDetailed)
      .mockResolvedValue({ ...manifestSnapshot, authority: 'unreadable' });
    await expect(check(run)).rejects.toMatchObject(waits('the hook settings'));
    setWorktrees({ ...ROW, pausedHookKeys: [HOOK_KEY] });
    await expect(check(run)).resolves.toMatchObject({ status: 'invalidated' });
  });

  it('keeps a workflow waiting while a Split PR holds its worktree', async () => {
    const run = await waitingWorkflow();
    const locks = jest.requireActual<typeof SplitLockServiceModule>(
      '../services/split-lock-service',
    );
    const restore = locks.setSplitLockKeyResolver({
      key: () => Promise.resolve('/project'),
      keySync: () => '/project',
    });
    try {
      await locks.acquireSplitLock('p', 'w');
      await expect(check(run)).rejects.toMatchObject(waits('Split PR'));
      locks.releaseSplitLock('p', 'w');
      await expect(check(run)).resolves.toMatchObject({ status: 'valid' });
    } finally {
      locks.releaseSplitLock('p', 'w');
      restore();
    }
  });

  it.each<[string, object | false, () => Promise<void> | void]>([
    [
      'its hook changes',
      false,
      (): Promise<void> =>
        hookIs([{ ...WORKFLOW, inputs: { subject: 'changed' } }]),
    ],
    [
      'its hook is paused',
      { status: 'invalidated' },
      (): void => setWorktrees({ ...ROW, pausedHookKeys: [HOOK_KEY] }),
    ],
  ])(
    'does not run a workflow when %s while its owner is read for the last time',
    async (_name, verdict, change) => {
      const valid = await check(await waitingWorkflow());
      if (valid.status !== 'valid' || !valid.confirm)
        throw new Error('Expected a last check.');
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { resolveProjectSavedOwner } = await import('../lib/project-owner');
      jest.mocked(resolveProjectSavedOwner).mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { kind: 'personal' };
      });
      const confirming = valid.confirm();
      await entered.promise;
      await change();
      release.resolve();
      if (verdict) expect(await confirming).toMatchObject(verdict);
      else expect(await confirming).toBe(false);
    },
  );

  it.each([
    ['of the project', { target: 'project', projectId: 'p' }, ''],
    ['of the workspace', { target: 'workspace-root', workspaceId: 'p' }, ''],
    [
      'of the workspace, for a repo in it',
      { target: 'workspace-repo', workspaceId: 'p', repoId: 'repo' },
      '',
    ],
    [
      'of a repo in the workspace',
      { target: 'workspace-repo', workspaceId: 'p', repoId: 'repo' },
      join('repos', 'repo'),
    ],
  ] as const)(
    'never takes an unreadable canopy.json %s as a removed hook',
    async (_name, target, folder) => {
      const layers = jest.requireActual<typeof LayerModule>(
        '../lib/source-layer-resolution',
      );
      jest
        .spyOn(layers, 'readBoundedCanopyJson')
        .mockImplementation((path) =>
          path.endsWith(join('repos', 'repo')) === (folder !== '')
            ? Promise.reject(failure('EIO'))
            : Promise.resolve(null),
        );
      await expect(
        jest
          .requireActual<typeof HooksServiceModule>('../services/hooks-service')
          .resolveHookForRun(
            { ...target, worktreeId: 'w', triggerName: 'pr:create' },
            {
              ...manifestSnapshot.config,
              repos: [
                { id: 'repo', name: 'repo', repoPath: '/project/repos/repo' },
              ],
            },
          ),
      ).rejects.toMatchObject({ code: 'EIO' });
    },
  );

  it.each([
    [0, 'org/repo'],
    [7, 'other/repo'],
    [7, ''],
  ])(
    'waits while the saved pull request says it is number %s of "%s"',
    async (number, fullName) => {
      await checkHook(REVIEW);
      holdWorktree();
      const run = await hookRun({ repository: 'org/repo', number: 7 });
      await launch(run);
      await hookIs([WORKFLOW]);
      const { getGitHubPrStateDir } =
        jest.requireActual<typeof PathsModule>('../lib/paths');
      const folder = getGitHubPrStateDir('p', 'w', 'project');
      const write = (savedNumber: number, savedName: string): void =>
        writeFileSync(
          join(folder, 'current.json'),
          JSON.stringify({
            version: 1,
            provider: 'github',
            capturedAt: '2026-11-05T10:00:00Z',
            includesComments: false,
            includesReviews: false,
            includesReviewComments: false,
            repository: { owner: 'org', name: 'repo', fullName: savedName },
            pr: { id: 1, number: savedNumber },
          }),
        );
      mkdirSync(folder, { recursive: true });
      try {
        write(number, fullName);
        await expect(check(run)).rejects.toMatchObject(waits('pull request'));
        write(7, 'org/repo');
        await expect(check(run)).resolves.toMatchObject({ status: 'valid' });
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
});
describe('the approval mode of a waiting chat', () => {
  type Mode = SharedTypes.ApprovalMode;
  type Queue = ReturnType<typeof createDaemonHookQueueRoute>['queue'];
  type Session = ApprovalRoute.DaemonApprovalRulesSessionClient;
  type Reply = SharedTypes.ApprovalModeSetResponse | void;
  const MODES: readonly Mode[] = ['ask', 'auto', 'full-access'];
  const WAITING = 'Waiting for active chat sessions to finish.';
  const HELD = 'Choose Ask again or cancel';
  const lost = new Error('The reply was lost.');
  const full = new Error('The disk is full.');

  beforeEach(() => {
    mainPromptHarness.useMainRoute();
    loadChat(true);
  });

  const queue = (): Pick<Queue, 'saveEdit'> => mockRuntime.hookQueue;
  const turn = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));
  const liveMode = (run: HookRun): Mode | undefined =>
    approvals.live.getLiveApprovalMode('p', 'w', chatId(run));
  const change = (
    run: HookRun,
    mode: Mode,
    options?: Parameters<ApprovalSetter['apply']>[1],
  ): Promise<Reply> =>
    Promise.resolve(approvals.apply({ ...chatOf(run), mode }, options));
  const choose = async (run: HookRun, mode: Mode): Promise<void> => {
    await hookChat.updateQueuedHookChatApprovalMode({ ...chatOf(run), mode });
  };
  const askForPlan = (run: HookRun): void => {
    hookChat.updateQueuedHookChatPlanMode({ ...chatOf(run), enabled: true });
  };
  const settle = (run: HookRun): Promise<unknown> =>
    Promise.resolve(hookChat.flushPendingQueuedHookChatWrites(chatOf(run)));
  const force = (run: HookRun): Promise<{ forced: boolean }> =>
    controls.force(queueId(run));
  const waitsStill = (run: HookRun): boolean =>
    hookChat.hasQueuedHookChat(chatOf(run));
  interface WaitingEvent extends HookChatTabStartedEvent {
    queuedMessage: NonNullable<HookChatTabStartedEvent['queuedMessage']>;
  }
  function placeholder(): WaitingEvent {
    const event = mockStartedEvents.at(-1);
    if (!event?.queuedMessage) throw new Error('No chat is waiting.');
    return { ...event, queuedMessage: event.queuedMessage };
  }
  const reason = (): string | undefined => placeholder().queuedMessage.reason;
  const session = (
    instruction = jest.fn().mockResolvedValue({}),
  ): Promise<Session> =>
    Promise.resolve({
      manifest: { has: (): boolean => true },
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction,
    });
  async function waitingIn(mode: Mode, live?: Mode): Promise<HookRun> {
    mockWorkspaceDefaultMode = mode === 'full-access' ? mode : 'auto';
    const run = await queued({ ...REVIEW, approvalMode: mode });
    expect(saved(run).payload.approvalMode).toBe(mode);
    if (live) approvals.live.setLiveApprovalMode('p', 'w', chatId(run), live);
    else expect(liveMode(run)).toBeUndefined();
    return run;
  }
  async function resumesIn(run: HookRun, settings: object): Promise<void> {
    holdWorktree();
    await restart();
    clearActivity();
    await finished(run);
    expect(mockMainRuns).toMatchObject([settings]);
  }
  async function startsIn(run: HookRun, mode: Mode): Promise<void> {
    clearActivity();
    await finished(run);
    expect(mockMainRuns).toMatchObject([{ approvalMode: mode }]);
  }
  async function cannotStart(run: HookRun): Promise<void> {
    clearActivity();
    expect(await force(run)).toEqual({ forced: false });
    await pause(50);
    expect(waitsStill(run)).toBe(true);
    expect(mockDaemonCalls).toEqual([]);
    holdWorktree();
  }
  const saves = (): ((
    ...args: Parameters<Queue['saveEdit']>
  ) => Promise<void>) => {
    const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
    return async (entry) => {
      await save(entry);
    };
  };
  const savedThenLost = (): Queue['saveEdit'] => {
    const save = saves();
    return async (entry) => {
      await save(entry);
      throw lost;
    };
  };
  function pauseSave(): {
    gate: PromiseWithResolvers<void>;
    started: Promise<void>;
    writes: jest.SpyInstance<
      ReturnType<Queue['saveEdit']>,
      Parameters<Queue['saveEdit']>
    >;
  } {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const save = saves();
    const writes = jest
      .spyOn(queue(), 'saveEdit')
      .mockImplementationOnce(async (entry) => {
        started.resolve();
        await gate.promise;
        await save(entry);
      });
    return { gate, started: started.promise, writes };
  }
  const modesOf = (writes: {
    mock: { calls: Parameters<Queue['saveEdit']>[] };
  }): string[] =>
    writes.mock.calls.map(
      ([entry]) =>
        z.object({ approvalMode: z.string() }).parse(entry.payload)
          .approvalMode,
    );
  function editRoute(
    instruction: unknown,
    {
      openStream = (): Promise<{ close: () => void }> =>
        Promise.resolve({ close: jest.fn() }),
      base = (): Promise<string> => Promise.resolve('/project'),
    } = {},
  ): ReturnType<typeof createDaemonHookQueueRoute> {
    return createDaemonHookQueueRoute({
      client: jest.fn().mockResolvedValue({
        signal: new AbortController().signal,
        openStream,
        instruction,
      }),
      base,
      getOperation: (operationId) => mockRuntime.operations.get(operationId),
      cancelQueuedPipeline: () => Promise.resolve(false),
      onError: jest.fn(),
    });
  }

  interface PickerTab {
    id: string;
    queuedHookPlaceholder: boolean;
    approvalMode: Mode;
    queuedHookStatusOrder?: number;
    pendingAttachments?: { name: string }[];
    planMode?: boolean;
    thinkingLevel?: SharedTypes.ThinkingLevel;
    modelConfig?: SharedTypes.PersistedChatTab['modelConfig'];
    messages: [];
    queuedMessages: { queuedHookQueueId: string; reason?: string }[];
  }
  interface PickerState {
    worktreeChats: { 'p/w': { tabs: PickerTab[]; activeTabId: string } };
  }
  interface ApprovalsSlice {
    refreshQueuedHookStatus(
      this: void,
      tab: PickerTab,
      event: HookChatTabStartedEvent,
      replay?: {
        snapshot: SharedTypes.PersistedChatTab;
        pendingPlan: boolean;
        get: () => PickerState;
      },
    ): PickerTab;
    pendingApprovalModeTransitions(
      this: void,
      ...chat: [projectId: string, worktreeId: string, chatId: string]
    ): Promise<void> | undefined;
    createApprovalsSlice(
      this: void,
      set: (update: (state: PickerState) => PickerState) => void,
      get: () => PickerState,
    ): {
      setTabApprovalMode(
        chat: ReturnType<typeof chatOf>,
        mode: Mode,
      ): Promise<void>;
    };
  }
  interface Picker {
    tab: () => PickerTab;
    patch: (change: Partial<PickerTab>) => void;
    pick: (mode: Mode) => Promise<void>;
    pending: () => Promise<void> | undefined;
    receive: (event: HookChatTabStartedEvent, pendingPlan?: boolean) => void;
    canonical: (change: SharedTypes.ChatStateChange) => void;
    editThinking: () => () => void;
    shown: Mode[];
  }
  function openPicker(
    run: HookRun,
    setMode: (request: SharedTypes.ApprovalModeSetRequest) => Promise<Reply>,
    { mode = 'ask', waiting = true }: { mode?: Mode; waiting?: boolean } = {},
  ): Picker {
    const slices = jest.requireActual<ApprovalsSlice>(
      '../../renderer/src/stores/chat/slices/approvals',
    );
    const first = mockStartedEvents.find(
      (event) => event.chatId === chatId(run),
    )?.queuedMessage;
    const chat = {
      activeTabId: chatId(run),
      tabs: [
        {
          id: chatId(run),
          queuedHookPlaceholder: waiting,
          messages: [],
          queuedHookStatusOrder: waiting ? first?.statusOrder : undefined,
          approvalMode: mode,
          queuedMessages: [
            {
              queuedHookQueueId: first?.queueId ?? '',
              reason: first?.reason,
            },
          ],
        },
      ],
    } satisfies PickerState['worktreeChats']['p/w'];
    let state: PickerState = { worktreeChats: { 'p/w': chat } };
    const get = (): PickerState => state;
    const tab = (): PickerTab => {
      const [shownTab] = state.worktreeChats['p/w'].tabs;
      if (!shownTab) throw new Error('The chat has no tab.');
      return shownTab;
    };
    const patch = (edit: Partial<PickerTab>): void => {
      state.worktreeChats['p/w'].tabs = [{ ...tab(), ...edit }];
    };
    const shown: Mode[] = [];
    mockChatBackend.mockReturnValue({ approvals: { setMode } });
    const slice = slices.createApprovalsSlice((update) => {
      state = update(state);
      shown.push(tab().approvalMode);
    }, get);
    return {
      tab,
      patch,
      shown,
      pick: (picked) => slice.setTabApprovalMode(chatOf(run), picked),
      pending: () =>
        slices.pendingApprovalModeTransitions('p', 'w', chatId(run)),
      receive: (event, pendingPlan): void => {
        const refreshed = slices.refreshQueuedHookStatus(
          tab(),
          event,
          pendingPlan === undefined
            ? undefined
            : { snapshot: event.tab, pendingPlan, get },
        );
        if (refreshed !== tab()) shown.push(refreshed.approvalMode);
        state.worktreeChats['p/w'].tabs = [refreshed];
      },
      canonical: (edit): void => {
        type Projection = { chatState: PickerState['worktreeChats']['p/w'] };
        const { applyCanonicalChanges } = jest.requireActual<{
          applyCanonicalChanges(
            this: void,
            projection: Projection,
            changes: SharedTypes.ChatStateChange[],
            context: ReturnType<typeof chatOf>,
          ): Projection;
        }>('../../renderer/src/stores/chat/canonical-changes');
        state.worktreeChats['p/w'] = applyCanonicalChanges(
          { chatState: state.worktreeChats['p/w'] },
          [edit],
          chatOf(run),
        ).chatState;
      },
      editThinking: () => {
        const { beginQueuedHookEdit } = jest.requireActual<{
          beginQueuedHookEdit(
            this: void,
            get: () => PickerState,
            key: string,
            field: 'thinkingLevel',
          ): () => void;
        }>('../../renderer/src/stores/chat/queued-hook-edits');
        return beginQueuedHookEdit(get, `p/w/${chatId(run)}`, 'thinkingLevel');
      },
    };
  }

  it.each(['by itself', 'at a press of Start now'])(
    'refuses Ask when the chat already began to start %s, so it is never confirmed and lost',
    async (how) => {
      const run = await waitingIn('auto');
      const claiming = Promise.withResolvers<void>();
      jest
        .spyOn(mockRuntime.hookChatClaims, 'claim')
        .mockImplementationOnce(() => {
          claiming.resolve();
          return never();
        });
      if (how === 'by itself') clearActivity();
      else void force(run);
      await claiming.promise;
      const asking = change(run, 'ask');
      expect(liveMode(run)).toBe('ask');
      await expect(asking).rejects.toThrow('not_found');
      const command: unknown = expect.objectContaining({
        type: 'chat.set_approval_mode',
        tabId: chatId(run),
        approvalMode: 'ask',
      });
      expect(mockTabCommand).toHaveBeenCalledWith(
        expect.objectContaining({ command }),
      );
      expect(mockDaemonCalls).toEqual([]);
      await expect(
        approvals.apply({ ...chatOf(run), chatId: 'other', mode: 'ask' }),
      ).resolves.toBeUndefined();
      await resumesIn(run, { approvalMode: 'auto' });
    },
  );

  it('confirms Ask only once it is saved, starts nothing until then, and keeps it', async () => {
    const run = await waitingIn('auto');
    const { started, gate } = pauseSave();
    let confirmed = false;
    const asking = choose(run, 'ask').then(() => {
      confirmed = true;
    });
    await started;
    await cannotStart(run);
    expect(confirmed).toBe(false);
    gate.resolve();
    await asking;
    await resumesIn(run, { approvalMode: 'ask' });
  });

  it('never confirms Ask when the app stops while it is saved', async () => {
    const run = await waitingIn('auto');
    const { started, gate } = pauseSave();
    const confirmed = jest.fn();
    const asking = choose(run, 'ask').then(confirmed);
    await started;
    await restart();
    expect(confirmed).not.toHaveBeenCalled();
    expect(placeholder().tab.approvalMode).toBe('auto');
    gate.reject(new Error('Stopped'));
    await expect(asking).rejects.toThrow('Stopped');
  });

  it.each([
    ['may have been saved', true],
    ['was never sent', false],
  ])(
    'goes back to Ask, and still starts, when a wider mode fails and %s',
    async (_name, handedOver) => {
      const run = await waitingIn('ask', 'ask');
      const save = saves();
      const route = editRoute(
        (
          _name: string,
          _params: unknown,
          options: { markDispatched?: () => void },
        ) => {
          if (handedOver) options.markDispatched?.();
          return Promise.reject(lost);
        },
      );
      const writes = jest
        .spyOn(queue(), 'saveEdit')
        .mockImplementationOnce(async (entry, options) => {
          if (handedOver) await save(entry);
          return route.queue.saveEdit(entry, options);
        });
      await expect(change(run, 'auto')).rejects.toThrow(lost.message);
      route.close();
      await settle(run);
      expect(modesOf(writes)).toEqual(handedOver ? ['auto', 'ask'] : ['auto']);
      expect(saved(run).payload.approvalMode).toBe('ask');
      expect(liveMode(run)).toBe('ask');
      expect(await force(run)).toEqual({ forced: true });
      expect(mockMainRuns).toMatchObject([{ approvalMode: 'ask' }]);
    },
  );

  it.each<[string, Mode, (run: HookRun) => Promise<void>]>([
    ['nothing else happened', 'auto', (): Promise<void> => Promise.resolve()],
    [
      'the chat was resumed after its hook became stricter',
      'auto',
      async (): Promise<void> => {
        await checkHook({ ...REVIEW, approvalMode: 'ask' });
        await restart('main', true);
        expect(placeholder().tab.approvalMode).toBe('ask');
      },
    ],
    [
      'a wider mode before it may have been saved',
      'ask',
      async (run): Promise<void> => {
        jest.spyOn(queue(), 'saveEdit').mockImplementationOnce(savedThenLost());
        await expect(choose(run, 'auto')).rejects.toThrow(lost.message);
      },
    ],
  ])(
    'holds the chat, and says so, until Ask is saved after that failed: %s',
    async (_name, mode, before) => {
      const run = await waitingIn(mode);
      await before(run);
      expect(saved(run).payload.approvalMode).toBe('auto');
      jest.spyOn(queue(), 'saveEdit').mockRejectedValueOnce(full);
      await expect(choose(run, 'ask')).rejects.toThrow(full.message);
      await settle(run);
      expect(reason()).toContain(HELD);
      askForPlan(run);
      await settle(run);
      replayPlaceholders(null);
      expect(reason()).toContain(HELD);
      await cannotStart(run);
      await choose(run, 'ask');
      expect(saved(run).payload).toMatchObject({
        approvalMode: 'ask',
        planMode: true,
      });
      await startsIn(run, 'ask');
    },
  );

  it.each(['ask', 'auto'] as const)(
    'is not held when saving the mode it already had failed (%s)',
    async (mode) => {
      const run = await waitingIn(mode);
      jest.spyOn(queue(), 'saveEdit').mockRejectedValueOnce(full);
      await expect(choose(run, mode)).rejects.toThrow(full.message);
      await settle(run);
      expect(reason()).toBe(WAITING);
      await startsIn(run, mode);
    },
  );

  it('is not held when a first pick of Auto could not save the Ask it has', async () => {
    const run = await waitingIn('ask');
    const writes = jest.spyOn(queue(), 'saveEdit').mockRejectedValueOnce(full);
    await expect(
      approvals.route(
        { ...chatOf(run), mode: 'auto' },
        {},
        approvals.apply,
        () => session(),
      ),
    ).rejects.toThrow(full.message);
    await settle(run);
    expect(modesOf(writes)[0]).toBe('ask');
    await startsIn(run, 'ask');
  });

  it('keeps a saved Ask through a later Plan change when its reply was lost, and stays held', async () => {
    const run = await waitingIn('auto');
    jest.spyOn(queue(), 'saveEdit').mockImplementationOnce(savedThenLost());
    await expect(choose(run, 'ask')).rejects.toThrow(lost.message);
    askForPlan(run);
    await settle(run);
    expect(saved(run).payload).toMatchObject({
      approvalMode: 'ask',
      planMode: true,
    });
    replayPlaceholders(null);
    expect(placeholder().tab.approvalMode).toBe('auto');
    await cannotStart(run);
  });

  it('saves two quick changes in order and starts with the last', async () => {
    const run = await waitingIn('auto');
    const { started, gate, writes } = pauseSave();
    const changes = [choose(run, 'ask'), choose(run, 'auto')];
    await started;
    gate.resolve();
    await Promise.all(changes);
    await settle(run);
    expect(modesOf(writes)).toEqual(['ask', 'auto']);
    await resumesIn(run, { approvalMode: 'auto' });
  });

  it.each<[Mode, Mode | undefined, Mode, Mode]>([
    ['ask', undefined, 'auto', 'ask'],
    ['auto', undefined, 'full-access', 'auto'],
    ['auto', 'ask', 'full-access', 'ask'],
  ])(
    'waiting in %s (live: %s), shows and keeps the narrower mode when %s cannot be saved: %s',
    async (mode, live, wider, kept) => {
      const run = await waitingIn(mode, live);
      const { started, gate } = pauseSave();
      const previous = jest.fn();
      const widening = change(run, wider, { onPreviousMode: previous });
      await started;
      replayPlaceholders(null);
      expect(placeholder().tab.approvalMode).not.toBe(wider);
      gate.reject(full);
      await expect(widening).rejects.toThrow(full.message);
      await settle(run);
      expect(saved(run).payload.approvalMode).toBe(kept);
      expect(previous).toHaveBeenCalledWith(kept);
      expect(liveMode(run)).toBe(kept);
      replayPlaceholders(null);
      expect(placeholder().tab.approvalMode).toBe(kept);
    },
  );

  it.each(
    (['refused', 'unpaired', 'unavailable', 'unprepared'] as const).flatMap(
      (stage) => [[stage, 'full-access'] as const, [stage, undefined] as const],
    ),
  )(
    'saves an Ask that a wider pick replaced before the chat can start, when that pick is %s (live: %s)',
    async (stage, live) => {
      const run = await waitingIn('full-access', live);
      const save = saves();
      const { started, gate, writes } = pauseSave();
      askForPlan(run);
      await started;
      let paired = true;
      mockPairingGuard.mockReturnValue(() => paired);
      const reached = Promise.withResolvers<void>();
      const picker = openPicker(
        run,
        (request) =>
          approvals.route(
            request,
            request.mode === 'auto' ? { id: 42 } : {},
            approvals.apply,
            () => {
              if (request.mode !== 'auto') return session();
              reached.resolve();
              if (stage === 'unpaired') paired = false;
              if (stage === 'unavailable') return Promise.resolve(null);
              return stage === 'refused'
                ? session(jest.fn().mockRejectedValue(new Error('Refused')))
                : session();
            },
          ),
        { mode: 'full-access' },
      );
      picker.receive(placeholder());
      const asking = picker.pick('ask');
      await turn();
      const picks = Promise.allSettled([asking, picker.pick('auto')]);
      await reached.promise;
      await turn();
      const open = jest.fn().mockRejectedValue(new Error('No subscription'));
      const route = editRoute(jest.fn(), { openStream: open });
      if (stage === 'unprepared')
        writes.mockImplementationOnce((entry, options) =>
          route.queue.saveEdit(entry, options),
        );
      const saving = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      writes.mockImplementationOnce(async (entry) => {
        saving.resolve();
        await release.promise;
        await save(entry);
      });
      gate.resolve();
      await saving.promise;
      expect(saved(run).payload.approvalMode).toBe('full-access');
      await cannotStart(run);
      expect(liveMode(run)).toBe('ask');
      expect(picker.tab().approvalMode).toBe('full-access');
      release.resolve();
      expect((await picks)[1]).toMatchObject({ status: 'rejected' });
      await settle(run);
      route.close();
      expect(open).toHaveBeenCalledTimes(stage === 'unprepared' ? 1 : 0);
      expect(liveMode(run)).toBe('ask');
      for (const event of mockStartedEvents) picker.receive(event);
      expect(picker.tab().approvalMode).toBe('ask');
      await resumesIn(run, { approvalMode: 'ask', planMode: true });
    },
  );

  it('saves only the last of three picks behind a Plan change, and is never live above a mode it may lose', async () => {
    const triples = MODES.flatMap((first) =>
      MODES.flatMap((second) =>
        MODES.map((last) => [first, second, last] as const),
      ),
    );
    const above = (mode: Mode, limit: Mode): boolean =>
      MODES.indexOf(mode) > MODES.indexOf(limit);
    for (const confirmed of MODES) {
      const run = await waitingIn(confirmed);
      const save = saves();
      for (const picks of triples)
        for (const fails of [false, true]) {
          const [, , last] = picks;
          await choose(run, confirmed);
          approvals.live.setLiveApprovalMode('p', 'w', chatId(run), confirmed);
          const { started, gate, writes } = pauseSave();
          askForPlan(run);
          await started;
          let ceiling = confirmed;
          const tooWide: unknown[] = [];
          const check = (): void => {
            const mode = liveMode(run);
            if (!mode || above(mode, ceiling)) tooWide.push({ mode, ceiling });
          };
          const stopWatching =
            approvals.live.onApprovalAuthorityRevision(check);
          writes.mockImplementationOnce(async (entry) => {
            check();
            if (fails) throw full;
            await save(entry);
            ceiling = last;
          });
          const picker = openPicker(
            run,
            (request) => Promise.resolve(approvals.apply(request)),
            { mode: confirmed },
          );
          const replies: Promise<void>[] = [];
          for (const mode of picks) {
            if (above(ceiling, mode)) ceiling = mode;
            replies.push(picker.pick(mode));
            await turn();
            check();
          }
          const narrowest = ceiling;
          const shownEarly = picker.shown.slice();
          gate.resolve();
          const results = await Promise.allSettled(replies);
          await settle(run);
          stopWatching();
          const written = modesOf(writes);
          writes.mockRestore();
          if (!fails) picker.receive(placeholder());
          const undone = fails && above(last, narrowest);
          expect({
            picks,
            tooWide,
            shownEarly,
            written,
            live: liveMode(run),
            shown: picker.shown,
            results: results.map(({ status }) => status),
            saved: saved(run).payload.approvalMode,
          }).toEqual({
            picks,
            tooWide: [],
            shownEarly: [],
            written: [confirmed, last, ...(undone ? [narrowest] : [])],
            live: fails ? narrowest : last,
            shown: fails ? [] : [last],
            results: [
              'fulfilled',
              'fulfilled',
              fails ? 'rejected' : 'fulfilled',
            ],
            saved: undone ? narrowest : fails ? confirmed : last,
          });
        }
    }
  });

  it.each([
    ['a waiting chat', true, ['auto', 'ask'], ['ask']],
    [
      'a chat that runs',
      false,
      ['auto', 'full-access', 'ask'],
      ['auto', 'full-access', 'ask'],
    ],
  ] as const)(
    'skips picks a newer one replaced only for %s',
    async (_name, waiting, sends, shows) => {
      const run = await waitingIn('ask');
      const sent: Mode[] = [];
      const reached = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const picker = openPicker(
        run,
        async ({ mode }) => {
          sent.push(mode);
          if (sent.length > 1) return;
          reached.resolve();
          await reply.promise;
        },
        { waiting },
      );
      const auto = picker.pick('auto');
      await reached.promise;
      const later = [picker.pick('full-access'), picker.pick('ask')];
      await turn();
      expect(sent).toEqual(waiting ? sends : ['auto']);
      if (waiting) {
        const event = placeholder();
        picker.receive({
          ...event,
          queuedMessage: { ...event.queuedMessage, statusOrder: 1 },
        });
      }
      reply.resolve();
      await Promise.all([auto, ...later]);
      expect(sent).toEqual(sends);
      expect(picker.shown).toEqual(shows);
    },
  );

  it.each([true, false])(
    'settles a message that waits for the pick with the pick that replaced it (failed: %s)',
    async (fails) => {
      const run = await waitingIn('ask');
      const reached = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const picker = openPicker(run, ({ mode }) => {
        if (mode !== 'auto')
          return fails ? Promise.reject(full) : Promise.resolve();
        reached.resolve();
        return reply.promise;
      });
      const replaced = picker.pick('auto');
      await reached.promise;
      const settled = Promise.allSettled([picker.pending()]);
      const latest = Promise.allSettled([picker.pick('ask')]);
      const outcome = fails
        ? { status: 'rejected', reason: full }
        : { status: 'fulfilled' };
      expect(await latest).toMatchObject([outcome]);
      expect(await settled).toMatchObject([outcome]);
      reply.resolve();
      await replaced;
      expect(picker.shown).not.toContain('auto');
    },
  );

  it.each([
    ['numbers its answers', true],
    ['is older and does not', false],
  ])(
    'shows Auto that was saved, though Full access after it was refused, when the service %s',
    async (_name, numbered) => {
      const run = await waitingIn('ask', 'ask');
      const committed = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const picker = openPicker(run, async (request) => {
        if (request.mode === 'full-access') throw new Error('Refused');
        await approvals.apply(request);
        committed.resolve();
        await reply.promise;
      });
      expect(picker.tab().queuedHookStatusOrder).toBe(0);
      if (!numbered) picker.patch({ queuedHookStatusOrder: undefined });
      const auto = picker.pick('auto');
      await committed.promise;
      const refused = expect(picker.pick('full-access')).rejects.toThrow(
        'Refused',
      );
      await turn();
      reply.resolve();
      await auto;
      await refused;
      expect(saved(run).payload.approvalMode).toBe('auto');
      expect(liveMode(run)).toBe('auto');
      if (numbered)
        for (const event of mockStartedEvents.toReversed())
          picker.receive(event);
      expect(picker.tab().approvalMode).toBe('auto');
    },
  );

  it.each([
    ['this window', false],
    ['another window', true],
  ])(
    'shows a newer Ask of %s after a late reply to Auto',
    async (_whose, elsewhere) => {
      const run = await waitingIn('ask', 'ask');
      const committed = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const picker = openPicker(run, async (request) => {
        const answer = await approvals.route(request, {}, approvals.apply, () =>
          session(),
        );
        if (request.mode === 'auto') {
          committed.resolve();
          await reply.promise;
        }
        return answer;
      });
      const auto = picker.pick('auto');
      await committed.promise;
      const older = placeholder();
      if (elsewhere) {
        picker.receive(older);
        expect(picker.tab().approvalMode).toBe('auto');
        await change(run, 'ask');
        picker.receive(placeholder());
        picker.receive(older);
      } else await picker.pick('ask');
      reply.resolve();
      await auto;
      expect(picker.tab().approvalMode).toBe('ask');
      expect(saved(run).payload.approvalMode).toBe('ask');
    },
  );

  it('shows the saved mode from the reply when no window could be told, and from an older service that sends no status', async () => {
    const run = await waitingIn('ask', 'ask');
    const picker = openPicker(run, (request) =>
      approvals.route(request, {}, approvals.apply, () => session()),
    );
    mockWindowGone = true;
    await picker.pick('auto');
    expect(saved(run).payload.approvalMode).toBe('auto');
    expect(picker.tab()).toMatchObject({
      approvalMode: 'auto',
      queuedHookStatusOrder: 1,
      queuedMessages: [{ reason: WAITING }],
    });
    const older = openPicker(run, () => Promise.resolve());
    older.patch({ queuedHookStatusOrder: undefined });
    await older.pick('auto');
    expect(older.tab().approvalMode).toBe('auto');
    expect(older.tab().queuedHookStatusOrder).toBeUndefined();
  });

  it.each([
    ['is saved in the chat that stays', 'applied', 'ask'],
    ['is refused aloud when the chat did not take it', 'rejected', 'auto'],
  ] as const)(
    'an Ask picked just before the hook was cancelled %s',
    async (_name, outcome, shows) => {
      const run = await waitingIn('auto', 'auto');
      const picker = openPicker(
        run,
        (request) =>
          approvals.route(request, {}, approvals.apply, () => session()),
        { mode: 'auto' },
      );
      const { gate, started } = pauseSave();
      const picked = Promise.allSettled([picker.pick('ask')]);
      await started;
      expect(await controls.cancel(queueId(run), 'local')).toEqual({
        cancelled: true,
      });
      picker.patch({ queuedHookPlaceholder: false });
      mockTabCommand.mockClear().mockResolvedValueOnce({ outcome });
      gate.resolve();
      expect(await picked).toMatchObject([
        { status: outcome === 'applied' ? 'fulfilled' : 'rejected' },
      ]);
      expect(picker.tab().approvalMode).toBe(shows);
      expect(mockTabCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          command: {
            type: 'chat.set_approval_mode',
            tabId: chatId(run),
            approvalMode: 'ask',
          },
        }),
      );
    },
  );

  it('stays pending, and says it saves, until everything that holds the chat is done', async () => {
    const run = await waitingIn('ask', 'ask');
    const hold = hookChat.holdQueuedHookChatForApproval(
      { ...chatOf(run), mode: 'auto' },
      'ask',
    );
    if (typeof hold !== 'object') throw new Error('The chat was not held.');
    const applied = Promise.withResolvers<void>();
    const picker = openPicker(run, (request) =>
      approvals.route(
        request,
        {},
        async (...args) => {
          await approvals.apply(...args);
          applied.resolve();
        },
        () => session(),
      ),
    );
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const picked = picker.pick('auto');
      await applied.promise;
      await jest.advanceTimersByTimeAsync(1_000);
      expect(picker.pending()).toBeDefined();
      expect(picker.tab().queuedMessages[0]?.reason).toContain('Saving');
      await hold.release();
      await picked;
      await picker.pending();
      expect(picker.tab()).toMatchObject({
        approvalMode: 'auto',
        queuedMessages: [{ reason: WAITING }],
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([true, false])(
    'saves a failed Ask again before an older app starts the chat, and starts it only then (saved: %s)',
    async (recovers) => {
      const run = await waitingIn('auto', 'auto');
      const save = saves();
      const writes = jest
        .spyOn(queue(), 'saveEdit')
        .mockRejectedValueOnce(full);
      const picker = openPicker(
        run,
        async (request): Promise<void> => {
          await approvals.route(request, {}, approvals.apply, () => session());
        },
        { mode: 'auto' },
      );
      picker.patch({
        queuedHookStatusOrder: undefined,
        pendingAttachments: [{ name: 'notes.txt' }],
      });
      await expect(picker.pick('ask')).rejects.toThrow(full.message);
      await settle(run);
      clearActivity();
      await pause(50);
      expect(mockDaemonCalls).toEqual([]);
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      writes.mockImplementationOnce(async (entry) => {
        started.resolve();
        await gate.promise;
        if (!recovers) throw full;
        await save(entry);
      });
      const savedAtStart: unknown[] = [];
      mockOnCreate = (): void => {
        savedAtStart.push(saved(run).payload.approvalMode);
      };
      Object.assign(mockRuntime.hookQueue, {
        attachedOwnerClient: () =>
          Promise.resolve({ instruction: () => force(run) }),
      });
      const starting = controlsRoute.forceQueuedHookChatInDaemon(queueId(run));
      await started.promise;
      expect(mockDaemonCalls).toEqual([]);
      gate.resolve();
      expect(await starting).toEqual({ forced: recovers });
      expect(
        mockStartedEvents
          .slice(1)
          .filter(
            (event) => event.queuedMessage && !event.queuedHookStatusOnly,
          ),
      ).toEqual([]);
      expect(savedAtStart).toEqual(recovers ? ['ask'] : []);
      expect(mockMainRuns).toMatchObject(
        recovers ? [{ approvalMode: 'ask' }] : [],
      );
      expect(waitsStill(run)).toBe(!recovers);
    },
  );

  it.each(['a final reply', 'a late message about Ask'])(
    'keeps Auto that was confirmed while the chat started in Ask, after %s',
    async (delivery) => {
      const run = await waitingIn('ask');
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const replied = Promise.withResolvers<Reply>();
      const deliver = Promise.withResolvers<void>();
      const picker = openPicker(run, async (request) => {
        const answer = await approvals.route(request, {}, approvals.apply, () =>
          session(
            jest.fn(async () => {
              reached.resolve();
              await resume.promise;
              return {};
            }),
          ),
        );
        replied.resolve(answer);
        await deliver.promise;
        return answer;
      });
      const picking = picker.pick('auto');
      await reached.promise;
      const asked = placeholder();
      expect(asked.queuedMessage.statusOrder).toBe(1);
      mockWindowGone = true;
      clearActivity();
      await finished(run);
      expect(
        mockDaemonCalls.find(
          ({ operation }) => operation === 'core.chat.create',
        )?.params.action,
      ).toMatchObject({ tabId: chatId(run), approvalMode: 'ask' });
      picker.canonical({ type: 'tab.upserted', tab: asked.tab });
      mockTabCommand.mockResolvedValueOnce({ outcome: 'applied' });
      resume.resolve();
      const answer = await replied.promise;
      expect(mockTabCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          command: {
            type: 'chat.set_approval_mode',
            tabId: chatId(run),
            approvalMode: 'auto',
          },
        }),
      );
      expect(liveMode(run)).toBe('auto');
      picker.canonical({
        type: 'tab.metadata_patched',
        tabId: chatId(run),
        patch: { approvalMode: 'auto' },
      });
      if (delivery === 'a late message about Ask') {
        picker.receive(asked);
        expect(picker.tab().approvalMode).toBe('auto');
      } else {
        expect(answer).toMatchObject({ chatApprovalMode: 'auto' });
        expect(answer).not.toHaveProperty('queuedHookStatus.approvalMode');
      }
      deliver.resolve();
      await picking;
      expect(picker.tab().approvalMode).toBe('auto');
      expect(picker.tab().queuedMessages[0]?.reason).not.toContain('Saving');
      expect(mockMainRuns).toHaveLength(1);
    },
  );

  it('refuses an older Auto as soon as another window picks Ask, and never saves it', async () => {
    const run = await waitingIn('ask', 'ask');
    const writes = jest.spyOn(queue(), 'saveEdit');
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    mockTabCommand.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return { outcome: 'not_found' };
    });
    const pick = (mode: Mode): Promise<Reply> =>
      approvals.route({ ...chatOf(run), mode }, {}, approvals.apply, () =>
        session(),
      );
    const auto = pick('auto');
    await started.promise;
    const picks = Promise.allSettled([auto, pick('ask')]);
    gate.resolve();
    expect(await picks).toMatchObject([
      { status: 'rejected', reason: { payload: { kind: 'conflict' } } },
      { status: 'fulfilled' },
    ]);
    expect(new Set(modesOf(writes))).toEqual(new Set(['ask']));
    expect(saved(run).payload.approvalMode).toBe('ask');
  });

  it.each([
    ['before it is saved', false],
    ['while it is saved', true],
  ])(
    'never widens, or shows that it did, when pairing ends %s',
    async (_when, late) => {
      const run = await waitingIn('ask', 'ask');
      const save = saves();
      let paired = true;
      const { started, gate, writes } = pauseSave();
      if (late)
        writes.mockImplementationOnce(async (entry) => {
          await save(entry);
          paired = false;
        });
      askForPlan(run);
      await started;
      if (late) {
        gate.reject(full);
        await settle(run);
        expect(reason()).toContain("Couldn't save Plan");
      }
      const scheduled = Promise.withResolvers<void>();
      const update = hookChat.updateQueuedHookChatApprovalMode;
      jest
        .spyOn(hookChat, 'updateQueuedHookChatApprovalMode')
        .mockImplementationOnce((...args) => {
          const pending = update(...args);
          scheduled.resolve();
          return pending;
        });
      const widening = change(run, 'full-access', {
        commitGuard: () => paired,
      });
      const refused = expect(widening).rejects.toThrow('Remote pairing ended');
      if (!late) {
        await scheduled.promise;
        paired = false;
        gate.resolve();
      }
      await refused;
      await settle(run);
      expect(saved(run).payload).toMatchObject({
        approvalMode: 'ask',
        planMode: true,
      });
      expect(liveMode(run)).toBe('ask');
      expect(
        mockStartedEvents.map(({ tab }) => tab.approvalMode),
      ).not.toContain('full-access');
      expect(reason()).toBe(WAITING);
      if (!late) expect(modesOf(writes)).not.toContain('full-access');
    },
  );

  it('gives up after 15 seconds on a chat that does not answer, and a late answer widens nothing', async () => {
    const run = await waitingIn('ask', 'ask');
    const writes = jest.spyOn(queue(), 'saveEdit');
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<{ outcome: string }>();
    mockTabCommand.mockImplementationOnce(() => {
      started.resolve();
      return answer.promise;
    });
    jest.useFakeTimers();
    const widening = Promise.allSettled([change(run, 'full-access')]);
    try {
      await started.promise;
      await jest.advanceTimersByTimeAsync(15_000);
      expect(await widening).toMatchObject([{ status: 'rejected' }]);
    } finally {
      jest.useRealTimers();
      answer.resolve({ outcome: 'not_found' });
    }
    expect(mockTabCommand.mock.calls[0]).toMatchObject([
      { command: { type: 'chat.patch_tab_settings', patch: {} } },
    ]);
    const now = jest.spyOn(performance, 'now').mockReturnValue(0);
    mockTabCommand.mockImplementationOnce(() => {
      now.mockReturnValue(15_001);
      return Promise.resolve({ outcome: 'not_found' });
    });
    await expect(change(run, 'auto')).rejects.toThrow('timed out');
    now.mockRestore();
    expect(writes).not.toHaveBeenCalled();
    expect(liveMode(run)).toBe('ask');
    expect(await force(run)).toEqual({ forced: true });
    expect(mockMainRuns).toMatchObject([{ approvalMode: 'ask' }]);
  });

  it('gives up after 15 seconds when it cannot reach the service, and sends neither the change nor an undo', async () => {
    const run = await waitingIn('ask', 'ask');
    const opening = Promise.withResolvers<void>();
    const attached = Promise.withResolvers<{ close: () => void }>();
    const instruction = jest.fn().mockResolvedValue({ status: 'saved' });
    const route = editRoute(instruction, {
      openStream: () => {
        opening.resolve();
        return attached.promise;
      },
    });
    const writes = jest
      .spyOn(queue(), 'saveEdit')
      .mockImplementation((entry, options) => {
        jest.useFakeTimers();
        return route.queue.saveEdit(entry, options);
      });
    const widening = Promise.allSettled([change(run, 'auto')]);
    try {
      await opening.promise;
      await jest.advanceTimersByTimeAsync(15_000);
      expect(await widening).toMatchObject([{ status: 'rejected' }]);
      attached.resolve({ close: jest.fn() });
      await jest.advanceTimersByTimeAsync(0);
    } finally {
      jest.useRealTimers();
      route.close();
    }
    expect(instruction).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledTimes(1);
    expect(saved(run).payload.approvalMode).toBe('ask');
    expect(liveMode(run)).toBe('ask');
  });

  it('gives a save only the seconds that are left, also after the clock moved back', async () => {
    const run = await waitingIn('auto');
    const instruction = jest
      .fn<Promise<unknown>, unknown[]>()
      .mockResolvedValue({ status: 'saved' });
    const opened = Promise.withResolvers<void>();
    const attached = Promise.withResolvers<{ close: () => void }>();
    const route = editRoute(instruction, {
      openStream: () => {
        opened.resolve();
        return attached.promise;
      },
    });
    jest
      .spyOn(queue(), 'saveEdit')
      .mockImplementationOnce((entry) => route.queue.saveEdit(entry));
    jest.useFakeTimers();
    try {
      const asking = choose(run, 'ask');
      await opened.promise;
      await jest.advanceTimersByTimeAsync(10_000);
      jest.setSystemTime(Date.now() - 60_000);
      attached.resolve({ close: jest.fn() });
      await asking;
      expect(instruction.mock.calls[0]?.[2]).toMatchObject({
        metadata: { deadlineAt: new Date(Date.now() + 5_000).toISOString() },
      });
    } finally {
      jest.useRealTimers();
      route.close();
    }
  });

  it.each([
    ['', false],
    [', also after the clock moved back', true],
  ])(
    'undoes a wider mode the service took but never answered for%s',
    async (_name, stepsBack) => {
      const run = await waitingIn('ask', 'ask');
      const hello = Promise.withResolvers<CanopyJsonRpcMessage>();
      const silent = Promise.withResolvers<CanopyJsonRpcMessage>();
      const sent = Promise.withResolvers<void>();
      const connection = new AbortController();
      const edit = 'core.initiatedWork.queue.edit';
      const client = await createCanopyClient({
        clientName: 'desktop-test',
        clientVersion: '1.0.0',
        definitions: {
          queries: {},
          instructions: CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        connection: {
          connectionId: 'queue-test',
          signal: connection.signal,
          receive: jest
            .fn()
            .mockReturnValueOnce(hello.promise)
            .mockReturnValue(silent.promise),
          send(message, options): Promise<void> {
            if (!('method' in message && 'id' in message))
              return Promise.resolve();
            if (message.method === 'core.runtime.initialize')
              hello.resolve({
                jsonrpc: '2.0',
                id: message.id,
                result: {
                  runtime: {
                    runtimeId: 'test-runtime',
                    hostId: 'test-host',
                    authorityId: 'local',
                    profile: 'core+worker',
                    daemonEpoch: 'epoch-1',
                    protocolVersions: [1],
                    state: 'ready',
                    buildVersion: '1.0.0',
                  },
                  selectedProtocolVersion: 1,
                  capabilities: { operations: [edit], events: [], streams: [] },
                  limits: {},
                  authentication: { required: false, methods: [] },
                },
              });
            if (message.method === edit) {
              options?.beforeWrite?.();
              sent.resolve();
            }
            return Promise.resolve();
          },
          openChannel: jest.fn(),
          onChannel: jest.fn(),
          close(): void {
            connection.abort();
            silent.reject(new Error('Closed'));
          },
        },
      });
      const route = editRoute(
        (...args: Parameters<typeof client.instruction>) => {
          if (stepsBack) jest.setSystemTime(Date.now() - 60_000);
          return client.instruction(...args);
        },
      );
      const save = saves();
      const writes = jest
        .spyOn(queue(), 'saveEdit')
        .mockImplementationOnce(async (entry, options) => {
          await save(entry);
          jest.useFakeTimers();
          return route.queue.saveEdit(entry, options);
        });
      const widening = Promise.allSettled([change(run, 'auto')]);
      try {
        await sent.promise;
        await jest.advanceTimersByTimeAsync(16_000);
      } finally {
        jest.useRealTimers();
        route.close();
        await client.close();
      }
      expect(await widening).toMatchObject([
        {
          status: 'rejected',
          reason: { payload: { kind: 'deadline_exceeded' } },
        },
      ]);
      expect(modesOf(writes)).toEqual(['auto', 'ask']);
      expect(saved(run).payload.approvalMode).toBe('ask');
      expect(liveMode(run)).toBe('ask');
    },
  );

  it('keeps every change waiting, says which, and saves them together, when an older service cannot protect a saved Ask', async () => {
    const run = await waitingIn('auto');
    const save = saves();
    const loses = savedThenLost();
    const instruction = jest.fn((_name: string, params: object) =>
      'limitToSavedApprovalMode' in params
        ? Promise.reject(new Error('Unexpected field'))
        : Promise.resolve({ status: 'saved' }),
    );
    const route = editRoute(instruction);
    const writes = jest
      .spyOn(queue(), 'saveEdit')
      .mockImplementationOnce(loses)
      .mockImplementationOnce((entry, options) =>
        route.queue.saveEdit(entry, options),
      );
    await expect(choose(run, 'ask')).rejects.toThrow(lost.message);
    askForPlan(run);
    await settle(run);
    route.close();
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]?.[1]).toMatchObject({
      limitToSavedApprovalMode: true,
      payload: { planMode: true },
    });
    expect(saved(run).payload).toMatchObject({
      approvalMode: 'ask',
      planMode: false,
    });
    const told = reason();
    expect(told).toContain("Couldn't save the approval mode or Plan");
    expect(told).toContain('pending changes');
    expect(told).toContain('Choose Ask again');
    replayPlaceholders(null);
    expect(reason()).toBe(told);
    await cannotStart(run);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    writes.mockImplementationOnce(async (entry) => {
      started.resolve();
      await gate.promise;
      await save(entry);
    });
    const again = choose(run, 'ask');
    await started.promise;
    expect(reason()).toBe(told);
    gate.resolve();
    await again;
    expect(saved(run).payload).toMatchObject({
      approvalMode: 'ask',
      planMode: true,
    });
    expect(reason()).toBe(WAITING);
  });

  it('says that Plan was not saved until a later change saves it, and that a start failed until the next try', async () => {
    const run = await waitingIn('auto');
    const writes = jest.spyOn(queue(), 'saveEdit').mockRejectedValueOnce(full);
    askForPlan(run);
    await settle(run);
    const told = reason();
    expect(told).toContain("Couldn't save Plan");
    expect(told).toContain('try again');
    expect(told).toContain('Change Plan');
    expect(saved(run).payload.planMode).toBe(false);
    replayPlaceholders(null);
    expect(reason()).toBe(told);
    expect(placeholder().tab.planMode).toBe(true);
    hookChat.updateQueuedHookChatThinkingLevel({
      ...chatOf(run),
      level: 'medium',
    });
    await settle(run);
    expect(reason()).toBe(WAITING);
    expect(saved(run).payload).toMatchObject({
      planMode: true,
      approvalMode: 'auto',
    });
    writes.mockRejectedValueOnce(full);
    askForPlan(run);
    await settle(run);
    const warned = placeholder().queuedMessage.statusOrder ?? 0;
    jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockRejectedValueOnce(new Error('Cannot start'));
    await expect(force(run)).rejects.toThrow("It's still waiting");
    expect(reason()).toBe("Couldn't start yet. Trying again.");
    expect(placeholder().queuedMessage.statusOrder).toBeGreaterThan(warned);
    const picker = openPicker(run, () => Promise.resolve());
    const event = placeholder();
    picker.receive({
      ...event,
      queuedMessage: { ...event.queuedMessage, forceLocked: true },
    });
    expect(picker.tab().queuedMessages).toMatchObject([
      { reason: "Couldn't start yet. Trying again.", forceLocked: true },
    ]);
  });

  it('keeps an attached file and a Plan choice in the tab while warnings come and go', async () => {
    const run = await waitingIn('auto');
    const picker = openPicker(run, () => Promise.resolve(), { mode: 'auto' });
    const typed = {
      pendingAttachments: [{ name: 'notes.txt' }],
      planMode: true,
    };
    picker.patch(typed);
    jest.spyOn(queue(), 'saveEdit').mockRejectedValueOnce(full);
    hookChat.updateQueuedHookChatThinkingLevel({
      ...chatOf(run),
      level: 'medium',
    });
    await settle(run);
    expect(placeholder().queuedHookStatusOnly).toBe(true);
    picker.receive(placeholder());
    expect(picker.tab()).toMatchObject(typed);
    expect(picker.tab().queuedMessages[0]?.reason).toContain(
      "Couldn't save thinking level",
    );
    askForPlan(run);
    await settle(run);
    for (const event of mockStartedEvents) picker.receive(event);
    expect(picker.tab()).toMatchObject({
      ...typed,
      queuedMessages: [{ reason: WAITING }],
    });
  });

  it.each([0, 1])(
    'takes over a Plan choice from another window, but not over one still being saved here (status %i)',
    async (order) => {
      const run = await waitingIn('auto');
      const files = { pendingAttachments: [{ name: 'notes.txt' }] };
      const idle = openPicker(run, () => Promise.resolve(), { mode: 'auto' });
      const saving = openPicker(run, () => Promise.resolve(), { mode: 'auto' });
      for (const picker of [idle, saving])
        picker.patch({ ...files, planMode: false });
      askForPlan(run);
      await settle(run);
      if (order) {
        const hold = hookChat.holdQueuedHookChatForApproval(
          { ...chatOf(run), mode: 'ask' },
          'auto',
        );
        if (typeof hold !== 'object') throw new Error('The chat was not held.');
        await hold.release();
      }
      replayPlaceholders(null);
      expect(placeholder().queuedMessage.statusOrder).toBe(order);
      saving.receive(placeholder(), true);
      expect(saving.tab()).toMatchObject({
        planMode: false,
        queuedHookStatusOrder: order,
      });
      idle.receive(placeholder(), false);
      expect(idle.tab()).toMatchObject({ ...files, planMode: true });
    },
  );

  it('keeps a thinking level still being saved here, and then takes later ones', async () => {
    const run = await waitingIn('auto');
    const picker = openPicker(run, () => Promise.resolve(), { mode: 'auto' });
    const setLevel = async (
      level: 'low' | 'medium' | 'high',
    ): Promise<void> => {
      hookChat.updateQueuedHookChatThinkingLevel({ ...chatOf(run), level });
      await settle(run);
      expect(saved(run).payload.thinkingLevel).toBe(level);
    };
    await setLevel('low');
    replayPlaceholders(null);
    const low = placeholder();
    picker.receive(low, false);
    const saveEnded = picker.editThinking();
    picker.patch({
      pendingAttachments: [{ name: 'notes.txt' }],
      thinkingLevel: 'medium',
      modelConfig: { ...picker.tab().modelConfig, thinkingLevel: 'medium' },
    });
    picker.receive(low, false);
    expect(picker.tab().thinkingLevel).toBe('medium');
    await setLevel('medium');
    saveEnded();
    await setLevel('high');
    replayPlaceholders(null);
    picker.receive(placeholder(), false);
    expect(picker.tab()).toMatchObject({
      thinkingLevel: 'high',
      modelConfig: { thinkingLevel: 'high' },
      pendingAttachments: [{ name: 'notes.txt' }],
    });
  });

  it.each([
    ['nothing else changes', 'ask'],
    ['a wider mode is refused meanwhile', 'ask'],
    ['a wider mode is accepted meanwhile', 'full-access'],
  ] as const)(
    'saves Plan once, though preparing it took over 15 seconds, when %s',
    async (when, mode) => {
      const run = await waitingIn('ask', 'ask');
      const folder = Promise.withResolvers<string>();
      const preparing = Promise.withResolvers<void>();
      const base = jest.fn(() => {
        preparing.resolve();
        return folder.promise;
      });
      const instruction = jest.fn().mockResolvedValue({ status: 'saved' });
      const route = editRoute(instruction, { base });
      const save = saves();
      jest
        .spyOn(queue(), 'saveEdit')
        .mockImplementation(async (entry, options) =>
          (await route.queue.saveEdit(entry, options)) === false
            ? false
            : save(entry),
        );
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const refused = when === 'a wider mode is refused meanwhile';
      mockTabCommand.mockImplementationOnce(async () => {
        asked.resolve();
        await answer.promise;
        return { outcome: refused ? 'refused' : 'not_found' };
      });
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        askForPlan(run);
        await preparing.promise;
        await jest.advanceTimersByTimeAsync(14_000);
        const widening =
          when !== 'nothing else changes' &&
          Promise.allSettled([
            approvals.route(
              { ...chatOf(run), mode: 'full-access' },
              {},
              approvals.apply,
              () => session(),
            ),
          ]);
        if (widening) await asked.promise;
        await jest.advanceTimersByTimeAsync(2_000);
        expect(instruction).not.toHaveBeenCalled();
        folder.resolve('/project');
        await jest.advanceTimersByTimeAsync(0);
        answer.resolve();
        if (widening)
          expect(await widening).toMatchObject([
            { status: refused ? 'rejected' : 'fulfilled' },
          ]);
        await settle(run);
      } finally {
        jest.useRealTimers();
        route.close();
      }
      expect(base).toHaveBeenCalledTimes(2);
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(mockDaemonCalls).toEqual([]);
      expect(saved(run).payload.approvalMode).toBe(mode);
      jest.mocked(mockRuntime.hookQueue).saveEdit.mockRestore();
      await resumesIn(run, { planMode: true });
    },
  );
});
describe('Start now on a waiting chat', () => {
  const press = (run: HookRun): Promise<{ forced: boolean }> =>
    controlsRoute.forceQueuedHookChatInDaemon(queueId(run));
  async function waitingChat(): Promise<{
    run: HookRun;
    force: jest.Mock<Promise<{ forced: boolean }>, []>;
  }> {
    const run = await queued();
    const force = jest.fn(() => controls.force(queueId(run)));
    Object.assign(mockRuntime.hookQueue, {
      attachedOwnerClient: () => Promise.resolve({ instruction: force }),
    });
    return { run, force };
  }
  function pauseStart(): {
    gate: PromiseWithResolvers<void>;
    reached: Promise<void>;
  } {
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const { hookQueue } = mockRuntime;
    const mark = hookQueue.markStarting.bind(hookQueue);
    jest.spyOn(hookQueue, 'markStarting').mockImplementationOnce(async (id) => {
      reached.resolve();
      await gate.promise;
      return mark(id);
    });
    return { gate, reached: reached.promise };
  }

  it('starts the chat once for two presses, and tells both', async () => {
    const { run, force } = await waitingChat();
    const { gate, reached } = pauseStart();
    const presses = [press(run), press(run)];
    await reached;
    gate.resolve();
    expect(await Promise.all(presses)).toEqual([
      { forced: true },
      { forced: true },
    ]);
    expect(force).toHaveBeenCalledTimes(1);
    expect(startedChats()).toEqual([chatId(run)]);
  });

  it.each([true, false])(
    'tells how a start that was already under way ended (started: %s)',
    async (starts) => {
      const { run, force } = await waitingChat();
      const { gate, reached } = pauseStart();
      clearActivity();
      await reached;
      const pressed = press(run);
      await until(() => force.mock.results.length === 1, 'the press');
      await force.mock.results[0]?.value;
      if (starts) gate.resolve();
      else gate.reject(new Error('Writer unavailable'));
      expect(await pressed).toEqual({ forced: starts });
      expect(startedChats()).toEqual(starts ? [chatId(run)] : []);
    },
  );

  it('says a chat started that an earlier try already started', async () => {
    const { run } = await waitingChat();
    const ids = {
      chatId: chatId(run),
      userMessageId: hookChat.hookChatIds(run).userMessageId,
    };
    const { claimOperationId } = await mockRuntime.hookChatClaims.claim({
      runOperationId: run.operationId,
      ...ids,
      scope: { workspaceId: 'p', worktreeId: 'w' },
    });
    await mockRuntime.hookChatClaims.recordAccepted(claimOperationId, ids);
    expect(await press(run)).toEqual({ forced: true });
    expect(mockDaemonCalls).toEqual([]);
  });

  it.each<[string, { forced?: true; byItself?: true; left?: true }, number]>([
    ['a refused press', {}, 1],
    ['a chat that started', { forced: true }, 0],
    ['a start nobody pressed', { byItself: true }, 0],
    ['a chat that already left the queue', { left: true }, 0],
  ])(
    'shows its try-again message for %s: %o, %s times',
    async (_name, { forced = false, byItself, left }, messages) => {
      interface QueueState {
        worktreeChats: {
          'p/w': {
            tabs: {
              id: string;
              queuedMessages: { queuedHookQueueId: string }[];
            }[];
          };
        };
      }
      const { createQueueSlice } = jest.requireActual<{
        createQueueSlice(
          this: void,
          set: () => void,
          get: () => QueueState,
        ): {
          forceQueuedMessage(
            index: number,
            chat: ReturnType<typeof chatOf>,
            options?: { releaseHold: true },
          ): void;
        };
      }>('../../renderer/src/stores/chat/slices/queue');
      const tab = { id: 'c', queuedMessages: [{ queuedHookQueueId: 'q' }] };
      const reply = Promise.withResolvers<{ forced: boolean }>();
      mockForceHook.mockReturnValue(reply.promise);
      createQueueSlice(jest.fn(), () => ({
        worktreeChats: { 'p/w': { tabs: [tab] } },
      })).forceQueuedMessage(
        0,
        { projectId: 'p', worktreeId: 'w', chatId: 'c' },
        byItself ? undefined : { releaseHold: true },
      );
      expect(mockForceHook).toHaveBeenCalledWith({ queueId: 'q' });
      if (left) tab.queuedMessages = [];
      reply.resolve({ forced });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockAddToast).toHaveBeenCalledTimes(messages);
    },
  );
});

describe('the link to a background service of another version', () => {
  const HOST_REQUESTS = 'core.initiatedWork.queue.hostRequests';
  const MARK_STARTING = 'core.initiatedWork.queue.markStarting';
  function connectTo(
    revisions: Record<string, number>,
    instruction: unknown,
    hookVariables?: jest.Mock,
  ): {
    route: ReturnType<typeof createDaemonHookQueueRoute>;
    opened: unknown[];
    push: (item: unknown) => void;
  } {
    const opened: unknown[] = [];
    const streams: ((item: unknown) => void)[] = [];
    const route = createDaemonHookQueueRoute({
      client: jest.fn().mockResolvedValue({
        signal: new AbortController().signal,
        manifest: {
          schemaRevisions: new Map(
            Object.entries({
              'core.initiatedWork.queue.resume': 5,
              ...revisions,
            }),
          ),
        },
        openStream: (
          _name: string,
          params: unknown,
          handlers: { onFrame(frame: unknown): void },
        ) => {
          opened.push(params);
          streams.push((item) => handlers.onFrame({ kind: 'item', item }));
          return Promise.resolve({ close: () => undefined });
        },
        instruction,
      }),
      base: () => Promise.resolve('/project'),
      getOperation: (id) => mockRuntime.operations.get(id),
      cancelQueuedPipeline: () => Promise.resolve(false),
      onError: () => undefined,
      ...(hookVariables && { hookVariables }),
    });
    return { route, opened, push: (item) => streams.at(-1)?.(item) };
  }

  it.each([
    ['an older one takes', 1],
    ['a current one refuses', 2],
  ])(
    'sends Start now once, in words the service knows, when %s it',
    async (_name, revision) => {
      const run = await queued();
      const { operationId } = await record(run);
      const mark = jest.fn(() =>
        revision === 1
          ? Promise.resolve({ status: 'started' })
          : Promise.reject(new Error('Force refused')),
      );
      const { route } = connectTo(
        {
          [HOST_REQUESTS]: 5,
          ...(revision === 2 && { [MARK_STARTING]: revision }),
        },
        mark,
      );
      const started = route.queue.markStarting(operationId, 'force-id');
      if (revision === 1) await expect(started).resolves.toBe('started');
      else await expect(started).rejects.toThrow('Force refused');
      route.close();
      expect(mark.mock.calls).toEqual([
        [
          MARK_STARTING,
          {
            kind: 'chat',
            operationId,
            queueId: queueId(run),
            ...(revision === 2 && { forceRequestId: 'force-id' }),
          },
        ],
      ]);
    },
  );

  it.each([
    ['none to one that cannot ask', 6, undefined],
    ['the listed ones to one that asks for them', 7, true],
    ['all, with the names left out, to a current one', 8, 'all'],
  ])(
    'offers and passes shell variables for a hook: %s',
    async (_what, revision, offered) => {
      const given = { variables: { FOO: 'custom' }, leftOut: ['BIG_FOO'] };
      const read = jest.fn().mockResolvedValueOnce(given);
      const answers = jest.fn().mockResolvedValue({ status: 'ack' });
      const { route, opened, push } = connectTo(
        { [HOST_REQUESTS]: revision },
        answers,
        read,
      );
      const { queue: served } = route;
      const host: unknown = {};
      Reflect.apply(
        (...args: Parameters<typeof served.registerHost>) =>
          served.registerHost(...args),
        undefined,
        ['pipeline', host],
      );
      await until(() => opened.length === 1, 'the stream');
      expect(opened).toMatchObject([
        offered === undefined ? {} : { hookVariables: offered },
      ]);
      if (offered === undefined)
        expect(opened[0]).not.toHaveProperty('hookVariables', true);
      else {
        const ask = (requestId: string): void =>
          push({
            step: 'hookVariables',
            requestId,
            generation: 1,
            scope: { workspaceId: 'p', worktreeId: 'w' },
          });
        ask('ask-1');
        await until(() => answers.mock.calls.length === 1, 'the variables');
        read.mockRejectedValueOnce(new Error('No shell'));
        ask('ask-2');
        await until(() => answers.mock.calls.length === 2, 'the refusal');
        const all = offered === 'all';
        const refusal: unknown = expect.objectContaining({
          status: 'invalidated',
        });
        expect(read).toHaveBeenCalledWith(all);
        expect(answers.mock.calls.map((call: unknown[]) => call[1])).toEqual([
          expect.objectContaining({
            requestId: 'ask-1',
            answer: {
              status: 'hookVariables',
              variables: given.variables,
              ...(all && { leftOut: given.leftOut }),
            },
          }),
          expect.objectContaining({
            requestId: 'ask-2',
            answer: refusal,
          }),
        ]);
      }
      route.close();
    },
  );
});

describe('a queued chat whose hook cannot be matched', () => {
  const unlike = 'original chat action';
  it.each<[string, string, string, () => Promise<void> | void]>([
    [
      'only a command is left',
      unlike,
      'Review',
      (): Promise<void> => hookIs([{ type: 'command', command: 'notify' }]),
    ],
    [
      'two actions read the same',
      unlike,
      'Review',
      (): Promise<void> => hookIs([REVIEW, REVIEW]),
    ],
    [
      'it now comes from another file',
      unlike,
      'Review',
      (): Promise<void> => hookIs([REVIEW], 'local-override'),
    ],
    [
      'its condition changed',
      unlike,
      'Review',
      (): Promise<void> => hookIs([{ ...REVIEW, 'if-command': 'exit 1' }]),
    ],
    [
      'the saved prompt was edited outside the app',
      'does not match',
      'Publish',
      (): void => undefined,
    ],
  ])('keeps waiting when %s', async (_name, reason, prompt, change) => {
    const run = await queued();
    await change();
    await expect(
      recovery().revalidateQueuedHookWork(
        await record(run),
        0,
        'chat',
        new AbortController().signal,
        prompt,
      ),
    ).rejects.toThrow(reason);
  });

  const ORGANIZATION = '0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11';
  const PAUSES_UNREAD =
    "Couldn't read this worktree's paused hooks. Trying again. You can cancel it.";
  it.each<[string, () => Promise<unknown> | void, object]>([
    [
      'the project owner cannot be read',
      async (): Promise<void> => {
        jest
          .spyOn(
            await import('../lib/project-owner'),
            'resolveProjectSavedOwner',
          )
          .mockResolvedValue({ kind: 'unknown' });
      },
      {},
    ],
    [
      'the paused hooks cannot be read',
      (): void => {
        jest
          .mocked(readWorkspaceWorktreesDetailed)
          .mockResolvedValueOnce({ authority: 'ok', worktrees: [ROW] })
          .mockRejectedValueOnce(new Error('Pause read interrupted'));
      },
      { message: PAUSES_UNREAD },
    ],
    [
      'the project settings cannot be read',
      (): void => {
        jest.mocked(readWorkspaceConfigDetailed).mockResolvedValueOnce({
          ...manifestSnapshot,
          authority: 'unreadable',
        });
      },
      {},
    ],
  ])('waits, for a chat and a workflow, when %s', async (_name, fail, why) => {
    const run = await queued();
    const operation = await record(run);
    const account = `org:${ORGANIZATION}`;
    for (const kind of ['chat', 'pipeline'] as const) {
      await hookIs([
        kind === 'chat'
          ? { ...REVIEW, executionContext: account }
          : {
              type: 'pipeline',
              source: 'local',
              id: 'review',
              executionContext: account,
            },
      ]);
      await ownProject(account);
      const check = (): Promise<RecoveryModule.QueuedHookRevalidation> =>
        recovery().revalidateQueuedHookWork(
          operation,
          0,
          kind,
          new AbortController().signal,
          'Review',
        );
      await fail();
      await expect(check()).rejects.toMatchObject({
        name: 'OperationRecoveryUnavailableError',
        ...why,
      });
      await ownProject(account);
      await expect(check()).resolves.toMatchObject({ status: 'valid' });
      await ownProject('personal');
      await expect(check()).resolves.toMatchObject({ status: 'invalidated' });
    }
  });
});

describe('a hook chat while the background service runs chats', () => {
  const RAN = [
    'core.chat.create',
    'core.chat.message.send',
    'core.chat.turn.launch',
  ] as const;
  const [CREATE, SEND, LAUNCH] = RAN;
  const RAW_ERROR =
    "ENOENT: no such file or directory, open '/Users/ada/private/notes.json'";
  const LOGGED =
    "An unexpected error stopped it. The details are in the app's log on the computer that runs the hook.";
  type Route = 'service' | 'app' | 'terminal';

  beforeEach(clearActivity);

  const operations = (): string[] =>
    mockDaemonCalls.map(({ operation }) => operation);
  const paramsOf = (operation: string): Record<string, unknown> => {
    const found = mockDaemonCalls.find((each) => each.operation === operation);
    if (!found) throw new Error(`${operation} was not called`);
    return found.params;
  };
  const shown = (): (string | undefined)[] =>
    mockNotices.map((event) => buildHookCompletionToast(event)?.message);
  const promptsRun = (): number =>
    mockTurnsRun.length + mockMainRuns.length + mockTerminalRuns.length;
  const modeRun = (): unknown =>
    mockMainRuns.at(-1)?.approvalMode ??
    mockTerminalLaunches.at(-1)?.ceiling ??
    z
      .looseObject({ approval: z.looseObject({ mode: z.string() }) })
      .parse(paramsOf(SEND).launchIntent).approval.mode;
  const claimState = async (run: HookRun): Promise<string | undefined> =>
    (
      await mockRuntime.hookChatClaims.lookup({
        runOperationId: run.operationId,
        chatId: chatId(run),
        userMessageId: hookChat.hookChatIds(run).userMessageId,
        scope: { workspaceId: 'p', worktreeId: 'w' },
      })
    )?.state;
  const waiting = (worktreeId = 'w'): Promise<boolean> =>
    hasWaitingHookChat({ projectId: 'p', worktreeId });
  const ended = (run: HookRun): Promise<void> =>
    until(
      async () => ['failed', 'completed'].includes((await record(run)).status),
      'the hook chat to end',
    );

  function openOn(route: Route): ChatHookAction {
    if (route !== 'service') mainPromptHarness.useMainRoute();
    if (route === 'terminal')
      mockPreferences = {
        ...preferences(),
        defaultChatInterfaceMode: 'claude-code',
      };
    mockWorkspaceDefaultMode = 'full-access';
    return {
      ...(route === 'terminal' ? CLAUDE_REVIEW : REVIEW),
      approvalMode: 'full-access',
    };
  }
  const pauseHook = (): void =>
    setWorktrees({ ...ROW, pausedHookKeys: [HOOK_KEY] });
  const failSettings = (during = (): void => undefined): void => {
    jest.mocked(readWorkspaceConfigDetailed).mockImplementation(() => {
      during();
      return Promise.reject(new Error('Settings unavailable'));
    });
  };
  const readSettings = (): void => {
    jest
      .mocked(readWorkspaceConfigDetailed)
      .mockResolvedValue(manifestSnapshot);
  };
  const afterCreate = (run: () => void): void => {
    mockOnCreate = (): void => {
      mockOnCreate = undefined;
      run();
    };
  };
  function holdRetries(delay = 30_000): {
    planned: () => number;
    live: () => number;
    fire: () => void;
  } {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const retries = new Map<unknown, () => void>();
    let planned = 0;
    jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((run: () => void, ms?: number): NodeJS.Timeout => {
        if (ms !== delay) return realSetTimeout(run, ms);
        const held = realSetTimeout(() => undefined, 0);
        planned += 1;
        retries.set(held, run);
        return held;
      });
    jest.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      retries.delete(timer);
      realClearTimeout(timer);
    });
    return {
      planned: () => planned,
      live: () => retries.size,
      fire: (): void => {
        const due = Array.from(retries.values());
        retries.clear();
        for (const run of due) run();
      },
    };
  }
  async function staysEnded(
    run: HookRun,
    status: 'completed' | 'failed',
  ): Promise<void> {
    expect((await record(run)).status).toBe(status);
    readSettings();
    mockFault = undefined;
    const calls = operations().length;
    const notices = mockNotices.length;
    await restart();
    replayPlaceholders(null);
    clearActivity();
    expect(await launch(run)).toMatchObject({
      status: status === 'failed' ? 'removed' : 'already_started',
    });
    expect((await record(run)).status).toBe(status);
    expect(operations()).toHaveLength(calls);
    expect(promptsRun()).toBe(0);
    expect(mockNotices).toHaveLength(notices);
  }

  it('waits for a turn the service runs in its worktree, then starts once, as a hook, behind the open tab', async () => {
    mockDaemonTurns.set('w', ['chat-busy']);
    await checkHook(REVIEW);
    const run = await hookRun();
    expect(await launch(run)).toMatchObject({ status: 'queued' });
    expect(operations()).toEqual([]);
    mockDaemonTurns.delete('w');
    daemonCommits.daemonChatCommitFeed.commit({
      schemaVersion: 1,
      eventId: 'turn-over',
      projectId: 'p',
      worktreeId: 'w',
      revision: 2,
      baseRevision: 1,
      occurredAt: new Date().toISOString(),
      changes: [],
    });
    await finished(run);
    expect(operations()).toEqual(RAN);
    expect(mockDaemonCalls[0]?.caller?.clientInstanceId).toBe(
      'desktop-main:hook-chat',
    );
    expect(paramsOf(CREATE)).toMatchObject({
      projectId: 'p',
      worktreeId: 'w',
      action: { tabId: chatId(run), approvalMode: 'ask', activate: false },
    });
    expect(JSON.stringify(paramsOf(CREATE))).toContain('hook_info');
    expect(paramsOf(SEND)).toMatchObject({
      text: 'Review',
      hostSend: { feature: 'hook-chat', initiationSource: 'hook' },
      launchIntent: { approval: { mode: 'ask' }, cwdRootId: 'root-w' },
    });
    expect(mockStartedEvents.at(-1)).toMatchObject({ activateTab: false });
    expect(mockChatStartedAfter).toHaveLength(1);
    await restart();
    expect(await launch(run)).toMatchObject({ status: 'already_started' });
    expect(operations()).toEqual(RAN);
  });

  it.each<[string, string, Partial<ChatHookAction>, string?, Route?]>([
    [
      'an organization’s account',
      'account_unserved',
      { executionContext: 'org:0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11' },
    ],
    ['another harness', 'harness_unserved', { model: 'copilot:gpt-5' }],
    ['a Cowork folder', 'scope_unserved', {}, 'cw', 'app'],
    ['a Cowork folder in a terminal', 'scope_unserved', {}, 'cw', 'terminal'],
  ])(
    'is refused with the reason, before it waits or is made, when it needs %s',
    async (_name, reason, extra, projectId = 'p', route = 'service') => {
      const action = { ...openOn(route), ...extra };
      mockWorkspaceDefaultMode = undefined;
      for (const busy of [false, true]) {
        if (busy) mockActiveTargets = new Set([`${projectId}/w`]);
        const run = await hookRun();
        await expect(launch(run, action, { projectId })).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable', details: { reason } },
        });
        await expect(record(run)).rejects.toThrow('Queue operation missing');
        expect(await claimState(run)).toBeUndefined();
      }
      expect(mockDaemonCalls).toEqual([]);
      expect(mockStartedEvents).toEqual([]);
    },
  );

  it.each<[string, string, (run: HookRun) => void]>([
    [
      'the default when that was lowered while it waited',
      'ask',
      (): void => {
        mockWorkspaceDefaultMode = 'ask';
      },
    ],
    [
      'the mode a person set while it waited',
      'auto',
      (run): void => {
        void hookChat.updateQueuedHookChatApprovalMode({
          ...chatOf(run),
          mode: 'auto',
        });
        mockWorkspaceDefaultMode = 'ask';
      },
    ],
    [
      'the default when that was lowered just as it started',
      'ask',
      (): void => {
        const { hookQueue } = mockRuntime;
        const markStarting = hookQueue.markStarting.bind(hookQueue);
        jest
          .spyOn(hookQueue, 'markStarting')
          .mockImplementation(async (operationId) => {
            const marked = await markStarting(operationId);
            mockWorkspaceDefaultMode = 'ask';
            return marked;
          });
      },
    ],
  ])('starts in %s', async (_name, mode, change) => {
    mockWorkspaceDefaultMode = 'full-access';
    const run = await queued();
    change(run);
    clearActivity();
    await finished(run);
    expect(modeRun()).toBe(mode);
  });

  it('keeps Plan mode when its saved file gives it up, and waits while its hook asks for one it cannot start in', async () => {
    const plan = { ...CLAUDE_REVIEW, planMode: true };
    const planned = await queued(plan);
    await editSaved(planned, { planMode: false });
    await restart();
    clearActivity();
    await finished(planned);
    expect(paramsOf(SEND)).toMatchObject({
      launchIntent: { mode: { planMode: true } },
    });

    mockDaemonCalls.length = 0;
    const terminal = openOn('terminal');
    await checkHook(terminal);
    const run = await hookRun();
    mockFault = { operation: CREATE, kind: 'dies_after', times: 1 };
    void launch(run, terminal);
    await until(() => mockOpenChats.has(chatId(run)), 'the chat');
    await checkHook({ ...terminal, planMode: true });
    holdWorktree();
    await restart();
    const retries = holdRetries();
    clearActivity();
    await until(() => retries.live() > 0, 'the wait');
    expect(operations()).toEqual([CREATE]);
    expect(mockTerminalLaunches).toEqual([]);
    expect(saved(run).payload).toMatchObject({ prompt: 'Review' });
    expect(mockStartedEvents.at(-1)?.queuedMessage).toMatchObject({
      queueId: queueId(run),
      forceLocked: true,
    });
  });

  it.each<[string, MockFault['kind'], string, { lowered?: true; runs?: 0 }?]>([
    [CREATE, 'dies_before', 'auto'],
    [CREATE, 'dies_after', 'auto'],
    [SEND, 'dies_before', 'auto'],
    [SEND, 'dies_after', 'auto'],
    [LAUNCH, 'dies_before', 'auto'],
    [LAUNCH, 'dies_after', 'auto'],
    [CREATE, 'dies_before', 'ask', { lowered: true }],
    [CREATE, 'dies_after', 'auto', { lowered: true }],
    [LAUNCH, 'dies_after', 'auto', { lowered: true }],
    [SEND, 'dies_after', 'auto', { lowered: true, runs: 0 }],
  ])(
    'never runs twice, or above a mode lowered since, when the app stops at %s (%s) before two restarts: made in %s, %o',
    async (operation, kind, madeIn, { lowered, runs = 1 } = {}) => {
      mockWorkspaceDefaultMode = 'auto';
      await checkHook(REVIEW);
      const run = await hookRun();
      mockFault = { operation, kind, times: 1 };
      void launch(run);
      await until(() => operations().includes(operation), operation);
      const before = mockDaemonCalls.length;
      if (lowered) mockWorkspaceDefaultMode = 'ask';
      holdWorktree();
      await restart();
      await restart();
      replayPlaceholders(null);
      clearActivity();
      await ended(run);
      const replayed = mockDaemonCalls.slice(before);
      expect(replayed.map((call) => call.operation)).toEqual(
        runs === 1 ? RAN : [...RAN, SEND],
      );
      expect(replayed[0]?.params).toMatchObject({
        action: { approvalMode: madeIn },
      });
      expect(replayed[1]?.params).toMatchObject({
        launchIntent: { approval: { mode: lowered ? 'ask' : 'auto' } },
      });
      expect(mockTurnsRun).toHaveLength(runs);
      expect([mockStoredCreates.size, mockStoredSends.size]).toEqual([1, 1]);
      await until(() => mockNotices.length === 1 - runs, 'the notice');
      expect(shown()).toEqual(
        runs === 1
          ? []
          : [
              expect.stringMatching(
                /opened, but its prompt didn't run\. Send it again from the chat\.$/,
              ),
            ],
      );
    },
  );

  it('does not start again after the app stopped between its start and the end of its entry', async () => {
    await checkHook(REVIEW);
    const run = await hookRun();
    const finish = jest
      .spyOn(mockRuntime.hookQueue, 'finishStarted')
      .mockImplementationOnce(never);
    void launch(run);
    await until(() => finish.mock.calls.length === 1, 'the end of its entry');
    await restart();
    replayPlaceholders(null);
    await finished(run);
    expect(operations()).toEqual(RAN);
    expect(mockTurnsRun).toHaveLength(1);
    expect(mockNotices).toEqual([]);
  });

  it('waits while its model is unavailable, then runs in the harness it was queued with', async () => {
    const model = 'custom@org-1';
    const offerModel = (types: typeof SharedTypes): void => {
      const shared = {
        recommendedHarness: 'codex' as const,
        contextWindow: 200_000,
        supportsPromptCaching: false,
        supportedThinkingLevels: [],
        toolSchemaProfile: 'standard' as const,
      };
      types.initAiGatewayModels(
        [{ ...shared, id: model, label: 'Custom' }],
        [
          {
            ...shared,
            modelId: model,
            gatewayId: 'vendor/custom',
            family: 'custom',
            gatewayOnly: true,
            origin: 'org-gateway',
            baseUrl: 'https://gateway.example',
            organizationId: 'org-1',
          },
        ],
      );
    };
    const app = await import('@canopy/desktop-shared/types');
    try {
      offerModel(app);
      offerModel(models);
      const run = await queued({ ...REVIEW, model });
      await restart();
      replayPlaceholders(null);
      clearActivity();
      expect((await record(run)).status).toBe('paused');
      expect(mockStartedEvents.at(-1)?.queuedMessage).toMatchObject({
        reason:
          "This prompt's model isn't available now. Trying again. You can cancel it.",
        forceLocked: true,
      });
      expect(mockDaemonCalls).toEqual([]);
      offerModels = (types): void => {
        offerModel(types);
        types.initModelHarnessAssignments({
          revision: 1,
          assignments: [
            {
              modelId: model,
              source: 'ai-gateway',
              harness: 'claude',
              defaultHarness: 'codex',
              configurable: true,
              overridden: true,
            },
          ],
        });
      };
      await restart();
      expect(models.getProviderForModel(model)).toBe('claude');
      clearActivity();
      await finished(run);
      expect(paramsOf(CREATE)).toMatchObject({
        action: { model, providerType: 'codex', executionHarness: 'codex' },
      });
      expect(mockTurnsRun).toHaveLength(1);
    } finally {
      offerModels = undefined;
      app.initAiGatewayModels([], []);
    }
  });

  it('is not made again after a person closed it before the app stopped', async () => {
    await checkHook(REVIEW);
    const run = await hookRun();
    mockFault = { operation: SEND, kind: 'dies_before', times: 1 };
    void launch(run);
    await until(() => operations().includes(SEND), 'the send');
    mockOpenChats.delete(chatId(run));
    await restart();
    clearActivity();
    await finished(run);
    expect((await record(run)).outcome).toMatchObject({ result: 'removed' });
    await until(() => mockRemovals.length === 1, 'the removal');
    expect(mockOpenChats.size).toBe(0);
    expect(mockStoredSends.size).toBe(0);
    expect(mockTurnsRun).toEqual([]);
  });

  it.each(RAN)('runs once when the reply to %s is lost', async (operation) => {
    const run = await hookRun();
    mockFault = { operation, kind: 'reply_lost', times: 1 };
    expect(await launch(run)).toMatchObject({ status: 'started' });
    expect(mockTurnsRun).toHaveLength(1);
    expect([mockStoredCreates.size, mockStoredSends.size]).toEqual([1, 1]);
    expect(await claimState(run)).toBe('accepted');
  });

  it('is sent again after an unanswered start only when no window could be told that it may have started', async () => {
    const unheard = await queued();
    const lose = (): void => {
      mockFault = { operation: SEND, kind: 'reply_lost', times: 2 };
    };
    lose();
    clearActivity();
    await until(() => mockFault?.times === 0, 'the second try');
    await pause(20);
    expect(mockNotices).toEqual([]);
    expect(await claimState(unheard)).toBe('pending');
    await restart();
    clearActivity();
    await finished(unheard);
    expect(mockTurnsRun).toHaveLength(1);
    expect(mockStoredSends.size).toBe(1);

    replayPlaceholders(null);
    const heard = await queued();
    lose();
    const finish = jest
      .spyOn(mockRuntime.hookQueue, 'finishFailed')
      .mockImplementation(never);
    clearActivity();
    await until(() => finish.mock.calls.length === 1, 'the entry to end');
    expect(await claimState(heard)).toBe('not_accepted');
    expect(mockNotices).toEqual([]);
    const calls = operations().length;
    await restart();
    replayPlaceholders(null);
    clearActivity();
    expect(shown()).toEqual([expect.stringContaining('may have started')]);
    expect(operations()).toHaveLength(calls);
  });

  interface Wait {
    readonly block: (action: ChatHookAction) => void;
    readonly clear?: (action: ChatHookAction) => Promise<void> | void;
    readonly route?: Route;
    readonly restarts?: true;
    readonly atOnce?: true;
  }
  const failsWith = (
    operation: string,
    kind: MockFault['kind'],
    extra: Partial<Wait> = {},
  ): Wait => ({
    block: (): void => {
      mockFault = { operation, kind, times: 99 };
    },
    ...extra,
  });
  const splitRefusal = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'This worktree is locked while a Split PR is in progress.',
      details: { reason: 'split_locked' },
      retry: { kind: 'never' },
    });
  const mainFails = (error: () => Error): Wait => ({
    route: 'app',
    block: (): void => {
      mockMainDispatchError = error();
    },
  });
  const settingsFail = (extra: Partial<Wait>): Wait => ({
    block: (): void => afterCreate(failSettings),
    ...extra,
  });
  let lateClaim: { mockRestore: () => void } | undefined;
  it.each<[string, Wait]>([
    [
      'a Split PR is under way here',
      {
        atOnce: true,
        block: (): void => {
          mockSplitLocked = true;
        },
      },
    ],
    [
      'the service refuses its message for a Split PR',
      {
        atOnce: true,
        block: (): void => {
          mockSendError = splitRefusal();
        },
      },
    ],
    [
      'the service refuses its turn for a Split PR',
      {
        atOnce: true,
        block: (): void => {
          mockLaunchSplitLocked = true;
        },
      },
    ],
    [
      'its worktree is being removed',
      {
        block: (): void => {
          mockCreateOutcome = 'rejected';
          mockCreateReason = 'Chat scope is being deleted';
        },
      },
    ],
    [
      'its worktree is being removed as it starts',
      {
        atOnce: true,
        block: (): void => {
          mockCreateOutcome = 'rejected';
          mockCreateReason = 'Chat scope is being deleted';
        },
      },
    ],
    ['the service is away for its message', failsWith(SEND, 'away')],
    [
      'the service is away for its message as it starts',
      failsWith(SEND, 'away', { atOnce: true }),
    ],
    ['the service is away for its turn', failsWith(LAUNCH, 'away')],
    [
      'the service is away for its message after a restart',
      failsWith(SEND, 'away', { restarts: true }),
    ],
    [
      'the start itself is not taken in time',
      {
        block: (): void => {
          lateClaim = jest
            .spyOn(mockRuntime.hookChatClaims, 'claim')
            .mockRejectedValue(mockTimedOut());
        },
        clear: (): void => {
          lateClaim?.mockRestore();
        },
      },
    ],
    ['its chat is not made in time', failsWith(CREATE, 'timed_out')],
    ['its message is not taken in time', failsWith(SEND, 'timed_out')],
    ['its turn is not taken in time', failsWith(LAUNCH, 'timed_out')],
    ['the service is away for a turn of the app', mainFails(mockUnavailable)],
    [
      'the connection for a turn of the app takes too long',
      mainFails(mockTimedOut),
    ],
    [
      'the project settings cannot be read before a turn of the service',
      settingsFail({}),
    ],
    [
      'the project settings cannot be read before a turn of the app',
      settingsFail({ route: 'app', restarts: true }),
    ],
    [
      'the project settings cannot be read before it goes to a terminal',
      settingsFail({ route: 'terminal', restarts: true }),
    ],
  ])(
    'waits quietly with its prompt, and runs once afterwards, when %s',
    async (_name, { block, clear, route = 'service', restarts, atOnce }) => {
      const action = openOn(route);
      const run = atOnce ? await hookRun() : await queued(action);
      if (restarts) await restart();
      replayPlaceholders(null);
      const retries = holdRetries();
      if (atOnce) await checkHook(action);
      block(action);
      if (atOnce) {
        expect(await waiting()).toBe(false);
        expect(await launch(run, action)).toMatchObject({ status: 'queued' });
      } else clearActivity();
      for (const tries of [1, 2]) {
        await until(
          () =>
            retries.planned() === tries ||
            mockNotices.length > 0 ||
            promptsRun() > 0,
          'the wait',
        );
        expect([mockNotices, promptsRun(), retries.live()]).toEqual([[], 0, 1]);
        expect(mainPromptHarness.chatErrors()).toEqual([]);
        expect(await waiting()).toBe(true);
        expect(await waiting('w-other')).toBe(false);
        expect(await claimState(run)).not.toBe('not_accepted');
        expect(saved(run).payload).toMatchObject({ prompt: 'Review' });
        if (tries === 1) retries.fire();
      }
      mockSplitLocked = false;
      mockSendError = undefined;
      mockLaunchSplitLocked = false;
      mockCreateOutcome = 'applied';
      mockCreateReason = undefined;
      mockFault = undefined;
      mockMainDispatchError = undefined;
      readSettings();
      await clear?.(action);
      retries.fire();
      await finished(run);
      await until(async () => !(await waiting()), 'the start to be over');
      expect(promptsRun()).toBe(1);
      expect([...mockOpenChats]).toEqual([chatId(run)]);
      expect(modeRun()).toBe('full-access');
      expect([mockNotices, retries.live()]).toEqual([[], 0]);
      expect(mainPromptHarness.chatErrors()).toEqual([]);
    },
  );

  it('does not hold back the next chat in its worktree while it waits for a sign-in', async () => {
    mainPromptHarness.useMainRoute();
    const refused = await queued();
    const ready = await queued();
    await restart();
    replayPlaceholders(null);
    const retries = holdRetries();
    mockTurnRefusal = (check, chat): Error | undefined =>
      check === 'sign-in' && chat === chatId(refused)
        ? new Error('Tracker needs to be reconnected.')
        : undefined;
    clearActivity();
    await finished(ready);
    expect(mockMainRuns).toMatchObject([{ chatId: chatId(ready) }]);
    mockTurnRefusal = undefined;
    retries.fire();
    await finished(refused);
    expect(mockMainRuns).toHaveLength(2);
    expect(mockNotices).toEqual([]);
  });

  const again =
    /opened, but its prompt didn't run\. Send it again from the chat\.$/;
  it.each<[string, RegExp, () => void, Route?]>([
    [
      'its saved message was taken back while the service was away',
      again,
      (): void => {
        mockMainFault = { kind: 'claim_away', times: 1 };
      },
      'app',
    ],
    [
      'its saved message was taken back when the connection took too long',
      again,
      (): void => {
        mockMainFault = { kind: 'claim_timed_out', times: 1 };
      },
      'app',
    ],
    [
      'nobody answered its message twice',
      /may have started/,
      (): void => {
        mockFault = { operation: SEND, kind: 'reply_lost', times: 2 };
      },
    ],
    [
      'it met an unexpected error',
      /opened, but its prompt didn't run\. An unexpected error stopped it\./,
      (): void => {
        mockSendError = new Error(RAW_ERROR);
      },
    ],
    [
      'its folder is gone',
      /This chat has no folder to run in\./,
      (): void => {
        mockWorkerRoot = null;
      },
    ],
    [
      'the service refused its turn',
      /prompt didn't run/,
      (): void => {
        mockLaunchDisposition = 'rejected';
      },
    ],
  ])(
    'ends for good, and says so once, when %s',
    async (_name, notice, fail, route = 'service') => {
      const run = await queued(openOn(route));
      replayPlaceholders(null);
      const retries = holdRetries();
      fail();
      clearActivity();
      await ended(run);
      await until(() => mockNotices.length === 1, 'the notice');
      expect(shown()).toEqual([expect.stringMatching(notice)]);
      expect(JSON.stringify(mockNotices)).not.toContain('/Users/ada');
      if (mockSendError) {
        expect(shown()[0]).toContain(LOGGED);
        expect(mockLoggedErrors).toContain(mockSendError);
      }
      expect(await claimState(run)).not.toBe('accepted');
      if (mockLaunchDisposition === 'rejected')
        expect(await claimState(run)).toBe('not_accepted');
      expect(retries.live()).toBe(0);
      mockLaunchDisposition = 'accepted';
      mockSendError = undefined;
      await staysEnded(run, 'failed');
    },
  );

  it('refuses an unavailable harness and never retries the rejected launch', async (): Promise<void> => {
    await checkHook(REVIEW);
    const run = await hookRun();
    mockLaunchDisposition = 'rejected';
    await expect(launch(run)).rejects.toMatchObject({
      payload: { details: { reason: 'harness_unavailable' } },
    });
    expect(await claimState(run)).toBe('not_accepted');
    mockLaunchDisposition = 'accepted';
    expect(await launch(run)).toMatchObject({ status: 'removed' });
    await staysEnded(run, 'failed');
    expect(operations()).toEqual(RAN);
  });

  const OTHER_ACCOUNT = 'org:0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11';
  const lost = async (hook: null): Promise<void> => {
    jest.mocked(resolveHookForRun).mockResolvedValue({
      cwd: '/project',
      workspaceId: 'p',
      repoStorageKey: 'project',
      hook,
    });
    return Promise.resolve();
  };
  it.each<
    [
      string,
      'refused' | 'ask' | 'full-access',
      { restarts?: true; byHand?: true },
      (action: ChatHookAction) => Promise<void> | void,
    ]
  >([
    ['paused', 'refused', {}, pauseHook],
    ['paused, but run by hand', 'full-access', { byHand: true }, pauseHook],
    [
      'restricted to Ask',
      'ask',
      {},
      (action): Promise<void> => checkHook({ ...action, approvalMode: 'ask' }),
    ],
    [
      'given another prompt',
      'ask',
      {},
      (action): Promise<void> => checkHook({ ...action, prompt: 'Inspect' }),
    ],
    ['left as it was', 'full-access', {}, (): void => undefined],
    ['paused, after a restart', 'refused', { restarts: true }, pauseHook],
    [
      'removed, after a restart',
      'refused',
      { restarts: true },
      (): Promise<void> => lost(null),
    ],
    [
      'moved to another account, after a restart',
      'refused',
      { restarts: true },
      async (action): Promise<void> => {
        await checkHook({ ...action, executionContext: OTHER_ACCOUNT });
        await ownProject(OTHER_ACCOUNT);
      },
    ],
  ])(
    'follows its hook as it is when the wait ends: %s means %s',
    async (_name, outcome, { restarts, byHand }, change) => {
      const action = openOn('service');
      const run = await queued(
        action,
        byHand && {
          hookSource: {
            hookKey: HOOK_KEY,
            triggerName: 'pr:create',
            target: 'project',
            pause: 'bypass',
          },
        },
      );
      if (restarts) await restart();
      replayPlaceholders(null);
      await change(action);
      clearActivity();
      await ended(run);
      if (outcome === 'refused') {
        expect(mockDaemonCalls).toEqual([]);
        await until(() => mockNotices.length === 1, 'the notice');
        await staysEnded(run, 'failed');
        return;
      }
      expect(paramsOf(CREATE)).toMatchObject({
        action: { approvalMode: outcome },
      });
      expect(modeRun()).toBe(outcome);
      expect(mockTurnsRun).toHaveLength(1);
    },
  );

  it.each(
    (['service', 'app', 'terminal'] as const).flatMap((route) => [
      [route, 'paused'] as const,
      [route, 'restricted to Ask'] as const,
    ]),
  )(
    'never sends its prompt with settings its hook lost after the chat was made (%s, %s)',
    async (route, change) => {
      const action = openOn(route);
      const run = await queued(action);
      await restart();
      replayPlaceholders(null);
      const restricted = { ...action, approvalMode: 'ask' as const };
      afterCreate(() => {
        if (change === 'paused') pauseHook();
        else void checkHook(restricted);
      });
      clearActivity();
      await ended(run);
      expect(paramsOf(CREATE)).toMatchObject({
        action: { approvalMode: 'full-access' },
      });
      if (change === 'paused') {
        await until(() => mockNotices.length === 1, 'the notice');
        expect(shown()[0]).toMatch(/prompt didn't run.*paused/s);
        expect(promptsRun()).toBe(0);
      } else {
        expect(promptsRun()).toBe(1);
        expect(modeRun()).toBe('ask');
        expect(mockNotices).toEqual([]);
      }
    },
  );

  type Stopper = 'this computer' | 'another device';
  async function readyStop(
    run: HookRun,
    route: Route,
    from: Stopper = 'this computer',
  ): Promise<() => void> {
    const { endDaemonSendWaits } =
      await import('../canopy-runtime/daemon-chat-send-launch');
    const { noteMainPromptStop } =
      await import('../services/main-prompt-stop-watch');
    return (): void => {
      if (route === 'service') endDaemonSendWaits(chatOf(run));
      else noteMainPromptStop(chatOf(run), undefined, from === 'this computer');
    };
  }
  const atLastCheck = (stop: () => void): void =>
    afterCreate(() => failSettings(stop));
  const during =
    (operation: string, kind: MockFault['kind']) =>
    (stop: () => void): void => {
      mockFault = { operation, kind, times: 1, during: stop };
    };
  it.each<
    [
      string,
      Route,
      Stopper,
      (stop: () => void) => void,
      'quiet' | 'stopped' | 'may have started',
    ]
  >([
    ['before its prompt', 'app', 'this computer', atLastCheck, 'quiet'],
    ['before its prompt', 'app', 'another device', atLastCheck, 'stopped'],
    ['before its prompt', 'terminal', 'this computer', atLastCheck, 'quiet'],
    ['before its prompt', 'terminal', 'another device', atLastCheck, 'stopped'],
    ['before its prompt', 'service', 'this computer', atLastCheck, 'stopped'],
    [
      'while its message finds the service away',
      'service',
      'this computer',
      during(SEND, 'away'),
      'stopped',
    ],
    [
      'while its turn finds the service away',
      'service',
      'this computer',
      during(LAUNCH, 'away'),
      'stopped',
    ],
    [
      'while the answer to its message is lost',
      'service',
      'this computer',
      during(SEND, 'reply_lost'),
      'may have started',
    ],
  ])(
    'ends for good with a Stop %s (%s, from %s)',
    async (_when, route, from, arrange, ends) => {
      for (const restarts of [false, true]) {
        const run = await queued(openOn(route));
        if (restarts) await restart();
        replayPlaceholders(null);
        mockNotices.length = 0;
        mockChatEvents.length = 0;
        const retries = holdRetries();
        arrange(await readyStop(run, route, from));
        clearActivity();
        await ended(run);
        expect(retries.live()).toBe(0);
        if (ends === 'quiet') {
          expect(mockNotices).toEqual([]);
          expect(mockChatEvents).toMatchObject([
            { data: { type: 'result', result: 'Cancelled' } },
          ]);
        } else {
          await until(() => mockNotices.length === 1, 'the notice');
          expect(shown()[0]).toContain(
            ends === 'stopped'
              ? 'was stopped before its prompt was sent'
              : 'may have started',
          );
        }
        await staysEnded(run, ends === 'quiet' ? 'completed' : 'failed');
        jest.mocked(globalThis.setTimeout).mockRestore();
        jest.mocked(globalThis.clearTimeout).mockRestore();
      }
    },
  );

  it.each<[string, Route, (stop: () => void) => void]>([
    [
      'the service is away for its chat',
      'app',
      (stop): void =>
        afterCreate(() => {
          stop();
          throw mockUnavailable();
        }),
    ],
    [
      'the service is away for its message',
      'app',
      (stop): void => {
        mockMainDispatchError = mockUnavailable();
        afterCreate(stop);
      },
    ],
    [
      'its hook cannot be checked',
      'app',
      (stop): void =>
        afterCreate(() => {
          stop();
          jest
            .mocked(resolveHookForRun)
            .mockRejectedValueOnce(mockUnavailable());
        }),
    ],
    [
      'the service is away for its terminal',
      'terminal',
      (stop): void => {
        mockFault = { operation: SEND, kind: 'away', times: 1 };
        afterCreate(stop);
      },
    ],
  ])(
    'ends for good with a Stop on its second try, when %s',
    async (_name, route, arrange) => {
      const run = await queued(openOn(route));
      replayPlaceholders(null);
      const retries = holdRetries();
      if (route === 'app') mockMainDispatchError = mockUnavailable();
      else mockFault = { operation: SEND, kind: 'away', times: 1 };
      clearActivity();
      await until(() => retries.live() === 1, 'the first try to wait');
      mockMainDispatchError = undefined;
      arrange(await readyStop(run, route));
      retries.fire();
      await ended(run);
      await until(() => mockNotices.length === 1, 'the notice');
      expect(shown()[0]).toContain('may have started');
      expect(mainPromptHarness.chatErrors()).toEqual([]);
      expect([retries.planned(), promptsRun()]).toEqual([1, 0]);
      await staysEnded(run, 'failed');
    },
  );

  it.each([
    ['another message', false],
    ['its own prompt', true],
  ])('is ended by a Stop of %s: %s', async (_name, own) => {
    const run = await queued(openOn('service'));
    replayPlaceholders(null);
    const retries = holdRetries();
    const { endDaemonSendWaits, routeChatSendToDaemon } =
      await import('../canopy-runtime/daemon-chat-send-launch');
    const other = 'msg-typed-beside';
    const checking = Promise.withResolvers<void>();
    const sent: unknown[] = [];
    let typed: Promise<unknown> | undefined;
    afterCreate(() => {
      typed = Promise.allSettled([
        routeChatSendToDaemon(
          { ...chatOf(run), userMessageId: other, text: 'And this' },
          {
            caller: () => WINDOW_CALLER,
            route: () => 'daemon',
            platform: () => 'darwin',
            resolveCwd: () => '/host/only/w',
            findWorkerRoot: () => Promise.resolve({ id: 'root-w' }),
            approvalRevision: () => 3,
            assertCanRun: () => checking.promise,
            send: (params) => {
              sent.push(params);
              return Promise.reject(new Error('Never sent.'));
            },
          },
        ),
      ]);
      failSettings(() =>
        endDaemonSendWaits({
          ...chatOf(run),
          expectedUserMessageId: own
            ? hookChat.hookChatIds(run).userMessageId
            : other,
        }),
      );
    });
    clearActivity();
    await until(
      () => retries.live() > 0 || mockNotices.length > 0,
      'the wait or the end',
    );
    if (!typed) throw new Error('Missing send beside the hook');
    checking.reject(new Error('Not sent.'));
    expect(await typed).toMatchObject([
      { status: 'rejected', reason: { message: 'Not sent.' } },
    ]);
    expect(sent).toEqual([]);
    expect(promptsRun()).toBe(0);
    if (own) {
      await staysEnded(run, 'failed');
      return;
    }
    readSettings();
    retries.fire();
    await finished(run);
    expect(mockTurnsRun).toEqual([hookChat.hookChatIds(run).userMessageId]);
    expect(mockNotices).toEqual([]);
  });

  it.each(['waiting', 'trying again'])(
    'is cancelled by Stop in its chat, and by no other Stop, while it is %s after a Split PR refused it',
    async (when) => {
      replayPlaceholders(null);
      const retries = holdRetries();
      mockLaunchSplitLocked = true;
      const run = await hookRun();
      const { userMessageId } = hookChat.hookChatIds(run);
      expect(await launch(run)).toMatchObject({ status: 'queued' });
      const press = (
        chat = chatOf(run),
        clientInstanceId = WINDOW_CALLER.clientInstanceId,
      ): ReturnType<typeof stopFromComposer> =>
        stopFromComposer(chat, {
          caller: () => ({ ...WINDOW_CALLER, clientInstanceId }),
          oneWindow: false,
          route: () => 'daemon',
          platform: () => 'darwin',
          stopRetry: ({ expectedUserMessageId }) => {
            const own = expectedUserMessageId === userMessageId;
            if (own) mockCancelledPrompts.add(userMessageId);
            return Promise.resolve(own);
          },
        });
      await press({ ...chatOf(run), worktreeId: 'other' });
      await press({ ...chatOf(run), chatId: 'other' });
      await press(chatOf(run), 'desktop-main:hook-chat');
      expect(mockCancelledPrompts.size).toBe(0);
      expect((await record(run)).status).not.toBe('cancelled');
      mockLaunchSplitLocked = false;
      if (when === 'waiting') await press();
      else {
        let stopped: ReturnType<typeof press> | undefined;
        afterCreate(() => {
          stopped = press();
        });
        retries.fire();
        await until(() => stopped !== undefined, 'the second try');
        await stopped;
      }
      expect((await record(run)).status).toBe('cancelled');
      retries.fire();
      await restart();
      clearActivity();
      expect((await record(run)).status).toBe('cancelled');
      expect([mockTurnsRun, mockNotices]).toEqual([[], []]);
    },
  );

  it('is not sent again when its hook was paused while an unanswered message was asked about', async () => {
    const run = await queued(openOn('app'));
    await restart();
    replayPlaceholders(null);
    mainPromptHarness.setMainFault('send_reply_lost');
    let creates = 0;
    mockOnCreate = (): void => {
      creates += 1;
      if (creates === 2) pauseHook();
    };
    clearActivity();
    await ended(run);
    await until(() => mockNotices.length === 1, 'the notice');
    expect(shown()[0]).toContain('may have started');
    expect(mockMainDispatches).toHaveLength(1);
    expect(mockMainRuns).toEqual([]);
  });

  it.each([
    ['a start that may have happened is checked', 'reconcile', true],
    ['its hook is checked', 'resume', true],
    ['its hook is found gone', 'resume', false],
  ] as const)(
    'stays saved with no notice when the app quits as %s, and runs once at the next launch',
    async (_name, step, early) => {
      let run: HookRun;
      if (step === 'resume') run = await queued();
      else {
        await checkHook(REVIEW);
        run = await hookRun();
        mockFault = { operation: CREATE, kind: 'dies_before', times: 1 };
        void launch(run);
        await until(() => operations().includes(CREATE), 'the create');
      }
      if (!early)
        mockRevalidate.mockImplementationOnce(() => {
          mockHooksHeld = true;
          return Promise.resolve({
            status: 'invalidated',
            message: 'The repository is no longer in the project.',
          });
        });
      mockHooksHeld = early;
      reopen();
      const asked = jest.spyOn(chatHost, step);
      await mockRuntime.operations.ready();
      await until(() => asked.mock.calls.length > 0, step);
      await pause(100);
      expect((await record(run)).status).not.toBe('failed');
      expect(existsSync(savedPath(run))).toBe(true);
      replayPlaceholders(null);
      expect(mockNotices).toEqual([]);

      mockHooksHeld = false;
      await restart();
      replayPlaceholders(null);
      clearActivity();
      await finished(run);
      expect(mockTurnsRun).toHaveLength(1);
      expect(mockNotices).toEqual([]);
    },
  );

  it('says a chat could not be recovered without showing the error, which stays in the log', async () => {
    await queued();
    const error = new Error(RAW_ERROR);
    mockRevalidate.mockRejectedValueOnce(error);
    await restart();
    replayPlaceholders(null);
    expect(shown()).toEqual([
      expect.stringMatching(/^Couldn't start the chat for the /),
    ]);
    expect(shown()[0]).toContain(LOGGED);
    expect(JSON.stringify(mockNotices)).not.toContain('/Users/ada');
    expect(mockLoggedErrors).toContain(error);
    expect(mockDaemonCalls).toEqual([]);
  });

  it('holds its worktree even when the answer to its save was lost', async () => {
    const { hookQueue } = mockRuntime;
    const enqueue = hookQueue.enqueue.bind(hookQueue);
    jest.spyOn(hookQueue, 'enqueue').mockImplementationOnce(async (request) => {
      await enqueue(request);
      throw new Error('The connection was lost.');
    });
    holdWorktree();
    const run = await hookRun();
    await expect(launch(run)).rejects.toThrow('The connection was lost.');
    clearActivity();
    expect((await record(run)).status).toBe('queued');
    expect([await waiting(), await waiting('w-other')]).toEqual([true, false]);
  });

  describe('when files of its hook cannot be read', () => {
    const PULL_REQUEST = { repository: 'acme/app', number: 42 };
    type HookFile = 'canopy.json' | 'project settings' | 'PR snapshot';
    const hooks = { 'pr:create': [REVIEW] };
    let checkout: string;
    let files: Record<HookFile, string>;
    let cleanUp = (): void => undefined;
    afterEach(() => cleanUp());

    const goodFile = (file: HookFile, hookIn: HookFile): string => {
      const good: Record<HookFile, object> = {
        'canopy.json': { version: 1, ...(hookIn === file && { hooks }) },
        'project settings': {
          version: 1,
          type: 'single-repo',
          repoPath: checkout,
          repos: [],
          ...(hookIn === file && { hooks }),
        },
        'PR snapshot': {
          version: 1,
          provider: 'github',
          capturedAt: '2026-11-05T10:00:00Z',
          includesComments: false,
          includesReviews: false,
          includesReviewComments: false,
          repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
          pr: { id: 1, number: PULL_REQUEST.number },
        },
      };
      return JSON.stringify(good[file]);
    };
    function write(
      file: HookFile,
      hookIn: HookFile,
      text = goodFile(file, hookIn),
    ): void {
      rmSync(files[file], { recursive: true, force: true });
      mkdirSync(dirname(files[file]), { recursive: true });
      writeFileSync(files[file], text);
    }
    const rewriteSnapshot = (from: string, to: string): void => {
      const good = goodFile('PR snapshot', 'canopy.json');
      expect(good).toContain(from);
      write('PR snapshot', 'canopy.json', good.replace(from, to));
    };
    async function useHookFiles(hookIn: HookFile): Promise<void> {
      await checkHook(REVIEW);
      setWorktrees({
        uuid: 'w',
        displayName: 'w',
        branchName: 'feature',
        createdAt: '2026-11-05T10:00:00Z',
      });
      const stores = jest.requireActual<typeof W5CommitLogStoreModule>(
        '../lib/w5-commit-log-file-store',
      );
      stores.__setDesktopW5FileStoreForTests(
        jest.requireActual<typeof W5FileStoreModule>('../lib/w5-file-store')
          .nodeW5FileStore,
      );
      jest
        .mocked(readWorkspaceConfigDetailed)
        .mockImplementation(
          jest.requireActual<typeof WorkspacePersistenceModule>(
            '../lib/workspace-persistence',
          ).readWorkspaceConfigDetailed,
        );
      jest
        .mocked(resolveHookForRun)
        .mockImplementation(
          jest.requireActual<typeof HooksServiceModule>(
            '../services/hooks-service',
          ).resolveHookForRun,
        );
      const paths = jest.requireActual<typeof PathsModule>('../lib/paths');
      const { getProjectRepoStorageKey } = jest.requireActual<
        typeof PrHookStateModule
      >('../lib/github-pr-hook-state');
      checkout = paths.getWorktreeDir('p', 'w');
      const prState = paths.getGitHubPrStateDir(
        'p',
        'w',
        getProjectRepoStorageKey(),
      );
      const [canopyJson] = getProjectConfigFileCandidates(checkout);
      if (!canopyJson) throw new Error('No project config file name.');
      files = {
        'canopy.json': canopyJson,
        'project settings': paths.w5RecordReadPaths.manifest('p'),
        'PR snapshot': join(prState, 'current.json'),
      };
      cleanUp = (): void => {
        stores.__setDesktopW5FileStoreForTests(undefined);
        for (const path of [files['project settings'], checkout, prState])
          rmSync(path, { recursive: true, force: true });
      };
      for (const file of [
        'canopy.json',
        'project settings',
        'PR snapshot',
      ] as const)
        write(file, hookIn);
    }
    async function queueFromFiles(hookIn: HookFile): Promise<HookRun> {
      await useHookFiles(hookIn);
      holdWorktree();
      const run = await hookRun(PULL_REQUEST);
      expect(
        await launch(run, REVIEW, {
          definitionSource:
            hookIn === 'canopy.json' ? 'repo-canopy' : 'local-override',
        }),
      ).toMatchObject({ status: 'queued' });
      await hookChat.updateQueuedHookChatModel({
        ...chatOf(run),
        model: 'gpt-5.4',
      });
      await hookChat.flushPendingQueuedHookChatWrites(chatOf(run));
      await restart();
      replayPlaceholders(null);
      return run;
    }
    async function runsAsEdited(run: HookRun): Promise<void> {
      await finished(run);
      expect(operations()).toEqual(RAN);
      expect(paramsOf(CREATE)).toMatchObject({ action: { model: 'gpt-5.4' } });
      expect(mockTurnsRun).toHaveLength(1);
      expect(mockNotices).toEqual([]);
    }

    it.each([
      ['canopy.json', 'cannot be opened'],
      ['project settings', 'cannot be opened'],
      ['PR snapshot', 'is damaged'],
    ] as const)(
      'waits as it was edited while the %s %s, also for Start now, then runs once',
      async (file, failure) => {
        const hookIn = file === 'project settings' ? file : 'canopy.json';
        const run = await queueFromFiles(hookIn);
        const edited = saved(run);
        const retries = holdRetries();
        if (failure === 'is damaged') write(file, hookIn, '{ damaged');
        else {
          rmSync(files[file], { recursive: true, force: true });
          mkdirSync(files[file]);
        }
        await expect(
          hookChat.forceQueuedHookChat(queueId(run)),
        ).rejects.toThrow("It's still waiting and will start by itself");
        mockActiveTargets.clear();
        await until(() => retries.live() === 1, 'the wait');
        expect([mockNotices, mockDaemonCalls]).toEqual([[], []]);
        expect(saved(run)).toEqual(edited);
        write(file, hookIn);
        retries.fire();
        await runsAsEdited(run);
      },
    );

    it.each([
      ['canopy.json', true],
      ['PR snapshot', true],
      ['canopy.json', false],
    ] as const)(
      'waits for a removal that already took the %s, and runs only if the worktree stays: %s',
      async (file, stays) => {
        const run = await queueFromFiles('canopy.json');
        const { withWorkspaceTargetArchiveDrain } = jest.requireActual<
          typeof TargetExclusionModule
        >('../lib/workspace-target-exclusion');
        const retries = holdRetries();
        const over = Promise.withResolvers<void>();
        const removal = withWorkspaceTargetArchiveDrain(
          'p',
          'w',
          () => over.promise,
        );
        const cleanFiles = cleanUp;
        cleanUp = (): void => {
          over.resolve();
          cleanFiles();
        };
        rmSync(files[file], { recursive: true, force: true });
        clearActivity();
        await until(
          () => retries.live() === 1 || mockNotices.length > 0,
          'the wait',
        );
        expect(mockNotices).toEqual([]);
        expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toBe(
          "Waiting for this worktree's removal to finish. You can cancel it.",
        );
        if (stays) write(file, 'canopy.json');
        else setWorktrees();
        over.resolve();
        await removal;
        retries.fire();
        if (stays) await runsAsEdited(run);
        else {
          await ended(run);
          await until(() => mockNotices.length === 1, 'the notice');
          expect(shown()[0]).toContain('This worktree no longer exists.');
          expect(mockDaemonCalls).toEqual([]);
        }
      },
    );

    describe('and a restart interrupted the hook run itself', () => {
      const SNAPSHOT = 'PR snapshot';
      let execute: jest.Mock;
      let operationId: string;
      const run = (): Promise<OperationRecord | null> =>
        mockRuntime.operations.get(operationId);
      beforeEach(async () => {
        await useHookFiles('canopy.json');
        const { getProjectRepoStorageKey } = jest.requireActual<
          typeof PrHookStateModule
        >('../lib/github-pr-hook-state');
        jest.mocked(resolveHookForRun).mockResolvedValue({
          cwd: '/project',
          workspaceId: 'p',
          repoStorageKey: getProjectRepoStorageKey(),
          hook: {
            hookKey: HOOK_KEY,
            triggerName: 'pr:create',
            label: 'PR created',
            target: 'project',
            definitionSource: 'repo-canopy',
            actions: [{ type: 'command', command: 'notify' }],
          },
        });
        execute = jest.fn().mockResolvedValue({
          value: {
            success: true,
            exitCode: 0,
            output: '',
            timedOut: false,
            durationMs: 1,
          },
          result: { status: 'succeeded', exitCode: 0, durationMs: 1 },
        });
        const { resumedHookRunBody } = await import('../lib/hook-runner');
        jest
          .mocked(resumedHookRunBody)
          .mockReset()
          .mockReturnValue({ execute });
        ({ operationId } = await hookRun(PULL_REQUEST, 'queued'));
      });
      async function openApp(totalMs = 60_000): Promise<void> {
        const { InitiatedWorkEngine } =
          await import('@canopy/core-runtime/node/initiated-work');
        const { OperationService } =
          await import('@canopy/core-runtime/node/operations');
        const { OperationLedger } =
          await import('@canopy/core-runtime/node/operations/ledger');
        mockRuntime.operations.close();
        const service = new OperationService({
          openLedger: (): ReturnType<typeof OperationLedger.open> =>
            OperationLedger.open(join(dir, 'operation-ledger.sqlite')),
        });
        const engine = new InitiatedWorkEngine({
          operations: service,
          recoverableOrigins: ['hook'],
        });
        mockRuntime = { ...mockRuntime, operations: service, engine };
        engine.registerResumer(
          'hook',
          recovery().createHookResumer(() => null, undefined, {
            initialMs: 5,
            maxMs: 10,
            totalMs,
          }),
        );
        jest.mocked(resolveHookForRun).mockClear();
        await service.ready();
      }
      async function waits(): Promise<void> {
        await until(
          async () =>
            jest.mocked(resolveHookForRun).mock.calls.length > 2 ||
            (await run())?.status !== 'paused',
          'the next reads',
        );
        await staysPaused();
      }
      async function staysPaused(): Promise<void> {
        expect(await run()).toMatchObject({ status: 'paused', error: null });
        expect(execute).not.toHaveBeenCalled();
      }
      async function runsOnce(): Promise<void> {
        await until(
          async () =>
            ['completed', 'failed'].includes((await run())?.status ?? ''),
          'the hook run to end',
        );
        expect(await run()).toMatchObject({ status: 'completed' });
        expect(execute).toHaveBeenCalledTimes(1);
        const { resumedHookRunBody } = await import('../lib/hook-runner');
        const currentSnapshot: unknown = expect.objectContaining({
          pr: { id: 1, number: PULL_REQUEST.number },
        });
        expect(jest.mocked(resumedHookRunBody).mock.calls).toEqual([
          [expect.objectContaining({ currentSnapshot })],
        ]);
      }

      it.each<[string, () => void]>([
        ['is damaged', (): void => write(SNAPSHOT, 'canopy.json', '{ damaged')],
        [
          'cannot be opened',
          (): void => {
            rmSync(files[SNAPSHOT], { recursive: true, force: true });
            mkdirSync(files[SNAPSHOT]);
          },
        ],
        [
          'is incomplete',
          (): void => write(SNAPSHOT, 'canopy.json', '{"version":1}'),
        ],
        [
          'names no repository',
          (): void => rewriteSnapshot(',"fullName":"acme/app"', ''),
        ],
      ])(
        'waits while its saved pull request %s, then runs once',
        async (_name, damage) => {
          damage();
          await openApp();
          await waits();
          write(SNAPSHOT, 'canopy.json');
          await runsOnce();
        },
      );

      it.each(['the app quits', 'it gave up trying'])(
        'stays saved when %s before its pull request can be read, and runs once after the next start',
        async (stop) => {
          write(SNAPSHOT, 'canopy.json', '{ damaged');
          if (stop === 'the app quits') {
            await openApp();
            await waits();
            mockShutdown.abort();
          } else await openApp(0);
          await mockRuntime.operations.whenReconciled();
          await staysPaused();
          mockShutdown = new AbortController();
          write(SNAPSHOT, 'canopy.json');
          await openApp();
          await runsOnce();
        },
      );

      it('can be cancelled while it waits, and then never runs', async () => {
        write(SNAPSHOT, 'canopy.json', '{ damaged');
        await openApp();
        await waits();
        await mockRuntime.operations.cancel(operationId, {
          requestedBy: 'user',
          reason: 'Stop',
        });
        write(SNAPSHOT, 'canopy.json');
        for (const reopens of [false, true]) {
          if (reopens) await openApp();
          await mockRuntime.operations.whenReconciled();
          expect(await run()).toMatchObject({ status: 'cancelled' });
        }
        expect(execute).not.toHaveBeenCalled();
      });

      it.each<[string, string, () => void]>([
        [
          'is gone',
          'This pull request is no longer tracked.',
          (): void => rmSync(files[SNAPSHOT]),
        ],
        [
          'is another one',
          'This worktree now tracks another pull request than the one this hook fired for.',
          (): void => rewriteSnapshot('"number":42', '"number":43'),
        ],
      ])(
        'ends, and says why, when its saved pull request %s',
        async (_name, message, change) => {
          change();
          await openApp();
          await mockRuntime.operations.whenReconciled();
          expect(await run()).toMatchObject({
            status: 'failed',
            error: { message },
          });
          expect(execute).not.toHaveBeenCalled();
        },
      );
    });
  });

  describe('and its account', () => {
    async function omitAccount(run: HookRun): Promise<void> {
      const text = await readFile(savedPath(run), 'utf8');
      const entry = z
        .looseObject({ payload: z.record(z.string(), z.json()) })
        .parse(JSON.parse(text));
      delete entry.payload.executionContext;
      await writeFile(savedPath(run), JSON.stringify(entry));
    }

    it.each(['personal', OTHER_ACCOUNT])(
      'runs as the account of its hook when its saved file names none (%s)',
      async (account) => {
        mainPromptHarness.useMainRoute();
        const action = {
          ...REVIEW,
          ...(account !== 'personal' && { executionContext: account }),
        };
        const run = await queued(action);
        await ownProject(account);
        await omitAccount(run);
        await restart();
        clearActivity();
        await finished(run);
        expect(mockMainDispatches).toMatchObject([{ account, owner: account }]);
      },
    );

    it('is not started as another account, by its saved file or by a hook that changed after the chat was made', async () => {
      mainPromptHarness.useMainRoute();
      const moved = await queued();
      await editSaved(moved, { executionContext: OTHER_ACCOUNT });
      await restart();
      clearActivity();
      await ended(moved);
      expect(await record(moved)).toMatchObject({
        status: 'failed',
        error: { code: 'core.initiatedWork.hookQueue.invalidated' },
      });
      expect([mockDaemonCalls, mockMainDispatches]).toEqual([[], []]);

      const terminal = openOn('terminal');
      const owned = { ...terminal, executionContext: OTHER_ACCOUNT };
      await checkHook(owned);
      await ownProject(OTHER_ACCOUNT);
      const run = await hookRun();
      mockFault = { operation: SEND, kind: 'dies_before', times: 1 };
      void launch(run, owned);
      await until(() => operations().includes(SEND), 'the send');
      expect(mockStoredAccounts.get(chatId(run))).toBe(OTHER_ACCOUNT);
      await omitAccount(run);
      await checkHook({ ...terminal, executionContext: 'personal' });
      holdWorktree();
      await restart();
      mockWorkOwners.set(chatId(run), OTHER_ACCOUNT);
      clearActivity();
      await ended(run);
      expect((await record(run)).status).toBe('failed');
      expect(mockStoredAccounts.get(chatId(run))).toBe(OTHER_ACCOUNT);
      expect(mockTerminalLaunches).toEqual([]);
    });

    it.each([
      [
        'its organization',
        `org:${MAIN_PROMPT_OTHER_ORGANIZATION}`,
        'named',
        {
          kind: 'organization',
          organizationId: MAIN_PROMPT_OTHER_ORGANIZATION,
        },
      ],
      ['nobody when no owner can be read', 'personal', 'unreadable', undefined],
    ] as const)(
      'is checked before it is made as the work of %s, never of the organization open in the sidebar',
      async (_whose, executionContext, workspace, owner) => {
        mainPromptHarness.useMainRoute();
        mockWorkspaceOwner = workspace;
        expect(
          await launch(await hookRun(), { ...REVIEW, executionContext }),
        ).toMatchObject({ status: 'started' });
        const [asked] = mockGatewayAsks;
        expect(asked?.created).toBe(0);
        if (typeof asked?.owner !== 'function')
          throw new Error('The owner is read only when a check needs it.');
        expect(await asked.owner()).toEqual(owner);
      },
    );
  });

  it.each([
    [CLAUDE_REVIEW, undefined, true],
    [CLAUDE_REVIEW, false, false],
    [REVIEW, undefined, true],
    [REVIEW, true, true],
    [REVIEW, false, false],
  ] as const)(
    'starts %o with deferred tools chosen as %s allowed: %s, and shows only its banner',
    async (action, chosen, allowed) => {
      const run = await queued(action);
      if (chosen !== undefined)
        hookChat.updateQueuedHookChatPluginSelections({
          ...chatOf(run),
          deferredToolsAllowed: chosen,
        });
      clearActivity();
      await finished(run);
      expect(paramsOf(SEND)).toMatchObject({
        launchIntent: { capabilities: { deferredToolsAllowed: allowed } },
      });
      const messages: unknown = [expect.anything()];
      expect(paramsOf(CREATE)).toMatchObject({
        action: { seedTab: { messages } },
      });
    },
  );

  it('keeps plugins chosen while it waits, also once its chat exists, but not from a session that is no longer paired', async () => {
    const PICKED = { ...KEPT_PLUGINS, collectionIds: ['picked'] };
    const choose = async (
      run: HookRun,
      outcome: 'not_found' | 'applied',
      paired?: () => boolean,
    ): Promise<unknown> => {
      jest.doMock('../lib/hook-chat', () => hookChat);
      jest.doMock('../pipelines/daemon-pipeline-owner', () => ({
        ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
          Promise.resolve(),
      }));
      const answers: unknown[] = [];
      try {
        await jest.isolateModulesAsync(async () => {
          const { updateDaemonChatPlugins } =
            await import('../canopy-runtime/daemon-chat-sessions-route');
          answers.push(
            await Reflect.apply(updateDaemonChatPlugins, undefined, [
              {
                ...chatOf(run),
                basedOnChatPlugins: {},
                pluginSelections: PICKED,
                deferredToolsAllowed: false,
              },
              {
                storedSettings: (): Promise<object> =>
                  Promise.resolve(
                    outcome === 'not_found'
                      ? { status: 'missing' }
                      : {
                          status: 'read',
                          stored: {},
                          answered: ['pluginSelections'],
                          unreadable: [],
                        },
                  ),
                updateTerminal: (): Promise<void> => Promise.resolve(),
                session: (): Promise<object> =>
                  Promise.resolve({
                    instruction: (
                      _operation: string,
                      { commandId }: { commandId: string },
                    ): Promise<unknown> =>
                      Promise.resolve({ commandId, revision: 1, outcome }),
                    query: (): Promise<never> =>
                      Promise.reject(new Error('Unexpected read')),
                  }),
                ...(paired && { remote: true, canCommitSettings: paired }),
              },
            ]),
          );
        });
      } finally {
        jest.dontMock('../lib/hook-chat');
        jest.dontMock('../pipelines/daemon-pipeline-owner');
      }
      await hookChat.flushPendingQueuedHookChatWrites(chatOf(run));
      return answers[0];
    };
    const chosen = { pluginSelections: PICKED, deferredToolsAllowed: false };
    await expect(choose(await hookRun(), 'not_found')).rejects.toThrow(
      'The chat plugins were not saved.',
    );
    const run = await queued(CLAUDE_REVIEW);
    let asks = 0;
    await expect(
      choose(run, 'not_found', () => {
        asks += 1;
        return asks === 1;
      }),
    ).rejects.toThrow('The paired session no longer authorizes this change.');
    expect(JSON.stringify(saved(run))).not.toContain('picked');
    expect(await choose(run, 'not_found')).toMatchObject(chosen);
    expect(saved(run).payload).toMatchObject(chosen);
    const made = await queued(CLAUDE_REVIEW);
    await choose(made, 'applied');
    expect(saved(made).payload).toMatchObject(chosen);
    mainPromptHarness.useMainRoute();
    clearActivity();
    await finished(run);
    expect(mockMainRuns[0]).toMatchObject(chosen);
  });

  it('lets only the app itself mark a chat as started by a hook', async () => {
    const { routeChatLifecycleInstructions } =
      await import('../canopy-runtime/daemon-chat-lifecycle-instructions-route');
    const { mainPromptFeatureCaller } = await import('../lib/main-prompt-chat');
    await launch(await hookRun());
    const params = paramsOf(CREATE);
    let written = 0;
    const here = (): Promise<never> =>
      Promise.reject(new Error('Never in process.'));
    const routed = routeChatLifecycleInstructions(
      {
        'core.chat.fork': here,
        'core.chat.archive': here,
        'core.chat.delete': here,
        'core.chat.create': here,
        'core.chat.update': here,
      },
      (_scope, run) => run(),
      {
        route: () => 'daemon',
        platform: () => 'darwin',
        workspaceType: () => 'single-repo',
        daemon: {
          write: (_routed, attempt) => {
            attempt.markReached();
            attempt.markDispatched();
            written += 1;
            return Promise.resolve({
              commandId: String(params.commandId),
              revision: 1,
              outcome: 'applied',
            });
          },
        },
      },
    );
    const create = (caller: CanopyCallerDescriptor): Promise<unknown> =>
      routed['core.chat.create'](params, {
        requestId: 'r-1',
        caller,
        signal: new AbortController().signal,
        metadata: { idempotencyKey: String(params.commandId) },
      });
    for (const caller of [
      WINDOW_CALLER,
      { ...WINDOW_CALLER, principalId: 'remote-device:phone' },
      mainPromptFeatureCaller('chat-search'),
    ])
      await expect(create(caller)).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          details: { reason: 'hook_seed_untrusted' },
        },
      });
    expect(written).toBe(0);
    await create(mainPromptFeatureCaller('hook-chat'));
    expect(written).toBe(1);
  });

  it('says why a chat for a rebase conflict did not start, and whether one was left behind', async () => {
    const says = (text: string): object => {
      const message: unknown = expect.stringContaining(text);
      return { name: 'RebaseResolutionChatNotStartedError', message };
    };
    for (const from of [
      { open: false },
      { caller: { ...WINDOW_CALLER, clientInstanceId: 'device-relay:phone' } },
    ])
      await expect(launchRebase(from)).rejects.toMatchObject(
        says('No agent was started'),
      );
    expect(mockDaemonCalls).toEqual([]);
    mockWorkspaceDefaultMode = 'auto';
    mockLaunchDisposition = 'rejected';
    await expect(launchRebase()).rejects.toMatchObject(
      says("its agent didn't start"),
    );
    expect(paramsOf(CREATE)).toMatchObject({
      action: { approvalMode: 'auto' },
    });
    expect(modeRun()).toBe('auto');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    mockSendError = new CanopyOutcomeUnknownError();
    await expect(launchRebase()).rejects.toThrow('may already be running');
  });

  const UNREAD_HOOK = 'The hook could not be read.';
  async function failNextCheck(): Promise<void> {
    const { OperationRecoveryUnavailableError } =
      await import('@canopy/core-runtime/node/operations/service');
    mockRevalidate.mockRejectedValueOnce(
      new OperationRecoveryUnavailableError(UNREAD_HOOK),
    );
  }
  async function restartServiceOnly(): Promise<void> {
    mockRuntime.operations.close();
    mockRuntime = createTestInitiatedWork(dir);
    mockRuntime.hookQueue.registerHost('chat', chatHost);
    await mockRuntime.operations.runAsOwner('desktop');
    await mockRuntime.operations.whenReconciled();
  }
  const setMode = async (
    run: HookRun,
    mode: SharedTypes.ApprovalMode,
  ): Promise<void> => {
    await hookChat.updateQueuedHookChatApprovalMode({ ...chatOf(run), mode });
  };
  const lastQueued = (): HookChatTabStartedEvent['queuedMessage'] =>
    mockStartedEvents.at(-1)?.queuedMessage;

  describe('and who started its hook', () => {
    it.each<
      [Exclude<typeof mockBotPolicy, undefined>, 'service' | 'app' | 'nothing']
    >([
      ['person', 'service'],
      ['unknown', 'service'],
      ['authorized', 'app'],
      ['denied', 'nothing'],
      ['unavailable', 'nothing'],
    ])('asks what that Bot may do: %s runs in %s', async (policy, runsIn) => {
      mainPromptHarness.useMainRoute();
      mockReadsHookVersion = true;
      mockBotPolicy = policy;
      if (policy === 'unavailable')
        mockPreferences = { ...mockPreferences, defaultBotMode: 'autopilot' };
      const botModeOrigins = policy === 'person' ? [] : [HOOK_BOT];
      const run = await queued(
        {
          ...REVIEW,
          approvalMode: 'ask',
          planMode: true,
          pluginSelections: KEPT_PLUGINS,
        },
        policy === 'unknown' ? {} : { botModeOrigins },
      );
      clearActivity();
      await ended(run);
      expect((await record(run)).status).toBe(
        runsIn === 'nothing' ? 'failed' : 'completed',
      );
      expect(mockMainRuns).toMatchObject(
        runsIn === 'app' ? [{ botModeOrigins, approvalMode: 'ask' }] : [],
      );
      if (runsIn === 'service') {
        expect(paramsOf(CREATE)).toMatchObject({
          action: { pluginSelections: KEPT_PLUGINS },
        });
        expect(paramsOf(SEND)).toMatchObject({
          hostSend: {
            initiationSource: 'hook',
            ...(policy === 'person' && { botModeOrigins }),
          },
          launchIntent: { approval: { mode: 'ask' }, mode: { planMode: true } },
        });
      }
      expect(mockTurnsRun).toHaveLength(runsIn === 'service' ? 1 : 0);
      if (runsIn === 'nothing') expect(mockStoredCreates.size).toBe(0);
      expect(new Set(mockBotReads)).toEqual(
        new Set(policy === 'unknown' || policy === 'person' ? [] : [HOOK_BOT]),
      );
    });

    it('still knows a person started it when only the background service restarted', async () => {
      mainPromptHarness.useMainRoute();
      mainPromptHarness.missVariables();
      mockBotPolicy = 'person';
      const run = await queued(
        { ...REVIEW, approvalMode: 'ask' },
        { botModeOrigins: [] },
      );
      await restartServiceOnly();
      clearActivity();
      await finished(run);
      expect(mockMainRuns).toMatchObject([
        { botModeOrigins: [], approvalMode: 'ask' },
      ]);
    });

    it('runs once in the service when nobody knows it after a restart', async () => {
      const run = await queued(openOn('app'));
      await restart();
      replayPlaceholders(null);
      mockReadsHookVersion = true;
      mockBotPolicy = 'unknown';
      clearActivity();
      await finished(run);
      expect(mockMainRuns).toEqual([]);
      expect(mockTurnsRun).toHaveLength(1);
      expect(mockNotices).toEqual([]);
    });

    it.each([
      ['Codex', REVIEW],
      ['Claude', CLAUDE_REVIEW],
    ] as const)(
      'does not run again after a restart, for a hook a person ran in %s, once the app stopped as its message was claimed',
      async (_agent, action) => {
        mainPromptHarness.useMainRoute();
        mainPromptHarness.missVariables();
        mockBotPolicy = 'person';
        const run = await queued(
          { ...action, approvalMode: 'ask' },
          { botModeOrigins: [] },
        );
        mainPromptHarness.setMainFault('dies_after_claim');
        clearActivity();
        await until(
          () =>
            mockHostedPrompts.get(hookChat.hookChatIds(run).userMessageId) ===
            'claimed',
          'the message',
        );
        expect(await claimState(run)).toBe('pending');
        holdWorktree();
        await restart();
        replayPlaceholders(null);
        clearActivity();
        await ended(run);
        expect((await record(run)).status).toBe('failed');
        expect(mockMainDispatches).toHaveLength(2);
        expect(mockMainRuns).toEqual([]);
        await until(() => mockNotices.length === 1, 'the notice');
        expect(shown()[0]).toContain('may have started');
        expect(shown()[0]).not.toContain("didn't run");
      },
    );

    it.each([false, true])(
      'runs only for the account that was checked (changed since: %s)',
      async (changed) => {
        mainPromptHarness.useMainRoute();
        const { TOOLS_ON_GAPS } =
          await import('@canopy/core-runtime/node/agent/tools-on-turns');
        jest.replaceProperty(TOOLS_ON_GAPS, 'claude', {
          ...TOOLS_ON_GAPS.claude,
          everyChat: [],
        });
        const { admitMainPromptChat, mainPromptFeatureCaller } =
          await import('../lib/main-prompt-chat');
        const admitted = await admitMainPromptChat(
          {
            projectId: 'p',
            worktreeId: 'w',
            userMessageId: 'msg-hook-owner',
            text: 'Review',
            botModeOrigins: [],
            tab: {
              id: 'chat-hook-owner',
              title: 'Review',
              createdAt: '2026-12-26T00:00:00.000Z',
              providerType: 'claude',
              executionHarness: 'claude',
              model: 'claude-sonnet-4-6',
              executionContext: 'personal',
              approvalMode: 'ask',
              messages: [
                {
                  id: 'banner',
                  role: 'system',
                  timestamp: 1,
                  blocks: [
                    {
                      type: 'hook_info',
                      triggerName: 'pr:create',
                      timestamp: 1,
                    },
                  ],
                },
              ],
            },
          },
          {
            source: 'hook',
            requiresWindow: false,
            activateTab: false,
            getWindow: () => null,
            caller: mainPromptFeatureCaller('hook-chat'),
          },
        );
        if (changed) {
          mockOnCreate = (): void => {
            mockOwnerAtTurn = 'other';
          };
          await expect(admitted.start()).rejects.toMatchObject({
            payload: { details: { reason: 'account_changed' } },
          });
          expect(mockStoredSends.size).toBe(0);
        } else {
          await expect(admitted.start()).resolves.toBe('started');
          expect(paramsOf(SEND)).toMatchObject({
            hostSend: { feature: 'hook-chat', botModeOrigins: [] },
            launchIntent: { capabilities: { deferredToolsAllowed: true } },
          });
        }
        expect(mockMainDispatches).toEqual([]);
      },
    );
  });

  it.each([
    ['is recovered at once', false],
    ['waits for a hook that cannot be read', true],
  ])(
    'stays held after a failed Ask when the background service restarts and the chat %s, and then runs once in Ask',
    async (_name, unread) => {
      mockWorkspaceDefaultMode = 'auto';
      const run = await queued();
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockRejectedValueOnce(mockUnavailable());
      await expect(setMode(run, 'ask')).rejects.toThrow('not reachable');
      const retries = holdRetries(1_000);
      if (unread) await failNextCheck();
      await restartServiceOnly();
      clearActivity();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(operations()).toEqual([]);
      expect(mockStartedEvents.at(-1)?.tab.approvalMode).toBe('auto');
      expect(lastQueued()?.reason).toContain('Choose Ask again');
      if (unread) {
        expect(lastQueued()?.forceLocked).toBe(true);
        expect((await record(run)).status).toBe('paused');
      }
      await setMode(run, 'ask');
      if (unread) {
        expect(operations()).toEqual([]);
        await until(() => retries.live() > 0, 'the next read');
        retries.fire();
      }
      await finished(run);
      expect(paramsOf(CREATE)).toMatchObject({
        action: { approvalMode: 'ask' },
      });
      expect(modeRun()).toBe('ask');
      expect(mockTurnsRun).toHaveLength(1);
    },
  );

  it('sends an approval change to the chat itself while the chat is made or recovered', async () => {
    const run = await queued();
    const hold = (id: string): unknown =>
      hookChat.holdQueuedHookChatForApproval(
        { ...chatOf(run), chatId: id, mode: 'ask' },
        undefined,
      );
    const operation = await record(run);
    const whileMade: unknown[] = [];
    mockOnCreate = (): void => {
      whileMade.push(hold(chatId(run)));
    };
    clearActivity();
    await finished(run);
    expect(whileMade).toEqual(['starting']);
    chatHost.reserve({
      kind: 'chat',
      queueId: 'queued-recovering',
      operationId: 'op-recovering',
      operation: {
        ...operation,
        scope: { ...operation.scope, chatId: 'chat-recovering' },
      },
    });
    expect(hold('chat-recovering')).toBe('starting');
    expect(hold('chat-other')).toBeUndefined();
  });

  it('saves Ask both in the queue and in the chat when the chat may already exist', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const run = await queued();
    await mockRuntime.hookQueue.markStarting((await record(run)).operationId);
    await mockRuntime.hookChatClaims.claim({
      runOperationId: run.operationId,
      chatId: chatId(run),
      userMessageId: hookChat.hookChatIds(run).userMessageId,
      scope: { workspaceId: 'p', worktreeId: 'w' },
    });
    await restart('main', true);
    await approvals.apply({ ...chatOf(run), mode: 'ask' });
    expect(saved(run).payload.approvalMode).toBe('ask');
    expect(mockTabCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        command: {
          type: 'chat.set_approval_mode',
          tabId: chatId(run),
          approvalMode: 'ask',
        },
      }),
    );
  });

  it.each([
    ['could not be saved', false, undefined, 'ask'],
    ['was saved without an answer', true, undefined, 'ask'],
    [
      'was saved without an answer, and a person then picks Auto',
      true,
      'auto',
      'auto',
    ],
  ] as const)(
    'keeps the narrower mode its start asked for, though the default is loosened again, when that %s',
    async (_name, written, picked, runsIn) => {
      mockWorkspaceDefaultMode = 'auto';
      const run = await queued(REVIEW, { hookSource: undefined });
      const retries = holdRetries();
      const { hookQueue } = mockRuntime;
      const save = hookQueue.saveEdit.bind(hookQueue);
      jest
        .spyOn(hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry) => {
          if (written) await save(entry);
          throw mockUnavailable();
        });
      mockWorkspaceDefaultMode = 'ask';
      clearActivity();
      await until(() => retries.live() > 0, 'the next try');
      expect(operations()).toEqual([]);
      expect(saved(run).payload.approvalMode).toBe(written ? 'ask' : 'auto');
      expect(lastQueued()?.reason).toBe("Couldn't start yet. Trying again.");
      if (written) mockWorkspaceDefaultMode = 'auto';
      else expect(mockStartedEvents.at(-1)?.tab.approvalMode).toBe('auto');
      if (picked) await setMode(run, picked);
      retries.fire();
      await finished(run);
      expect(paramsOf(CREATE)).toMatchObject({
        action: { approvalMode: runsIn },
      });
      expect(modeRun()).toBe(runsIn);
    },
  );

  it('runs in Ask while the approval settings cannot be read', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const run = await queued({ ...REVIEW, approvalMode: 'auto' });
    await restart();
    mockApprovalsUnreadable = true;
    clearActivity();
    await finished(run);
    expect(modeRun()).toBe('ask');
  });

  it('keeps an approval change made while its hook cannot be read, then starts once', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const run = await queued({ ...REVIEW, approvalMode: 'auto' });
    const retries = holdRetries(1_000);
    await failNextCheck();
    await restart();
    replayPlaceholders(null);
    expect(retries.live()).toBe(1);
    expect((await record(run)).status).toBe('paused');
    await setMode(run, 'ask');
    expect(saved(run).payload.approvalMode).toBe('ask');
    retries.fire();
    clearActivity();
    await finished(run);
    expect(modeRun()).toBe('ask');
    expect(mockTurnsRun).toHaveLength(1);
  });

  it.each([
    ['before', 'workspace_manifest_unreadable'],
    ['before', 'chat_unread'],
    ['while', 'workspace_manifest_unreadable'],
    ['while', 'chat_unread'],
  ] as const)(
    'keeps its edits through a failed read %s its chat is made (%s), and runs once',
    async (when, reason) => {
      mainPromptHarness.useMainRoute();
      const run = await queued();
      await editSaved(run, { model: 'gpt-5.4' });
      await restart();
      replayPlaceholders(null);
      const retries = holdRetries();
      const unread = new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Read failed',
        details: { reason },
        retry: { kind: 'never' },
      });
      if (when === 'before') mockMainAdmissionError = unread;
      else
        afterCreate(() => {
          throw unread;
        });
      clearActivity();
      await until(
        () => retries.live() === 1 || mockNotices.length > 0,
        'the wait',
      );
      expect(mockStoredCreates.size).toBe(0);
      expect(await claimState(run)).toBe('pending');
      expect(saved(run).payload).toMatchObject({
        prompt: 'Review',
        model: 'gpt-5.4',
      });
      mockMainAdmissionError = undefined;
      retries.fire();
      await finished(run);
      expect(mockMainRuns).toMatchObject([
        { text: 'Review', model: 'gpt-5.4' },
      ]);
      expect(mockNotices).toEqual([]);
    },
  );

  it.each(['app', 'terminal'] as const)(
    'shows no failure while its owner cannot be read after a restart, and then runs once (%s)',
    async (route) => {
      const run = await queued(openOn(route));
      await restart();
      replayPlaceholders(null);
      const retries = holdRetries();
      mockOwnerAtTurn = 'unread';
      clearActivity();
      await until(
        () => retries.live() === 1 || mockNotices.length > 0,
        'the wait',
      );
      expect(promptsRun()).toBe(0);
      expect(mainPromptHarness.chatErrors()).toEqual([]);
      expect(mockNotices).toEqual([]);
      mockOwnerAtTurn = undefined;
      retries.fire();
      await finished(run);
      expect([mockStoredCreates.size, promptsRun()]).toEqual([1, 1]);
      expect(mainPromptHarness.chatErrors()).toEqual([]);
    },
  );

  it.each([
    ['before its message was saved', SEND, true, 0, 'its prompt is missing'],
    ['after its message was saved', SEND, false, 0, 'may have started'],
    ['after its turn was started', LAUNCH, false, 1, 'may have started'],
  ] as const)(
    'says its prompt is missing only when that is certain: an answer was lost %s and its model is gone',
    async (_when, operation, before, turns, notice) => {
      const { CanopyOutcomeUnknownError } =
        await import('@canopy/core-client/outcome');
      const run = await queued();
      await restart();
      replayPlaceholders(null);
      mockFault = {
        operation,
        kind: 'reply_lost',
        times: 1,
        during: (): void => {
          models.initCodexModels([]);
          if (before) throw new CanopyOutcomeUnknownError();
        },
      };
      clearActivity();
      await ended(run);
      expect((await record(run)).status).toBe('failed');
      await until(() => mockNotices.length === 1, 'the notice');
      expect(shown()[0]).toContain(notice);
      expect(mockTurnsRun).toHaveLength(turns);
    },
  );

  it('checks a new chat again when it had waited behind a recovered one', async () => {
    const first = await queued();
    const release = Promise.withResolvers<void>();
    mockRevalidate.mockImplementationOnce(async (...args) => {
      await release.promise;
      return recovery().revalidateQueuedHookWork(...args);
    });
    mockRevalidate.mockClear();
    reopen();
    await mockRuntime.operations.ready();
    await until(() => mockRevalidate.mock.calls.length > 0, 'the check');
    const second = await hookRun();
    expect(await launch(second)).toMatchObject({ status: 'queued' });
    pauseHook();
    release.resolve();
    await mockRuntime.operations.whenReconciled();
    clearActivity();
    for (const run of [first, second]) {
      await ended(run);
      expect((await record(run)).status).toBe('failed');
    }
    expect(operations()).toEqual([]);
  });

  it('waits, without losing its prompt, when memory runs high during its last check', async () => {
    const run = await queued();
    await restart();
    replayPlaceholders(null);
    const retries = holdRetries();
    const release = Promise.withResolvers<void>();
    const checking = Promise.withResolvers<void>();
    jest
      .mocked(readWorkspaceWorktreesDetailed)
      .mockImplementationOnce(async () => {
        checking.resolve();
        await release.promise;
        return { authority: 'ok', worktrees: [ROW] };
      });
    clearActivity();
    await checking.promise;
    holdMemory();
    for (const listener of mockMemoryListeners) listener();
    release.resolve();
    await until(
      () => retries.live() === 1 || operations().length > 0,
      'the wait',
    );
    expect(saved(run).payload).toMatchObject({ prompt: 'Review' });
    expect(lastQueued()?.reason).toBe(
      'Starts when memory frees up. Nothing is lost.',
    );
    retries.fire();
    expect(operations()).toEqual([]);
    releaseMemory();
    await finished(run);
    expect(operations()).toEqual(RAN);
  });

  type QueueRoute = ReturnType<typeof createDaemonHookQueueRoute>;
  type QueueFault = 'reject' | 'drop-release' | 'lose-answer' | 'lose-outcome';
  async function openDaemonQueue(clock = Date.now): Promise<{
    ledger: TestInitiatedWork['operations'];
    attach(fault?: QueueFault): QueueRoute;
    reopen(): Promise<void>;
    replies: string[];
    reservedIds: string[];
    steps: string[];
    saves: string;
  }> {
    mockRuntime.operations.close();
    const { createDaemonHookQueue } =
      await import('@canopy/core-runtime/node/initiated-work/daemon-hook-queue');
    const { InitiatedWorkEngine } =
      await import('@canopy/core-runtime/node/initiated-work');
    const { OperationService } =
      await import('@canopy/core-runtime/node/operations');
    const { OperationLedger } =
      await import('@canopy/core-runtime/node/operations/ledger');
    const steps: string[] = [];
    const replies: string[] = [];
    const reservedIds: string[] = [];
    const base = (): Promise<string> => Promise.resolve('/project');
    const openLedger = (): TestInitiatedWork['operations'] =>
      new OperationService({
        openLedger: (): ReturnType<typeof OperationLedger.open> =>
          OperationLedger.open(join(dir, 'operation-ledger.sqlite'), { clock }),
      });
    let ledger = openLedger();
    const openQueue = (): ReturnType<typeof createDaemonHookQueue> =>
      createDaemonHookQueue({
        dataRoot: dir,
        operations: ledger,
        checkoutDir: base,
      });
    let daemon = openQueue();
    let engine = new InitiatedWorkEngine({ operations: ledger });
    let disconnect: () => void = (): void => {
      throw new Error('No subscription');
    };
    await ledger.runAsOwner('main-1');
    type Client = Awaited<
      ReturnType<HookQueueRouteModule.DaemonHookQueueRouteOptions['client']>
    >;
    function attach(fault?: QueueFault): QueueRoute {
      let lost = false;
      const signal = new AbortController().signal;
      const context = {
        caller: { principalId: 'local', clientInstanceId: 'main', grants: [] },
        signal,
      };
      const call = async (
        kind: 'queries' | 'instructions' | 'streams',
        name: string,
        params: unknown,
        sink?: object,
      ): Promise<unknown> => {
        const handler: unknown = Reflect.get(
          daemon.module.handlers[kind],
          name,
        );
        if (typeof handler !== 'function')
          throw new Error(`Unknown operation: ${name}`);
        const result: unknown = Reflect.apply(handler, undefined, [
          params,
          context,
          sink,
        ]);
        return await result;
      };
      const route = createDaemonHookQueueRoute({
        client: (): Promise<Client> =>
          Promise.resolve(
            standIn<Client>({
              signal,
              manifest: {
                schemaRevisions: new Map([
                  [
                    'core.initiatedWork.queue.enqueue',
                    daemon.module.schemaRevisions?.[
                      'core.initiatedWork.queue.enqueue'
                    ],
                  ],
                ]),
              },
              query: (name: string, params: unknown): Promise<unknown> =>
                call('queries', name, params),
              instruction: (
                name: string,
                params: unknown,
              ): Promise<unknown> => {
                if (name === 'core.initiatedWork.queue.resume') {
                  const {
                    answer: { status },
                  } = z
                    .object({ answer: z.object({ status: z.string() }) })
                    .parse(params);
                  replies.push(status);
                  if (
                    !lost &&
                    fault === 'lose-answer' &&
                    status === 'cancelled'
                  ) {
                    lost = true;
                    disconnect();
                    return Promise.reject(new Error('Cancel answer lost'));
                  }
                  if (!lost && fault === 'reject' && status === 'queued') {
                    lost = true;
                    return Promise.reject(new Error('Reply never delivered.'));
                  }
                }
                return call('instructions', name, params);
              },
              openStream: async (
                name: string,
                params: unknown,
                { onFrame }: { onFrame: (frame: unknown) => void },
              ): Promise<{ close(): void }> => {
                disconnect = (): void =>
                  onFrame({ kind: 'end', outcome: 'error' });
                const close = await call('streams', name, params, {
                  emit(item: unknown): object {
                    const { step } = z.object({ step: z.string() }).parse(item);
                    steps.push(step);
                    if (step === 'reserve')
                      reservedIds.push(
                        z.object({ queueId: z.string() }).parse(item).queueId,
                      );
                    if (fault === 'drop-release' && step === 'released')
                      return {};
                    if (
                      fault === 'lose-outcome' &&
                      (step === 'cancelled' || step === 'release')
                    )
                      return {};
                    onFrame({ kind: 'item', item });
                    return {};
                  },
                  end: (outcome: string): void =>
                    onFrame({ kind: 'end', outcome }),
                });
                if (typeof close !== 'function')
                  throw new Error('No queue subscription');
                return {
                  close: (): void => {
                    Reflect.apply(close, undefined, []);
                  },
                };
              },
            }),
          ),
        base,
        getOperation: (id): Promise<OperationRecord | null> => ledger.get(id),
        cancelQueuedPipeline: (): Promise<boolean> => Promise.resolve(false),
        onError: jest.fn(),
      });
      mockRuntime = standIn<TestInitiatedWork>({
        operations: ledger,
        engine,
        hookChatClaims: route.claims,
        hookQueue: route.queue,
      });
      loadChat();
      return route;
    }
    return {
      get ledger(): TestInitiatedWork['operations'] {
        return ledger;
      },
      async reopen(): Promise<void> {
        disconnect();
        await ledger.whenReconciled();
        ledger.close();
        ledger = openLedger();
        daemon = openQueue();
        engine = new InitiatedWorkEngine({ operations: ledger });
        mockRuntime = { ...mockRuntime, operations: ledger, engine };
        await ledger.runAsOwner('main-2');
      },
      attach,
      replies,
      reservedIds,
      steps,
      saves: join(dir, 'initiated-work', 'hook-queue'),
    };
  }
  async function changeOwner(route: QueueRoute): Promise<void> {
    route.close();
    await mockRuntime.operations.runAsOwner('main-2');
    await mockRuntime.operations.whenReconciled();
  }

  it('reserves and starts unseen chats in acceptance order after a failed ledger page', async (): Promise<void> => {
    let now = Date.now();
    const box = await openDaemonQueue((): number => now);
    let route = box.attach();
    const firstRead = Promise.withResolvers<void>();
    try {
      const first = await queued();
      const second = await queued();
      now += 1;
      const third = await queued();
      const accepted = [first, second, third];
      expect((await record(first)).createdAt).toBe(
        (await record(second)).createdAt,
      );
      await changeOwner(route);
      await box.reopen();
      let pages = 0;
      const unfinished = box.ledger.listUnfinished.bind(box.ledger);
      jest
        .spyOn(box.ledger, 'listUnfinished')
        .mockImplementation(async (query): ReturnType<typeof unfinished> => {
          if (++pages === 2) throw new Error('Ledger temporarily unavailable');
          return unfinished({ ...query, limit: 1 });
        });
      const validate = recovery().revalidateQueuedHookWork;
      mockRevalidate.mockImplementation(
        async (...args): ReturnType<typeof validate> => {
          if (args[0].scope.chatId === chatId(first)) await firstRead.promise;
          return validate(...args);
        },
      );
      const retry = holdRetries(1_000);
      route = box.attach();
      await route.queue.attachedOwnerClient?.();
      await until((): boolean => retry.live() > 0, 'the failing page');
      expect(retry.live()).toBe(1);
      retry.fire();
      await until((): boolean => box.replies.length === 2, 'two later answers');
      expect(pages).toBeGreaterThanOrEqual(3);
      expect(box.reservedIds).toEqual(accepted.map(queueId));
      clearActivity();
      expect(mockTurnsRun).toEqual([]);
      firstRead.resolve();
      await finished(third, box.saves);
      expect(mockTurnsRun).toEqual(
        accepted.map((run): string => hookChat.hookChatIds(run).userMessageId),
      );
      expect(box.replies).toEqual(['queued', 'queued', 'queued']);
      expect(
        box.steps.filter((step): boolean => step === 'resume'),
      ).toHaveLength(3);
    } finally {
      firstRead.resolve();
      route.close();
    }
  });

  it.each(['lose-answer', 'lose-outcome'] as const)(
    'never sends a cancelled prompt after reconnecting with a lost cancellation reply (%s)',
    async (fault): Promise<void> => {
      const box = await openDaemonQueue();
      let route = box.attach();
      try {
        const run = await queued();
        const id = queueId(run);
        await changeOwner(route);
        await checkHook({ ...REVIEW, prompt: 'Edited' });
        const retry = holdRetries(1_000);
        route = box.attach(fault);
        const owner = await route.queue.attachedOwnerClient?.();
        if (!owner) throw new Error('No queue owner');
        await until((): boolean => retry.live() > 0, 'the held prompt');
        const cancel = owner.instruction(
          'core.initiatedWork.queue.chat.cancel',
          { queueId: id },
        );
        if (fault === 'lose-answer')
          await expect(cancel).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              code: 'core.initiatedWork.hookQueue.ownerUnavailable',
            },
          });
        else await expect(cancel).resolves.toEqual({ cancelled: true });
        expect((await record(run)).status).toBe(
          fault === 'lose-answer' ? 'paused' : 'cancelled',
        );
        expect(mockRemovals).toEqual([]);
        await box.reopen();
        await checkHook(REVIEW);
        await route.queue.attachedOwnerClient?.();
        retry.fire();
        expect((await record(run)).status).toBe('cancelled');
        expect(mockRemovals).toMatchObject([{ queueId: id }]);
        const next = await queued();
        clearActivity();
        await finished(next, box.saves);
        expect(mockTurnsRun).toEqual([
          hookChat.hookChatIds(next).userMessageId,
        ]);
        expect(mockRemovals).toHaveLength(1);
      } finally {
        route.close();
      }
    },
  );

  it.each(['reject', 'drop-release'] as const)(
    'sends a recovered chat once when the daemon restarts during recovery (%s)',
    async (fault): Promise<void> => {
      const box = await openDaemonQueue();
      let route = box.attach();
      try {
        const run = await queued();
        await changeOwner(route);
        const retries = holdRetries(1_000);
        route = box.attach(fault);
        await until(
          (): boolean =>
            fault === 'drop-release'
              ? box.steps.includes('released')
              : retries.live() > 0,
          'the first recovery',
        );
        expect((await record(run)).status).toBe(
          fault === 'drop-release' ? 'queued' : 'paused',
        );
        await box.reopen();
        box.steps.length = 0;
        retries.fire();
        await route.queue.attachedOwnerClient?.();
        if (fault === 'reject')
          await until(
            (): boolean => box.steps.includes('released'),
            'the replacement release',
          );
        else expect(box.steps).not.toContain('resume');
        mockStartedEvents.length = 0;
        replayPlaceholders(null);
        expect(mockStartedEvents).toMatchObject([
          { queuedMessage: { queueId: queueId(run) } },
        ]);
        clearActivity();
        await finished(run, box.saves);
        expect(operations()).toEqual(RAN);
        expect(mockTurnsRun).toEqual([hookChat.hookChatIds(run).userMessageId]);
        mockStartedEvents.length = 0;
        replayPlaceholders(null);
        expect(mockStartedEvents).toEqual([]);
      } finally {
        route.close();
      }
    },
  );

  const workflowPayload = (run: HookRun): SavedJson => ({
    identity: { ...run },
    projectId: 'p',
    worktreeId: 'w',
    cwd: '/project',
    action: { type: 'pipeline', source: 'project', id: 'ship' },
    pipelineId: 'ship',
    pipelineName: 'Ship',
    executionId: 'exec-1',
    codexSpeed: 'standard',
    triggerSource: {
      kind: 'hook',
      hook_key: HOOK_KEY,
      hook_label: 'PR',
      trigger_name: 'pr:create',
      target: 'project',
      action_index: 0,
      triggered_at: '2026-11-05T08:00:00Z',
    },
    enqueuedAt: '2026-11-05T08:00:00Z',
  });

  it.each(['retry', 'cancel'] as const)(
    'keeps a workflow while its host resume is pending and handles a %s',
    async (outcome): Promise<void> => {
      const box = await openDaemonQueue();
      let route = box.attach();
      const read = Promise.withResolvers<void>();
      try {
        const run = await hookRun();
        const entry = await route.queue.enqueue({
          kind: 'pipeline',
          queueId: 'queue-workflow',
          runOperationId: run.operationId,
          actionIndex: 0,
          scope: { workspaceId: 'p', worktreeId: 'w', executionId: 'exec-1' },
          payload: workflowPayload(run),
        });
        if (entry.status !== 'queued')
          throw new Error('Expected a new workflow');
        const { operationId } = entry;
        await changeOwner(route);
        const retries = holdRetries(1_000);
        route = box.attach();
        let asked = 0;
        route.queue.registerHost('pipeline', {
          reserve: jest.fn(),
          release: jest.fn(),
          cancel: (): Promise<void> => Promise.resolve(),
          reconcile: (): ReturnType<HookQueueHost['reconcile']> =>
            Promise.resolve({ status: 'lost' }),
          resume: async (): ReturnType<HookQueueHost['resume']> => {
            asked += 1;
            if (outcome === 'retry') {
              if (asked === 1)
                throw Object.assign(new Error('Waiting.'), {
                  name: 'OperationRecoveryUnavailableError',
                });
              return { status: 'queued' };
            }
            await read.promise;
            return {
              status: 'invalidated',
              message: 'This queued workflow was cancelled.',
            };
          },
        });
        if (outcome === 'retry') {
          await until(
            (): boolean => box.replies.length > 0 || retries.live() > 0,
            'the first answer',
          );
          expect(asked).toBe(1);
          expect(box.replies).toEqual([]);
          expect(await box.ledger.get(operationId)).toMatchObject({
            status: 'paused',
            error: null,
          });
          expect(existsSync(join(box.saves, 'queue-workflow.json'))).toBe(true);
          retries.fire();
          await until(
            async (): Promise<boolean> =>
              (await box.ledger.get(operationId))?.status === 'queued',
            'the workflow to be queued again',
          );
          expect(asked).toBe(2);
          expect(box.replies).toEqual(['queued']);
        } else {
          await until((): boolean => asked > 0, 'the blocked workflow read');
          const result = await box.ledger.cancel(operationId, {
            requestedBy: 'user',
            reason: 'Stop',
          });
          expect(result.operation.status).toBe('cancelled');
          expect(box.steps).toContain('cancelled');
          read.resolve();
          await until(
            (): boolean => box.replies.length >= 2,
            'the resume answer',
          );
          expect(box.replies).toEqual(['cancelled', 'invalidated']);
          await box.ledger.whenReconciled();
          expect(asked).toBe(1);
          expect(
            box.steps.filter((step): boolean => step === 'resume'),
          ).toHaveLength(1);
        }
      } finally {
        read.resolve();
        route.close();
      }
    },
  );

  it.each([
    ['chat', 'runs once the lookup works'],
    ['pipeline', 'runs once the lookup works'],
    ['chat', 'stops asking when the app quits'],
    ['pipeline', 'stops asking when the app quits'],
    ['pipeline', 'answers a cancel'],
  ] as const)(
    'keeps a saved %s while its folder cannot be looked up, and %s',
    async (kind, outcome) => {
      const { toPortableHookQueuePayload } =
        await import('@canopy/core-runtime/node/initiated-work/hook-queue-portable');
      const run = await queued();
      const operation = await record(run);
      const details = saved(run);
      const workflow = workflowPayload(run);
      const payload = toPortableHookQueuePayload(
        kind,
        kind === 'chat' ? details.payload : workflow,
        '/project',
      );
      if (!payload) throw new Error('The saved details are not portable.');
      let push: (item: unknown) => void = () => undefined;
      const answers: unknown[] = [];
      let available = false;
      const base = jest.fn(() =>
        available
          ? Promise.resolve('/project')
          : Promise.reject(new Error('Checkout unavailable')),
      );
      const route = createDaemonHookQueueRoute({
        client: jest.fn().mockResolvedValue({
          signal: new AbortController().signal,
          openStream: (
            _name: string,
            _params: unknown,
            handlers: { onFrame(frame: unknown): void },
          ) => {
            push = (item): void => handlers.onFrame({ kind: 'item', item });
            return Promise.resolve({ close: () => undefined });
          },
          instruction: (_name: string, params: { answer: unknown }) => {
            answers.push(params.answer);
            return Promise.resolve({ status: 'ack' });
          },
        }),
        base,
        getOperation: (id) => mockRuntime.operations.get(id),
        cancelQueuedPipeline: () => Promise.resolve(false),
        onError: () => undefined,
      });
      const resume = jest.fn().mockResolvedValue({ status: 'queued' });
      const retries = holdRetries(1_000);
      try {
        route.queue.registerHost(kind, {
          reserve: jest.fn(),
          release: jest.fn(),
          resume,
          reconcile: jest.fn(),
          cancel: jest.fn(),
          cancelled: jest.fn(),
        });
        await route.queue.attachedOwnerClient?.();
        const entry = {
          kind,
          operationId: operation.operationId,
          queueId: queueId(run),
          operation,
        };
        push({
          ...entry,
          step: 'resume',
          requestId: 'resume-1',
          generation: 1,
          saved: {
            runOperationId: run.operationId,
            actionIndex: 0,
            revision: details.revision,
            savedAt: '2026-11-05T10:00:00Z',
            payload,
          },
        });
        await until(
          () => retries.live() === 1 || answers.length > 0,
          'the next lookup',
        );
        expect(answers).toEqual([]);
        const lookups = base.mock.calls.length;
        if (outcome === 'runs once the lookup works') {
          available = true;
          retries.fire();
          await until(() => answers.length === 1, 'the answer');
          expect(answers).toEqual([{ status: 'queued' }]);
          expect(resume).toHaveBeenCalledTimes(1);
          return;
        }
        if (outcome === 'answers a cancel') {
          push({ ...entry, step: 'cancelled' });
          await until(() => answers.length === 1, 'the answer');
          expect(answers).toMatchObject([{ status: 'invalidated' }]);
        } else {
          route.queue.stopRecovery?.();
          retries.fire();
          await pause(50);
          expect(answers).toEqual([]);
        }
        expect(resume).not.toHaveBeenCalled();
        expect(base).toHaveBeenCalledTimes(lookups);
      } finally {
        route.close();
      }
    },
  );

  it('names who pays for a chat about a rebase conflict, and nobody when that cannot be read', async () => {
    const owner = await import('../canopy-runtime/electron-daemon-owner');
    const { CORE_CHAT_TURN_LAUNCH_BILLING_REVISION } =
      await import('@canopy/protocol/canopy-core');
    mockServiceRevisions.set(LAUNCH, CORE_CHAT_TURN_LAUNCH_BILLING_REVISION);
    const payer = jest
      .spyOn(owner, 'chatTurnPayer')
      .mockResolvedValue('account_proxy');
    await launchRebase();
    expect(paramsOf(SEND)).toMatchObject({
      launchIntent: {
        billing: {
          from: 'composer',
          displayed: 'account_proxy',
          choice: { kind: 'default' },
        },
      },
    });
    expect(payer.mock.lastCall?.[2]).not.toHaveProperty('executionContext');
    expect(paramsOf(SEND)).not.toHaveProperty('writtenByPerson');
    payer.mockRejectedValue(new Error('Unread.'));
    mockDaemonCalls.length = 0;
    await launchRebase();
    expect(paramsOf(SEND).launchIntent).not.toHaveProperty('billing.from');
  });
});

describe('what caused a hook run', () => {
  const hook = {
    hookKey: HOOK_KEY,
    triggerName: 'pr:create',
    target: 'project' as const,
  };
  const PERSON: HookRunCause = { kind: 'person' };
  const WORKFLOW: HookRunCause = { kind: 'workflow', executionId: 'run-1' };
  const PULL_REQUEST = pullRequestHookCause(
    { repository: 'acme/app', number: 42 },
    'pr:create',
  );
  const ranOnce = {
    value: null,
    result: { status: 'succeeded' as const, exitCode: 0, durationMs: 1 },
  };
  const firing = (): HookFiring =>
    new HookFiring({
      engine: mockRuntime.engine,
      host: {
        pausedHookKeys: () => Promise.resolve(new Set()),
        assertNotSplitLocked: () => undefined,
        assertStartAllowed: () => undefined,
        projectOwner: () => Promise.resolve({ kind: 'personal' }),
        localAuthorityId: 'local',
      },
    });
  const causeOf = (runOperationId: string): Promise<HookRunCause | null> =>
    readHookRunCause(mockRuntime.operations, runOperationId);
  const causeOfWaiting = (run: HookRun): Promise<HookRunCause | null> => {
    const { runOperationId } = z
      .object({ runOperationId: z.string() })
      .parse(JSON.parse(readFileSync(savedPath(run), 'utf8')));
    return causeOf(runOperationId);
  };
  async function accept(
    occurrenceKey: string,
    cause?: HookRunCause,
    hookKey = HOOK_KEY,
  ): Promise<string> {
    const [accepted] = await firing().acceptOccurrence({
      workspaceId: 'p',
      worktreeId: 'w',
      head: { source: 'github', subject: 'p/w', value: 'head-1' },
      firings: [
        { hook: { ...hook, hookKey }, occurrenceKey, ...(cause && { cause }) },
      ],
    });
    if (accepted?.status !== 'accepted')
      throw new Error('The hook run was not accepted.');
    return accepted.operationId;
  }
  async function fireChat(
    {
      cause,
      invocation = 'automatic',
    }: Partial<Pick<HookFireRequest<null>, 'cause' | 'invocation'>> = {},
    during?: (operationId: string) => Promise<void>,
  ): Promise<HookRun> {
    const runs: HookRun[] = [];
    await firing().fire({
      workspaceId: 'p',
      worktreeId: 'w',
      hook,
      invocation,
      pause: invocation === 'manual' ? 'bypass' : 'enforce',
      ...(cause && { cause }),
      prepare: () =>
        Promise.resolve({
          kind: 'ready',
          actions: [{ type: 'chat' }],
          execute: async ({ operationId }) => {
            const run = { operationId, actionIndex: 0 };
            runs.push(run);
            await launch(run);
            await during?.(operationId);
            return ranOnce;
          },
        }),
    });
    const [run] = runs;
    if (!run) throw new Error('The hook did not run.');
    return run;
  }
  async function startsOnce(run: HookRun): Promise<void> {
    clearActivity();
    await finished(run);
    expect(startedChats()).toEqual([chatId(run)]);
  }

  it.each<[string, HookRunCause]>([
    ['a person', PERSON],
    ['a pull request', PULL_REQUEST],
    ['a workflow', WORKFLOW],
  ])('is still %s after a restart, waiting and run', async (_who, cause) => {
    const run = await fireChat({ cause });
    expect(await causeOfWaiting(run)).toEqual(cause);
    await restart();
    expect(await causeOfWaiting(run)).toEqual(cause);
    await startsOnce(run);
    expect(await causeOf(run.operationId)).toEqual(cause);
  });

  it.each(['automatic', 'manual'] as const)(
    'stays unknown after a restart when it was not saved (%s)',
    async (invocation) => {
      const run = await fireChat({ invocation });
      expect(await causeOfWaiting(run)).toBeNull();
      await restart();
      expect(await causeOfWaiting(run)).toBeNull();
    },
  );

  it('is kept for a run that was accepted but not started before the app closed', async () => {
    const operationId = await accept('event-1', PULL_REQUEST);
    mockRuntime.operations.close();
    mockRuntime = createTestInitiatedWork(dir, ['hook']);
    loadChat();
    const ran: string[] = [];
    mockRuntime.engine.registerResumer('hook', {
      targetKey: () => 'target',
      resume: () =>
        Promise.resolve({
          status: 'resume',
          request: {
            gates: [],
            execute: async (control) => {
              ran.push(control.operationId);
              await launch({
                operationId: control.operationId,
                actionIndex: 0,
              });
              return ranOnce;
            },
          },
        }),
      reconcile: () => Promise.resolve({ status: 'lost' }),
    });
    await mockRuntime.operations.ready();
    await until(
      async () =>
        (await mockRuntime.operations.get(operationId))?.status === 'completed',
      'the accepted run',
    );
    expect(ran).toEqual([operationId]);
    expect(await causeOfWaiting({ operationId, actionIndex: 0 })).toEqual(
      PULL_REQUEST,
    );
  });

  it('is not a person for a hook that a person’s hook led to', async () => {
    const later: string[] = [];
    const first = await fireChat(
      { cause: PERSON, invocation: 'manual' },
      async () => {
        for (const cause of [undefined, PULL_REQUEST])
          later.push(
            await accept(`later-${later.length}`, cause, 'project:other'),
          );
      },
    );
    await restart();
    expect(await causeOf(first.operationId)).toEqual(PERSON);
    expect(await Promise.all(later.map(causeOf))).toEqual([null, PULL_REQUEST]);
  });

  it('is the workflow behind a failed commit, and unknown when a hook started that workflow', async () => {
    const { runDaemonCommitHooks } =
      await import('../pipelines/daemon-pipeline-commit-hooks');
    const fire = jest
      .fn<Promise<void>, [{ cause?: HookRunCause }]>()
      .mockResolvedValue(undefined);
    for (const [id, source] of [
      ['run-1', {}],
      ['run-2', { trigger_source: { kind: 'hook' } }],
    ] as const)
      await Reflect.apply(runDaemonCommitHooks, undefined, [
        {
          state: {
            id,
            jobs: {
              commit: {
                steps: {
                  push: { status: 'failure', outputs: { results_json: '[]' } },
                },
              },
            },
            job_definitions: {
              commit: {
                steps: [{ id: 'push', uses: 'builtin/git-commit-push' }],
              },
            },
            pipeline_snapshot: { jobs: {} },
            ...source,
          },
          executionsDir: join(dir, 'executions'),
          scope: { projectId: 'p', worktreeId: 'w' },
          handled: new Set(),
          ports: { fire, warn: jest.fn() },
        },
      ]);
    expect(fire.mock.calls.map(([args]) => args.cause)).toEqual([
      WORKFLOW,
      undefined,
    ]);
  });

  it('is saved beside the run, so an older version still reads the run', async () => {
    const run = await fireChat({ cause: PERSON });
    for (const operation of [
      await mockRuntime.operations.get(run.operationId),
      await record(run),
    ])
      expect(
        InitiatedWorkHookOriginContextSchema.parse(operation?.origin.context),
      ).not.toHaveProperty('cause');
    const { items } = await mockRuntime.operations.list({
      parentOperationId: run.operationId,
      limit: 10,
    });
    expect(items).toMatchObject([
      { kind: 'core.initiatedWork.hookRunCause', status: 'completed' },
    ]);
    await restart();
    await startsOnce(run);
  });

  it('is unknown when a newer version saved it, and the chat still starts once', async () => {
    const run = await fireChat({}, async (operationId) => {
      const saved = await mockRuntime.operations.get(operationId);
      if (!saved) throw new Error('The run was not saved.');
      await mockRuntime.operations.admitInitiatedRuns({
        runs: [
          {
            request: {
              kind: 'core.initiatedWork.hookRunCause',
              parentOperationId: operationId,
              origin: { ...saved.origin, context: { kind: 'later-kind' } },
              owner: saved.owner,
              scope: saved.scope,
            },
            finishAs: { status: 'completed' },
          },
        ],
      });
    });
    await restart();
    expect(await causeOf(run.operationId)).toBeNull();
    await startsOnce(run);
  });

  it('is unknown when it cannot be saved, and the hook still runs', async () => {
    jest
      .spyOn(mockRuntime.operations, 'admitInitiatedRuns')
      .mockRejectedValueOnce(new Error('The ledger is busy.'));
    const run = await fireChat({ cause: PERSON });
    expect(await causeOf(run.operationId)).toBeNull();
    await startsOnce(run);
  });

  const WINDOW: CanopyCallerDescriptor = {
    ...WINDOW_CALLER,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    grants: [],
  };
  it.each<[string, CanopyCallerDescriptor, HookRunCause | null]>([
    ['is a person when run from a window of the app', WINDOW, PERSON],
    [
      'is unknown when run from a paired device',
      remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 7 }, []),
      null,
    ],
    [
      'is unknown when run by an agent',
      { ...WINDOW, clientInstanceId: 'desktop-main:agent-chat-send' },
      null,
    ],
  ])('%s, and saved before its first action', async (_name, caller, cause) => {
    await ownProject('personal');
    type Handler = (event: unknown, request: unknown) => Promise<unknown>;
    const handlers = new Map<string, Handler>();
    const seen: (HookRunCause | null)[] = [];
    let answer: typeof HooksRouteModule.answerDaemonHookAction | undefined;
    const client = {
      signal: new AbortController().signal,
      manifest: {
        has: (): boolean => true,
        schemaRevisions: new Map([['core.initiatedWork.hookRun.start', 4]]),
      },
      openStream: (): Promise<object> =>
        Promise.resolve({
          onFrame: (listener: (frame: unknown) => void) => {
            setTimeout(() => listener({ kind: 'end' }), 0);
            return (): undefined => undefined;
          },
          close: () => undefined,
        }),
      instruction: async (
        _name: string,
        { runId }: { runId: string },
      ): Promise<object> => {
        const { operationId } = await hookRun();
        if (!answer) throw new Error('The hook route did not load.');
        await Reflect.apply(answer, undefined, [
          {
            step: 'hookAction',
            requestId: 'request',
            generation: 1,
            kind: 'chat',
            runId,
            runOperationId: operationId,
            actionIndex: 0,
            hookKey: HOOK_KEY,
            scope: { workspaceId: 'p', worktreeId: 'w' },
          },
        ]);
        seen.push(await causeOf(operationId));
        return {
          runId,
          result: {
            success: true,
            exitCode: 0,
            output: '',
            timedOut: false,
            durationMs: 1,
          },
        };
      },
    };
    const replaced = {
      '../ipc/register': {
        registerIpcHandler: (channel: string, handler: Handler): void => {
          handlers.set(channel, handler);
        },
      },
      '../canopy-runtime/electron-daemon-access': {
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'local' }),
        getElectronDaemonConnections: (): object => ({
          get: (): Promise<object> => Promise.resolve({ client }),
        }),
      },
      '../canopy-runtime/electron-daemon-health': {
        getElectronDaemonHealth: (): object => ({
          isLatched: (): boolean => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      },
      '../plugins/shareable-plugin-resolution': {
        loadShareablePluginCatalog: jest.fn(),
      },
    };
    try {
      jest.isolateModules(() => {
        for (const [path, replacement] of Object.entries(replaced))
          jest.doMock(path, (): unknown => replacement);
        answer = jest.requireActual<typeof HooksRouteModule>(
          '../canopy-runtime/daemon-hooks-route',
        ).answerDaemonHookAction;
        const { instructions } = jest
          .requireActual<typeof HookRunAdapterModule>(
            '../canopy-runtime/core-initiated-work-hook-run-adapter',
          )
          .createCoreInitiatedWorkHookRunAdapter();
        const { registerHookHandlers } =
          jest.requireActual<typeof HooksIpcModule>('../ipc/hooks');
        Reflect.apply(registerHookHandlers, undefined, [
          (): null => null,
          {
            resolveCaller: (): object => caller,
            dispatcher: {
              query: jest.fn(),
              instruction: (
                _name: string,
                params: unknown,
                options: { caller: CanopyCallerDescriptor },
              ): Promise<unknown> => {
                const started: unknown = Reflect.apply(
                  instructions['core.initiatedWork.hookRun.start'],
                  undefined,
                  [params, { caller: options.caller }],
                );
                return Promise.resolve(started);
              },
            },
          },
        ]);
      });
      await handlers.get(models.IPC_CHANNELS.hookRun)?.(
        { sender: { id: 1 } },
        {
          target: 'project',
          projectId: 'p',
          worktreeId: 'w',
          triggerName: 'pr:create',
          cause: PERSON,
        },
      );
    } finally {
      for (const path of Object.keys(replaced)) jest.dontMock(path);
    }
    expect(seen).toEqual([cause]);
  });
});
