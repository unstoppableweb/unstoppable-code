/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { access, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type {
  HookChatTabStartedEvent,
  FileReference,
  HookCompleteEvent,
  PersistedChatTab,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import type * as SharedTypes from '@canopy/desktop-shared/types';
import type * as ApprovalRoute from '../canopy-runtime/daemon-approvals-route';
import type * as LiveApprovalModes from '../approvals/live-approval-modes';
import type * as ApprovalsIpc from '../ipc/approvals';
import type * as ChatIpc from '../ipc/chat';
import type * as SendLaunchModule from '../canopy-runtime/daemon-chat-send-launch';
import type * as CommandAdapterModule from '../canopy-runtime/core-chat-command-adapter';
import type * as HookChatModule from '../lib/hook-chat';
import type * as HookChatWaitingModule from '../lib/hook-chat-waiting';
import type * as ChatSessionsRouteModule from '../canopy-runtime/daemon-chat-sessions-route';
import type * as SplitLockServiceModule from '../services/split-lock-service';
import type * as DaemonChatCommitsModule from '../canopy-runtime/daemon-chat-commits';
import type * as DaemonChatWorkModule from '../canopy-runtime/daemon-chat-work';
import type * as HookRunAdapterModule from '../canopy-runtime/core-initiated-work-hook-run-adapter';
import type * as HooksRouteModule from '../canopy-runtime/daemon-hooks-route';
import type * as HooksIpcModule from '../ipc/hooks';
import {
  InitiatedWorkHookOriginContextSchema,
  type HookRunCause,
} from '@canopy/protocol/canopy-core';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type * as HookQueueRouteModule from '../canopy-runtime/daemon-hook-queue-route';
import type * as ChatControlsRouteModule from '../canopy-runtime/daemon-hook-queue-chat-controls-route';
import type * as RetryModule from '../lib/hook-queue-retry';
import type * as RecoveryModule from '../lib/hook-recovery';
import type * as WindowSend from '../lib/window-send';
import type * as TargetExclusionModule from '../lib/workspace-target-exclusion';
import type * as PlaceholderModule from '../lib/hook-chat-placeholders';
import type * as PathsModule from '../lib/paths';
import type * as LayerModule from '../lib/source-layer-resolution';
import type * as OwnerModule from '../lib/project-owner';
import {
  CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import {
  createCanopyClient,
  type CanopyJsonRpcMessage,
} from '@canopy/core-client';
import { createDaemonHookQueueRoute } from '../canopy-runtime/daemon-hook-queue-route';
import type * as HooksServiceModule from '../services/hooks-service';
import type * as PrHookStateModule from '../lib/github-pr-hook-state';
import type * as WorkspacePersistenceModule from '../lib/workspace-persistence';
import type * as W5FileStoreModule from '../lib/w5-file-store';
import type * as W5CommitLogStoreModule from '../lib/w5-commit-log-file-store';
import {
  HookFiring,
  HookQueueChatControls,
  HookQueuePayloadStore,
  pullRequestHookCause,
  readHookRunCause,
  type HookFireRequest,
  type HookQueueHost,
  type HookQueueSavedEntry,
} from '@canopy/core-runtime/node/initiated-work';
import {
  buildUserMessage as mockBuildUserMessage,
  shouldCancelSplitRefusedPrompt as mockShouldCancelSplitRefusedPrompt,
} from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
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
jest.mock('@canopy/ui-shared/components', () => ({}));
jest.mock('../../renderer/src/stores/chat/defaults', () => ({}));
jest.mock('../../renderer/src/stores/chat/notifications', () => ({
  getChatToastAttribution: (): unknown => ({ meta: {}, onClick: jest.fn() }),
}));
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
jest.mock('../../renderer/src/stores/toastStore', () => ({
  addToast: (...args: unknown[]): unknown => mockAddToast(...args),
}));
jest.mock('../../renderer/src/stores/chat/surface', () => ({}));
jest.mock('../../renderer/src/stores/chat/tab-utils', () => ({}));
jest.mock('../../renderer/src/stores/chat/persisted-tabs', () => ({
  fromPersistedTab: (tab: PersistedChatTab): PersistedChatTab => tab,
  relabelFileTabs: (tabs: unknown[]): unknown[] => tabs,
}));
jest.mock('../../renderer/src/stores/chat/hydration', () => ({
  pendingEagerChatCreation: (): undefined => undefined,
}));
jest.mock('../../renderer/src/stores/chat/event-transforms', () => ({}));
jest.mock('../../renderer/src/stores/chat/paired-computer', () => ({
  onPairedOneWindowOff: jest.fn(),
}));
const mockRemovedEvents: unknown[] = [];
const mockRemovalStatuses: Promise<OperationRecord['status']>[] = [];
const mockStartedEvents: HookChatTabStartedEvent[] = [];
const mockChatEvents: unknown[] = [];
const mockTerminalRequests: Array<{ chatId: string }> = [];
const mockActivityListeners = new Set<() => void>();
const mockMemoryListeners = new Set<() => void>();
const mockSessionHostDetachers = new Set<() => void>();
let mockMemoryHeld = false;
let mockMemoryEngaged = false;
const holdMemory = (): void => {
  mockMemoryHeld = true;
  mockMemoryEngaged = true;
};
let mockActiveTargets = new Set<string>();
const mockDaemonTurns = new Map<string, string[]>();
let mockRendererAvailable = true;
type Delivery = WindowSend.WindowSendResult;
let mockStatusDelivery:
  | ((
      window: Electron.BrowserWindow | null,
      event: HookChatTabStartedEvent,
    ) => Delivery)
  | undefined;
let mockDeliveryResult: Delivery | undefined;
let mockPreferences: PreferencesData;
let mockFileReferences: FileReference[] | undefined;
let mockReferencedPluginSelections: unknown;
const mockPromptWorktreeIds: string[] = [];
const mockDeliveredWindows: unknown[] = [];
let mockBeforePrepare: (() => Promise<void>) | undefined;
let mockRuntime: TestInitiatedWork;
let mockOwnKey = false;
let mockAppToken = false;
let mockMissesVariables = false;
let mockWorkspaceDefaultMode: string | undefined;
let mockApprovalsUnreadable = false;
let mockWorkerRoot: { id: string } | null = { id: 'root-w' };
let mockCreateOutcome = 'applied';
let mockCreateReason: string | undefined;
let mockSendError: Error | undefined;
const mockServiceRevisions = new Map<string, number>();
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
  try {
    return mockOwnerOf(context, mockOwnerAtTurn);
  } catch {
    return undefined;
  }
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
            const created = params.action as {
              tabId: string;
              planMode?: boolean;
            };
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
let mockHookBotPolicy:
  | 'person'
  | 'authorized'
  | 'denied'
  | 'unavailable'
  | 'unknown'
  | undefined;
const HOOK_BOT: BotId = `bot_${'0'.repeat(26)}`;
const mockHookBotReads: string[] = [];
jest.mock('../bots/bot-modes-rollout', () => ({
  ...jest.requireActual<typeof BotModesRolloutModule>(
    '../bots/bot-modes-rollout',
  ),
  isBotModesEnabled: (): boolean => mockHookBotPolicy !== undefined,
  isBotModesShellEnabled: (): boolean => mockHookBotPolicy !== undefined,
}));
jest.mock('../bots/bot-services-runtime', () => {
  const actual = jest.requireActual<typeof BotServicesRuntimeModule>(
    '../bots/bot-services-runtime',
  );
  return {
    ...actual,
    assertBotTurnHomeAvailable: (projectId: string): Promise<BotId> =>
      mockHookBotPolicy === undefined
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
      mockHookBotPolicy === undefined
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
      if (mockHookBotPolicy === undefined)
        return actual.getBotSettingsInDaemon(params);
      mockHookBotReads.push(params.botId);
      if (mockHookBotPolicy === 'unavailable') throw mockUnavailable();
      return {
        botMode: mockHookBotPolicy === 'authorized' ? 'autopilot' : 'read-only',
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
jest.mock('../agents/ai-credits-routing', () => ({
  __esModule: true,
  ...jest.requireActual<object>('../agents/ai-credits-routing'),
  resolveAiCreditsRoutingOverride: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../agents/user-supplied-credential', () => ({
  hasUserSuppliedProviderCredential: (): boolean => mockOwnKey,
  holdsClaudeSignInToken: (): boolean => mockAppToken,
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
    _window: Electron.BrowserWindow | null,
    channel: string,
    payload: unknown,
  ): boolean => {
    if (!mockRendererAvailable) return false;
    if (channel === 'chat:event') {
      mockChatEvents.push(payload);
      return true;
    }
    if (channel === 'hook:complete') {
      mockNotices.push(payload as HookCompleteEvent);
      return true;
    }
    if (channel === 'chat:hook-queue-removed') {
      mockRemovedEvents.push(payload);
      const removed = z.object({ queueId: z.string() }).parse(payload);
      const status = queueOperation(removed.queueId).then(
        (operation) => operation.status,
      );
      status.catch(() => undefined);
      mockRemovalStatuses.push(status);
      return true;
    }
    const event = payload as HookChatTabStartedEvent;
    if (event.queuedHookStatusOnly && mockStatusDelivery) {
      mockDeliveryResult = mockStatusDelivery(_window, event);
      return mockDeliveryResult.delivered;
    }
    mockStartedEvents.push(event);
    mockDeliveredWindows.push(_window);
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
  readPreferencesFileDetailed: async (): Promise<{
    preferences: PreferencesData;
    authority: 'ok';
  }> => {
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
  ...(mockWorkspaceDefaultMode
    ? { defaultMode: mockWorkspaceDefaultMode }
    : {}),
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
  return base as unknown as PreferencesData;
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
let hasWaitingHookChat: typeof HookChatWaitingModule.hasWaitingHookChat;
let stopFromComposer: typeof SendLaunchModule.stopDaemonLaunchedTurn;
let daemonCommits: typeof DaemonChatCommitsModule;
let chatControlsRoute: typeof ChatControlsRouteModule;
let registeredChatHost: HookQueueHost | undefined;
let chatControls: HookQueueChatControls;

function registerApprovalSetter(): {
  apply: ApprovalRoute.ApprovalModeApplier;
  route: typeof ApprovalRoute.setApprovalModeInDaemon;
  live: typeof LiveApprovalModes;
} {
  const approvals = jest.requireActual<typeof ApprovalsIpc>('../ipc/approvals');
  const { registerChatHandlers } =
    jest.requireActual<typeof ChatIpc>('../ipc/chat');
  const setter = jest.spyOn(approvals, 'setApprovalModeSetter');
  const accessors: Parameters<typeof registerChatHandlers>[0] = {
    getMainWindow: () => null,
    getAppAdvisorWindow: () => null,
    openAppAdvisorWorkflowDraft: jest.fn(),
    openNewBotSetup: jest.fn(),
    openAppAdvisorWindow: jest.fn(),
    ensureAppAdvisorWindow: jest.fn(),
    closeAppAdvisorWindow: jest.fn(),
    toggleAppAdvisorWindow: jest.fn(),
    getAppAdvisorWindowState: jest.fn(),
    markAppAdvisorWindowRendererReady: jest.fn(),
    setAppAdvisorFloatingSize: jest.fn(),
    setAppAdvisorDock: jest.fn(),
    sendAppAdvisorWindowCommand: jest.fn(),
    sendChatWindowCommand: jest.fn(),
    notifyStartupUnlocked: jest.fn(),
  };
  const runtime = {
    dispatcher: {
      daemonChatStatePort: {
        getState: (): Promise<unknown> =>
          Promise.resolve({ tabsFile: { tabs: [] } }),
      },
    },
  };
  registerChatHandlers(
    accessors,
    runtime as unknown as Parameters<typeof registerChatHandlers>[1],
  );
  const apply = setter.mock.calls.at(-1)?.[0];
  if (!apply) throw new Error('Missing approval mode setter');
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

function loadChat(
  loadRoute = false,
  withApproval = false,
): ReturnType<typeof registerApprovalSetter> | undefined {
  let setter: ReturnType<typeof registerApprovalSetter> | undefined;
  mockAnswersTabCommands = withApproval;
  mockActivityListeners.clear();
  mockMemoryListeners.clear();
  for (const detach of mockSessionHostDetachers) detach();
  mockSessionHostDetachers.clear();
  registeredChatHost = undefined;
  const registerHost = mockRuntime.hookQueue.registerHost.bind(
    mockRuntime.hookQueue,
  );
  const registerSpy = jest
    .spyOn(mockRuntime.hookQueue, 'registerHost')
    .mockImplementation((kind, host) => {
      if (kind === 'chat') registeredChatHost = host;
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
      if (withApproval) setter = registerApprovalSetter();
      ({ hasWaitingHookChat } = jest.requireActual<
        typeof HookChatWaitingModule
      >('../lib/hook-chat-waiting'));
      if (loadRoute) {
        chatControlsRoute = jest.requireActual<typeof ChatControlsRouteModule>(
          '../canopy-runtime/daemon-hook-queue-chat-controls-route',
        );
      }
      const placeholders = jest.requireActual<typeof PlaceholderModule>(
        '../lib/hook-chat-placeholders',
      );
      replayPlaceholders = placeholders.replayHookChatPlaceholders;
    });
    hookChat.registerHookChatQueueHost(() => null);
  } finally {
    registerSpy.mockRestore();
  }
  chatControls = new HookQueueChatControls({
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
        registeredChatHost?.forceStart
          ? registeredChatHost.forceStart(ref)
          : Promise.resolve({ forced: false }),
      syncChatEdit: (ref, update): Promise<{ applied: boolean }> =>
        Promise.resolve({
          applied: registeredChatHost?.syncChatEdit?.(ref, update) ?? false,
        }),
    },
  });
  return setter;
}
async function runIdentity(
  pullRequest?: {
    repository: string;
    number: number;
  },
  status: 'queued' | 'running' = 'running',
): Promise<HookChatModule.HookChatLaunchIdentity> {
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
function launch(
  identity: HookChatModule.HookChatLaunchIdentity,
  allowChatConcurrency?: boolean,
): Promise<HookChatModule.HookChatLaunchResult> {
  return hookChat.launchHookChat({
    definitionSource: 'repo-canopy',
    identity,
    projectId: 'p',
    worktreeId: 'w',
    actions: [{ type: 'chat', prompt: 'Review' }],
    action: {
      type: 'chat',
      prompt: 'Review',
      model: 'gpt-5.5',
      ...(allowChatConcurrency === undefined ? {} : { allowChatConcurrency }),
    },
    prompt: 'Review',
    triggerName: 'pr:create',
    getWindow: () => null,
  });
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
async function saved(
  queueId: string,
): Promise<Pick<HookQueueSavedEntry, 'revision' | 'payload'>> {
  const value: unknown = JSON.parse(
    await readFile(join(dir, 'hook-queue', `${queueId}.json`), 'utf8'),
  );
  return z.object({ revision: z.number(), payload: z.json() }).parse(value);
}
const RESTART_CASE_TIMEOUT_MS = 60_000;
jest.setTimeout(RESTART_CASE_TIMEOUT_MS);
async function restart(
  which: 'main' | 'both' = 'main',
  withApproval = false,
): Promise<ReturnType<typeof registerApprovalSetter> | undefined> {
  if (which === 'both')
    for (const [id, state] of mockHostedPrompts)
      if (state === 'stored') mockHostedPrompts.set(id, 'settled');
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  mockUnsentPrompts.clear();
  mockUnconfirmedPrompts.clear();
  mockPressedStops.clear();
  mockWorkOwners.clear();
  const setter = loadChat(false, withApproval);
  await mockRuntime.operations.whenReconciled();
  await mockRuntime.hookQueue.sweep();
  return setter;
}
function clearActivity(): void {
  mockActiveTargets.clear();
  for (const listener of mockActivityListeners) listener();
}
function startedChats(): unknown[] {
  return mockDaemonCalls
    .filter(({ operation }) => operation === 'core.chat.message.send')
    .map(({ params }) => params.chatId);
}
async function finished(
  queueId: string,
  folder = join(dir, 'hook-queue'),
): Promise<void> {
  await until(
    async () => (await queueOperation(queueId)).status === 'completed',
    `${queueId} to complete`,
  );
  await until(async () => {
    try {
      await access(join(folder, `${queueId}.json`));
      return false;
    } catch {
      return true;
    }
  }, `${queueId} to leave the queue folder`);
}
function queueId(identity: HookChatModule.HookChatLaunchIdentity): string {
  return `queued-hook-${identity.operationId}-${identity.actionIndex}`;
}
function chatId(identity: HookChatModule.HookChatLaunchIdentity): string {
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
function writeLegacyWorktreeRow(): string {
  const dataRoot = process.env.CANOPY_DATA_DIR;
  if (!dataRoot) throw new Error('Jest sets a private data root.');
  const listPath = join(dataRoot, 'workspaces', 'p', 'worktrees.json');
  mkdirSync(dirname(listPath), { recursive: true });
  writeFileSync(
    listPath,
    JSON.stringify({ version: 2, worktrees: [legacyRow] }),
  );
  jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
    authority: 'ok',
    worktrees: [legacyRow],
  });
  return listPath;
}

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
  action: SharedTypes.ChatHookAction,
  ...before: SharedTypes.ChatHookAction[]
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
async function ownProject(account: string): Promise<void> {
  jest
    .spyOn(await import('../lib/project-owner'), 'resolveProjectSavedOwner')
    .mockResolvedValue(
      account.startsWith('org:')
        ? { kind: 'organization', organizationId: account.slice('org:'.length) }
        : { kind: 'personal' },
    );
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
  mockRemovedEvents.length = 0;
  mockRemovalStatuses.length = 0;
  mockTerminalRequests.length = 0;
  mockDeliveredWindows.length = 0;
  mockActiveTargets = new Set(['p/w']);
  mockDaemonTurns.clear();
  mockMemoryHeld = false;
  mockMemoryEngaged = false;
  mockRendererAvailable = true;
  mockStatusDelivery = undefined;
  mockDeliveryResult = undefined;
  mockPreferences = preferences();
  mockFileReferences = undefined;
  mockReferencedPluginSelections = undefined;
  mockPromptWorktreeIds.length = 0;
  mockBeforePrepare = undefined;
  mockOwnKey = false;
  mockAppToken = false;
  mockMissesVariables = false;
  mockWorkspaceDefaultMode = undefined;
  mockApprovalsUnreadable = false;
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

it('never replays a placeholder for an admission that has not committed', async () => {
  const identity = await runIdentity();
  let rejectAdmission: (error: Error) => void = () => {
    throw new Error('Admission has not started');
  };
  const enqueue = jest
    .spyOn(mockRuntime.hookQueue, 'enqueue')
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectAdmission = reject;
        }),
    );
  const launching = launch(identity);
  try {
    await until(() => enqueue.mock.calls.length === 1);
    replayPlaceholders(null);
    expect(mockStartedEvents).toHaveLength(0);
  } finally {
    rejectAdmission(new Error('Ledger unavailable'));
    await expect(launching).rejects.toThrow('Ledger unavailable');
  }
  replayPlaceholders(null);
  expect(mockStartedEvents).toHaveLength(0);
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(false);
});

it('holds a hook chat while memory is high and starts it once memory frees up (CAN-11017)', async () => {
  const identity = await runIdentity();
  holdMemory();
  await launch(identity);
  clearActivity();
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  expect(mockDaemonCalls).toEqual([]);
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(true);
  mockMemoryHeld = false;
  for (const listener of mockMemoryListeners) listener();
  await finished(queueId(identity));
  expect(startedChats()).toEqual([chatId(identity)]);
});

it('starts held hook chats two seconds apart once memory frees up (CAN-11017)', async () => {
  const first = await runIdentity();
  const second = await runIdentity();
  clearActivity();
  holdMemory();
  await launch(first);
  await launch(second);
  mockMemoryHeld = false;
  const releasedAt = Date.now();
  for (const listener of mockMemoryListeners) listener();
  await finished(queueId(first));
  await new Promise<void>((resolve) => setTimeout(resolve, 500));
  expect(startedChats()).toEqual([chatId(first)]);
  await finished(queueId(second));
  expect(Date.now() - releasedAt).toBeGreaterThanOrEqual(1_900);
  expect(startedChats()).toEqual([chatId(first), chatId(second)]);
});

it.each([false, true])(
  'holds a hook chat that fires into an idle worktree while memory is high (concurrent: %s) (CAN-11017)',
  async (allowChatConcurrency) => {
    const identity = await runIdentity();
    clearActivity();
    holdMemory();
    const result = await launch(identity, allowChatConcurrency);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    expect(result.status).toBe('queued');
    expect(mockDaemonCalls).toEqual([]);
    mockMemoryHeld = false;
    for (const listener of mockMemoryListeners) listener();
    await finished(queueId(identity));
    expect(startedChats()).toEqual([chatId(identity)]);
  },
);

it.each([false, true])(
  'coalesces concurrent launches after the final durable queue lookup (delayed: %s)',
  async (delayed) => {
    const identity = await runIdentity();
    clearActivity();
    const enqueue = jest.spyOn(mockRuntime.hookQueue, 'enqueue');
    let results: HookChatModule.HookChatLaunchResult[];
    if (delayed) {
      const lookup = mockRuntime.hookQueue.lookup.bind(mockRuntime.hookQueue);
      let callCount = 0;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      jest
        .spyOn(mockRuntime.hookQueue, 'lookup')
        .mockImplementation(async (...args) => {
          const call = ++callCount;
          const result = await lookup(...args);
          if (call === 2) await gate;
          return result;
        });
      const pending = launch(identity);
      await until(() => callCount === 2);
      const concurrent = launch(identity);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(callCount).toBe(2);
      release();
      results = await Promise.all([pending, concurrent]);
    } else results = await Promise.all([launch(identity), launch(identity)]);
    expect(results.map((result) => result.status).sort()).toEqual([
      'already_started',
      'started',
    ]);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(mockStoredCreates.size).toBe(1);
    expect(
      mockStartedEvents.filter((event) => event.queuedMessage),
    ).toHaveLength(0);
    expect(startedChats()).toEqual([chatId(identity)]);
  },
);

it('shares a failed admission and lets the identity retry after settlement', async () => {
  const identity = await runIdentity();
  const enqueue = jest
    .spyOn(mockRuntime.hookQueue, 'enqueue')
    .mockRejectedValueOnce(new Error('Admission unavailable'));
  const outcomes = await Promise.allSettled([
    launch(identity),
    launch(identity),
  ]);
  expect(outcomes.map((outcome) => outcome.status)).toEqual([
    'rejected',
    'rejected',
  ]);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(mockStartedEvents).toHaveLength(0);
  expect(await launch(identity)).toMatchObject({ status: 'queued' });
  expect(enqueue).toHaveBeenCalledTimes(2);
  expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
    cancelled: true,
  });
});

it(
  'starts a queued hook chat after a restart',
  async () => {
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
    const identity = await runIdentity();
    expect(await launch(identity)).toMatchObject({
      status: 'queued',
      queueId: queueId(identity),
    });
    expect((await saved(queueId(identity))).payload).toMatchObject({
      fileReferences: mockFileReferences,
    });
    expect(
      JSON.stringify(await queueOperation(queueId(identity))),
    ).not.toContain('/project/review.txt');
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(mockStoredCreates.size).toBe(1);
    expect(mockMainRuns).toHaveLength(1);
    expect(mockMainRuns[0]).toMatchObject({
      chatId: chatId(identity),
      fileReferences: mockFileReferences,
    });
    expect(await queueOperation(queueId(identity))).toMatchObject({
      status: 'completed',
      outcome: { kind: 'chat', result: 'started' },
    });
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'keeps all seven queued edits across a restart',
  async () => {
    mainPromptHarness.useMainRoute();
    const identity = await runIdentity();
    await launch(identity);
    const target = {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    };
    await hookChat.updateQueuedHookChatModel({
      ...target,
      model: 'claude-sonnet-4-6',
    });
    await hookChat.flushPendingQueuedHookChatWrites(target);
    expect(
      await chatControls.setInterfaceMode({
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        interfaceMode: 'claude-code',
      }),
    ).toEqual({ updated: true });
    hookChat.updateQueuedHookChatCodexFastMode({ ...target, enabled: true });
    await hookChat.updateQueuedHookChatModel({ ...target, model: 'gpt-5.4' });
    hookChat.updateQueuedHookChatThinkingLevel({ ...target, level: 'low' });
    hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
    const approvalChange = hookChat.updateQueuedHookChatApprovalMode({
      ...target,
      mode: 'auto',
    });
    const plugins = {
      collectionIds: ['collection'],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
    };
    hookChat.updateQueuedHookChatPluginSelections({
      ...target,
      pluginSelections: plugins,
      deferredToolsAllowed: true,
    });
    await approvalChange;
    await until(() =>
      saved(queueId(identity)).then(
        (entry) => entry.revision >= 9,
        () => false,
      ),
    );
    expect((await saved(queueId(identity))).payload).toMatchObject({
      model: 'gpt-5.4',
      interfaceMode: 'claude-code',
      retainedCodexSpeed: 'fast',
      planMode: true,
      approvalMode: 'auto',
      thinkingLevel: 'low',
      pluginSelections: plugins,
      deferredToolsAllowed: true,
    });
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(mockMainRuns).toHaveLength(1);
    expect(mockMainRuns[0]).toMatchObject({
      model: 'gpt-5.4',
      planMode: true,
      approvalMode: 'ask',
      thinkingLevel: 'low',
      modelConfig: { speed: 'fast', fastMode: true, thinkingLevel: 'low' },
    });
    expect(mockMainRuns[0]).not.toHaveProperty('pluginSelections');
    expect(mockMainRuns[0]).not.toHaveProperty('deferredToolsAllowed');
    expect(
      mockStartedEvents.find((event) => !event.queuedMessage)?.tab,
    ).toMatchObject({ interfaceMode: 'claude-code' });
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'CAN-7153 starts a hook chat queued under the old name of a worktree by its UUID after a restart',
  async () => {
    const identity = await runIdentity();
    expect(await launch(identity)).toMatchObject({ status: 'queued' });
    const listPath = writeLegacyWorktreeRow();
    try {
      await restart();
      clearActivity();
      await finished(queueId(identity));
      expect(startedChats()).toEqual([chatId(identity)]);
      expect(
        mockDaemonCalls.find(
          ({ operation }) => operation === 'core.chat.create',
        )?.params,
      ).toMatchObject({ worktreeId: LEGACY_UUID });
      expect(mockStartedEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ worktreeId: LEGACY_UUID }),
        ]),
      );
    } finally {
      rmSync(listPath, { force: true });
    }
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'keeps recovered hook chats ahead of new ones on their worktree',
  async () => {
    const first = await runIdentity();
    const second = await runIdentity();
    await launch(first);
    await launch(second);
    const release = Promise.withResolvers<void>();
    mockRevalidate.mockImplementation(async () => {
      await release.promise;
      return {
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
      };
    });
    mockRuntime.operations.close();
    mockRuntime = createTestInitiatedWork(dir);
    loadChat();
    await mockRuntime.operations.ready();
    clearActivity();
    await expect(
      hasWaitingHookChat({ projectId: 'p', worktreeId: 'w' }),
    ).resolves.toBe(true);
    const third = await runIdentity();
    expect(await launch(third)).toMatchObject({ status: 'queued' });
    release.resolve();
    await mockRuntime.operations.whenReconciled();
    await finished(queueId(third));
    expect(startedChats()).toEqual([
      chatId(first),
      chatId(second),
      chatId(third),
    ]);
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'returns removed for a cancelled identity after a restart',
  async () => {
    const identity = await runIdentity();
    await launch(identity);
    expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
      cancelled: true,
    });
    await restart();
    clearActivity();
    expect(await launch(identity)).toEqual({
      status: 'removed',
      chatId: chatId(identity),
    });
    expect(mockDaemonCalls).toEqual([]);
  },
  RESTART_CASE_TIMEOUT_MS,
);
it('keeps the entry queued when its cancel cannot be recorded', async () => {
  const identity = await runIdentity();
  await launch(identity);
  jest
    .spyOn(mockRuntime.operations, 'cancel')
    .mockRejectedValueOnce(new Error('Ledger unavailable'));
  await expect(chatControls.cancel(queueId(identity), 'local')).rejects.toThrow(
    'Ledger unavailable',
  );
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(true);
  expect((await queueOperation(queueId(identity))).status).toBe('queued');
  clearActivity();
  await finished(queueId(identity));
  expect(startedChats()).toEqual([chatId(identity)]);
});
it.each([
  ['worktree is gone', 'This worktree no longer exists.'],
  [
    'hook action changed',
    "This hook's action changed, so the queued work was not run.",
  ],
  ['hook is now paused', 'This hook is paused.'],
])(
  'ends a recovered hook chat invalidated when its %s',
  async (_case, message) => {
    const identity = await runIdentity();
    await launch(identity);
    mockRevalidate.mockResolvedValue({ status: 'invalidated', message });
    await restart();
    clearActivity();
    expect(await queueOperation(queueId(identity))).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.invalidated', message },
    });
    expect(mockDaemonCalls).toEqual([]);
  },
  RESTART_CASE_TIMEOUT_MS,
);
const MODEL_WAIT =
  "This prompt's model isn't available now. Trying again. You can cancel it.";
it.each([true, false])(
  'distinguishes an unavailable model from damaged saved data (model unavailable: %s)',
  async (unavailable) => {
    const identity = await runIdentity();
    await launch(identity);
    const savedEntry = await saved(queueId(identity));
    const payload = z.record(z.string(), z.json()).parse(savedEntry.payload);
    await mockRuntime.hookQueue.saveEdit({
      version: 1,
      kind: 'chat',
      queueId: queueId(identity),
      runOperationId: identity.operationId,
      actionIndex: identity.actionIndex,
      revision: 2,
      savedAt: new Date().toISOString(),
      payload: unavailable
        ? { ...payload, model: 'removed-model' }
        : { ...payload, prompt: 17 },
    });
    await restart();
    if (unavailable) {
      expect(mockRevalidate).toHaveBeenCalled();
      expect(await queueOperation(queueId(identity))).toMatchObject({
        status: 'paused',
        error: null,
      });
      expect(await saved(queueId(identity))).toMatchObject({
        payload: { prompt: 'Review' },
      });
      expect(mockStartedEvents.at(-1)?.queuedMessage).toMatchObject({
        queueId: queueId(identity),
        reason: MODEL_WAIT,
        forceLocked: true,
      });
    } else {
      expect(mockRevalidate).not.toHaveBeenCalled();
      expect(await queueOperation(queueId(identity))).toMatchObject({
        status: 'failed',
        error: {
          code: 'core.initiatedWork.hookQueue.invalidated',
          message:
            "This queued hook work's saved details could not be read, so it was not run.",
        },
      });
    }
    clearActivity();
    expect(mockDaemonCalls).toEqual([]);
  },
  RESTART_CASE_TIMEOUT_MS,
);

it.each([true, false])(
  'reconciles a hook chat that may have started with its start claim (claim: %s)',
  async (withClaim) => {
    const identity = await runIdentity();
    await launch(identity);
    if (withClaim)
      mockFault = {
        operation: 'core.chat.create',
        kind: 'dies_before',
        times: 1,
      };
    else
      jest
        .spyOn(mockRuntime.hookChatClaims, 'claim')
        .mockImplementationOnce(() => new Promise(() => undefined));
    clearActivity();
    await until(async () => {
      if ((await queueOperation(queueId(identity))).status !== 'running')
        return false;
      return (
        !withClaim ||
        (await mockRuntime.hookChatClaims.lookup({
          runOperationId: identity.operationId,
          chatId: chatId(identity),
          userMessageId: `msg-hook-${identity.operationId}-0`,
          scope: { workspaceId: 'p', worktreeId: 'w' },
        })) !== null
      );
    }, 'the start to run and record its claim');
    mockActiveTargets.add('p/w');
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(startedChats()).toEqual([chatId(identity)]);
    expect(mockStoredCreates.size).toBe(1);
    expect(mockTurnsRun).toHaveLength(1);
    expect(
      (
        await mockRuntime.operations.list({
          kinds: ['core.initiatedWork.hookChat'],
          limit: 50,
        })
      ).items,
    ).toHaveLength(1);
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'does not confirm a starting cancellation until its ledger write succeeds',
  async () => {
    const identity = await runIdentity();
    await launch(identity);
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const markStarting = mockRuntime.hookQueue.markStarting.bind(
      mockRuntime.hookQueue,
    );
    const mark = jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockImplementationOnce(async (id) => {
        const result = await markStarting(id);
        await blocked;
        return result;
      });
    const finishCancelled = jest.spyOn(
      mockRuntime.hookQueue,
      'finishCancelled',
    );
    clearActivity();
    await until(() => mark.mock.calls.length === 1);
    const runningOp = await queueOperation(queueId(identity));
    await until(
      async () =>
        (await queueOperation(queueId(identity))).status === 'running',
    );
    const ledger = await mockRuntime.operations.ready();
    const realFinish = ledger.finish.bind(ledger);
    const finish = jest
      .spyOn(ledger, 'finish')
      .mockImplementation((operationId, ...rest) => {
        if (operationId === runningOp.operationId) {
          throw new Error('Cancel write failed');
        }
        return realFinish(operationId, ...rest);
      });
    const cancelling = mockRuntime.operations.cancel(runningOp.operationId, {
      requestedBy: 'local',
      reason: 'Queued hook chat cancelled by user.',
    });
    release();
    await expect(cancelling).rejects.toThrow('Cancel write failed');
    expect(finishCancelled).not.toHaveBeenCalled();
    expect((await queueOperation(queueId(identity))).status).toBe('running');
    expect(mockDaemonCalls).toEqual([]);
    finish.mockRestore();
    expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
      cancelled: true,
    });
    await restart();
    clearActivity();
    expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
    expect(mockDaemonCalls).toEqual([]);
  },
  RESTART_CASE_TIMEOUT_MS,
);

it.each([true, false])(
  'keeps an entry cancellable when marking it running fails (force: %s)',
  async (force) => {
    const identity = await runIdentity();
    await launch(identity);
    const mark = jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockRejectedValueOnce(new Error('Writer unavailable'));
    if (force)
      await expect(chatControls.force(queueId(identity))).rejects.toThrow(
        "Couldn't start this chat now. It's still waiting",
      );
    else {
      clearActivity();
      await until(
        () => mark.mock.calls.length > 0,
        'the start to be marked running',
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect((await queueOperation(queueId(identity))).status).toBe('queued');
    expect(
      hookChat.hasQueuedHookChat({
        projectId: 'p',
        worktreeId: 'w',
        chatId: chatId(identity),
      }),
    ).toBe(true);
    expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
      cancelled: true,
    });
    await restart();
    clearActivity();
    expect(mockDaemonCalls).toEqual([]);
  },
  RESTART_CASE_TIMEOUT_MS,
);

it('round 8 cancels a waiting chat whose saved file cannot be read, and never starts it after a repair', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const file = join(dir, 'hook-queue', `${id}.json`);
  await rename(file, `${file}.backup`);
  mkdirSync(file);
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  loadChat();
  await mockRuntime.operations.whenReconciled();
  expect((await queueOperation(id)).status).toBe('paused');
  replayPlaceholders(null);
  expect(
    mockNotices.map((event) => buildHookCompletionToast(event)?.message),
  ).toEqual([expect.stringContaining('it may still run')]);
  await expect(chatControls.force(id)).rejects.toMatchObject({
    code: 'EISDIR',
  });
  await expect(chatControls.cancel(id, 'local')).resolves.toEqual({
    cancelled: true,
  });
  expect((await queueOperation(id)).status).toBe('cancelled');
  rmSync(file, { recursive: true });
  await rename(`${file}.backup`, file);
  await restart();
  clearActivity();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect((await queueOperation(id)).status).toBe('cancelled');
  expect(startedChats()).toEqual([]);
});

it('retries a failed running transition on later activity ahead of newer work', async () => {
  const first = await runIdentity();
  await launch(first);
  const mark = jest
    .spyOn(mockRuntime.hookQueue, 'markStarting')
    .mockRejectedValueOnce(new Error('Writer unavailable'));
  clearActivity();
  await until(() => mark.mock.calls.length === 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const second = await runIdentity();
  await launch(second);
  expect(mark).toHaveBeenCalledTimes(1);
  clearActivity();
  await finished(queueId(first));
  await finished(queueId(second));
  expect(startedChats()).toEqual([chatId(first), chatId(second)]);
});

it('retains a core-cancelled placeholder until the terminal ledger write succeeds', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const operation = await queueOperation(queueId(identity));
  const ledger = await mockRuntime.operations.ready();
  jest.spyOn(ledger, 'finish').mockImplementationOnce(() => {
    throw new Error('Terminal ledger write failed');
  });
  await expect(
    mockRuntime.operations.cancel(operation.operationId, {
      requestedBy: 'portal-client',
      reason: 'stop',
    }),
  ).rejects.toThrow('Terminal ledger write failed');
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(true);
  expect(mockRemovedEvents).toHaveLength(0);
  clearActivity();
  expect(await chatControls.force(queueId(identity))).toEqual({
    forced: false,
  });
  expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
    cancelled: true,
  });
  expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
  expect(mockRemovedEvents).toHaveLength(1);
  clearActivity();
  expect(mockDaemonCalls).toEqual([]);
});

it('cancels a waiting hook chat through core.operation.cancel', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const operation = await queueOperation(queueId(identity));
  await mockRuntime.operations.cancel(operation.operationId, {
    requestedBy: 'portal-client',
    reason: 'stop',
  });
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(false);
  expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
  expect(mockRemovedEvents).toEqual([
    {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
      queueId: queueId(identity),
    },
  ]);
  expect(await Promise.all(mockRemovalStatuses)).toEqual(['cancelled']);
  clearActivity();
  expect(mockDaemonCalls).toEqual([]);
});

describe('revalidateQueuedHookWork', () => {
  const workflow = {
    type: 'pipeline' as const,
    source: 'local' as const,
    id: 'review',
  };
  const configured = {
    hook: {
      hookKey: 'project:pr:create',
      triggerName: 'pr:create' as const,
      label: 'PR created',
      target: 'project' as const,
      definitionSource: 'repo-canopy' as const,
      actions: [workflow],
    },
    cwd: '/project',
    workspaceId: 'p',
    repoStorageKey: 'project',
  };
  const checkWorkflow = async (
    identity: HookChatModule.HookChatLaunchIdentity,
  ): ReturnType<typeof RecoveryModule.revalidateQueuedHookWork> =>
    jest
      .requireActual<typeof RecoveryModule>('../lib/hook-recovery')
      .revalidateQueuedHookWork(
        await queueOperation(queueId(identity)),
        0,
        'pipeline',
        new AbortController().signal,
      );
  const waits = (reason: string): { name: string; message: unknown } => ({
    name: 'OperationRecoveryUnavailableError',
    message: expect.stringContaining(reason),
  });

  it.each(['is unreadable', 'cannot be opened'])(
    'reads the worktree list again while it %s, and never takes it as empty',
    async (fault) => {
      const { readWorktreesAuthoritatively } = jest.requireActual<
        typeof RecoveryModule
      >('../lib/hook-recovery');
      const read = jest.mocked(readWorkspaceWorktreesDetailed).mockClear();
      if (fault === 'is unreadable')
        read.mockResolvedValueOnce({ authority: 'unreadable', worktrees: [] });
      else
        read.mockRejectedValueOnce(
          Object.assign(new Error('Read failed'), { code: 'EIO' }),
        );
      read.mockResolvedValue({ authority: 'ok', worktrees: [legacyRow] });
      const timer = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValueOnce(AbortSignal.abort());
      try {
        await expect(
          readWorktreesAuthoritatively('p', new AbortController().signal),
        ).resolves.toEqual([legacyRow]);
        expect(read).toHaveBeenCalledTimes(2);
        expect(timer.mock.calls).toEqual([[1000]]);
      } finally {
        timer.mockRestore();
      }
    },
  );

  it('takes a missing worktree list as empty, and stops waiting for an unreadable one on a cancel', async () => {
    const { readWorktreesAuthoritatively } = jest.requireActual<
      typeof RecoveryModule
    >('../lib/hook-recovery');
    const read = jest.mocked(readWorkspaceWorktreesDetailed).mockClear();
    read.mockResolvedValue({ authority: 'absent', worktrees: [] });
    await expect(
      readWorktreesAuthoritatively('p', new AbortController().signal),
    ).resolves.toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue({ authority: 'unreadable', worktrees: [] });
    const cancel = new AbortController();
    const reading = readWorktreesAuthoritatively('p', cancel.signal);
    cancel.abort(new Error('Cancelled'));
    await expect(reading).rejects.toThrow('Cancelled');
  });

  it('logs a stop that could not be saved without its message or the cause text, and saves it again', async () => {
    const { saveQueuedStop } = jest.requireActual<typeof RetryModule>(
      '../lib/hook-queue-retry',
    );
    const identity = await runIdentity();
    await launch(identity);
    const { operationId } = await queueOperation(queueId(identity));
    const save = jest
      .spyOn(mockRuntime.hookQueue, 'finishFailed')
      .mockRejectedValueOnce(
        Object.assign(new Error('EIO: /private/prompt.json'), { code: 'EIO' }),
      );
    const timer = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(AbortSignal.abort());
    mockWarnings.length = 0;
    mockLoggedErrors.length = 0;
    try {
      await saveQueuedStop(
        new AbortController().signal,
        operationId,
        queueId(identity),
        'Private stop reason',
      );
      expect(save).toHaveBeenCalledTimes(2);
      expect(mockWarnings).toEqual([
        '[hook-queue] Could not save why queued hook work ended. Trying again.',
      ]);
      expect(mockLoggedErrors).toEqual([
        { operationId, error: 'Error', code: 'EIO' },
      ]);
      expect((await queueOperation(queueId(identity))).status).toBe('failed');
    } finally {
      timer.mockRestore();
      save.mockRestore();
    }
  });

  it('ends a workflow whose manifest is refused as unsafe and keeps a chat waiting', async () => {
    const { CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG } =
      await import('@canopy/protocol/canopy-core');
    const identity = await runIdentity();
    await launch(identity);
    jest.mocked(resolveHookForRun).mockRejectedValue(
      new CanopyOperationError({
        kind: 'failed_precondition',
        code: CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG,
        message: 'The repository canopy.json cannot be read safely.',
        retry: { kind: 'never' },
      }),
    );
    await expect(checkWorkflow(identity)).resolves.toMatchObject({
      status: 'invalidated',
      message: 'The repository canopy.json cannot be read safely.',
    });
    await expect(
      jest
        .requireActual<typeof RecoveryModule>('../lib/hook-recovery')
        .revalidateQueuedHookWork(
          await queueOperation(queueId(identity)),
          0,
          'chat',
          new AbortController().signal,
          'Review',
        ),
    ).rejects.toThrow('safely');
  });

  it('ends a paused workflow while its hook settings cannot be read', async () => {
    const identity = await runIdentity();
    await launch(identity);
    jest
      .mocked(readWorkspaceConfigDetailed)
      .mockResolvedValue({ ...manifestSnapshot, authority: 'unreadable' });
    await expect(checkWorkflow(identity)).rejects.toMatchObject(
      waits('the hook settings'),
    );
    jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
      authority: 'ok',
      worktrees: [
        { ...legacyRow, uuid: 'w', pausedHookKeys: ['project:pr:create'] },
      ],
    });
    await expect(checkWorkflow(identity)).resolves.toMatchObject({
      status: 'invalidated',
    });
  });

  it('keeps a queued workflow waiting while a Split PR holds its worktree', async () => {
    const identity = await runIdentity();
    await launch(identity);
    jest.mocked(resolveHookForRun).mockResolvedValue(configured);
    const locks = jest.requireActual<typeof SplitLockServiceModule>(
      '../services/split-lock-service',
    );
    const restore = locks.setSplitLockKeyResolver({
      key: () => Promise.resolve('/project'),
      keySync: () => '/project',
    });
    try {
      await locks.acquireSplitLock('p', 'w');
      await expect(checkWorkflow(identity)).rejects.toMatchObject(
        waits('Split PR'),
      );
      locks.releaseSplitLock('p', 'w');
      await expect(checkWorkflow(identity)).resolves.toMatchObject({
        status: 'valid',
      });
    } finally {
      locks.releaseSplitLock('p', 'w');
      restore();
    }
  });

  it.each(['hook', 'pause'])(
    'rechecks the %s of a workflow after the final owner read',
    async (change) => {
      const identity = await runIdentity();
      await launch(identity);
      jest.mocked(resolveHookForRun).mockResolvedValue(configured);
      const owner = jest
        .spyOn(
          jest.requireActual<typeof OwnerModule>('../lib/project-owner'),
          'resolveProjectSavedOwner',
        )
        .mockResolvedValue({ kind: 'personal' });
      const valid = await checkWorkflow(identity);
      if (valid.status !== 'valid' || !valid.confirm)
        throw new Error('Expected confirmation');
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      owner.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { kind: 'personal' as const };
      });
      const confirming = valid.confirm();
      await entered.promise;
      if (change === 'pause')
        jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
          authority: 'ok',
          worktrees: [
            { ...legacyRow, uuid: 'w', pausedHookKeys: ['project:pr:create'] },
          ],
        });
      else
        jest.mocked(resolveHookForRun).mockResolvedValue({
          ...configured,
          hook: {
            ...configured.hook,
            actions: [{ ...workflow, inputs: { subject: 'changed' } }],
          },
        });
      release.resolve();
      const verdict = await confirming;
      if (change === 'pause')
        expect(verdict).toMatchObject({ status: 'invalidated' });
      else expect(verdict).toBe(false);
    },
  );

  it.each([
    ['project', 'root'],
    ['workspace-root', 'root'],
    ['workspace-repo', 'root'],
    ['workspace-repo', 'child'],
  ] as const)(
    'refuses to drop an unreadable canopy.json during %s recovery (%s)',
    async (target, layer) => {
      const service = jest.requireActual<typeof HooksServiceModule>(
        '../services/hooks-service',
      );
      const layers = jest.requireActual<typeof LayerModule>(
        '../lib/source-layer-resolution',
      );
      const strict = jest
        .spyOn(layers, 'readBoundedCanopyJson')
        .mockImplementation((path) =>
          path.endsWith(join('repos', 'repo')) !== (layer === 'child')
            ? Promise.resolve(null)
            : Promise.reject(
                Object.assign(new Error('Read failed'), { code: 'EIO' }),
              ),
        );
      const common = { worktreeId: 'w', triggerName: 'pr:create' as const };
      await expect(
        service.resolveHookForRun(
          target === 'project'
            ? { ...common, target, projectId: 'p' }
            : target === 'workspace-root'
              ? { ...common, target, workspaceId: 'p' }
              : { ...common, target, workspaceId: 'p', repoId: 'repo' },
          {
            ...manifestSnapshot.config,
            repos: [
              { id: 'repo', name: 'repo', repoPath: '/project/repos/repo' },
            ],
          },
        ),
      ).rejects.toMatchObject({ code: 'EIO' });
      expect(strict).toHaveBeenCalledTimes(target === 'workspace-repo' ? 2 : 1);
    },
  );

  it.each([
    [0, 'org/repo'],
    [7, 'other/repo'],
    [7, ''],
  ])(
    'waits on a saved pull request with an invalid identity (%s, %s)',
    async (number, fullName) => {
      const identity = await runIdentity({ repository: 'org/repo', number: 7 });
      await launch(identity);
      jest.mocked(resolveHookForRun).mockResolvedValue({
        ...configured,
        repoStorageKey: 'invalid-identity',
      });
      const snapshot = join(
        jest
          .requireActual<typeof PathsModule>('../lib/paths')
          .getGitHubPrStateDir('p', 'w', 'invalid-identity'),
        'current.json',
      );
      const write = (savedNumber: number, savedName: string): void =>
        writeFileSync(
          snapshot,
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
      mkdirSync(dirname(snapshot), { recursive: true });
      try {
        write(number, fullName);
        await expect(checkWorkflow(identity)).rejects.toMatchObject(
          waits('pull request'),
        );
        write(7, 'org/repo');
        await expect(checkWorkflow(identity)).resolves.toMatchObject({
          status: 'valid',
        });
      } finally {
        rmSync(snapshot, { force: true });
      }
    },
  );

  it('invalidates queued work whose worktree no longer exists', async () => {
    const identity = await runIdentity();
    await launch(identity);
    jest
      .mocked(readWorkspaceWorktreesDetailed)
      .mockResolvedValue({ authority: 'ok', worktrees: [] });
    const recovery = jest.requireActual<typeof RecoveryModule>(
      '../lib/hook-recovery',
    );
    expect(
      await recovery.revalidateQueuedHookWork(
        await queueOperation(queueId(identity)),
        0,
        'chat',
        new AbortController().signal,
      ),
    ).toEqual({
      status: 'invalidated',
      message: 'This worktree no longer exists.',
    });
  });
  it('CAN-9907 hold: keeps the prompt when only a command remains', async () => {
    const identity = await runIdentity();
    await launch(identity);
    jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
      authority: 'ok',
      worktrees: [
        {
          uuid: 'w',
          displayName: 'w',
          branchName: 'feature',
          createdAt: '2026-11-05T10:00:00Z',
        },
      ],
    });
    jest.mocked(resolveHookForRun).mockResolvedValue({
      hook: {
        hookKey: 'project:pr:create',
        triggerName: 'pr:create',
        label: 'PR created',
        target: 'project',
        definitionSource: 'repo-canopy',
        actions: [{ type: 'command', command: 'notify' }],
      },
      cwd: '/project',
      workspaceId: 'p',
      repoStorageKey: 'project',
    });
    const recovery = jest.requireActual<typeof RecoveryModule>(
      '../lib/hook-recovery',
    );
    await expect(
      recovery.revalidateQueuedHookWork(
        await queueOperation(queueId(identity)),
        0,
        'chat',
        new AbortController().signal,
        'Review',
      ),
    ).rejects.toThrow('original chat action');
  });
  it.each([
    'edited prompt',
    'ambiguous legacy',
    'duplicated action',
    'another definition source',
    'changed condition',
  ] as const)(
    'CAN-9907 source check: no launch without a unique binding (%s)',
    async (change) => {
      const identity = await runIdentity();
      await launch(identity);
      const operation = await queueOperation(queueId(identity));
      jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
        authority: 'ok',
        worktrees: [{ ...legacyRow, uuid: 'w' }],
      });
      const run = await mockRuntime.operations.get(identity.operationId);
      if (!run) throw new Error('Missing hook run');
      const record =
        change === 'ambiguous legacy'
          ? { ...operation, origin: run.origin }
          : operation;
      jest.mocked(resolveHookForRun).mockResolvedValue({
        cwd: '/project',
        workspaceId: 'p',
        repoStorageKey: 'project',
        hook: {
          hookKey: 'project:pr:create',
          triggerName: 'pr:create',
          label: 'PR created',
          target: 'project',
          definitionSource:
            change === 'another definition source'
              ? 'local-override'
              : 'repo-canopy',
          actions: [
            {
              type: 'chat',
              prompt: 'Review',
              ...(change === 'changed condition' && { 'if-command': 'exit 1' }),
            },
            {
              type: 'chat',
              prompt: change === 'duplicated action' ? 'Review' : 'Publish',
            },
          ],
        },
      });
      const recovery = jest.requireActual<typeof RecoveryModule>(
        '../lib/hook-recovery',
      );
      await expect(
        recovery.revalidateQueuedHookWork(
          record,
          0,
          'chat',
          new AbortController().signal,
          change === 'edited prompt' ? 'Publish' : 'Review',
        ),
      ).rejects.toThrow(
        change === 'edited prompt' ? 'does not match' : 'original chat action',
      );
    },
  );

  it('CAN-7153 keeps work queued under the old name of a worktree valid once its row is keyed by a UUID', async () => {
    const identity = await runIdentity();
    await launch(identity);
    const listPath = writeLegacyWorktreeRow();
    try {
      jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
        authority: 'ok',
        worktrees: [legacyRow],
      });
      jest.mocked(resolveHookForRun).mockResolvedValue({
        hook: {
          hookKey: 'project:pr:create',
          triggerName: 'pr:create',
          label: 'PR created',
          target: 'project',
          definitionSource: 'repo-canopy',
          actions: [{ type: 'chat', prompt: 'Review' }],
        },
        cwd: '/project',
        workspaceId: 'p',
        repoStorageKey: 'project',
      });
      const recovery = jest.requireActual<typeof RecoveryModule>(
        '../lib/hook-recovery',
      );
      expect(
        await recovery.revalidateQueuedHookWork(
          await queueOperation(queueId(identity)),
          0,
          'chat',
          new AbortController().signal,
          'Review',
        ),
      ).toEqual(expect.objectContaining({ status: 'valid' }));
    } finally {
      rmSync(listPath, { force: true });
    }
  });

  it.each([
    'workflow',
    'paused workflow',
    'command',
    'another worktree',
  ] as const)(
    'CAN-9907 checks an old worktree name against the real rows after a failed lookup (%s)',
    async (kind) => {
      const identity = await runIdentity();
      await launch(identity);
      const operation = await queueOperation(queueId(identity));
      expect(operation.scope.worktreeId).toBe('w');
      const read = jest
        .mocked(readWorkspaceWorktreesDetailed)
        .mockClear()
        .mockRejectedValueOnce(new Error('List temporarily unavailable'))
        .mockResolvedValue({
          authority: 'ok',
          worktrees: [
            {
              ...legacyRow,
              ...(kind === 'another worktree' && { storageKey: 'other' }),
              ...(kind === 'paused workflow' && {
                pausedHookKeys: ['project:pr:create'],
              }),
            },
          ],
        });
      const looked: Array<{ worktree: string; key: string; reads: number }> =
        [];
      jest.mocked(resolveHookForRun).mockImplementation((request) => {
        looked.push({
          worktree: request.worktreeId,
          key: worktreeStorageKey('p', request.worktreeId),
          reads: read.mock.calls.length,
        });
        return Promise.resolve({
          hook:
            kind === 'command'
              ? null
              : {
                  hookKey: 'project:pr:create',
                  triggerName: 'pr:create',
                  label: 'PR created',
                  target: 'project',
                  actions: [
                    { type: 'pipeline', source: 'local', id: 'review' },
                  ],
                },
          cwd: '/project',
          workspaceId: 'p',
          repoStorageKey: 'project',
        });
      });
      const recovery = jest.requireActual<typeof RecoveryModule>(
        '../lib/hook-recovery',
      );
      const { signal } = new AbortController();
      const result =
        kind === 'command'
          ? await recovery
              .createHookResumer(() => null)
              .resume(operation, signal)
          : await recovery.revalidateQueuedHookWork(
              operation,
              0,
              'pipeline',
              signal,
            );
      const listReads = 2;
      const pauseReads =
        kind === 'workflow' || kind === 'paused workflow' ? 1 : 0;
      expect(looked).toEqual(
        kind === 'another worktree'
          ? []
          : [{ worktree: LEGACY_UUID, key: 'w', reads: listReads }],
      );
      expect(read).toHaveBeenCalledTimes(listReads + pauseReads);
      expect(result).toMatchObject(
        kind === 'workflow'
          ? { status: 'valid', worktree: { uuid: LEGACY_UUID } }
          : {
              status: 'invalidated',
              message: {
                'paused workflow': 'This hook is paused in this worktree.',
                command: 'This hook is no longer configured.',
                'another worktree': 'This worktree no longer exists.',
              }[kind],
            },
      );
    },
  );
});

describe('saved queued hook chat authority (CAN-8204)', () => {
  type QueuedChatAction = Parameters<
    typeof HookChatModule.launchHookChat
  >[0]['action'];
  type SavedJson = z.infer<ReturnType<typeof z.json>>;
  const keptPlugins = {
    collectionIds: ['kept'],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };

  beforeEach(() => mainPromptHarness.useMainRoute());

  function hookAction(
    extra: Pick<QueuedChatAction, 'approvalMode' | 'pluginSelections'> = {},
  ): QueuedChatAction {
    return { type: 'chat', prompt: 'Review', model: 'gpt-5.5', ...extra };
  }
  const todayIs = (action: QueuedChatAction): void => configureHook(action);
  function autoByDefault(): void {
    mockPreferences = {
      ...mockPreferences,
      approvalDefaults: {
        worktree: 'auto',
        cowork: 'auto',
        appAdvisor: 'auto',
      },
    };
  }
  async function queued(
    action: QueuedChatAction = hookAction(),
    getWindow: () => Electron.BrowserWindow | null = () => null,
  ): Promise<HookChatModule.HookChatLaunchIdentity> {
    todayIs(action);
    const identity = await runIdentity();
    expect(
      await hookChat.launchHookChat({
        definitionSource: 'repo-canopy',
        identity,
        projectId: 'p',
        worktreeId: 'w',
        action,
        actions: [action],
        prompt: 'Review',
        triggerName: 'pr:create',
        getWindow,
      }),
    ).toMatchObject({ status: 'queued' });
    return identity;
  }
  async function editSaved(
    identity: HookChatModule.HookChatLaunchIdentity,
    edit: Record<string, SavedJson>,
  ): Promise<void> {
    const savedEntry = await saved(queueId(identity));
    const payload = z.record(z.string(), z.json()).parse(savedEntry.payload);
    await mockRuntime.hookQueue.saveEdit({
      version: 1,
      kind: 'chat',
      queueId: queueId(identity),
      runOperationId: identity.operationId,
      actionIndex: identity.actionIndex,
      revision: savedEntry.revision + 1,
      savedAt: new Date().toISOString(),
      payload: { ...payload, ...edit },
    });
  }
  async function resumedDispatch(
    identity: HookChatModule.HookChatLaunchIdentity,
  ): Promise<Record<string, unknown>> {
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(mockMainRuns).toHaveLength(1);
    const [dispatch] = mockMainRuns;
    if (!dispatch) throw new Error('The resumed hook chat was not dispatched');
    return dispatch;
  }

  async function offerStart(): Promise<void> {
    clearActivity();
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }

  async function waiting(
    mode: SharedTypes.ApprovalMode = 'auto',
    getWindow?: () => Electron.BrowserWindow | null,
  ): Promise<{
    identity: HookChatModule.HookChatLaunchIdentity;
    target: { projectId: string; worktreeId: string; chatId: string };
    id: string;
  }> {
    autoByDefault();
    if (mode === 'full-access') {
      mockPreferences = {
        ...mockPreferences,
        approvalDefaults: {
          worktree: mode,
          cowork: 'auto',
          appAdvisor: 'auto',
        },
      };
    }
    const identity = await queued(
      hookAction({ approvalMode: mode }),
      getWindow,
    );
    expect((await saved(queueId(identity))).payload).toMatchObject({
      approvalMode: mode,
    });
    const target = {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    };
    return { identity, target, id: queueId(identity) };
  }

  type QueueEdit = ReturnType<
    typeof createDaemonHookQueueRoute
  >['queue']['saveEdit'];
  function pauseSave(): {
    gate: PromiseWithResolvers<void>;
    started: Promise<void>;
    writes: jest.SpyInstance<ReturnType<QueueEdit>, Parameters<QueueEdit>>;
  } {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
    const queue: { saveEdit: QueueEdit } = mockRuntime.hookQueue;
    const writes = jest
      .spyOn(queue, 'saveEdit')
      .mockImplementationOnce(async (entry) => {
        started.resolve();
        await gate.promise;
        await save(entry);
      });
    return { gate, started: started.promise, writes };
  }

  describe('waiting hook approval save', () => {
    it.each(['normal', 'forced'])(
      'refuses an unsaved restriction during %s start before the claim',
      async (path) => {
        const setter = loadChat(false, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const { identity, target, id } = await waiting();
        const claiming = Promise.withResolvers<void>();
        jest
          .spyOn(mockRuntime.hookChatClaims, 'claim')
          .mockImplementationOnce(() => {
            claiming.resolve();
            return new Promise(() => undefined);
          });
        if (path === 'normal') clearActivity();
        else void chatControls.force(id);
        await claiming.promise;
        expect((await queueOperation(id)).status).toBe('running');
        const change = setter.apply({ ...target, mode: 'ask' });
        expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
          'ask',
        );
        await Promise.allSettled([change]);
        expect(mockTabCommand).toHaveBeenCalledWith(
          expect.objectContaining({
            command: {
              type: 'chat.set_approval_mode',
              tabId: target.chatId,
              approvalMode: 'ask',
            },
          }),
        );
        expect(mockDaemonCalls).toEqual([]);
        await expect(
          setter.apply({ ...target, chatId: 'other-chat', mode: 'ask' }),
        ).resolves.toBeUndefined();
        mockActiveTargets.add('p/w');
        expect(await resumedDispatch(identity)).toMatchObject({
          approvalMode: 'auto',
        });
        await expect(change).rejects.toThrow('not_found');
      },
    );

    it('confirms Ask only after saving it and restores it under the same Auto default', async () => {
      const { identity, target } = await waiting();
      const { started, gate } = pauseSave();
      const acknowledged = jest.fn();
      const change = Promise.resolve(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
      ).then(acknowledged);
      await started;
      const early = acknowledged.mock.calls.length;
      gate.resolve();
      await change;
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect(acknowledged).toHaveBeenCalledTimes(1);
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'ask',
      });
      expect(early).toBe(0);
    });

    it('rolls back a widening when the queue saves Auto but loses the reply', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry) => {
          await save(entry);
          throw new Error('Lost queue reply');
        });
      const change = setter.apply({ ...target, mode: 'auto' });
      await Promise.allSettled([change]);
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'ask',
      );
      await expect(change).rejects.toThrow('Lost queue reply');
    });

    it('rejects a failed restriction and holds the hook until an approval retry succeeds', async () => {
      const { id, target } = await waiting();
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockRejectedValueOnce(new Error('Disk full'));
      await expect(
        Promise.resolve(
          hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
        ),
      ).rejects.toThrow('Disk full');
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
        'Choose Ask again or cancel',
      );
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect((await saved(id)).payload).toMatchObject({
        approvalMode: 'ask',
        planMode: true,
      });
      replayPlaceholders(null);
      expect(mockStartedEvents.at(-1)?.tab).toMatchObject({
        approvalMode: 'auto',
      });
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
        'Choose Ask again or cancel',
      );
      await offerStart();
      expect(hookChat.hasQueuedHookChat(target)).toBe(true);
      expect(await chatControls.force(id)).toEqual({ forced: false });
      await hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'ask',
      });
      await finished(id);
      expect(mockMainRuns[0]).toMatchObject({ approvalMode: 'ask' });
    });

    it.each(['ask', 'auto'] as const)(
      'starts the hook when saving the %s it already has fails',
      async (mode) => {
        const { id, target } = await waiting(mode);
        jest
          .spyOn(mockRuntime.hookQueue, 'saveEdit')
          .mockRejectedValueOnce(new Error('Disk full'));
        await expect(
          hookChat.updateQueuedHookChatApprovalMode({ ...target, mode }),
        ).rejects.toThrow('Disk full');
        await hookChat.flushPendingQueuedHookChatWrites(target);
        expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
          'Waiting for active',
        );
        clearActivity();
        await until(
          () => !hookChat.hasQueuedHookChat(target),
          'the hook to start',
        );
        await finished(id);
        expect(mockMainRuns).toEqual([
          expect.objectContaining({ approvalMode: mode }),
        ]);
      },
    );

    it('holds a resumed hook when saving Ask over a looser saved mode fails', async () => {
      const { id, target } = await waiting('auto');
      todayIs(hookAction({ approvalMode: 'ask' }));
      await restart();
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'auto' });
      expect(mockStartedEvents.at(-1)?.tab).toMatchObject({
        approvalMode: 'ask',
      });
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockRejectedValueOnce(new Error('Disk full'));
      await expect(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
      ).rejects.toThrow('Disk full');
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
        'Choose Ask again or cancel',
      );
      await offerStart();
      expect(hookChat.hasQueuedHookChat(target)).toBe(true);
      await hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'ask',
      });
      await finished(id);
      expect(mockMainRuns).toEqual([
        expect.objectContaining({ approvalMode: 'ask' }),
      ]);
    });

    it('holds the hook when Ask fails after a widening that may have been saved', async () => {
      const { id, target } = await waiting('ask');
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry) => {
          await save(entry);
          throw new Error('Lost queue reply');
        })
        .mockRejectedValueOnce(new Error('Disk full'));
      await expect(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'auto' }),
      ).rejects.toThrow('Lost queue reply');
      await expect(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
      ).rejects.toThrow('Disk full');
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'auto' });
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
        'Choose Ask again or cancel',
      );
      await offerStart();
      expect(hookChat.hasQueuedHookChat(target)).toBe(true);
      expect(mockDaemonCalls).toEqual([]);
    });

    it('never acknowledges Ask before a stop interrupts the write', async () => {
      const { id, target } = await waiting();
      const { started, gate } = pauseSave();
      const acknowledged = jest.fn();
      const change = Promise.resolve(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
      ).then(acknowledged, () => undefined);
      await started;
      const beforeStop = await saved(id);
      try {
        await restart();
        expect(acknowledged).not.toHaveBeenCalled();
      } finally {
        gate.reject(new Error('Stopped'));
        await change;
      }
      expect(beforeStop.payload).toMatchObject({ approvalMode: 'auto' });
      expect(mockStartedEvents.at(-1)?.tab).toMatchObject({
        approvalMode: 'auto',
      });
    });

    it('blocks both the front of the queue and a forced start while saving Ask', async () => {
      const { id, target } = await waiting();
      const { started, gate } = pauseSave();
      const change = hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'ask',
      });
      await started;
      await offerStart();
      try {
        expect(hookChat.hasQueuedHookChat(target)).toBe(true);
        expect(await chatControls.force(id)).toEqual({ forced: false });
        expect(mockDaemonCalls).toEqual([]);
      } finally {
        gate.resolve();
        await change;
      }
      await finished(id);
      expect(mockMainRuns[0]).toMatchObject({ approvalMode: 'ask' });
    });

    it('saves two quick changes in order and resumes with the last choice', async () => {
      const { identity, target } = await waiting();
      const { started, gate, writes } = pauseSave();
      const first = hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'ask',
      });
      const last = hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'auto',
      });
      await started;
      gate.resolve();
      await Promise.all([first, last]);
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect(writes.mock.calls.map(([entry]) => entry.payload)).toMatchObject([
        { approvalMode: 'ask' },
        { approvalMode: 'auto' },
      ]);
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'auto',
      });
    });

    it('keeps Ask on a failed widening, including placeholder replay during the save', async () => {
      const { target, id } = await waiting('ask');
      const { started, gate } = pauseSave();
      const change = hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'auto',
      });
      await started;
      replayPlaceholders(null);
      gate.reject(new Error('Disk full'));
      await expect(Promise.resolve(change)).rejects.toThrow('Disk full');
      expect(mockStartedEvents.at(-1)?.tab).toMatchObject({
        approvalMode: 'ask',
      });
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
    });
  });

  function editRoute(
    instruction: unknown,
    openStream = (): Promise<{ close: () => void }> =>
      Promise.resolve({ close: jest.fn() }),
    base = (): Promise<string> => Promise.resolve('/project'),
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

  function latestPlaceholder(): HookChatTabStartedEvent {
    const event = mockStartedEvents.at(-1);
    if (!event?.queuedMessage) throw new Error('Missing waiting tab');
    return event;
  }

  function confirmedAsk(): HookChatTabStartedEvent {
    const event = latestPlaceholder();
    if (!event.queuedMessage) throw new Error('Missing waiting message');
    return {
      ...event,
      queuedMessage: { ...event.queuedMessage, statusOrder: 1 },
    };
  }

  interface PickerTab {
    id: string;
    queuedHookPlaceholder: boolean;
    approvalMode: SharedTypes.ApprovalMode;
    queuedHookStatusOrder?: number;
    pendingAttachments?: { name: string }[];
    planMode?: boolean;
    thinkingLevel?: SharedTypes.ThinkingLevel;
    modelConfig?: PersistedChatTab['modelConfig'];
    messages: [];
    queuedMessages: { queuedHookQueueId: string; reason?: string }[];
  }

  function approvalPicker(
    target: Omit<SharedTypes.ApprovalModeSetRequest, 'mode'>,
    setMode: SharedTypes.ApprovalsApi['setMode'],
    queuedHookPlaceholder = true,
    initialMode: SharedTypes.ApprovalMode = 'ask',
  ): {
    pending: () => Promise<void> | undefined;
    pick: (mode: SharedTypes.ApprovalMode) => Promise<void>;
    shown: SharedTypes.ApprovalMode[];
    current: () => PickerTab;
    leaveHook: () => void;
    beginThinking: () => () => void;
    canonical: (change: SharedTypes.ChatStateChange) => void;
    receive: (event: HookChatTabStartedEvent, pendingPlan?: boolean) => void;
  } {
    type Mode = SharedTypes.ApprovalMode;
    const shown: Mode[] = [];
    type State = {
      worktreeChats: {
        'p/w': {
          tabs: PickerTab[];
        };
      };
    };
    const initial = mockStartedEvents.find(
      (event) => event.chatId === target.chatId,
    )?.queuedMessage;
    let state: State = {
      worktreeChats: {
        'p/w': {
          tabs: [
            {
              id: target.chatId,
              queuedHookPlaceholder,
              messages: [],
              queuedHookStatusOrder: queuedHookPlaceholder
                ? initial?.statusOrder
                : undefined,
              approvalMode: initialMode,
              queuedMessages: [
                {
                  queuedHookQueueId: initial?.queueId ?? '',
                  reason: initial?.reason,
                },
              ],
            },
          ],
        },
      },
    };
    const {
      createApprovalsSlice,
      pendingApprovalModeTransitions,
      refreshQueuedHookStatus,
    } = jest.requireActual<{
      refreshQueuedHookStatus(
        this: void,
        tab: PickerTab,
        event: HookChatTabStartedEvent,
        replay?: {
          snapshot: PersistedChatTab;
          pendingPlan: boolean;
          get: () => State;
        },
      ): PickerTab;
      pendingApprovalModeTransitions(
        this: void,
        projectId: string,
        worktreeId: string,
        chatId: string,
      ): Promise<void> | undefined;
      createApprovalsSlice(
        this: void,
        set: (update: (current: State) => State) => void,
        get: () => State,
      ): {
        setTabApprovalMode(selection: typeof target, mode: Mode): Promise<void>;
      };
    }>('../../renderer/src/stores/chat/slices/approvals');
    mockChatBackend.mockReturnValue({ approvals: { setMode } });
    const get = (): State => state;
    const slice = createApprovalsSlice((update) => {
      state = update(state);
      const mode = state.worktreeChats['p/w'].tabs[0]?.approvalMode;
      if (mode !== undefined) shown.push(mode);
    }, get);
    const current = (): PickerTab => {
      const tab = state.worktreeChats['p/w'].tabs[0];
      if (!tab) throw new Error('Missing waiting tab');
      return tab;
    };
    return {
      current,
      leaveHook: (): void => {
        state.worktreeChats['p/w'].tabs[0] = {
          ...current(),
          queuedHookPlaceholder: false,
        };
      },
      canonical: (change) => {
        type Projection = {
          chatState: { tabs: PickerTab[]; activeTabId: string };
        };
        const { applyCanonicalChanges } = jest.requireActual<{
          applyCanonicalChanges(
            this: void,
            projection: Projection,
            changes: SharedTypes.ChatStateChange[],
            context: typeof target,
          ): Projection;
        }>('../../renderer/src/stores/chat/canonical-changes');
        state.worktreeChats['p/w'] = applyCanonicalChanges(
          {
            chatState: {
              tabs: state.worktreeChats['p/w'].tabs,
              activeTabId: target.chatId,
            },
          },
          [change],
          target,
        ).chatState;
      },
      beginThinking: () => {
        const { beginQueuedHookEdit } = jest.requireActual<{
          beginQueuedHookEdit(
            this: void,
            get: () => State,
            key: string,
            field: 'thinkingLevel',
          ): () => void;
        }>('../../renderer/src/stores/chat/queued-hook-edits');
        return beginQueuedHookEdit(
          get,
          `p/w/${target.chatId}`,
          'thinkingLevel',
        );
      },
      receive: (event, pendingPlan) => {
        const tab = current();
        const refreshed = refreshQueuedHookStatus(
          tab,
          event,
          pendingPlan === undefined
            ? undefined
            : { snapshot: event.tab, pendingPlan, get },
        );
        if (refreshed !== tab) shown.push(refreshed.approvalMode);
        state.worktreeChats['p/w'].tabs[0] = refreshed;
      },
      pick: (mode) => slice.setTabApprovalMode(target, mode),
      shown,
      pending: () =>
        pendingApprovalModeTransitions(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ),
    };
  }

  describe('waiting hook settlements', () => {
    function sessionFor(
      instruction = jest.fn().mockResolvedValue({}),
    ): ApprovalRoute.DaemonApprovalRulesSessionClient {
      return {
        manifest: { has: (): boolean => true },
        signal: new AbortController().signal,
        query: jest.fn(),
        instruction,
      };
    }

    it.each(
      (['refused', 'unpaired', 'unavailable', 'unprepared'] as const).flatMap(
        (stage) => [true, false].map((seeded) => ({ stage, seeded })),
      ),
    )(
      'saves displaced Ask before launch when Auto is $stage (seeded $seeded)',
      async ({ stage, seeded }) => {
        const setter = loadChat(false, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const { target, id, identity } = await waiting('full-access');
        if (seeded)
          setter.live.setLiveApprovalMode(
            'p',
            'w',
            target.chatId,
            'full-access',
          );
        else
          expect(
            setter.live.getLiveApprovalMode('p', 'w', target.chatId),
          ).toBeUndefined();
        const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
        const { started, gate, writes } = pauseSave();
        hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
        await started;
        let paired = true;
        const next = Promise.withResolvers<void>();
        const session = sessionFor();
        const refused = sessionFor(
          jest.fn().mockRejectedValue(new Error('Refused')),
        );
        const picker = approvalPicker(
          target,
          (req) =>
            setter.route(
              req,
              req.mode === 'auto' ? { id: 42 } : {},
              setter.apply,
              () => {
                if (req.mode !== 'auto') return Promise.resolve(session);
                next.resolve();
                if (stage === 'unpaired') paired = false;
                if (stage === 'unavailable') return Promise.resolve(null);
                return Promise.resolve(stage === 'refused' ? refused : session);
              },
            ),
          true,
          'full-access',
        );
        mockPairingGuard.mockReturnValue(() => paired);
        const initial = mockStartedEvents.at(-1);
        if (!initial) throw new Error('Missing waiting tab');
        picker.receive(initial);
        const first = picker.pick('ask');
        await new Promise<void>((resolve) => setImmediate(resolve));
        const last = picker.pick('auto');
        const replies = Promise.allSettled([first, last]);
        await next.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const open = jest.fn().mockRejectedValue(new Error('No subscription'));
        const route = editRoute(jest.fn(), open);
        if (stage === 'unprepared') {
          writes.mockImplementationOnce(async (entry, options) => {
            await route.queue.saveEdit(entry, options);
          });
        }
        const savingAsk = Promise.withResolvers<void>();
        const releaseAsk = Promise.withResolvers<void>();
        writes.mockImplementationOnce(async (entry) => {
          savingAsk.resolve();
          await releaseAsk.promise;
          await save(entry);
        });
        gate.resolve();
        const saving = await Promise.race([
          savingAsk.promise.then(() => true),
          replies.then(() => false),
        ]);
        try {
          expect((await saved(id)).payload).toMatchObject({
            approvalMode: 'full-access',
          });
          expect(saving).toBe(true);
          await offerStart();
          expect(hookChat.hasQueuedHookChat(target)).toBe(true);
          expect(await chatControls.force(id)).toEqual({ forced: false });
          expect(mockDaemonCalls).toEqual([]);
          expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
            'ask',
          );
          expect(picker.current().approvalMode).toBe('full-access');
        } finally {
          mockActiveTargets.add('p/w');
          releaseAsk.resolve();
          await replies;
          route.close();
        }
        const results = await replies;
        await hookChat.flushPendingQueuedHookChatWrites(target);
        if (stage === 'unprepared') expect(open).toHaveBeenCalledTimes(1);
        expect((await saved(id)).payload).toMatchObject({
          approvalMode: 'ask',
          planMode: true,
        });
        expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
          'ask',
        );
        for (const event of mockStartedEvents) picker.receive(event);
        expect(picker.current().approvalMode).toBe('ask');
        expect(results[1]?.status).toBe('rejected');
        expect(await resumedDispatch(identity)).toMatchObject({
          approvalMode: 'ask',
        });
      },
    );

    it.each([true, false])(
      'writes Ask after two displaced Auto releases (seeded %s)',
      async (seeded) => {
        const setter = loadChat(false, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const { target, id, identity } = await waiting('full-access');
        const live = (): SharedTypes.ApprovalMode | undefined =>
          setter.live.getLiveApprovalMode('p', 'w', target.chatId);
        if (seeded)
          setter.live.setLiveApprovalMode(
            'p',
            'w',
            target.chatId,
            'full-access',
          );
        else expect(live()).toBeUndefined();
        const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
        const { started, gate, writes } = pauseSave();
        hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
        await started;

        const firstHeld = Promise.withResolvers<void>();
        const secondSent = Promise.withResolvers<void>();
        const secondReply = Promise.withResolvers<void>();
        const secondHeld = Promise.withResolvers<void>();
        const slow = sessionFor(
          jest
            .fn()
            .mockImplementationOnce(() => {
              secondSent.resolve();
              return secondReply.promise;
            })
            .mockResolvedValue({}),
        );
        const fast = sessionFor();
        let autos = 0;
        const picker = approvalPicker(
          target,
          (req) => {
            const second = req.mode === 'auto' && ++autos === 2;
            return setter.route(
              req,
              {},
              (change, options) => {
                const result = setter.apply(change, options);
                if (change.mode === 'auto')
                  (second ? secondHeld : firstHeld).resolve();
                return result;
              },
              () => Promise.resolve(second ? slow : fast),
            );
          },
          true,
          'full-access',
        );
        picker.receive(latestPlaceholder());
        const realSetTimeout = globalThis.setTimeout;
        const labelTimer = jest
          .spyOn(globalThis, 'setTimeout')
          .mockImplementation((run: () => void, ms?: number): NodeJS.Timeout =>
            realSetTimeout(run, ms === 500 ? 600_000 : ms),
          );
        const ask = picker.pick('ask');
        await new Promise<void>((resolve) => setImmediate(resolve));
        const first = picker.pick('auto');
        await firstHeld.promise;
        const second = picker.pick('auto');
        const replies = Promise.allSettled([ask, first, second]);
        await secondSent.promise;

        const projecting = Promise.withResolvers<void>();
        const projection = Promise.withResolvers<string>();
        const sent = Promise.withResolvers<void>();
        const commit = Promise.withResolvers<void>();
        const instruction = jest.fn(async () => {
          sent.resolve();
          await commit.promise;
          return { status: 'saved' };
        });
        const route = editRoute(instruction, undefined, () => {
          projecting.resolve();
          return projection.promise;
        });
        writes.mockImplementation(async (entry, options) => {
          if ((await route.queue.saveEdit(entry, options)) === false)
            return false as const;
          return save(entry);
        });
        mockTabCommand.mockResolvedValueOnce({ outcome: 'refused' });
        gate.resolve();
        try {
          await projecting.promise;
          secondReply.resolve();
          await secondHeld.promise;
          await new Promise<void>((resolve) => setImmediate(resolve));
          projection.resolve('/project');
          const writing = await Promise.race([
            sent.promise.then(() => true),
            replies.then(() => false),
          ]);
          expect(writing).toBe(true);
          await offerStart();
          expect(hookChat.hasQueuedHookChat(target)).toBe(true);
          expect(await chatControls.force(id)).toEqual({ forced: false });
          expect(mockDaemonCalls).toEqual([]);
          expect((await saved(id)).payload).toMatchObject({
            approvalMode: 'full-access',
          });
          expect(live()).toBe('ask');
          for (const event of mockStartedEvents) picker.receive(event);
          expect(picker.current().approvalMode).toBe('full-access');
          expect(picker.current().queuedMessages[0]?.reason).toBe(
            'Waiting for active chat sessions to finish.',
          );
        } finally {
          mockActiveTargets.add('p/w');
          commit.resolve();
          await replies;
          labelTimer.mockRestore();
          route.close();
        }
        expect((await replies)[2]?.status).toBe('rejected');
        expect(mockTabCommand).toHaveBeenCalledTimes(1);
        expect(instruction).toHaveBeenCalledTimes(1);
        expect((await saved(id)).payload).toMatchObject({
          approvalMode: 'ask',
          planMode: true,
        });
        expect(live()).toBe('ask');
        expect(latestPlaceholder().queuedHookStatusOnly).toBe(true);
        picker.receive(latestPlaceholder());
        expect(picker.current().approvalMode).toBe('ask');
        expect(picker.current().queuedMessages[0]?.reason).toBe(
          'Waiting for active chat sessions to finish.',
        );
        expect(await resumedDispatch(identity)).toMatchObject({
          approvalMode: 'ask',
        });
      },
    );

    it('keeps delayed Auto on an unordered host after Full access is refused', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { id, target } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const committed = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const sent: string[] = [];
      const picker = approvalPicker(target, async (req) => {
        sent.push(req.mode);
        if (req.mode === 'full-access') throw new Error('Refused');
        await setter.apply(req);
        committed.resolve();
        await reply.promise;
      });
      delete picker.current().queuedHookStatusOrder;
      const auto = picker.pick('auto');
      await committed.promise;
      const full = picker.pick('full-access');
      const replies = Promise.allSettled([auto, full]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const beforeReply = sent.slice();
      reply.resolve();
      expect(await replies).toMatchObject([
        { status: 'fulfilled' },
        { status: 'rejected' },
      ]);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'auto' });
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'auto',
      );
      expect(picker.current().approvalMode).toBe('auto');
      expect(beforeReply).toEqual(['auto']);
      expect(sent).toEqual(['auto', 'full-access']);
    });

    it('rejects a tab reply past the monotonic limit before the timer runs', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const now = jest.spyOn(performance, 'now').mockReturnValue(0);
      mockTabCommand.mockImplementationOnce(() => {
        now.mockReturnValue(15_001);
        return Promise.resolve({ outcome: 'not_found' });
      });
      const writes = jest.spyOn(mockRuntime.hookQueue, 'saveEdit');
      await expect(setter.apply({ ...target, mode: 'auto' })).rejects.toThrow(
        'timed out',
      );
      expect(writes).not.toHaveBeenCalled();
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'ask',
      );
    });

    it('reconciles delayed Auto success when Full access is refused', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { id, target } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const committed = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const picker = approvalPicker(target, async (req) => {
        await setter.route(req, {}, setter.apply, () =>
          Promise.resolve(
            req.mode === 'auto'
              ? sessionFor()
              : sessionFor(jest.fn().mockRejectedValue(new Error('Refused'))),
          ),
        );
        committed.resolve();
        await reply.promise;
      });
      const initial = mockStartedEvents.at(-1);
      if (!initial) throw new Error('Missing waiting tab');
      expect(initial.queuedMessage?.statusOrder).toBe(0);
      picker.receive(initial);
      expect(picker.current().queuedHookStatusOrder).toBe(0);
      const first = picker.pick('auto');
      await committed.promise;
      await expect(picker.pick('full-access')).rejects.toBeDefined();
      reply.resolve();
      await first;
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'auto' });
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'auto',
      );
      for (const event of [...mockStartedEvents].reverse())
        picker.receive(event);
      expect(picker.current().approvalMode).toBe('auto');
    });

    it('preserves a staged attachment and optimistic Plan on warning refresh', async () => {
      const { target } = await waiting();
      const picker = approvalPicker(target, async () => {}, true, 'auto');
      const tab = picker.current();
      const request = Promise.withResolvers<void>();
      const savingPlan = request.promise.then(async () => {
        hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
        await hookChat.flushPendingQueuedHookChatWrites(target);
      });
      tab.pendingAttachments = [{ name: 'notes.txt' }];
      tab.planMode = true;
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockRejectedValueOnce(new Error('Disk full'));
      hookChat.updateQueuedHookChatThinkingLevel({
        ...target,
        level: 'medium',
      });
      await hookChat.flushPendingQueuedHookChatWrites(target);
      const warning = mockStartedEvents.at(-1);
      if (!warning) throw new Error('No placeholder');
      expect(warning.queuedHookStatusOnly).toBe(true);
      picker.receive(warning);
      expect(picker.current().queuedMessages[0]?.reason).toContain(
        "Couldn't save thinking level",
      );
      expect(picker.current().pendingAttachments).toEqual([
        { name: 'notes.txt' },
      ]);
      expect(picker.current().planMode).toBe(true);
      request.resolve();
      await savingPlan;
      for (const event of mockStartedEvents) picker.receive(event);
      expect(picker.current().queuedMessages[0]?.reason).toContain(
        'Waiting for active',
      );
      expect(picker.current().pendingAttachments).toEqual([
        { name: 'notes.txt' },
      ]);
      expect(picker.current().planMode).toBe(true);
    });

    it('ignores a delayed waiting reply and status after a newer settled choice', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const committed = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const picker = approvalPicker(target, async (req) => {
        await setter.apply(req);
        committed.resolve();
        await reply.promise;
      });
      const initial = mockStartedEvents.at(-1);
      if (!initial) throw new Error('Missing waiting tab');
      picker.receive(initial);
      const first = picker.pick('auto');
      await committed.promise;
      const auto = mockStartedEvents.at(-1);
      if (!auto) throw new Error('Missing Auto');
      picker.receive(auto);
      expect(picker.current().approvalMode).toBe('auto');
      await setter.apply({ ...target, mode: 'ask' });
      const ask = mockStartedEvents.at(-1);
      if (!ask) throw new Error('Missing Ask');
      picker.receive(ask);
      picker.receive(auto);
      reply.resolve();
      await first;
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      expect(picker.current().approvalMode).toBe('ask');
    });

    it('expires a silent tab command without letting a late reply widen Ask', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<{ outcome: string }>();
      mockTabCommand.mockImplementationOnce(() => {
        started.resolve();
        return reply.promise;
      });
      jest.useFakeTimers();
      let outcome = 'pending';
      const result = setter.apply({ ...target, mode: 'full-access' }).then(
        () => {
          outcome = 'confirmed';
        },
        () => {
          outcome = 'rejected';
        },
      );
      try {
        await started.promise;
        await jest.advanceTimersByTimeAsync(15_000);
        expect(outcome).toBe('rejected');
      } finally {
        jest.useRealTimers();
        reply.resolve({ outcome: 'not_found' });
        await result;
      }
      expect(mockTabCommand.mock.calls[0]).toMatchObject([
        { command: { type: 'chat.patch_tab_settings', patch: {} } },
      ]);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'ask',
      );
      expect(await chatControls.force(id)).toEqual({ forced: true });
      expect(mockMainRuns[0]).toMatchObject({ approvalMode: 'ask' });
    });

    it('never publishes provisional Full access when pairing ends during warning clear', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      let paired = true;
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockRejectedValueOnce(new Error('Plan failed'))
        .mockImplementationOnce(async (entry) => {
          await save(entry);
          paired = false;
        });
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
        "Couldn't save Plan",
      );
      await expect(
        setter.apply(
          { ...target, mode: 'full-access' },
          { commitGuard: () => paired },
        ),
      ).rejects.toThrow('Remote pairing ended');
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'ask',
      );
      expect(
        mockStartedEvents.map((event) => event.tab.approvalMode),
      ).not.toContain('full-access');
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
        'Waiting for active',
      );
      const picker = approvalPicker(target, async () => {});
      for (const event of mockStartedEvents) picker.receive(event);
      expect(picker.current().approvalMode).toBe('ask');
    });

    it('skips the undo on local refusal before transport handoff', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target } = await waiting('ask');
      const route = editRoute(
        jest.fn().mockRejectedValue(new Error('Expired before write')),
      );
      const writes = jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry, options) => {
          await route.queue.saveEdit(entry, options);
        });
      await expect(setter.apply({ ...target, mode: 'auto' })).rejects.toThrow(
        'Expired before write',
      );
      route.close();
      expect(writes).toHaveBeenCalledTimes(1);
    });

    it('undoes a lost widening reply after transport handoff', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      const route = editRoute(
        jest.fn(
          (
            _name: string,
            _params: unknown,
            options: { markDispatched?: () => void },
          ) => {
            options.markDispatched?.();
            return Promise.reject(new Error('Lost after write'));
          },
        ),
      );
      const writes = jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry, options) => {
          await save(entry);
          await route.queue.saveEdit(entry, options);
        });
      await expect(setter.apply({ ...target, mode: 'auto' })).rejects.toThrow(
        'Lost after write',
      );
      route.close();
      expect(writes).toHaveBeenCalledTimes(2);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
    });

    it('caps the remaining edit deadline after the clock moves back', async () => {
      const { target } = await waiting();
      const instruction = jest.fn().mockResolvedValue({ status: 'saved' });
      const opened = Promise.withResolvers<void>();
      const attached = Promise.withResolvers<{ close: () => void }>();
      const route = editRoute(instruction, () => {
        opened.resolve();
        return attached.promise;
      });
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry) => {
          await route.queue.saveEdit(entry);
        });
      jest.useFakeTimers();
      try {
        const change = hookChat.updateQueuedHookChatApprovalMode({
          ...target,
          mode: 'ask',
        });
        await opened.promise;
        await jest.advanceTimersByTimeAsync(10_000);
        jest.setSystemTime(Date.now() - 60_000);
        attached.resolve({ close: jest.fn() });
        await change;
        const deadline = Date.parse(
          z
            .tuple([
              z.string(),
              z.unknown(),
              z.object({ metadata: z.object({ deadlineAt: z.string() }) }),
            ])
            .parse(instruction.mock.calls[0])[2].metadata.deadlineAt,
        );
        expect(deadline - Date.now()).toBe(5_000);
      } finally {
        jest.useRealTimers();
        route.close();
      }
    });

    it('names a full retry and clears the warning on reinsertion', async () => {
      const { target, id } = await waiting();
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockRejectedValueOnce(new Error('Disk full'));
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await hookChat.flushPendingQueuedHookChatWrites(target);
      const warning = mockStartedEvents.at(-1)?.queuedMessage;
      jest
        .spyOn(mockRuntime.hookQueue, 'markStarting')
        .mockRejectedValueOnce(new Error('Cannot start'));
      await expect(hookChat.forceQueuedHookChat(id)).rejects.toThrow(
        "Couldn't start this chat now. It's still waiting",
      );
      expect(warning?.reason).toContain('Change Plan');
      const retried = mockStartedEvents.at(-1)?.queuedMessage;
      expect(retried?.reason).toBe("Couldn't start yet. Trying again.");
      expect(retried?.statusOrder).toBeGreaterThan(warning?.statusOrder ?? 0);
      expect((await saved(id)).payload).toMatchObject({ planMode: true });
    });
  });

  describe('waiting hook reconciliation', () => {
    const session =
      (): Promise<ApprovalRoute.DaemonApprovalRulesSessionClient> =>
        Promise.resolve({
          manifest: { has: (): boolean => true },
          signal: new AbortController().signal,
          query: jest.fn(),
          instruction: jest.fn().mockResolvedValue({}),
        });

    it.each(['crashed page', 'null getter'])(
      'shows saved Auto from the reply with a %s',
      async (failure) => {
        const setter = loadChat(false, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const page = {
          isDestroyed: (): boolean => false,
          webContents: {
            isDestroyed: (): boolean => false,
            isCrashed: jest.fn(() => false),
            mainFrame: { isDestroyed: (): boolean => false, detached: false },
            send: jest.fn(),
          },
        };
        const window = page as unknown as Electron.BrowserWindow;
        const { target, id } = await waiting('ask', () =>
          failure === 'null getter' ? null : window,
        );
        replayPlaceholders(window);
        setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
        const picker = approvalPicker(target, (req) =>
          setter.route(req, {}, setter.apply, session),
        );
        expect(picker.current().queuedHookStatusOrder).toBe(0);
        const { gate, started } = pauseSave();
        const pick = picker.pick('auto');
        await started;
        page.webContents.isCrashed.mockReturnValue(true);
        const send =
          jest.requireActual<typeof WindowSend>(
            '../lib/window-send',
          ).sendToWindowDetailed;
        mockStatusDelivery = (destination, event): Delivery => {
          expect(destination).toBe(failure === 'null getter' ? null : window);
          return send(destination, 'chat:hook-tab-started', event);
        };
        gate.resolve();
        await pick;
        expect(mockDeliveryResult).toEqual({
          delivered: false,
          reason:
            failure === 'null getter' ? 'no_window' : 'webcontents_crashed',
        });
        expect((await saved(id)).payload).toMatchObject({
          approvalMode: 'auto',
        });
        expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
          'auto',
        );
        expect(picker.current().approvalMode).toBe('auto');
        expect(picker.current().queuedHookStatusOrder).toBe(1);
        expect(picker.current().queuedMessages[0]?.reason).toContain(
          'Waiting for active',
        );
      },
    );

    it.each([
      ['applied', 'ask'],
      ['rejected', 'auto'],
    ] as const)(
      'CAN-9907: a pick whose hook is cancelled during the save goes to the chat that stays, or is refused aloud (%s)',
      async (outcome, shown) => {
        const setter = loadChat(false, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const { target, id } = await waiting('auto');
        setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'auto');
        const picker = approvalPicker(
          target,
          (req) => setter.route(req, {}, setter.apply, session),
          true,
          'auto',
        );
        const { gate, started } = pauseSave();
        const pick = picker.pick('ask');
        const settled = Promise.allSettled([pick]);
        await started;
        await expect(chatControls.cancel(id, 'local')).resolves.toEqual({
          cancelled: true,
        });
        picker.leaveHook();
        mockTabCommand.mockClear();
        mockTabCommand.mockResolvedValueOnce({ outcome });
        gate.resolve();
        const [result] = await settled;
        expect(result?.status).toBe(
          outcome === 'applied' ? 'fulfilled' : 'rejected',
        );
        expect(picker.current().approvalMode).toBe(shown);
        expect(mockTabCommand).toHaveBeenCalledWith(
          expect.objectContaining({
            command: {
              type: 'chat.set_approval_mode',
              tabId: target.chatId,
              approvalMode: 'ask',
            },
          }),
        );
      },
    );

    it('accepts a legacy reply without a queue status on an unnumbered row', async () => {
      const { target } = await waiting('ask');
      const picker = approvalPicker(target, async () => {});
      delete picker.current().queuedHookStatusOrder;
      await picker.pick('auto');
      expect(picker.current().approvalMode).toBe('auto');
      expect(picker.current().queuedHookStatusOrder).toBeUndefined();
    });

    it('merges a newer Ask before a delayed Auto reply without pushes', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const gate = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      const picker = approvalPicker(target, async (req) => {
        const reply = await setter.route(req, {}, setter.apply, session);
        if (req.mode === 'auto') {
          committed.resolve();
          await gate.promise;
        }
        return reply;
      });
      const first = picker.pick('auto');
      await committed.promise;
      await picker.pick('ask');
      const order = picker.current().queuedHookStatusOrder;
      gate.resolve();
      await first;
      expect(order).toBe(2);
      expect(picker.current().approvalMode).toBe('ask');
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
    });

    it('keeps the picker pending until the last holder settles', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const hold = hookChat.holdQueuedHookChatForApproval(
        { ...target, mode: 'auto' },
        'ask',
      );
      if (typeof hold !== 'object') throw new Error('Missing hold');
      const applied = Promise.withResolvers<void>();
      const picker = approvalPicker(target, (req) =>
        setter.route(
          req,
          {},
          async (...args) => {
            await setter.apply(...args);
            applied.resolve();
          },
          session,
        ),
      );
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const pick = picker.pick('auto');
        await applied.promise;
        await jest.advanceTimersByTimeAsync(1000);
        const pending = picker.pending();
        const reason = picker.current().queuedMessages[0]?.reason;
        await hold.release();
        await pick;
        expect(pending).toBeDefined();
        await pending;
        expect(reason).toContain('Saving');
        expect(picker.current().approvalMode).toBe('auto');
        expect(picker.current().queuedMessages[0]?.reason).toContain(
          'Waiting for active',
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([true, false])(
      'retries Ask before an older controller forces the hook (storage recovered: %s)',
      async (recovers) => {
        const setter = loadChat(true, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const { target, id } = await waiting();
        setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'auto');
        const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
        const writes = jest
          .spyOn(mockRuntime.hookQueue, 'saveEdit')
          .mockRejectedValueOnce(new Error('Disk full'));
        const picker = approvalPicker(
          target,
          (req) =>
            setter.route(req, {}, setter.apply, session).then(() => undefined),
          true,
          'auto',
        );
        delete picker.current().queuedHookStatusOrder;
        picker.current().pendingAttachments = [{ name: 'notes.txt' }];
        await expect(picker.pick('ask')).rejects.toThrow('Disk full');
        await hookChat.flushPendingQueuedHookChatWrites(target);
        await offerStart();
        expect(mockDaemonCalls).toEqual([]);
        expect((await saved(id)).payload).toMatchObject({
          approvalMode: 'auto',
        });
        const started = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        writes.mockImplementationOnce(async (entry) => {
          started.resolve();
          await gate.promise;
          if (!recovers) throw new Error('Still full');
          await save(entry);
        });
        const beforeLaunch: unknown[] = [];
        mockOnCreate = (): void => {
          const file = join(dir, 'hook-queue', `${id}.json`);
          beforeLaunch.push(JSON.parse(readFileSync(file, 'utf8')));
        };
        Object.assign(mockRuntime.hookQueue, {
          attachedOwnerClient: (): Promise<unknown> =>
            Promise.resolve({
              instruction: (): Promise<{ forced: boolean }> =>
                chatControls.force(id),
            }),
        });
        const force = chatControlsRoute.forceQueuedHookChatInDaemon(id);
        const retrying = await Promise.race([
          started.promise.then(() => true),
          force.then(() => false),
        ]);
        expect(mockDaemonCalls).toEqual([]);
        gate.resolve();
        const result = await force;
        for (const event of mockStartedEvents.slice(1)) {
          if (event.queuedMessage && !event.queuedHookStatusOnly)
            picker.current().pendingAttachments = [];
        }
        expect(retrying).toBe(true);
        expect(picker.current().pendingAttachments).toEqual([
          { name: 'notes.txt' },
        ]);
        expect(result).toEqual({ forced: recovers });
        if (recovers) {
          expect(beforeLaunch).toMatchObject([
            { payload: { approvalMode: 'ask' } },
          ]);
          expect(mockMainRuns).toEqual([
            expect.objectContaining({ approvalMode: 'ask' }),
          ]);
        } else {
          expect(mockDaemonCalls).toEqual([]);
          expect(hookChat.hasQueuedHookChat(target)).toBe(true);
          expect((await saved(id)).payload).toMatchObject({
            approvalMode: 'auto',
          });
        }
      },
    );

    it('leaves no hold when a cold Auto pick cannot save Ask over a saved Ask', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      const writes = jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockRejectedValueOnce(new Error('Disk full'));
      await expect(
        setter.route({ ...target, mode: 'auto' }, {}, setter.apply, session),
      ).rejects.toThrow('Disk full');
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect(writes.mock.calls[0]?.[0].payload).toMatchObject({
        approvalMode: 'ask',
      });
      clearActivity();
      await until(
        () => !hookChat.hasQueuedHookChat(target),
        'the hook to start',
      );
      await finished(id);
      expect(mockMainRuns).toEqual([
        expect.objectContaining({ approvalMode: 'ask' }),
      ]);
    });

    it('leaves no hold after an unsent widening', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const route = editRoute(
        jest.fn().mockRejectedValue(new Error('Not sent')),
      );
      const writes = jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry, options) => {
          await route.queue.saveEdit(entry, options);
        });
      await expect(setter.apply({ ...target, mode: 'auto' })).rejects.toThrow(
        'Not sent',
      );
      route.close();
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect((await chatControls.force(id)).forced).toBe(true);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(mockMainRuns[0]).toMatchObject({ approvalMode: 'ask' });
    });

    it.each([0, 1])(
      'replays passive Plan and preserves pending Plan at order %i',
      async (statusOrder) => {
        const { target } = await waiting();
        const picker = approvalPicker(target, async () => {}, true, 'auto');
        picker.current().pendingAttachments = [{ name: 'notes.txt' }];
        picker.current().planMode = false;
        hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
        await hookChat.flushPendingQueuedHookChatWrites(target);
        if (statusOrder) {
          const hold = hookChat.holdQueuedHookChatForApproval(
            { ...target, mode: 'ask' },
            'auto',
          );
          if (typeof hold !== 'object') throw new Error('Missing hold');
          await hold.release();
        }
        replayPlaceholders(null);
        const event = latestPlaceholder();
        expect(event.queuedMessage?.statusOrder).toBe(statusOrder);
        const pending = approvalPicker(target, async () => {}, true, 'auto');
        pending.current().planMode = false;
        pending.receive(event, true);
        expect(pending.current().planMode).toBe(false);
        expect(pending.current().queuedHookStatusOrder).toBe(statusOrder);
        picker.receive(event, false);
        expect(picker.current().planMode).toBe(true);
        expect(picker.current().pendingAttachments).toEqual([
          { name: 'notes.txt' },
        ]);
      },
    );

    it('retries slow Plan preparation while busy and keeps it through restart', async () => {
      const { target, identity, id } = await waiting();
      const projection = Promise.withResolvers<string>();
      const started = Promise.withResolvers<void>();
      const base = jest.fn(() => projection.promise);
      const instruction = jest.fn().mockResolvedValue({ status: 'saved' });
      const route = editRoute(instruction, undefined, base);
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      const queue: { saveEdit: QueueEdit } = mockRuntime.hookQueue;
      jest
        .spyOn(queue, 'saveEdit')
        .mockImplementation(async (entry, options) => {
          started.resolve();
          const result = await route.queue.saveEdit(entry, options);
          if (result === false) return false as const;
          return save(entry, options);
        });
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
        await started.promise;
        await jest.advanceTimersByTimeAsync(16_000);
        expect(instruction).not.toHaveBeenCalled();
        projection.resolve('/project');
        await jest.advanceTimersByTimeAsync(0);
        await hookChat.flushPendingQueuedHookChatWrites(target);
      } finally {
        jest.useRealTimers();
        route.close();
      }
      expect(base).toHaveBeenCalledTimes(2);
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(mockDaemonCalls).toEqual([]);
      expect((await saved(id)).payload).toMatchObject({ planMode: true });
      expect(await resumedDispatch(identity)).toMatchObject({ planMode: true });
    });
  });

  it('locks the waiting row when the hook retries by itself', async () => {
    const { target } = await waiting('ask');
    const picker = approvalPicker(target, jest.fn());
    const event = confirmedAsk();
    if (!event.queuedMessage) throw new Error('Missing waiting message');
    picker.receive({
      ...event,
      queuedMessage: {
        ...event.queuedMessage,
        reason: "Couldn't start yet. Trying again.",
        forceLocked: true,
      },
    });
    expect(picker.current().queuedMessages).toMatchObject([
      { reason: "Couldn't start yet. Trying again.", forceLocked: true },
    ]);
  });

  describe('waiting hook handoff', () => {
    const session = (): ApprovalRoute.DaemonApprovalRulesSessionClient => ({
      manifest: { has: (): boolean => true },
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn().mockResolvedValue({}),
    });

    it.each(['final reply', 'late Ask push'])(
      'keeps canonical Auto across a cold launch with a %s',
      async (delivery) => {
        const setter = loadChat(false, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const { target, id } = await waiting('ask');
        expect(
          setter.live.getLiveApprovalMode('p', 'w', target.chatId),
        ).toBeUndefined();
        const daemon = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const reply =
          Promise.withResolvers<void | SharedTypes.ApprovalModeSetResponse>();
        const deliver = Promise.withResolvers<void>();
        const picker = approvalPicker(target, async (req) => {
          const result = await setter.route(req, {}, setter.apply, () =>
            Promise.resolve({
              ...session(),
              instruction: jest.fn().mockImplementation(async () => {
                daemon.resolve();
                await resume.promise;
                return {};
              }),
            }),
          );
          reply.resolve(result);
          await deliver.promise;
          return result;
        });
        const pick = picker.pick('auto');
        await daemon.promise;
        const ask = latestPlaceholder();
        expect(ask.queuedMessage?.statusOrder).toBe(1);
        mockRendererAvailable = false;
        clearActivity();
        await finished(id);
        const created = mockDaemonCalls.find(
          ({ operation }) => operation === 'core.chat.create',
        );
        expect(created?.params.action).toMatchObject({
          tabId: target.chatId,
          approvalMode: 'ask',
        });
        picker.canonical({ type: 'tab.upserted', tab: ask.tab });
        mockTabCommand.mockResolvedValueOnce({ outcome: 'applied' });
        resume.resolve();
        const result = await reply.promise;
        expect(mockTabCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            command: {
              type: 'chat.set_approval_mode',
              tabId: target.chatId,
              approvalMode: 'auto',
            },
          }),
        );
        expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
          'auto',
        );
        picker.canonical({
          type: 'tab.metadata_patched',
          tabId: target.chatId,
          patch: { approvalMode: 'auto' },
        });
        expect(picker.current().approvalMode).toBe('auto');
        if (delivery === 'late Ask push') picker.receive(ask);
        const beforeReply = picker.current().approvalMode;
        deliver.resolve();
        await pick;
        if (delivery === 'final reply') {
          expect(
            result?.queuedHookStatus?.approvalMode ?? result?.chatApprovalMode,
          ).toBe('auto');
          expect(result?.chatApprovalMode).toBe('auto');
          expect(result?.queuedHookStatus).toBeUndefined();
        } else {
          expect(beforeReply).toBe('auto');
        }
        expect(picker.current().approvalMode).toBe('auto');
        expect(picker.current().queuedMessages[0]?.reason).not.toContain(
          'Saving approval mode',
        );
        expect(mockMainRuns).toHaveLength(1);
      },
    );

    it('accepts a saved thinking change after local confirmation without an echo', async () => {
      const { target, id } = await waiting();
      const picker = approvalPicker(target, async () => {}, true, 'auto');
      const setLevel = async (
        level: SharedTypes.ThinkingLevel,
      ): Promise<void> => {
        hookChat.updateQueuedHookChatThinkingLevel({ ...target, level });
        await hookChat.flushPendingQueuedHookChatWrites(target);
        expect((await saved(id)).payload).toMatchObject({
          thinkingLevel: level,
        });
      };
      await setLevel('low');
      replayPlaceholders(null);
      const low = latestPlaceholder();
      picker.receive(low, false);
      picker.current().pendingAttachments = [{ name: 'notes.txt' }];
      const finish = picker.beginThinking();
      const tab = picker.current();
      tab.thinkingLevel = 'medium';
      tab.modelConfig = { ...tab.modelConfig, thinkingLevel: 'medium' };
      picker.receive(low, false);
      expect(picker.current().thinkingLevel).toBe('medium');
      await setLevel('medium');
      finish();
      await setLevel('high');
      replayPlaceholders(null);
      picker.receive(latestPlaceholder(), false);
      expect(picker.current().thinkingLevel).toBe('high');
      expect(picker.current().modelConfig?.thinkingLevel).toBe('high');
      expect(picker.current().pendingAttachments).toEqual([
        { name: 'notes.txt' },
      ]);
    });

    it.each(['refused', 'accepted'])(
      'saves slow Plan once when the approval check is %s',
      async (outcome) => {
        const setter = loadChat(false, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const { target, identity, id } = await waiting('ask');
        setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
        const projection = Promise.withResolvers<string>();
        const preparing = Promise.withResolvers<void>();
        const base = jest.fn(() => {
          preparing.resolve();
          return projection.promise;
        });
        const instruction = jest.fn().mockResolvedValue({ status: 'saved' });
        const route = editRoute(instruction, undefined, base);
        const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
        const queue: { saveEdit: QueueEdit } = mockRuntime.hookQueue;
        jest
          .spyOn(queue, 'saveEdit')
          .mockImplementation(async (entry, options) => {
            if ((await route.queue.saveEdit(entry, options)) === false)
              return false as const;
            return save(entry, options);
          });
        const check = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<void>();
        mockTabCommand.mockImplementationOnce(async () => {
          check.resolve();
          await answer.promise;
          return { outcome: outcome === 'refused' ? 'refused' : 'not_found' };
        });
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
          hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
          await preparing.promise;
          await jest.advanceTimersByTimeAsync(14_000);
          expect(base).toHaveBeenCalledTimes(1);
          const change = setter.route(
            { ...target, mode: 'full-access' },
            {},
            setter.apply,
            () => Promise.resolve(session()),
          );
          await check.promise;
          await jest.advanceTimersByTimeAsync(2_000);
          projection.resolve('/project');
          await jest.advanceTimersByTimeAsync(0);
          expect(base).toHaveBeenCalledTimes(1);
          expect(instruction).not.toHaveBeenCalled();
          answer.resolve();
          if (outcome === 'refused')
            await expect(change).rejects.toThrow('waiting chat check failed');
          else await change;
          await hookChat.flushPendingQueuedHookChatWrites(target);
        } finally {
          jest.useRealTimers();
          route.close();
        }
        expect(base).toHaveBeenCalledTimes(2);
        expect(instruction).toHaveBeenCalledTimes(1);
        expect(mockDaemonCalls).toEqual([]);
        expect((await saved(id)).payload).toMatchObject({
          planMode: true,
          approvalMode: outcome === 'refused' ? 'ask' : 'full-access',
        });
        expect(await resumedDispatch(identity)).toMatchObject({
          planMode: true,
        });
      },
    );
  });

  describe('waiting hook approval feedback', () => {
    it('saves only the newest of three picks behind Plan from every confirmed mode', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      type Mode = SharedTypes.ApprovalMode;
      const modes: Mode[] = ['ask', 'auto', 'full-access'];
      const sequences = modes.flatMap((first) =>
        modes.flatMap((second) =>
          modes.map((last) => [first, second, last] as const),
        ),
      );
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      for (const confirmed of modes) {
        const { target, id } = await waiting(confirmed);
        const live = (): Mode | undefined =>
          setter.live.getLiveApprovalMode('p', 'w', target.chatId);
        for (const picks of sequences) {
          const last = picks[2];
          for (const fail of [false, true]) {
            await hookChat.updateQueuedHookChatApprovalMode({
              ...target,
              mode: confirmed,
            });
            setter.live.setLiveApprovalMode('p', 'w', target.chatId, confirmed);
            const { started, gate, writes } = pauseSave();
            hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
            await started;
            let ceiling = confirmed;
            const violations: unknown[] = [];
            const checkLive = (): void => {
              const mode = live();
              if (!mode || modes.indexOf(mode) > modes.indexOf(ceiling))
                violations.push({ mode, ceiling });
            };
            const unsubscribe =
              setter.live.onApprovalAuthorityRevision(checkLive);
            const failure = new Error('Approval save failed');
            writes.mockImplementationOnce(async (entry) => {
              checkLive();
              if (fail) throw failure;
              await save(entry);
              ceiling = last;
            });
            const sent: Mode[] = [];
            const { pick, shown, receive } = approvalPicker(
              target,
              (req) => {
                sent.push(req.mode);
                return setter.apply(req);
              },
              true,
              confirmed,
            );
            const replies: Promise<void>[] = [];
            for (const mode of picks) {
              if (modes.indexOf(mode) < modes.indexOf(ceiling)) ceiling = mode;
              replies.push(pick(mode));
              await new Promise<void>((resolve) => setImmediate(resolve));
              checkLive();
            }
            const beforeRelease = {
              sent: sent.slice(),
              shown: shown.slice(),
              live: live(),
            };
            const restricted = ceiling;
            gate.resolve();
            const results = await Promise.allSettled(replies);
            await hookChat.flushPendingQueuedHookChatWrites(target);
            unsubscribe();
            const attempted = writes.mock.calls.map(
              ([entry]) =>
                z.object({ approvalMode: z.string() }).parse(entry.payload)
                  .approvalMode,
            );
            writes.mockRestore();
            const context = { confirmed, picks, fail };
            expect({ ...context, beforeRelease }).toEqual({
              ...context,
              beforeRelease: { sent: picks, shown: [], live: restricted },
            });
            expect({ ...context, violations }).toEqual({
              ...context,
              violations: [],
            });
            expect(attempted).toEqual(
              fail && modes.indexOf(last) > modes.indexOf(restricted)
                ? [confirmed, last, restricted]
                : [confirmed, last],
            );
            expect(live()).toBe(fail ? restricted : last);
            if (!fail) receive(latestPlaceholder());
            expect(shown).toEqual(fail ? [] : [last]);
            expect(results).toEqual([
              { status: 'fulfilled', value: undefined },
              { status: 'fulfilled', value: undefined },
              fail
                ? { status: 'rejected', reason: failure }
                : { status: 'fulfilled', value: undefined },
            ]);
            expect((await saved(id)).payload).toMatchObject({
              planMode: true,
              approvalMode: fail
                ? attempted.length === 3
                  ? restricted
                  : confirmed
                : last,
            });
          }
        }
      }
    });

    it('never saves Full access over a re-picked Auto', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { id, target } = await waiting('auto');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'auto');
      const { started, gate, writes } = pauseSave();
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await started;
      const { pick, shown, receive } = approvalPicker(
        target,
        (req) => setter.apply(req),
        true,
        'auto',
      );
      const first = pick('full-access');
      await new Promise<void>((resolve) => setImmediate(resolve));
      const last = pick('auto');
      await new Promise<void>((resolve) => setImmediate(resolve));
      gate.resolve();
      await Promise.all([first, last]);
      const modes = writes.mock.calls.map(
        ([entry]) =>
          z.object({ approvalMode: z.string() }).parse(entry.payload)
            .approvalMode,
      );
      expect(modes).not.toContain('full-access');
      expect(modes).toEqual(['auto', 'auto']);
      receive(latestPlaceholder());
      expect(shown).toEqual(['auto']);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'auto' });
    });

    it('keeps a same-turn Ask live until a later widening is saved', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target } = await waiting('auto');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'auto');
      const { started, gate, writes } = pauseSave();
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await started;
      const session = {
        manifest: { has: (): boolean => true },
        signal: new AbortController().signal,
        query: jest.fn(),
        instruction: jest.fn().mockResolvedValue({}),
      };
      const { pick, shown, receive } = approvalPicker(
        target,
        (req) =>
          setter.route(req, {}, setter.apply, () => Promise.resolve(session)),
        true,
        'auto',
      );
      const pending = Promise.all([pick('ask'), pick('full-access')]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const beforeSave = setter.live.getLiveApprovalMode(
        'p',
        'w',
        target.chatId,
      );
      gate.resolve();
      await pending;
      expect(beforeSave).toBe('ask');
      expect(writes.mock.calls.map(([entry]) => entry.payload)).toMatchObject([
        { approvalMode: 'auto' },
        { approvalMode: 'full-access' },
      ]);
      receive(latestPlaceholder());
      expect(shown).toEqual(['full-access']);
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'full-access',
      );
    });

    it.each([true, false])(
      'settles a follow-up with the replacement before a discarded reply (failure: %s)',
      async (fail) => {
        const first = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        const { target } = await waiting('ask');
        const failure = new Error('Could not save Ask');
        const { pick, shown, pending, receive } = approvalPicker(
          target,
          ({ mode }) => {
            if (mode === 'auto') {
              started.resolve();
              return first.promise;
            }
            return fail ? Promise.reject(failure) : Promise.resolve();
          },
        );
        const old = pick('auto');
        await started.promise;
        const send = pending();
        if (!send) throw new Error('Missing approval waiter');
        const outcome: unknown[] = [];
        void send.then(
          () => outcome.push('accepted'),
          (error: unknown) => outcome.push(error),
        );
        const latest = pick('ask');
        if (fail) await expect(latest).rejects.toBe(failure);
        else {
          await latest;
          receive(confirmedAsk());
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        const beforeReply = outcome.slice();
        if (fail) {
          first.reject(new Error('Late refusal'));
          await old;
        }
        expect(beforeReply).toHaveLength(1);
        expect(beforeReply).toEqual([fail ? failure : 'accepted']);
        expect(outcome).toEqual(beforeReply);
        expect(shown).toEqual(fail ? [] : ['ask']);
      },
    );

    it('shows a standalone Plan timeout through replay until a full retry', async () => {
      const { id, target } = await waiting();
      const writes = jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockRejectedValueOnce(new Error('Queue edit timed out'));
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await hookChat.flushPendingQueuedHookChatWrites(target);
      const reason = mockStartedEvents.at(-1)?.queuedMessage?.reason;
      expect(reason).toContain("Couldn't save Plan");
      expect(reason).toContain('try again');
      expect((await saved(id)).payload).toMatchObject({ planMode: false });
      replayPlaceholders(null);
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toBe(reason);
      expect(mockStartedEvents.at(-1)?.tab).toMatchObject({ planMode: true });
      hookChat.updateQueuedHookChatThinkingLevel({
        ...target,
        level: 'medium',
      });
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect(writes).toHaveBeenCalledTimes(2);
      expect((await saved(id)).payload).toMatchObject({
        planMode: true,
        approvalMode: 'auto',
      });
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
        'Waiting for active',
      );
    });

    it('expires a silent attachment without sending the edit or an undo', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const opening = Promise.withResolvers<void>();
      const attached = Promise.withResolvers<{ close: () => void }>();
      const instruction = jest.fn().mockResolvedValue({ status: 'saved' });
      const route = editRoute(instruction, () => {
        opening.resolve();
        return attached.promise;
      });
      const writes = jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementation(async (entry, options) => {
          jest.useFakeTimers();
          await route.queue.saveEdit(entry, options);
        });
      let outcome = 'pending';
      const result = setter.apply({ ...target, mode: 'auto' }).then(
        () => {
          outcome = 'confirmed';
        },
        () => {
          outcome = 'rejected';
        },
      );
      try {
        await Promise.race([opening.promise, result]);
        await jest.advanceTimersByTimeAsync(15_000);
        expect(outcome).toBe('rejected');
      } finally {
        attached.resolve({ close: jest.fn() });
        await result;
        await jest.advanceTimersByTimeAsync(0);
        jest.useRealTimers();
        route.close();
      }
      expect(instruction).not.toHaveBeenCalled();
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'ask',
      );
    });

    it('never sends Auto when the same window chooses Ask behind Plan', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { id, target } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const { started, gate, writes } = pauseSave();
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await started;
      const scheduled = Promise.withResolvers<void>();
      const update = hookChat.updateQueuedHookChatApprovalMode;
      jest
        .spyOn(hookChat, 'updateQueuedHookChatApprovalMode')
        .mockImplementationOnce((...args) => {
          const pending = update(...args);
          scheduled.resolve();
          return pending;
        });
      const setMode = jest.fn((req: SharedTypes.ApprovalModeSetRequest) =>
        setter.apply(req),
      );
      const { pick, shown, receive } = approvalPicker(target, setMode);
      const widening = pick('auto');
      await Promise.race([scheduled.promise, widening]);
      const restriction = pick('ask');
      await new Promise<void>((resolve) => setImmediate(resolve));
      const beforeRelease = setMode.mock.calls.map(([req]) => req.mode);
      const early = shown.slice();
      gate.resolve();
      await Promise.all([widening, restriction]);
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect(
        writes.mock.calls.map(
          ([entry]) =>
            z.object({ approvalMode: z.string() }).parse(entry.payload)
              .approvalMode,
        ),
      ).not.toContain('auto');
      expect(beforeRelease).toEqual(['auto', 'ask']);
      expect(early).toEqual([]);
      receive(latestPlaceholder());
      expect(shown).toEqual(['ask']);
      expect((await saved(id)).payload).toMatchObject({
        planMode: true,
        approvalMode: 'ask',
      });
    });

    it.each([true, false])(
      'drops queued choices and stale replies only for a waiting hook (waiting: %s)',
      async (waitingHook) => {
        const first = Promise.withResolvers<void>();
        const dispatched = Promise.withResolvers<void>();
        const sent: SharedTypes.ApprovalMode[] = [];
        const { target } = await waiting('ask');
        const { pick, shown, receive } = approvalPicker(
          target,
          async ({ mode }) => {
            sent.push(mode);
            if (sent.length === 1) {
              dispatched.resolve();
              await first.promise;
            }
          },
          waitingHook,
        );
        const auto = pick('auto');
        await dispatched.promise;
        const wider = pick('full-access');
        const ask = pick('ask');
        await new Promise<void>((resolve) => setImmediate(resolve));
        const beforeReply = sent.slice();
        if (waitingHook) receive(confirmedAsk());
        first.resolve();
        await Promise.all([auto, wider, ask]);
        expect(beforeReply).toEqual(waitingHook ? ['auto', 'ask'] : ['auto']);
        expect(sent).toEqual(
          waitingHook ? ['auto', 'ask'] : ['auto', 'full-access', 'ask'],
        );
        expect(shown).toEqual(waitingHook ? ['ask'] : sent);
      },
    );

    it('marks settings pending when an older daemon refuses the protected edit', async () => {
      const { id, target } = await waiting();
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      const instruction = jest.fn(
        (_name: string, params: Record<string, unknown>) => {
          if ('limitToSavedApprovalMode' in params)
            return Promise.reject(new Error('Unexpected field'));
          return Promise.resolve({ status: 'saved' });
        },
      );
      const route = editRoute(instruction);
      const writes = jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry) => {
          await save(entry);
          throw new Error('Lost Ask reply');
        })
        .mockImplementationOnce(async (entry, options) => {
          await route.queue.saveEdit(entry, options);
        });
      await expect(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
      ).rejects.toThrow('Lost Ask reply');
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await hookChat.flushPendingQueuedHookChatWrites(target);
      route.close();
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction.mock.calls[0]?.[1]).toMatchObject({
        limitToSavedApprovalMode: true,
        payload: { planMode: true },
      });
      expect(writes).toHaveBeenCalledTimes(2);
      expect((await saved(id)).payload).toMatchObject({
        approvalMode: 'ask',
        planMode: false,
      });
      const reason = mockStartedEvents.at(-1)?.queuedMessage?.reason;
      expect(reason).toContain("Couldn't save the approval mode or Plan");
      expect(reason).toContain('pending changes');
      expect(reason).toContain('Choose Ask again');
      replayPlaceholders(null);
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toBe(reason);
      expect(await chatControls.force(id)).toEqual({ forced: false });
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      writes.mockImplementationOnce(async (entry) => {
        started.resolve();
        await gate.promise;
        await save(entry);
      });
      const retry = hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'ask',
      });
      await started.promise;
      const duringRetry = mockStartedEvents.at(-1)?.queuedMessage?.reason;
      gate.resolve();
      await retry;
      expect(duringRetry).toBe(reason);
      expect((await saved(id)).payload).toMatchObject({
        approvalMode: 'ask',
        planMode: true,
      });
      expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toContain(
        'Waiting for active',
      );
    });

    it('expires a silent queue edit and rolls back a possibly saved Auto', () =>
      silentEdit(false));

    it('expires a sent edit when the clock steps back after deadline construction', () =>
      silentEdit(true));

    async function silentEdit(stepBack: boolean): Promise<void> {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { id, target } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const hello = Promise.withResolvers<CanopyJsonRpcMessage>();
      const silent = Promise.withResolvers<CanopyJsonRpcMessage>();
      const sent = Promise.withResolvers<void>();
      const controller = new AbortController();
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
          signal: controller.signal,
          receive: jest
            .fn()
            .mockReturnValueOnce(hello.promise)
            .mockReturnValue(silent.promise),
          send(message, options): Promise<void> {
            if ('method' in message && 'id' in message) {
              if (message.method === 'core.runtime.initialize') {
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
                    capabilities: {
                      operations: ['core.initiatedWork.queue.edit'],
                      events: [],
                      streams: [],
                    },
                    limits: {},
                    authentication: { required: false, methods: [] },
                  },
                });
              } else if (message.method === 'core.initiatedWork.queue.edit') {
                options?.beforeWrite?.();
                sent.resolve();
              }
            }
            return Promise.resolve();
          },
          openChannel: jest.fn(),
          onChannel: jest.fn(),
          close(): void {
            controller.abort();
            silent.reject(new Error('Closed'));
          },
        },
      });
      const route = editRoute(
        (...args: Parameters<typeof client.instruction>) => {
          if (stepBack) jest.setSystemTime(Date.now() - 60_000);
          return client.instruction(...args);
        },
      );
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      let outcome = 'pending';
      const writes = jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry, options) => {
          await save(entry);
          jest.useFakeTimers();
          try {
            await route.queue.saveEdit(entry, options);
            outcome = 'confirmed';
          } catch (error) {
            outcome = 'rejected';
            throw error;
          }
        });
      const result = Promise.allSettled([
        setter.apply({ ...target, mode: 'auto' }),
      ]);
      try {
        const handedOff = await Promise.race([
          sent.promise.then(() => true),
          result.then(() => false),
        ]);
        expect(handedOff).toBe(true);
        await jest.advanceTimersByTimeAsync(16_000);
        expect(outcome).toBe('rejected');
      } finally {
        jest.useRealTimers();
        route.close();
        await client.close();
        await result;
      }
      expect(writes).toHaveBeenCalledTimes(2);
      expect(await result).toMatchObject([
        {
          status: 'rejected',
          reason: { payload: { kind: 'deadline_exceeded' } },
        },
      ]);
      expect(writes.mock.calls.map(([entry]) => entry.payload)).toMatchObject([
        { approvalMode: 'auto' },
        { approvalMode: 'ask' },
      ]);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      await setter.apply({ ...target, mode: 'ask' });
      expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
        'ask',
      );
    }
  });

  describe('waiting hook approval ordering', () => {
    it('never sends Auto when a second caller chooses Ask during the tab command', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { target, id } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const writes = jest.spyOn(mockRuntime.hookQueue, 'saveEdit');
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      mockTabCommand.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return { outcome: 'not_found' };
      });
      const session = {
        manifest: { has: (): boolean => true },
        signal: new AbortController().signal,
        query: jest.fn(),
        instruction: jest.fn().mockResolvedValue({}),
      };
      const connect =
        (): Promise<ApprovalRoute.DaemonApprovalRulesSessionClient> =>
          Promise.resolve(session);
      const first = setter.route(
        { ...target, mode: 'auto' },
        {},
        setter.apply,
        connect,
      );
      await started.promise;
      const second = setter.route(
        { ...target, mode: 'ask' },
        {},
        setter.apply,
        connect,
      );
      gate.resolve();
      const results = await Promise.allSettled([first, second]);
      expect(results).toMatchObject([
        { status: 'rejected', reason: { payload: { kind: 'conflict' } } },
        { status: 'fulfilled' },
      ]);
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      const sentModes = writes.mock.calls.map(
        ([entry]) =>
          z.object({ approvalMode: z.string() }).parse(entry.payload)
            .approvalMode,
      );
      expect(sentModes).not.toContain('auto');
      expect(sentModes).toContain('ask');
    });

    it('checks pairing again when a widening reaches the front of the write queue', async () => {
      const setter = loadChat(false, true);
      if (!setter) throw new Error('Missing approval mode setter');
      const { id, target } = await waiting('ask');
      setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
      const { started, gate, writes } = pauseSave();
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await started;
      const scheduled = Promise.withResolvers<void>();
      const update = hookChat.updateQueuedHookChatApprovalMode;
      jest
        .spyOn(hookChat, 'updateQueuedHookChatApprovalMode')
        .mockImplementationOnce((...args) => {
          const pending = update(...args);
          scheduled.resolve();
          return pending;
        });
      let paired = true;
      const change = setter.apply(
        { ...target, mode: 'auto' },
        { commitGuard: () => paired },
      );
      await scheduled.promise;
      paired = false;
      gate.resolve();
      await expect(change).rejects.toThrow('Remote pairing ended');
      expect(
        writes.mock.calls.map(([entry]) => entry.payload),
      ).not.toContainEqual(expect.objectContaining({ approvalMode: 'auto' }));
      expect((await saved(id)).payload).toMatchObject({
        approvalMode: 'ask',
        planMode: true,
      });
    });

    it('keeps a saved Ask on a plan edit after losing the approval reply', async () => {
      const { id, target } = await waiting();
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry) => {
          await save(entry);
          throw new Error('Lost Ask reply');
        });
      await expect(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
      ).rejects.toThrow('Lost Ask reply');
      expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
      hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
      await hookChat.flushPendingQueuedHookChatWrites(target);
      expect((await saved(id)).payload).toMatchObject({
        approvalMode: 'ask',
        planMode: true,
      });
      replayPlaceholders(null);
      expect(mockStartedEvents.at(-1)?.tab).toMatchObject({
        approvalMode: 'auto',
      });
      expect(await chatControls.force(id)).toEqual({ forced: false });
    });

    it.each(['auto', 'ask'] as const)(
      'rolls a failed Full access save back to %s on a waiting Auto row',
      async (expected) => {
        const setter = loadChat(false, true);
        if (!setter) throw new Error('Missing approval mode setter');
        const { target, id } = await waiting();
        expect(
          setter.live.getLiveApprovalMode('p', 'w', target.chatId),
        ).toBeUndefined();
        if (expected === 'ask')
          setter.live.setLiveApprovalMode('p', 'w', target.chatId, 'ask');
        jest
          .spyOn(mockRuntime.hookQueue, 'saveEdit')
          .mockRejectedValueOnce(new Error('Full access save failed'));
        const previous = jest.fn();
        await expect(
          setter.apply(
            { ...target, mode: 'full-access' },
            { onPreviousMode: previous },
          ),
        ).rejects.toThrow('Full access save failed');
        const mode = z
          .object({ approvalMode: z.string() })
          .parse((await saved(id)).payload).approvalMode;
        expect(mode).toBe(expected);
        expect(previous).toHaveBeenCalledWith(expected);
        expect(setter.live.getLiveApprovalMode('p', 'w', target.chatId)).toBe(
          expected,
        );
        replayPlaceholders(null);
        expect(mockStartedEvents.at(-1)?.tab).toMatchObject({
          approvalMode: expected,
        });
      },
    );
  });

  async function omitSavedAccount(
    identity: HookChatModule.HookChatLaunchIdentity,
  ): Promise<void> {
    const path = join(dir, 'hook-queue', queueId(identity) + '.json');
    const entry = z
      .object({ payload: z.record(z.string(), z.json()) })
      .passthrough()
      .parse(JSON.parse(await readFile(path, 'utf8')));
    delete entry.payload.executionContext;
    await writeFile(path, JSON.stringify(entry));
  }

  it.each(['its account changed', 'it was paused', 'it was removed'] as const)(
    'refuses a recovered hook that waited for a busy worktree when %s',
    async (change) => {
      mainPromptHarness.useMainRoute();
      const identity = await queued();
      await restart();
      if (change === 'its account changed') {
        const account = 'org:0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11';
        await ownProject(account);
        todayIs({ ...hookAction(), executionContext: account });
      } else if (change === 'it was paused')
        jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
          authority: 'ok',
          worktrees: [
            { ...legacyRow, uuid: 'w', pausedHookKeys: ['project:pr:create'] },
          ],
        });
      else
        jest.mocked(resolveHookForRun).mockResolvedValue({
          cwd: '/project',
          workspaceId: 'p',
          repoStorageKey: 'project',
          hook: null,
        });
      clearActivity();
      await until(async () =>
        ['failed', 'completed'].includes(
          (await queueOperation(queueId(identity))).status,
        ),
      );
      expect(mockDaemonCalls).toEqual([]);
      expect((await queueOperation(queueId(identity))).status).toBe('failed');
      await until(
        () => mockRemovedEvents.length === 1,
        'the refusal to be shown',
      );
      expect(await Promise.all(mockRemovalStatuses)).toEqual(['failed']);
    },
  );

  it('keeps the stored terminal account when the saved binding is omitted and the action changed', async () => {
    mainPromptHarness.useMainRoute();
    clearActivity();
    const account = 'org:0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11';
    const model = 'claude-sonnet-4-6';
    const identity = await runIdentity();
    const chat = chatId(identity);
    mockPreferences = {
      ...mockPreferences,
      defaultChatInterfaceMode: 'claude-code',
    };
    const send = 'core.chat.message.send';
    mockFault = { operation: send, kind: 'dies_before', times: 1 };
    void mainPromptHarness
      .launchHookChat(identity, { model, executionContext: account })
      .catch(() => undefined);
    const sends = (): number =>
      mockDaemonCalls.filter(({ operation }) => operation === send).length;
    await until(() => sends() === 1);
    expect(mockStoredAccounts.get(chat)).toBe(account);
    await omitSavedAccount(identity);
    todayIs({ ...hookAction(), model, executionContext: 'personal' });
    mainPromptHarness.holdWorktree();
    await restart();
    mockWorkOwners.set(chat, account);
    clearActivity();
    await until(() => mockRemovedEvents.length === 1, 'the refusal');
    expect(await Promise.all(mockRemovalStatuses)).toEqual(['failed']);
    expect(mockStoredAccounts.get(chat)).toBe(account);
    expect(mockWorkOwners.get(chat)).toBe(account);
    expect(sends()).toBe(1);
    expect(mockTerminalLaunches).toEqual([]);
  });

  it.each(['personal', 'org:0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11'])(
    'recovers an omitted account from the checked action (%s)',
    async (account) => {
      mainPromptHarness.useMainRoute();
      const action = hookAction();
      if (account !== 'personal') action.executionContext = account;
      await ownProject(account);
      const identity = await queued(action);
      await omitSavedAccount(identity);
      await restart();
      clearActivity();
      await finished(queueId(identity));
      expect(mockMainDispatches).toMatchObject([{ account, owner: account }]);
    },
  );

  it('refuses a conflicting saved account before creating a hook chat', async () => {
    mainPromptHarness.useMainRoute();
    const identity = await queued();
    await editSaved(identity, {
      executionContext: 'org:0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11',
    });
    await restart();
    clearActivity();
    await until(async () =>
      ['completed', 'failed'].includes(
        (await queueOperation(queueId(identity))).status,
      ),
    );
    expect(await queueOperation(queueId(identity))).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.invalidated' },
    });
    expect(mockDaemonCalls).toEqual([]);
    expect(mockMainDispatches).toEqual([]);
  });

  it(
    'a saved file raised to full-access resumes in the mode the hook would get now',
    async () => {
      const identity = await queued();
      await editSaved(identity, { approvalMode: 'full-access' });
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'ask',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a hook whose action now names a stricter mode resumes in that mode',
    async () => {
      autoByDefault();
      const identity = await queued();
      expect((await saved(queueId(identity))).payload).toMatchObject({
        approvalMode: 'auto',
      });
      todayIs(hookAction({ approvalMode: 'ask' }));
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'ask',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that lowers the mode keeps the lower mode',
    async () => {
      autoByDefault();
      const identity = await queued();
      await editSaved(identity, { approvalMode: 'ask' });
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'ask',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'an unedited queued hook chat resumes in its prepared mode',
    async () => {
      autoByDefault();
      const identity = await queued();
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'auto',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that adds plugins resumes with only those the hook selects now',
    async () => {
      const identity = await queued(
        hookAction({ pluginSelections: keptPlugins }),
      );
      await editSaved(identity, {
        pluginSelections: { ...keptPlugins, collectionIds: ['kept', 'added'] },
      });
      expect(await resumedDispatch(identity)).toMatchObject({
        pluginSelections: { collectionIds: ['kept'] },
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that drops a plugin keeps it dropped',
    async () => {
      const identity = await queued(
        hookAction({ pluginSelections: keptPlugins }),
      );
      await editSaved(identity, {
        pluginSelections: { ...keptPlugins, collectionIds: [] },
      });
      expect(await resumedDispatch(identity)).not.toHaveProperty(
        'pluginSelections',
      );
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that grants deferred tools resumes without that grant',
    async () => {
      const identity = await queued();
      await editSaved(identity, { deferredToolsAllowed: true });
      expect(
        (await resumedDispatch(identity)).deferredToolsAllowed,
      ).toBeUndefined();
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that refuses deferred tools keeps the refusal',
    async () => {
      const identity = await queued();
      await editSaved(identity, { deferredToolsAllowed: false });
      expect(await resumedDispatch(identity)).toMatchObject({
        chatId: chatId(identity),
        deferredToolsAllowed: false,
      });
      expect(startedChats()).toEqual([]);
      expect(
        mockDaemonCalls.find(
          ({ operation }) => operation === 'core.chat.create',
        )?.params.action,
      ).toMatchObject({ deferredToolsAllowed: false });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file naming another worktree than its record is not run',
    async () => {
      const identity = await queued();
      await editSaved(identity, { worktreeId: 'w2' });
      await restart();
      clearActivity();
      await until(async () => {
        const { status } = await queueOperation(queueId(identity));
        return status === 'completed' || status === 'failed';
      }, 'the edited queued hook chat to settle');
      expect(await queueOperation(queueId(identity))).toMatchObject({
        status: 'failed',
        error: {
          code: 'core.initiatedWork.hookQueue.invalidated',
          message:
            "This queued hook chat's saved details do not match its record, so it was not run.",
        },
      });
      expect(mockDaemonCalls).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'an unedited queued hook chat keeps a plugin its prompt references',
    async () => {
      mockReferencedPluginSelections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [
          {
            kind: 'plugin',
            marketplaceId: 'team-market',
            pluginName: 'reviewer',
          },
        ],
      };
      const identity = await queued();
      const { pluginSelections } = await resumedDispatch(identity);
      expect(stableStringify(pluginSelections)).toBe(
        stableStringify({
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [
            { marketplaceId: 'team-market', pluginName: 'reviewer' },
          ],
          mcpServerRefs: [],
          mcpHttpAuthPreferences: [],
        }),
      );
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    "a hook chat queued under a worktree's old ID keeps its authority after the UUID switch",
    async () => {
      autoByDefault();
      mockReferencedPluginSelections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [
          {
            kind: 'plugin',
            marketplaceId: 'team-market',
            pluginName: 'reviewer',
          },
        ],
      };
      const identity = await queued();
      const listPath = writeLegacyWorktreeRow();
      try {
        await restart();
        clearActivity();
        await until(async () => {
          const { status } = await queueOperation(queueId(identity));
          return status === 'completed' || status === 'failed';
        }, 'the queued hook chat to settle');
        const { status, error } = await queueOperation(queueId(identity));
        expect({ status, message: error?.message }).toEqual({
          status: 'completed',
          message: undefined,
        });
        expect(mockPromptWorktreeIds[mockPromptWorktreeIds.length - 1]).toBe(
          LEGACY_UUID,
        );
        expect(mockMainRuns).toHaveLength(1);
        expect(mockMainRuns[0]).toMatchObject({
          worktreeId: LEGACY_UUID,
          approvalMode: 'auto',
          pluginSelections: {
            pluginRefs: [
              { marketplaceId: 'team-market', pluginName: 'reviewer' },
            ],
          },
        });
      } finally {
        rmSync(listPath, { force: true });
      }
    },
    RESTART_CASE_TIMEOUT_MS,
  );
});

describe('Run now on a waiting hook', () => {
  async function waitingForRunNow(): Promise<{
    identity: HookChatModule.HookChatLaunchIdentity;
    id: string;
    force: jest.Mock<Promise<{ forced: boolean }>, []>;
    replied: Promise<void>;
  }> {
    loadChat(true);
    const identity = await runIdentity();
    await launch(identity);
    const id = queueId(identity);
    const replied = Promise.withResolvers<void>();
    const force = jest.fn<Promise<{ forced: boolean }>, []>(async () => {
      const result = await chatControls.force(id);
      replied.resolve();
      return result;
    });
    Object.assign(mockRuntime.hookQueue, {
      attachedOwnerClient: (): Promise<unknown> =>
        Promise.resolve({ instruction: force }),
    });
    return { identity, id, force, replied: replied.promise };
  }
  function pauseStart(): {
    gate: PromiseWithResolvers<void>;
    reached: Promise<void>;
  } {
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const mark = mockRuntime.hookQueue.markStarting.bind(mockRuntime.hookQueue);
    jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockImplementationOnce(async (operationId) => {
        reached.resolve();
        await gate.promise;
        return mark(operationId);
      });
    return { gate, reached: reached.promise };
  }

  it('gives two presses the result of the one start', async () => {
    const { identity, id, force } = await waitingForRunNow();
    const { gate, reached } = pauseStart();
    const presses = [
      chatControlsRoute.forceQueuedHookChatInDaemon(id),
      chatControlsRoute.forceQueuedHookChatInDaemon(id),
    ];
    await reached;
    gate.resolve();
    expect(await Promise.all(presses)).toEqual([
      { forced: true },
      { forced: true },
    ]);
    expect(force).toHaveBeenCalledTimes(1);
    expect(startedChats()).toEqual([chatId(identity)]);
  });

  it.each([true, false])(
    'reports a start the queue already began (starts: %s)',
    async (starts) => {
      const { identity, id, replied } = await waitingForRunNow();
      const { gate, reached } = pauseStart();
      clearActivity();
      await reached;
      const press = chatControlsRoute.forceQueuedHookChatInDaemon(id);
      await replied;
      if (starts) gate.resolve();
      else gate.reject(new Error('Writer unavailable'));
      expect(await press).toEqual({ forced: starts });
      expect(startedChats()).toEqual(starts ? [chatId(identity)] : []);
    },
  );

  it('reports a chat that an earlier claim already started', async () => {
    const { identity, id } = await waitingForRunNow();
    const ids = {
      chatId: chatId(identity),
      userMessageId: `msg-hook-${identity.operationId}-0`,
    };
    const { claimOperationId } = await mockRuntime.hookChatClaims.claim({
      runOperationId: identity.operationId,
      ...ids,
      scope: { workspaceId: 'p', worktreeId: 'w' },
    });
    await mockRuntime.hookChatClaims.recordAccepted(claimOperationId, ids);
    expect(await chatControlsRoute.forceQueuedHookChatInDaemon(id)).toEqual({
      forced: true,
    });
    expect(mockDaemonCalls).toEqual([]);
  });

  it.each([
    { name: 'a refused press', shown: true },
    { name: 'a started chat', forced: true, shown: false },
    { name: 'an automatic start', automatic: true, shown: false },
    { name: 'a row that already left', gone: true, shown: false },
  ])(
    'shows the retry message only for a refused press ($name)',
    async ({ forced = false, automatic = false, gone = false, shown }) => {
      interface QueueState {
        worktreeChats: Record<
          string,
          {
            tabs: {
              id: string;
              queuedMessages: { queuedHookQueueId: string }[];
            }[];
          }
        >;
      }
      const { createQueueSlice } = jest.requireActual<{
        createQueueSlice(
          this: void,
          set: () => void,
          get: () => QueueState,
        ): {
          forceQueuedMessage(
            index: number,
            target: { projectId: string; worktreeId: string; chatId: string },
            options?: { releaseHold: true },
          ): void;
        };
      }>('../../renderer/src/stores/chat/slices/queue');
      const tab = { id: 'c', queuedMessages: [{ queuedHookQueueId: 'q' }] };
      const state: QueueState = { worktreeChats: { 'p/w': { tabs: [tab] } } };
      const reply = Promise.withResolvers<{ forced: boolean }>();
      mockForceHook.mockReturnValue(reply.promise);
      createQueueSlice(jest.fn(), () => state).forceQueuedMessage(
        0,
        { projectId: 'p', worktreeId: 'w', chatId: 'c' },
        automatic ? undefined : { releaseHold: true },
      );
      expect(mockForceHook).toHaveBeenCalledWith({ queueId: 'q' });
      if (gone) tab.queuedMessages = [];
      reply.resolve({ forced });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockAddToast).toHaveBeenCalledTimes(shown ? 1 : 0);
    },
  );
});

describe('CAN-9910 daemon queued hook-chat control routes', () => {
  it(
    'routes chat:cancel-queued-hook-chat, chat:force-queued-hook-chat, and chat:set-queued-hook-chat-interface-mode to core.initiatedWork.queue.chat.* after flushing pending model writes',
    async () => {
      loadChat(true);
      const { IPC_CHANNELS } = jest.requireActual<typeof SharedTypes>(
        '@canopy/desktop-shared/types',
      );
      expect([
        IPC_CHANNELS.chatCancelQueuedHookChat,
        IPC_CHANNELS.chatForceQueuedHookChat,
        IPC_CHANNELS.chatSetQueuedHookChatInterfaceMode,
      ]).toEqual([
        'chat:cancel-queued-hook-chat',
        'chat:force-queued-hook-chat',
        'chat:set-queued-hook-chat-interface-mode',
      ]);
      const identity = await runIdentity();
      await launch(identity);
      const target = {
        projectId: 'p',
        worktreeId: 'w',
        chatId: chatId(identity),
      };
      await hookChat.updateQueuedHookChatModel({
        ...target,
        model: 'claude-sonnet-4-6',
      });

      const instructions: Array<{ name: string; params: unknown }> = [];
      let savedBeforeSetMode:
        | Pick<HookQueueSavedEntry, 'revision' | 'payload'>
        | undefined;
      const ownerClient = {
        instruction: jest.fn(
          async (name: string, params: unknown): Promise<unknown> => {
            instructions.push({ name, params });
            if (name === 'core.initiatedWork.queue.chat.setInterfaceMode') {
              savedBeforeSetMode = await saved(queueId(identity));
              return { updated: true };
            }
            if (name === 'core.initiatedWork.queue.chat.force')
              return { forced: true };
            if (name === 'core.initiatedWork.queue.chat.cancel')
              return { cancelled: true };
            throw new Error(`Unexpected instruction: ${name}`);
          },
        ),
      };
      (
        mockRuntime.hookQueue as unknown as {
          attachedOwnerClient: () => Promise<typeof ownerClient>;
        }
      ).attachedOwnerClient = (): Promise<typeof ownerClient> =>
        Promise.resolve(ownerClient);

      expect(
        chatControlsRoute.DAEMON_HOOK_QUEUE_CHAT_CONTROLS_PLATFORMS,
      ).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });

      await expect(
        chatControlsRoute.setQueuedHookChatInterfaceModeInDaemon({
          projectId: 'p',
          worktreeId: 'w',
          chatId: chatId(identity),
          interfaceMode: 'claude-code',
        }),
      ).resolves.toEqual({ updated: true });
      expect(savedBeforeSetMode?.payload).toMatchObject({
        model: 'claude-sonnet-4-6',
        providerType: 'claude',
      });

      await expect(
        chatControlsRoute.forceQueuedHookChatInDaemon(queueId(identity)),
      ).resolves.toEqual({ forced: true });
      await expect(
        chatControlsRoute.cancelQueuedHookChatInDaemon(queueId(identity)),
      ).resolves.toEqual({ cancelled: true });

      expect(instructions).toEqual([
        {
          name: 'core.initiatedWork.queue.chat.setInterfaceMode',
          params: {
            workspaceId: 'p',
            worktreeId: 'w',
            chatId: chatId(identity),
            interfaceMode: 'claude-code',
          },
        },
        {
          name: 'core.initiatedWork.queue.chat.force',
          params: { queueId: queueId(identity) },
        },
        {
          name: 'core.initiatedWork.queue.chat.cancel',
          params: { queueId: queueId(identity) },
        },
      ]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it('round 4 negotiates Force with a strict older daemon and never downgrades a refusal', async () => {
    const { createDaemonHookQueueRoute } =
      await import('../canopy-runtime/daemon-hook-queue-route');
    const identity = await runIdentity();
    await launch(identity);
    const id = queueId(identity);
    const { operationId } = await queueOperation(id);
    const method = 'core.initiatedWork.queue.markStarting';
    for (const legacy of [true, false]) {
      const revisions = new Map([
        ['core.initiatedWork.queue.hostRequests', 5],
        ['core.initiatedWork.queue.resume', 5],
      ]);
      if (!legacy) revisions.set(method, 2);
      const mark = jest.fn(
        (_name: string, params: Record<string, unknown>): Promise<unknown> => {
          if (!legacy) return Promise.reject(new Error('Force refused'));
          z.strictObject({
            kind: z.literal('chat'),
            operationId: z.string(),
            queueId: z.string(),
          }).parse(params);
          return Promise.resolve({ status: 'started' });
        },
      );
      const client = {
        signal: new AbortController().signal,
        manifest: { schemaRevisions: revisions },
        openStream: (): Promise<{ close(): void }> =>
          Promise.resolve({ close: (): void => undefined }),
        instruction: mark,
      };
      const route = createDaemonHookQueueRoute({
        client: () => Promise.resolve(client as never),
        base: () => Promise.resolve('/project'),
        getOperation: (key) => mockRuntime.operations.get(key),
        cancelQueuedPipeline: () => Promise.resolve(false),
        onError: () => undefined,
      });
      try {
        const started = route.queue.markStarting(operationId, 'force-id');
        if (legacy) await expect(started).resolves.toBe('started');
        else await expect(started).rejects.toThrow('Force refused');
        expect(mark.mock.calls).toEqual([
          [
            method,
            {
              kind: 'chat',
              operationId,
              queueId: id,
              ...(!legacy && { forceRequestId: 'force-id' }),
            },
          ],
        ]);
      } finally {
        route.close();
      }
    }
  });

  it.each([
    ['nothing to a core-daemon that cannot ask', 6, undefined],
    ['the listed names to a core-daemon that asks for them', 7, true],
    ['its whole environment to a current core-daemon', 8, 'all'],
  ])(
    'offers and passes shell variables for a hook: %s',
    async (_what, revision, offered) => {
      const opened: Array<Record<string, unknown>> = [];
      const answered: Array<Record<string, unknown>> = [];
      let push: (item: unknown) => void = () => undefined;
      const client = {
        signal: new AbortController().signal,
        manifest: {
          schemaRevisions: new Map([
            ['core.initiatedWork.queue.hostRequests', revision],
            ['core.initiatedWork.queue.resume', 5],
          ]),
        },
        openStream: (
          _name: string,
          params: Record<string, unknown>,
          handlers: { onFrame(frame: unknown): void },
        ): Promise<{ close(): void }> => {
          opened.push(params);
          push = (item): void => handlers.onFrame({ kind: 'item', item });
          return Promise.resolve({ close: (): void => undefined });
        },
        instruction: (
          _name: string,
          params: Record<string, unknown>,
        ): Promise<unknown> => {
          answered.push(params);
          return Promise.resolve({ status: 'ack' });
        },
      };
      const all = offered === 'all';
      const given = { variables: { FOO: 'custom' }, leftOut: ['BIG_FOO'] };
      const read = jest.fn(() => Promise.resolve(given));
      const route = createDaemonHookQueueRoute({
        client: () => Promise.resolve(client as never),
        base: () => Promise.resolve('/project'),
        getOperation: () => Promise.resolve(null),
        cancelQueuedPipeline: () => Promise.resolve(false),
        onError: (): void => undefined,
        hookVariables: read,
      });
      try {
        route.queue.registerHost('pipeline', {} as never);
        await until(() => opened.length === 1, 'hostRequests open');
        expect(opened[0].hookVariables).toBe(offered);
        if (!offered) return;
        const request = {
          step: 'hookVariables',
          requestId: 'ask-1',
          generation: 1,
          scope: { workspaceId: 'p', worktreeId: 'w' },
        };
        push(request);
        await until(() => answered.length === 1, 'the variables');
        expect(read).toHaveBeenCalledWith(all);
        read.mockRejectedValue(new Error('No shell'));
        push({ ...request, requestId: 'ask-2' });
        await until(() => answered.length === 2, 'the refusal');
        expect(answered[0].answer).toEqual({
          status: 'hookVariables',
          variables: given.variables,
          ...(all && { leftOut: given.leftOut }),
        });
        expect(answered).toMatchObject([
          { requestId: 'ask-1' },
          { requestId: 'ask-2', answer: { status: 'invalidated' } },
        ]);
      } finally {
        route.close();
      }
    },
  );

  it('drives the real hook-chat host forceStart and syncChatEdit through createDaemonHookQueueRoute', async () => {
    const opened: Array<Record<string, unknown>> = [];
    const resumed: Array<Record<string, unknown>> = [];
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
        params: Record<string, unknown>,
        handlers: { onFrame(frame: unknown): void },
      ): Promise<{ close(): void }> => {
        opened.push(params);
        pushFrame = (item): void => handlers.onFrame({ kind: 'item', item });
        return Promise.resolve({ close: (): void => undefined });
      },
      instruction: (
        _name: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        resumed.push(params);
        return Promise.resolve({ status: 'ack' });
      },
    };
    const route = createDaemonHookQueueRoute({
      client: () => Promise.resolve(client as never),
      base: () => Promise.resolve('/project'),
      getOperation: (operationId) => mockRuntime.operations.get(operationId),
      cancelQueuedPipeline: () => Promise.resolve(false),
      onError: (): void => undefined,
    });
    if (!registeredChatHost)
      throw new Error(
        'Expected registerHookChatQueueHost to register chat host',
      );
    route.queue.registerHost('chat', registeredChatHost);
    await until(() => opened.length === 1, 'hostRequests open');
    expect(opened[0]).toMatchObject({ chatControls: true });

    const identity = await runIdentity();
    await launch(identity);
    const target = {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    };
    await hookChat.updateQueuedHookChatModel({
      ...target,
      model: 'claude-sonnet-4-6',
    });
    await hookChat.flushPendingQueuedHookChatWrites(target);

    const saveEditSpy = jest.spyOn(mockRuntime.hookQueue, 'saveEdit');
    saveEditSpy.mockRejectedValueOnce(new Error('Transient edit failure'));
    hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
    await hookChat.flushPendingQueuedHookChatWrites(target);
    saveEditSpy.mockClear();

    const op = await queueOperation(queueId(identity));

    pushFrame({
      step: 'syncChatEdit',
      kind: 'chat',
      operationId: op.operationId,
      queueId: queueId(identity),
      operation: op,
      requestId: 'req-sync-stale',
      generation: 1,
      revision: 1,
      interfaceMode: 'auto',
    });
    await until(() => resumed.length === 1, 'stale syncChatEdit answer');
    expect(resumed[0]).toEqual({
      requestId: 'req-sync-stale',
      generation: 1,
      answer: { status: 'synced', applied: false },
    });

    pushFrame({
      step: 'syncChatEdit',
      kind: 'chat',
      operationId: op.operationId,
      queueId: queueId(identity),
      operation: op,
      requestId: 'req-sync-ok',
      generation: 1,
      revision: 4,
      interfaceMode: 'claude-code',
    });
    await until(() => resumed.length === 2, 'applied syncChatEdit answer');
    expect(resumed[1]).toEqual({
      requestId: 'req-sync-ok',
      generation: 1,
      answer: { status: 'synced', applied: true },
    });
    expect(saveEditSpy).not.toHaveBeenCalled();

    pushFrame({
      step: 'forceStart',
      kind: 'chat',
      operationId: op.operationId,
      queueId: queueId(identity),
      operation: op,
      requestId: 'req-force-ok',
      generation: 1,
    });
    await until(() => resumed.length === 3, 'forceStart answer');
    expect(saveEditSpy).toHaveBeenCalledTimes(1);
    expect(saveEditSpy.mock.calls[0]?.[0]?.payload).toMatchObject({
      planMode: true,
      interfaceMode: 'claude-code',
    });
    expect(mockTerminalRequests).toEqual([
      expect.objectContaining({
        chatId: chatId(identity),
        interfaceMode: 'claude-code',
      }),
    ]);
    expect(resumed[2]).toEqual({
      requestId: 'req-force-ok',
      generation: 1,
      answer: { status: 'forced', forced: true },
    });

    const startingId = await runIdentity();
    await launch(startingId);
    let releaseStart: () => void = () => {};
    const blockedStart = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const realMarkStarting = mockRuntime.hookQueue.markStarting.bind(
      mockRuntime.hookQueue,
    );
    const markSpy = jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockImplementationOnce(async (id) => {
        await blockedStart;
        return realMarkStarting(id);
      });
    clearActivity();
    await until(
      () => markSpy.mock.calls.length === 1,
      'starting entry blocked',
    );
    const startingOp = await queueOperation(queueId(startingId));
    pushFrame({
      step: 'syncChatEdit',
      kind: 'chat',
      operationId: startingOp.operationId,
      queueId: queueId(startingId),
      operation: startingOp,
      requestId: 'req-sync-starting',
      generation: 1,
      revision: 2,
      interfaceMode: 'claude-code',
    });
    await until(() => resumed.length === 4, 'starting syncChatEdit answer');
    expect(resumed[3]).toEqual({
      requestId: 'req-sync-starting',
      generation: 1,
      answer: { status: 'synced', applied: false },
    });
    releaseStart();
    await finished(queueId(startingId));
    route.close();
  });

  it('skips finishQueue on a starting start error when coreCancelPending is set so daemon cancel still returns cancelled: true', async () => {
    const identity = await runIdentity();
    await launch(identity);
    let reachedStart: () => void = () => {};
    const startReached = new Promise<void>((resolve) => {
      reachedStart = resolve;
    });
    let failStart: (error: Error) => void = () => {};
    mockBeforePrepare = (): Promise<void> => {
      reachedStart();
      return new Promise<void>((_resolve, reject) => {
        failStart = reject;
      });
    };
    const finishFailed = jest.spyOn(mockRuntime.hookQueue, 'finishFailed');
    if (!registeredChatHost)
      throw new Error(
        'Expected registerHookChatQueueHost to register chat host',
      );
    let hostCancelEntered: () => void = () => {};
    const hostCancelReady = new Promise<void>((resolve) => {
      hostCancelEntered = resolve;
    });
    const realHostCancel = registeredChatHost.cancel.bind(registeredChatHost);
    jest
      .spyOn(registeredChatHost, 'cancel')
      .mockImplementation(async (ref): Promise<void> => {
        const pending = realHostCancel(ref);
        hostCancelEntered();
        return pending;
      });
    clearActivity();
    await startReached;
    await until(
      async () =>
        (await queueOperation(queueId(identity))).status === 'running',
      'entry running before cancel',
    );
    const cancelling = chatControls.cancel(queueId(identity), 'local');
    await hostCancelReady;
    failStart(new Error('The approval mode could not be read'));
    await expect(cancelling).resolves.toEqual({ cancelled: true });
    expect(finishFailed).not.toHaveBeenCalled();
    expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
    expect(mockDaemonCalls).toEqual([]);
  });
});

describe('prompts main starts while core-daemon owns chat storage (CAN-9905)', () => {
  const operations = (): string[] =>
    mockDaemonCalls.map(({ operation }) => operation);
  const call = (operation: string): MockDaemonCall => {
    const found = mockDaemonCalls.find(
      (entry) => entry.operation === operation,
    );
    if (!found) throw new Error(`${operation} was not called`);
    return found;
  };
  const RAN = [
    'core.chat.create',
    'core.chat.message.send',
    'core.chat.turn.launch',
  ];
  const launchAction = (
    identity: HookChatModule.HookChatLaunchIdentity,
    action: Partial<
      Parameters<typeof HookChatModule.launchHookChat>[0]['action']
    > = {},
    projectId = 'p',
    actions: SharedTypes.ChatHookAction[] = [
      { type: 'chat', prompt: 'Review', ...action },
    ],
    prompt = 'Review',
    definitionSource: SharedTypes.HookDescriptor['definitionSource'] = 'repo-canopy',
  ): Promise<HookChatModule.HookChatLaunchResult> =>
    hookChat.launchHookChat({
      definitionSource,
      identity,
      projectId,
      worktreeId: 'w',
      actions,
      action: { type: 'chat', prompt: 'Review', model: 'gpt-5.5', ...action },
      prompt,
      triggerName: 'pr:create',
      getWindow: () => null,
    });

  beforeEach(clearActivity);

  it.each<NonNullable<typeof mockHookBotPolicy>>([
    'person',
    'authorized',
    'denied',
    'unavailable',
    'unknown',
  ])(
    'starts a queued hook only with verified authorization (%s)',
    async (policy) => {
      mainPromptHarness.useMainRoute();
      mockActiveTargets = new Set(['p/w']);
      mockHookBotPolicy = policy;
      if (policy === 'unavailable')
        mockPreferences = { ...mockPreferences, defaultBotMode: 'autopilot' };
      mockHookBotReads.length = 0;
      const identity = await runIdentity();
      const origins = policy === 'person' ? [] : [HOOK_BOT];
      try {
        await expect(
          hookChat.launchHookChat({
            identity,
            projectId: 'p',
            worktreeId: 'w',
            actions: [{ type: 'chat', prompt: 'Review', approvalMode: 'ask' }],
            action: {
              type: 'chat',
              prompt: 'Review',
              model: 'gpt-5.5',
              approvalMode: 'ask',
            },
            prompt: 'Review',
            triggerName: 'pr:create',
            getWindow: () => null,
            ...(policy !== 'unknown' && { botModeOrigins: origins }),
          }),
        ).resolves.toMatchObject({ status: 'queued' });
        clearActivity();
        if (policy === 'person') {
          await finished(queueId(identity));
          expect(operations()).toEqual(RAN);
          expect(call('core.chat.message.send').params).toMatchObject({
            hostSend: { initiationSource: 'hook', botModeOrigins: origins },
            launchIntent: { approval: { mode: 'ask' } },
          });
          expect(mockMainRuns).toEqual([]);
        } else if (policy === 'authorized') {
          await finished(queueId(identity));
          expect(operations()).toEqual(['core.chat.create']);
          expect(mockMainRuns).toMatchObject([
            { botModeOrigins: origins, approvalMode: 'ask' },
          ]);
        } else {
          await failed(identity);
          expect(mockMainRuns).toEqual([]);
          expect(mockStoredCreates.size).toBe(0);
        }
        if (policy === 'unknown' || policy === 'person')
          expect(mockHookBotReads).toEqual([]);
        else expect(mockHookBotReads).toContain(HOOK_BOT);
      } finally {
        mockHookBotPolicy = undefined;
      }
    },
  );

  it('a hook chat waits while a core-daemon chat works in its worktree, and starts once when that turn ends and commits (CAN-9905 row 38)', async () => {
    mockDaemonTurns.set('w', ['chat-busy']);
    const identity = await runIdentity();
    await expect(launchAction(identity)).resolves.toMatchObject({
      status: 'queued',
    });
    expect(operations()).not.toContain('core.chat.create');

    mockDaemonTurns.delete('w');
    daemonCommits.daemonChatCommitFeed.commit({
      projectId: 'p',
      worktreeId: 'w',
      revision: 2,
      baseRevision: 1,
      occurredAt: new Date().toISOString(),
      changes: [],
    } as unknown as Parameters<
      typeof daemonCommits.daemonChatCommitFeed.commit
    >[0]);
    await until(
      () => operations().includes('core.chat.create'),
      'the waiting hook chat to start',
    );
    expect(
      operations().filter((operation) => operation === 'core.chat.create'),
    ).toHaveLength(1);
  });

  it('a hook chat is created and started once through core-daemon, as a hook, behind the open tab', async () => {
    const identity = await runIdentity();
    const id = chatId(identity);
    await expect(launchAction(identity)).resolves.toEqual({
      status: 'started',
      chatId: id,
    });
    expect(operations()).toEqual(RAN);
    const create = call('core.chat.create');
    expect(create.caller?.clientInstanceId).toBe('desktop-main:hook-chat');
    expect(create.params).toMatchObject({
      projectId: 'p',
      worktreeId: 'w',
      action: {
        type: 'chat.create_tab',
        tabId: id,
        model: 'gpt-5.5',
        approvalMode: 'ask',
        seedTab: {
          messages: [
            {
              role: 'system',
              blocks: [{ type: 'hook_info', triggerName: 'pr:create' }],
            },
          ],
        },
        activate: false,
      },
    });
    expect(mockChatStartedAfter).toEqual([['core.chat.create']]);
    expect(call('core.chat.message.send').params).toMatchObject({
      messageId: `msg-hook-${identity.operationId}-0`,
      text: 'Review',
      hostSend: { feature: 'hook-chat', initiationSource: 'hook' },
      launchIntent: { approval: { mode: 'ask' }, cwdRootId: 'root-w' },
    });
    expect(mockStartedEvents).toMatchObject([
      { chatId: id, activateTab: false },
    ]);
    await restart();
    await expect(launchAction(identity)).resolves.toEqual({
      status: 'already_started',
      chatId: id,
    });
    expect(operations()).toEqual(RAN);
  }, 20_000);

  it.each<[string, string, Parameters<typeof launchAction>[1]]>([
    ['Codex plan mode', 'plan_mode_unserved', { planMode: true }],
    [
      "an organization's account",
      'account_unserved',
      { executionContext: 'org:0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11' },
    ],
    ['another harness', 'harness_unserved', { model: 'copilot:gpt-5' }],
    [
      'selected plugins',
      'plugins_unserved',
      {
        pluginSelections: {
          collectionIds: ['team'],
          skillRefs: [],
          pluginRefs: [],
        },
      },
    ],
  ])(
    "a hook chat with %s that core-daemon's own turn would run is refused typed before it is claimed or created",
    async (_name, reason, action) => {
      const identity = await runIdentity();
      await expect(launchAction(identity, action)).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable', details: { reason } },
      });
      expect(mockDaemonCalls).toHaveLength(0);
      await expect(
        mockRuntime.hookChatClaims.lookup({
          runOperationId: identity.operationId,
          chatId: chatId(identity),
          userMessageId: `msg-hook-${identity.operationId}-0`,
          scope: { workspaceId: 'p', worktreeId: 'w' },
        }),
      ).resolves.toBeNull();
    },
  );

  it.each<[string, Parameters<typeof launchAction>[1]]>([
    ['main', {}],
    ['terminal', { model: 'claude-sonnet-4-6' }],
  ])(
    'refuses a Cowork hook on the %s route before it can queue behind a busy chat',
    async (route, action) => {
      mockMainRoute = true;
      if (route === 'terminal')
        mockPreferences = {
          ...mockPreferences,
          defaultChatInterfaceMode: 'claude-code',
        };
      mockActiveTargets = new Set(['cw/w']);
      const enqueue = jest.spyOn(mockRuntime.hookQueue, 'enqueue');
      await expect(
        launchAction(await runIdentity(), action, 'cw'),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'scope_unserved' } },
      });
      expect(enqueue).not.toHaveBeenCalled();
      expect(mockDaemonCalls).toEqual([]);
    },
  );

  it('refuses a hook chat it cannot run instead of queueing it', async () => {
    mockActiveTargets = new Set(['p/w']);
    const enqueue = jest.spyOn(mockRuntime.hookQueue, 'enqueue');
    await expect(
      launchAction(await runIdentity(), { planMode: true }),
    ).rejects.toMatchObject({
      payload: { details: { reason: 'plan_mode_unserved' } },
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(mockStartedEvents).toHaveLength(0);
  });

  it('narrows a hook chat queued in this session to a default lowered while it waited, and keeps a mode the person set', async () => {
    for (const chosen of [false, true]) {
      mockDaemonCalls.length = 0;
      mockWorkspaceDefaultMode = 'full-access';
      mockActiveTargets = new Set(['p/w']);
      const identity = await runIdentity();
      await launchAction(identity);
      if (chosen)
        await hookChat.updateQueuedHookChatApprovalMode({
          projectId: 'p',
          worktreeId: 'w',
          chatId: chatId(identity),
          mode: 'auto',
        });
      mockWorkspaceDefaultMode = 'ask';
      clearActivity();
      await finished(queueId(identity));
      expect(call('core.chat.message.send').params).toMatchObject({
        launchIntent: { approval: { mode: chosen ? 'auto' : 'ask' } },
      });
    }
  });

  const shown = (): (string | undefined)[] =>
    mockNotices.map((event) => buildHookCompletionToast(event)?.message);
  const queueChat = async (
    action: Parameters<typeof launchAction>[1] = {},
    actions?: SharedTypes.ChatHookAction[],
    prompt?: string,
    definitionSource?: SharedTypes.HookDescriptor['definitionSource'],
  ): Promise<HookChatModule.HookChatLaunchIdentity> => {
    mockActiveTargets = new Set(['p/w']);
    const identity = await runIdentity();
    await expect(
      launchAction(identity, action, 'p', actions, prompt, definitionSource),
    ).resolves.toMatchObject({
      status: 'queued',
    });
    return identity;
  };
  const editSavedChat = async (
    identity: HookChatModule.HookChatLaunchIdentity,
    edit: Record<string, z.infer<ReturnType<typeof z.json>>>,
  ): Promise<void> => {
    const entry = await saved(queueId(identity));
    await mockRuntime.hookQueue.saveEdit({
      version: 1,
      kind: 'chat',
      queueId: queueId(identity),
      runOperationId: identity.operationId,
      actionIndex: identity.actionIndex,
      revision: entry.revision + 1,
      savedAt: new Date().toISOString(),
      payload: {
        ...z.record(z.string(), z.json()).parse(entry.payload),
        ...edit,
      },
    });
  };
  const failed = (
    identity: HookChatModule.HookChatLaunchIdentity,
  ): Promise<void> =>
    until(
      async () => (await queueOperation(queueId(identity))).status === 'failed',
      'the queued hook chat to fail',
    );
  const claimState = async (
    identity: HookChatModule.HookChatLaunchIdentity,
  ): Promise<string | undefined> =>
    (
      await mockRuntime.hookChatClaims.lookup({
        runOperationId: identity.operationId,
        chatId: chatId(identity),
        userMessageId: `msg-hook-${identity.operationId}-0`,
        scope: { workspaceId: 'p', worktreeId: 'w' },
      })
    )?.state;

  const RAW_ERROR =
    "ENOENT: no such file or directory, open '/Users/ada/private/notes.json'";
  const UNEXPECTED =
    /An unexpected error stopped it\. The details are in the app's log on the computer that runs the hook\.$/;

  it("CAN-9907 L0-SH-1: a queued hook chat that fails after its create says so in a fixed sentence, and its raw error stays in this computer's log", async () => {
    replayPlaceholders(null);
    const identity = await queueChat();
    mockSendError = new Error(RAW_ERROR);
    clearActivity();
    await failed(identity);
    await until(() => mockNotices.length === 1, 'the notice');
    expect(mockOpenChats.has(chatId(identity))).toBe(true);
    expect(shown()).toEqual([
      expect.stringMatching(
        /opened, but its prompt didn't run\. An unexpected error stopped it\./,
      ),
    ]);
    expect(shown()).toEqual([expect.stringMatching(UNEXPECTED)]);
    expect(JSON.stringify(mockNotices)).not.toContain('/Users/ada');
    expect(mockLoggedErrors).toContain(mockSendError);
  });

  it('CAN-9907 source check: the original Plan restriction survives a file edit', async () => {
    const identity = await queueChat({
      model: 'claude-sonnet-4-6',
      planMode: true,
    });
    await editSavedChat(identity, { planMode: false });
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(call('core.chat.message.send').params).toMatchObject({
      launchIntent: { mode: { planMode: true } },
    });
    expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
  });

  const pickTarget = (
    identity: HookChatModule.HookChatLaunchIdentity,
  ): { projectId: string; worktreeId: string; chatId: string } => ({
    projectId: 'p',
    worktreeId: 'w',
    chatId: chatId(identity),
  });

  it('keeps the trusted manual origin when only core-daemon restarts', async () => {
    mockActiveTargets = new Set(['p/w']);
    mainPromptHarness.useMainRoute();
    mainPromptHarness.missVariables();
    mockHookBotPolicy = 'person';
    const box = await openDaemonQueue();
    await box.ledger.runAsOwner('main-1');
    const route = box.attach();
    try {
      const identity = await runIdentity();
      const action: SharedTypes.ChatHookAction = {
        type: 'chat',
        prompt: 'Review',
        model: 'gpt-5.5',
        approvalMode: 'ask',
      };
      configureHook(action);
      expect(
        await hookChat.launchHookChat({
          identity,
          definitionSource: 'repo-canopy',
          projectId: 'p',
          worktreeId: 'w',
          action,
          actions: [action],
          prompt: 'Review',
          triggerName: 'pr:create',
          getWindow: () => null,
          botModeOrigins: [],
        }),
      ).toMatchObject({ status: 'queued' });
      await box.reopen('main-2');
      await route.queue.attachedOwnerClient?.();
      await until(() => box.steps.includes('released'), 'daemon recovery');
      clearActivity();
      await until(
        async () =>
          ['completed', 'failed'].includes(
            (await queueOperation(queueId(identity))).status,
          ),
        'the restored hook',
        3_000,
      );
      expect((await queueOperation(queueId(identity))).status).toBe(
        'completed',
      );
      expect(mockMainRuns).toMatchObject([
        { botModeOrigins: [], approvalMode: 'ask' },
      ]);
    } finally {
      mockHookBotPolicy = undefined;
      route.close();
    }
  });

  it('CAN-9907: a failed Ask still holds the hook after core-daemon restarts under the open app', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const box = await openDaemonQueue();
    await box.ledger.runAsOwner('main-1');
    const route = box.attach();
    try {
      const identity = await queueChat();
      const id = queueId(identity);
      const target = pickTarget(identity);
      jest
        .spyOn(route.queue, 'saveEdit')
        .mockRejectedValueOnce(new Error('The daemon is not running.'));
      await expect(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
      ).rejects.toThrow('The daemon is not running.');
      await box.reopen('main-2');
      await route.queue.attachedOwnerClient?.();
      await until(() => box.steps.includes('released'), 'the recovered hook');
      clearActivity();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(operations()).toEqual([]);
      expect(mockStartedEvents.at(-1)).toMatchObject({
        tab: { approvalMode: 'auto' },
        queuedMessage: {
          reason: expect.stringContaining('Choose Ask again') as string,
        },
      });
      await hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'ask',
      });
      await finished(id, box.saves);
      expect(call('core.chat.create').params).toMatchObject({
        action: { approvalMode: 'ask' },
      });
      expect(call('core.chat.message.send').params).toMatchObject({
        launchIntent: { approval: { mode: 'ask' } },
      });
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
    } finally {
      route.close();
    }
  }, 20_000);

  it('CAN-9907: a failed Ask stays on a hook whose recovery waits on a failed read, which then runs once', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const box = await openDaemonQueue();
    await box.ledger.runAsOwner('main-1');
    const route = box.attach();
    try {
      const identity = await queueChat();
      const id = queueId(identity);
      const target = pickTarget(identity);
      jest
        .spyOn(route.queue, 'saveEdit')
        .mockRejectedValueOnce(new Error('The daemon is not running.'));
      await expect(
        hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' }),
      ).rejects.toThrow('The daemon is not running.');
      const { OperationRecoveryUnavailableError } =
        await import('@canopy/core-runtime/node/operations/service');
      mockRevalidate.mockRejectedValueOnce(
        new OperationRecoveryUnavailableError('The hook could not be read.'),
      );
      const retries = holdRetries(1_000);
      await box.reopen('main-2');
      await route.queue.attachedOwnerClient?.();
      await until(
        () => mockStartedEvents.at(-1)?.queuedMessage?.forceLocked === true,
        'the hook that waits on the read',
      );
      expect(mockStartedEvents.at(-1)).toMatchObject({
        tab: { approvalMode: 'auto' },
        queuedMessage: {
          reason: expect.stringContaining('Choose Ask again') as string,
        },
      });
      clearActivity();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(operations()).toEqual([]);
      expect((await queueOperation(id)).status).toBe('paused');
      expect(hookChat.hasQueuedHookChat(target)).toBe(true);
      await hookChat.updateQueuedHookChatApprovalMode({
        ...target,
        mode: 'ask',
      });
      expect(operations()).toEqual([]);
      await until(() => retries.live() > 0, 'the next read');
      retries.fire();
      await finished(id, box.saves);
      expect(call('core.chat.create').params).toMatchObject({
        action: { approvalMode: 'ask' },
      });
      expect(call('core.chat.message.send').params).toMatchObject({
        launchIntent: { approval: { mode: 'ask' } },
      });
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
    } finally {
      route.close();
    }
  }, 20_000);

  it('CAN-9907: a pick made while core-daemon creates the chat must find that chat', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const identity = await queueChat();
    const target = pickTarget(identity);
    let hold: unknown;
    mockOnCreate = (): void => {
      hold = hookChat.holdQueuedHookChatForApproval(
        { ...target, mode: 'ask' },
        undefined,
      );
    };
    clearActivity();
    await finished(queueId(identity));
    expect(hold).toBe('starting');
  });

  it('CAN-9907: a pick on a hook that is still being recovered must find its chat', async () => {
    const operation = await queueOperation(queueId(await queueChat()));
    registeredChatHost?.reserve({
      kind: 'chat',
      queueId: 'queued-recovering',
      operationId: 'op-recovering',
      operation: {
        ...operation,
        scope: { ...operation.scope, chatId: 'chat-recovering' },
      },
    });
    const pick = (chatId: string): unknown =>
      hookChat.holdQueuedHookChatForApproval(
        { projectId: 'p', worktreeId: 'w', chatId, mode: 'ask' },
        undefined,
      );
    expect(pick('chat-recovering')).toBe('starting');
    expect(pick('chat-other')).toBeUndefined();
  });

  it('CAN-9907: Ask on a waiting hook whose chat may exist saves the queue and the chat', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const identity = await queueChat();
    const id = queueId(identity);
    const target = pickTarget(identity);
    await mockRuntime.hookQueue.markStarting(
      (await queueOperation(id)).operationId,
    );
    await mockRuntime.hookChatClaims.claim({
      runOperationId: identity.operationId,
      chatId: target.chatId,
      userMessageId: `msg-hook-${identity.operationId}-0`,
      scope: { workspaceId: 'p', worktreeId: 'w' },
    });
    const setter = await restart('main', true);
    if (!setter) throw new Error('Missing approval mode setter');
    expect(hookChat.hasQueuedHookChat(target)).toBe(true);
    await setter.apply({ ...target, mode: 'ask' });
    expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
    expect(mockTabCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        command: {
          type: 'chat.set_approval_mode',
          tabId: target.chatId,
          approvalMode: 'ask',
        },
      }),
    );
  });

  it('CAN-9907: a start that cannot save its narrower mode keeps showing the saved one', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const identity = await queueChat();
    const retries = holdRetries();
    mockWorkspaceDefaultMode = 'ask';
    jest.spyOn(mockRuntime.hookQueue, 'saveEdit').mockRejectedValueOnce(
      new MockOperationError({
        kind: 'unavailable',
        message: 'The daemon is not running.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      }),
    );
    clearActivity();
    await until(() => retries.live() > 0, 'the start retry');
    expect(operations()).toEqual([]);
    expect(mockStartedEvents.at(-1)).toMatchObject({
      tab: { approvalMode: 'auto' },
      queuedMessage: { reason: "Couldn't start yet. Trying again." },
    });
    retries.fire();
    await finished(queueId(identity));
    expect(call('core.chat.create').params).toMatchObject({
      action: { approvalMode: 'ask' },
    });
  });

  it.each([
    ['nobody picks another mode', 'ask'],
    ['the person then picks Auto', 'auto'],
  ] as const)(
    'CAN-9907: a start whose narrower mode was saved without an answer keeps it when the default is loosened again, unless %s (%s)',
    async (_pick, mode) => {
      mockWorkspaceDefaultMode = 'auto';
      const identity = await queueChat();
      const retries = holdRetries();
      const save = mockRuntime.hookQueue.saveEdit.bind(mockRuntime.hookQueue);
      mockWorkspaceDefaultMode = 'ask';
      jest
        .spyOn(mockRuntime.hookQueue, 'saveEdit')
        .mockImplementationOnce(async (entry) => {
          await save(entry);
          throw new MockOperationError({
            kind: 'unavailable',
            message: 'The daemon is not running.',
            retry: { kind: 'same_request', delayMs: 1_000 },
          });
        });
      clearActivity();
      await until(() => retries.live() > 0, 'the start retry');
      expect((await saved(queueId(identity))).payload).toMatchObject({
        approvalMode: 'ask',
      });
      expect(operations()).toEqual([]);
      mockWorkspaceDefaultMode = 'auto';
      if (mode === 'auto')
        await hookChat.updateQueuedHookChatApprovalMode({
          ...pickTarget(identity),
          mode,
        });
      retries.fire();
      await finished(queueId(identity));
      expect(call('core.chat.create').params).toMatchObject({
        action: { approvalMode: mode },
      });
      expect(call('core.chat.message.send').params).toMatchObject({
        launchIntent: { approval: { mode } },
      });
    },
  );

  it.each([
    ['core.chat.create', 'dies_before'],
    ['core.chat.create', 'dies_after'],
    ['core.chat.message.send', 'dies_before'],
    ['core.chat.message.send', 'dies_after'],
    ['core.chat.turn.launch', 'dies_before'],
    ['core.chat.turn.launch', 'dies_after'],
  ] as const)(
    'a hook chat that starts at once runs its prompt exactly once when main stops at %s (%s)',
    async (operation, kind) => {
      const identity = await runIdentity();
      mockFault = { operation, kind, times: 1 };
      void launchAction(identity).catch(() => undefined);
      await until(() => operations().includes(operation), operation);
      const before = [...mockDaemonCalls];
      await restart();
      clearActivity();
      await finished(queueId(identity));
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
      expect(mockStoredCreates.size).toBe(1);
      expect(mockStoredSends.size).toBe(1);
      const replayed = mockDaemonCalls.slice(before.length);
      expect(replayed.map((entry) => entry.operation)).toEqual(RAN);
      replayPlaceholders(null);
      expect(shown()).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each([
    ['core.chat.create', 'dies_after', 'auto', 1],
    ['core.chat.create', 'dies_before', 'ask', 1],
    ['core.chat.turn.launch', 'dies_after', 'auto', 1],
    ['core.chat.message.send', 'dies_after', 'auto', 0],
  ] as const)(
    'after a default lowered while main was down, a start stopped at %s (%s) creates at %s and runs %i times',
    async (operation, kind, createdAt, turns) => {
      mockWorkspaceDefaultMode = 'auto';
      const identity = await runIdentity();
      mockFault = { operation, kind, times: 1 };
      void launchAction(identity).catch(() => undefined);
      await until(() => operations().includes(operation), operation);
      const before = mockDaemonCalls.length;
      mockWorkspaceDefaultMode = 'ask';
      await restart();
      replayPlaceholders(null);
      clearActivity();
      if (turns === 1) await finished(queueId(identity));
      else await failed(identity);
      const replayed = mockDaemonCalls.slice(before);
      expect(replayed[0]?.params).toMatchObject({
        action: { approvalMode: createdAt },
      });
      expect(replayed[1]?.params).toMatchObject({
        launchIntent: { approval: { mode: 'ask' } },
      });
      expect(mockTurnsRun).toHaveLength(turns);
      expect(mockStoredCreates.size).toBe(1);
      expect(mockStoredSends.size).toBe(1);
      await until(() => mockNotices.length === 1 - turns, 'the notice');
      expect(shown()).toEqual(
        turns === 1
          ? []
          : [
              expect.stringMatching(
                /opened, but its prompt didn't run\. Send it again from the chat\.$/,
              ),
            ],
      );
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it(
    'does not recreate a hook chat the person closed before its start was replayed',
    async () => {
      const identity = await runIdentity();
      mockFault = {
        operation: 'core.chat.message.send',
        kind: 'dies_before',
        times: 1,
      };
      void launchAction(identity).catch(() => undefined);
      await until(
        () => operations().includes('core.chat.message.send'),
        'the send',
      );
      mockOpenChats.delete(chatId(identity));
      await restart();
      clearActivity();
      await finished(queueId(identity));
      await until(() => mockRemovedEvents.length === 1, 'the removal');
      expect(await Promise.all(mockRemovalStatuses)).toEqual(['completed']);
      expect((await queueOperation(queueId(identity))).outcome).toMatchObject({
        result: 'removed',
      });
      await until(() => mockRemovalStatuses.length > 0, 'the removal event');
      expect(await Promise.all(mockRemovalStatuses)).toEqual(['completed']);
      expect(mockOpenChats.size).toBe(0);
      expect(mockStoredSends.size).toBe(0);
      expect(mockTurnsRun).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(RAN)(
    'a lost reply to %s is asked for once more and the prompt runs once',
    async (operation) => {
      const identity = await runIdentity();
      mockFault = { operation, kind: 'reply_lost', times: 1 };
      await expect(launchAction(identity)).resolves.toMatchObject({
        status: 'started',
      });
      expect(mockTurnsRun).toHaveLength(1);
      expect(mockStoredCreates.size).toBe(1);
      expect(mockStoredSends.size).toBe(1);
      expect(mockChatStartedAfter).toHaveLength(1);
      await expect(claimState(identity)).resolves.toBe('accepted');
    },
  );

  it.each(['before save', 'after save', 'after launch'] as const)(
    'reports a missing hook prompt only if the chat is empty when its model disappears after a lost reply (%s)',
    async (when) => {
      const { CanopyOutcomeUnknownError } =
        await import('@canopy/core-client/outcome');
      const identity = await queueChat();
      await restart();
      replayPlaceholders(null);
      mockFault = {
        operation:
          when === 'after launch'
            ? 'core.chat.turn.launch'
            : 'core.chat.message.send',
        kind: 'reply_lost',
        times: 1,
        during: (): void => {
          models.initCodexModels([]);
          if (when === 'before save') throw new CanopyOutcomeUnknownError();
        },
      };
      clearActivity();
      await failed(identity);
      await until(() => mockNotices.length === 1, 'the notice');
      expect(mockTurnsRun).toHaveLength(when === 'after launch' ? 1 : 0);
      expect(shown()[0]).toContain(
        when === 'before save' ? 'its prompt is missing' : 'may have started',
      );
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  const noAnswer = (): void => {
    mockFault = {
      operation: 'core.chat.message.send',
      kind: 'reply_lost',
      times: 2,
    };
  };
  const unavailable = mockUnavailable;
  const holdRetries = (
    delay = 30_000,
  ): {
    planned: () => number;
    live: () => number;
    fire: () => void;
  } => {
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
  };

  it(
    'a start nobody answered is ended before the person is told, so no restart runs it again',
    async () => {
      replayPlaceholders(null);
      const identity = await queueChat();
      noAnswer();
      clearActivity();
      await until(() => mockNotices.length === 1, 'the notice');
      expect(shown()).toEqual([expect.stringContaining('may have started')]);
      expect(mockRemovedEvents).toHaveLength(1);
      expect((await queueOperation(queueId(identity))).status).toBe('failed');
      await expect(claimState(identity)).resolves.toBe('not_accepted');
      await expect(launchAction(identity)).resolves.toMatchObject({
        status: 'removed',
      });
      const calls = operations().length;
      await restart();
      replayPlaceholders(null);
      clearActivity();
      await expect(launchAction(identity)).resolves.toMatchObject({
        status: 'removed',
      });
      expect(operations()).toHaveLength(calls);
      expect(mockTurnsRun).toEqual([]);
      expect(mockNotices).toHaveLength(1);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it(
    'replays an unanswered start after a restart only when no window could be told',
    async () => {
      const identity = await queueChat();
      noAnswer();
      clearActivity();
      await until(
        () =>
          operations().filter((name) => name === 'core.chat.message.send')
            .length === 2,
        'the second try',
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(mockNotices).toHaveLength(0);
      await expect(claimState(identity)).resolves.toBe('pending');
      await restart();
      mockStartedEvents.length = 0;
      replayPlaceholders(null);
      expect(mockStartedEvents).toHaveLength(0);
      clearActivity();
      await finished(queueId(identity));
      expect(mockTurnsRun).toHaveLength(1);
      expect(mockStoredSends.size).toBe(1);
      expect(mockNotices).toHaveLength(0);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  const never = (): Promise<void> => new Promise(() => undefined);
  it(
    'says a start may have started when main stopped between ending its claim and its entry',
    async () => {
      replayPlaceholders(null);
      const identity = await queueChat();
      noAnswer();
      const finish = jest
        .spyOn(mockRuntime.hookQueue, 'finishFailed')
        .mockImplementation(never);
      clearActivity();
      await until(() => finish.mock.calls.length === 1, 'the entry to end');
      await expect(claimState(identity)).resolves.toBe('not_accepted');
      expect(mockNotices).toHaveLength(0);
      const calls = operations().length;
      await restart();
      replayPlaceholders(null);
      clearActivity();
      expect(shown()).toEqual([expect.stringContaining('may have started')]);
      expect(operations()).toHaveLength(calls);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(['waiting', 'retrying'])(
    'Stop cancels a split-refused direct hook while %s',
    async (when) => {
      replayPlaceholders(null);
      const retries = holdRetries();
      mockLaunchSplitLocked = true;
      const identity = await runIdentity();
      const { chatId, userMessageId } = hookChat.hookChatIds(identity);
      const target = { projectId: 'p', worktreeId: 'w', chatId };
      await expect(launchAction(identity)).resolves.toMatchObject({
        status: 'queued',
      });
      const stopRetry = jest.fn(
        ({ expectedUserMessageId }: { expectedUserMessageId?: string }) => {
          const matches = expectedUserMessageId === userMessageId;
          if (matches) mockCancelledPrompts.add(userMessageId);
          return Promise.resolve(matches);
        },
      );
      const press = (
        chat = target,
        caller = WINDOW_CALLER,
      ): ReturnType<typeof stopFromComposer> =>
        stopFromComposer(chat, {
          caller: () => caller,
          oneWindow: false,
          route: () => 'daemon',
          platform: () => 'darwin',
          stopRetry,
        });
      await press({ ...target, worktreeId: 'other' });
      await press({ ...target, chatId: 'other' });
      await press(target, {
        ...WINDOW_CALLER,
        clientInstanceId: 'desktop-main:hook-chat',
      });
      expect(mockCancelledPrompts.size).toBe(0);
      stopRetry.mockClear();
      mockLaunchSplitLocked = false;
      if (when === 'retrying') {
        let stopped: ReturnType<typeof press> | undefined;
        mockOnCreate = (): void => {
          stopped = press();
        };
        retries.fire();
        await until(() => stopped !== undefined, 'retry create');
        await stopped;
      } else await press();
      expect(stopRetry).toHaveBeenCalledWith({
        ...target,
        expectedUserMessageId: userMessageId,
      });
      expect((await queueOperation(queueId(identity))).status).toBe(
        'cancelled',
      );
      expect(retries.live()).toBe(0);
      retries.fire();
      await restart();
      clearActivity();
      expect((await queueOperation(queueId(identity))).status).toBe(
        'cancelled',
      );
      expect(mockTurnsRun).toEqual([]);
      expect(mockNotices).toHaveLength(0);
    },
  );

  const recoveryRow = {
    uuid: 'w',
    displayName: 'w',
    branchName: 'feature',
    createdAt: '2026-11-05T10:00:00Z',
  };
  function useRecoveryGates(
    executionContext?: string,
    kind: 'chat' | 'pipeline' = 'chat',
  ): void {
    const recovery = jest.requireActual<typeof RecoveryModule>(
      '../lib/hook-recovery',
    );
    mockRevalidate.mockImplementation(recovery.revalidateQueuedHookWork);
    jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
      authority: 'ok',
      worktrees: [recoveryRow],
    });
    jest.mocked(resolveHookForRun).mockResolvedValue({
      hook: {
        hookKey: 'project:pr:create',
        triggerName: 'pr:create',
        label: 'PR created',
        target: 'project',
        definitionSource: 'repo-canopy',
        actions: [
          kind === 'pipeline'
            ? {
                type: 'pipeline',
                source: 'local',
                id: 'review',
                executionContext,
              }
            : {
                type: 'chat',
                prompt: 'Review',
                model: 'gpt-5.5',
                executionContext,
              },
        ],
      },
      cwd: '/project',
      workspaceId: 'p',
      repoStorageKey: 'project',
    });
  }

  it.each(['chat', 'pipeline'] as const)(
    'waits for unreadable recovery gates and the deletion fence but refuses a known mismatch or pause (%s)',
    async (kind) => {
      const identity = await queueChat();
      const operation = await queueOperation(queueId(identity));
      const owner = jest.spyOn(
        await import('../lib/project-owner'),
        'resolveProjectSavedOwner',
      );
      const { withWorkspaceTargetArchiveDrain } =
        await import('../lib/workspace-target-exclusion');
      const check = (): Promise<RecoveryModule.QueuedHookRevalidation> =>
        mockRevalidate(
          operation,
          0,
          kind,
          new AbortController().signal,
          'Review',
        );
      const waits = { name: 'OperationRecoveryUnavailableError' };
      const organizationId = '0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11';
      useRecoveryGates('org:' + organizationId, kind);
      owner.mockResolvedValue({ kind: 'unknown' });
      await expect(check()).rejects.toMatchObject(waits);
      owner.mockResolvedValue({ kind: 'organization', organizationId });
      jest
        .mocked(readWorkspaceWorktreesDetailed)
        .mockResolvedValueOnce({ authority: 'ok', worktrees: [recoveryRow] })
        .mockRejectedValueOnce(new Error('Pause read interrupted'));
      await expect(check()).rejects.toMatchObject({
        ...waits,
        message:
          "Couldn't read this worktree's paused hooks. Trying again. You can cancel it.",
      });
      await withWorkspaceTargetArchiveDrain('p', 'w', async () => {
        await expect(check()).rejects.toMatchObject(waits);
        owner.mockResolvedValue({ kind: 'personal' });
        await expect(check()).resolves.toMatchObject({ status: 'invalidated' });
      });
      owner.mockResolvedValue({ kind: 'organization', organizationId });
      jest.mocked(readWorkspaceConfigDetailed).mockResolvedValueOnce({
        ...manifestSnapshot,
        authority: 'unreadable',
      });
      await expect(check()).rejects.toMatchObject(waits);
      const splitLock = jest.requireActual<typeof SplitLockServiceModule>(
        '../services/split-lock-service',
      );
      const undoResolver = splitLock.setSplitLockKeyResolver({
        key: () => Promise.resolve('p/w'),
        keySync: () => 'p/w',
      });
      try {
        await splitLock.acquireSplitLock('p', 'w');
        await expect(check()).rejects.toMatchObject({
          ...waits,
          message:
            'Waiting for the Split PR in this worktree to finish. You can cancel it.',
        });
      } finally {
        splitLock.releaseSplitLock('p', 'w');
        undoResolver();
      }
      await expect(check()).resolves.toMatchObject({ status: 'valid' });
      jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
        authority: 'ok',
        worktrees: [{ ...recoveryRow, pausedHookKeys: 17 as never }],
      });
      await expect(check()).rejects.toMatchObject({
        ...waits,
        message:
          "Couldn't read this worktree's paused hooks. Trying again. You can cancel it.",
      });
      jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
        authority: 'ok',
        worktrees: [{ ...recoveryRow, pausedHookKeys: ['project:pr:create'] }],
      });
      await expect(check()).resolves.toMatchObject({ status: 'invalidated' });
    },
  );

  it.each([
    ['before', 'workspace_manifest_unreadable'],
    ['before', 'chat_unread'],
    ['at', 'workspace_manifest_unreadable'],
    ['at', 'chat_unread'],
  ] as const)(
    'keeps a recovered edit through a read failure %s creation (%s) and runs it once',
    async (when, reason) => {
      mainPromptHarness.useMainRoute();
      const identity = await queueChat();
      const id = queueId(identity);
      await editSavedChat(identity, { model: 'gpt-5.4' });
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
        mockOnCreate = (): void => {
          mockOnCreate = undefined;
          throw unread;
        };
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(retries.live()).toBe(1);
      expect(mockStoredCreates.size).toBe(0);
      await expect(claimState(identity)).resolves.toBe('pending');
      expect((await saved(id)).payload).toMatchObject({
        prompt: 'Review',
        model: 'gpt-5.4',
      });
      mockMainAdmissionError = undefined;
      retries.fire();
      await finished(id);
      expect(mockMainRuns).toMatchObject([
        { text: 'Review', model: 'gpt-5.4' },
      ]);
      expect(mockNotices).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(['drain', 'Start now', 'lost create reply'])(
    'keeps a recovered edit through a Split PR lock on %s and a locked retry',
    async (start) => {
      const identity = await queueChat();
      const id = queueId(identity);
      await editSavedChat(identity, { model: 'gpt-5.4' });
      const edited = await saved(id);
      const locks = jest.requireActual<typeof SplitLockServiceModule>(
        '../services/split-lock-service',
      );
      useRecoveryGates();
      await ownProject('personal');
      await restart();
      replayPlaceholders(null);
      const retries = holdRetries();
      const restore = locks.setSplitLockKeyResolver({
        key: () => Promise.resolve('/project'),
        keySync: () => '/project',
      });
      let acquired: Promise<void> | undefined;
      try {
        if (start === 'lost create reply') {
          const lock = await locks.prepareSplitLock('p', 'w');
          mockFault = {
            operation: 'core.chat.create',
            kind: 'reply_lost',
            times: 1,
          };
          mockOnCreate = (): void => {
            mockOnCreate = undefined;
            acquired = lock.acquire();
          };
        } else await locks.acquireSplitLock('p', 'w');
        if (start === 'Start now') {
          await expect(hookChat.forceQueuedHookChat(id)).rejects.toThrow(
            "It's still waiting and will start by itself",
          );
          mockActiveTargets.clear();
        } else clearActivity();
        await until(() => retries.planned() === 1 || mockNotices.length > 0);
        await acquired;
        expect(locks.isSplitLocked('p', 'w')).toBe(true);
        expect(retries.live()).toBe(1);
        retries.fire();
        await until(() => retries.planned() === 2 || mockNotices.length > 0);
        expect(retries.live()).toBe(1);
        expect(mockNotices).toEqual([]);
        if (start === 'lost create reply') {
          expect(operations()).toEqual(['core.chat.create']);
          await expect(claimState(identity)).resolves.toBe('pending');
          expect((await saved(id)).payload).toMatchObject({
            prompt: 'Review',
            model: 'gpt-5.4',
          });
        } else {
          expect(mockDaemonCalls).toEqual([]);
          expect(await saved(id)).toEqual(edited);
        }
      } finally {
        locks.releaseSplitLock('p', 'w');
        restore();
      }
      const checks = jest.mocked(resolveHookForRun).mock.calls.length;
      retries.fire();
      await finished(id);
      expect(resolveHookForRun).toHaveBeenCalledTimes(checks + 2);
      if (start === 'lost create reply') {
        expect(operations()).toEqual(['core.chat.create', ...RAN]);
        expect(mockDaemonCalls[1]?.params).toEqual(mockDaemonCalls[0]?.params);
      } else expect(operations()).toEqual(RAN);
      expect(call('core.chat.create').params.action).toMatchObject({
        model: 'gpt-5.4',
      });
      expect(call('core.chat.message.send').params.text).toBe('Review');
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
      expect(retries.live()).toBe(0);
    },
  );

  const PULL_REQUEST = { repository: 'acme/app', number: 42 };
  type HookFile = 'canopy.json' | 'project settings' | 'PR snapshot';
  const useHookFiles = (
    hookIn: 'canopy.json' | 'project settings',
  ): {
    good: Readonly<Record<HookFile, string>>;
    write: (file: HookFile, text?: string) => void;
    makeUnreadable: (file: HookFile) => void;
    remove: (file: HookFile) => void;
    cleanUp: () => void;
  } => {
    useRecoveryGates();
    const persistence = jest.requireActual<typeof WorkspacePersistenceModule>(
      '../lib/workspace-persistence',
    );
    const stores = jest.requireActual<typeof W5CommitLogStoreModule>(
      '../lib/w5-commit-log-file-store',
    );
    stores.__setDesktopW5FileStoreForTests(
      jest.requireActual<typeof W5FileStoreModule>('../lib/w5-file-store')
        .nodeW5FileStore,
    );
    jest
      .mocked(readWorkspaceConfigDetailed)
      .mockImplementation(persistence.readWorkspaceConfigDetailed);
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
    const checkout = paths.getWorktreeDir('p', 'w');
    const prState = paths.getGitHubPrStateDir(
      'p',
      'w',
      getProjectRepoStorageKey(),
    );
    const [canopyJson] = getProjectConfigFileCandidates(checkout);
    if (!canopyJson) throw new Error('No project config file name.');
    const files: Record<HookFile, string> = {
      'canopy.json': canopyJson,
      'project settings': paths.w5RecordReadPaths.manifest('p'),
      'PR snapshot': join(prState, 'current.json'),
    };
    const hooks = {
      'pr:create': [{ type: 'chat', prompt: 'Review', model: 'gpt-5.5' }],
    };
    const good: Record<HookFile, string> = {
      'canopy.json': JSON.stringify(
        hookIn === 'canopy.json' ? { version: 1, hooks } : { version: 1 },
      ),
      'project settings': JSON.stringify({
        version: 1,
        type: 'single-repo',
        repoPath: checkout,
        repos: [],
        ...(hookIn === 'project settings' && { hooks }),
      }),
      'PR snapshot': JSON.stringify({
        version: 1,
        provider: 'github',
        capturedAt: '2026-11-05T10:00:00Z',
        includesComments: false,
        includesReviews: false,
        includesReviewComments: false,
        repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
        pr: { id: 1, number: PULL_REQUEST.number },
      }),
    };
    const clear = (file: HookFile): void =>
      rmSync(files[file], { recursive: true, force: true });
    const write = (file: HookFile, text = good[file]): void => {
      clear(file);
      mkdirSync(dirname(files[file]), { recursive: true });
      writeFileSync(files[file], text);
    };
    write('canopy.json');
    write('project settings');
    write('PR snapshot');
    return {
      good,
      write,
      makeUnreadable: (file): void => {
        clear(file);
        mkdirSync(files[file], { recursive: true });
      },
      remove: clear,
      cleanUp: (): void => {
        stores.__setDesktopW5FileStoreForTests(undefined);
        clear('project settings');
        rmSync(checkout, { recursive: true, force: true });
        rmSync(prState, { recursive: true, force: true });
      },
    };
  };
  const queueEdited = async (
    hookIn: 'canopy.json' | 'project settings',
  ): Promise<HookChatModule.HookChatLaunchIdentity> => {
    mockActiveTargets = new Set(['p/w']);
    const identity = await runIdentity(PULL_REQUEST);
    await expect(
      launchAction(
        identity,
        {},
        'p',
        undefined,
        undefined,
        hookIn === 'canopy.json' ? 'repo-canopy' : 'local-override',
      ),
    ).resolves.toMatchObject({ status: 'queued' });
    const target = {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    };
    await hookChat.updateQueuedHookChatModel({ ...target, model: 'gpt-5.4' });
    await hookChat.flushPendingQueuedHookChatWrites(target);
    return identity;
  };
  const expectOneEditedStart = (
    identity: HookChatModule.HookChatLaunchIdentity,
  ): void => {
    expect(operations()).toEqual(RAN);
    expect(call('core.chat.create').params.action).toMatchObject({
      model: 'gpt-5.4',
    });
    expect(call('core.chat.message.send').params.text).toBe('Review');
    expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
    expect(mockNotices).toEqual([]);
  };

  it.each([
    ['canopy.json', 'drain', 'unreadable'],
    ['project settings', 'Start now', 'unreadable'],
    ['PR snapshot', 'drain', 'damaged'],
  ] as const)(
    'keeps a recovered edit through one failed read of the %s on %s (%s), then starts it once',
    async (file, start, failure) => {
      const hookIn = file === 'project settings' ? file : 'canopy.json';
      const files = useHookFiles(hookIn);
      try {
        await ownProject('personal');
        const identity = await queueEdited(hookIn);
        const id = queueId(identity);
        const edited = await saved(id);
        await restart();
        expect((await queueOperation(id)).status).toBe('queued');
        replayPlaceholders(null);
        const retries = holdRetries();
        if (failure === 'damaged') files.write(file, '{ damaged');
        else files.makeUnreadable(file);
        if (start === 'Start now') {
          await expect(hookChat.forceQueuedHookChat(id)).rejects.toThrow(
            "It's still waiting and will start by itself",
          );
          mockActiveTargets.clear();
        } else clearActivity();
        await until(() => retries.planned() === 1 || mockNotices.length > 0);
        expect(mockNotices).toEqual([]);
        expect(retries.live()).toBe(1);
        expect(mockDaemonCalls).toEqual([]);
        expect((await queueOperation(id)).status).toBe('running');
        expect(await saved(id)).toEqual(edited);
        files.write(file);
        retries.fire();
        await finished(id);
        expectOneEditedStart(identity);
        expect(retries.live()).toBe(0);
      } finally {
        files.cleanUp();
      }
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each([
    ['its hook', 'canopy.json', true],
    ['its PR', 'PR snapshot', true],
    ['its hook', 'canopy.json', false],
  ] as const)(
    'CAN-9907 L0-HM-9: a recheck late in a removal, with %s already moved away (%s), waits for the removal (worktree stays: %s)',
    async (_what, file, stays) => {
      const files = useHookFiles('canopy.json');
      const { withWorkspaceTargetArchiveDrain } = jest.requireActual<
        typeof TargetExclusionModule
      >('../lib/workspace-target-exclusion');
      let endRemoval = (): void => undefined;
      let removal: Promise<void> | undefined;
      try {
        await ownProject('personal');
        const identity = await queueEdited('canopy.json');
        const id = queueId(identity);
        const edited = await saved(id);
        await restart();
        replayPlaceholders(null);
        const retries = holdRetries();
        removal = withWorkspaceTargetArchiveDrain(
          'p',
          'w',
          () =>
            new Promise<void>((resolve) => {
              endRemoval = resolve;
            }),
        );
        files.remove(file);
        mockStartedEvents.length = 0;
        clearActivity();
        await until(() => retries.live() === 1 || mockNotices.length > 0);
        expect(mockNotices).toEqual([]);
        expect(mockStartedEvents.at(-1)?.queuedMessage?.reason).toBe(
          "Waiting for this worktree's removal to finish. You can cancel it.",
        );
        expect(await saved(id)).toEqual(edited);
        if (stays) files.write(file);
        else
          jest
            .mocked(readWorkspaceWorktreesDetailed)
            .mockResolvedValue({ authority: 'ok', worktrees: [] });
        endRemoval();
        await removal;
        retries.fire();
        if (stays) {
          await finished(id);
          expectOneEditedStart(identity);
        } else {
          await failed(identity);
          await until(() => mockNotices.length === 1, 'the notice');
          expect(shown()).toEqual([
            expect.stringContaining('This worktree no longer exists.'),
          ]);
          expect(mockDaemonCalls).toEqual([]);
        }
        expect(retries.live()).toBe(0);
      } finally {
        endRemoval();
        await removal;
        files.cleanUp();
      }
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  describe('CAN-9907: a hook run that a restart interrupted', () => {
    const interruptRun = async (): Promise<{
      files: ReturnType<typeof useHookFiles>;
      execute: jest.Mock;
      openMain: (totalMs?: number) => Promise<void>;
      run: () => Promise<OperationRecord | null>;
      cancel: () => Promise<unknown>;
      waits: () => Promise<void>;
      runsOnce: () => Promise<void>;
    }> => {
      const files = useHookFiles('canopy.json');
      await ownProject('personal');
      const { getProjectRepoStorageKey } = jest.requireActual<
        typeof PrHookStateModule
      >('../lib/github-pr-hook-state');
      jest.mocked(resolveHookForRun).mockResolvedValue({
        cwd: '/project',
        workspaceId: 'p',
        repoStorageKey: getProjectRepoStorageKey(),
        hook: {
          hookKey: 'project:pr:create',
          triggerName: 'pr:create',
          label: 'PR created',
          target: 'project',
          definitionSource: 'repo-canopy',
          actions: [{ type: 'command', command: 'notify' }],
        },
      });
      const { resumedHookRunBody } = await import('../lib/hook-runner');
      const execute = jest.fn(() =>
        Promise.resolve({
          value: {
            success: true,
            exitCode: 0,
            output: '',
            timedOut: false,
            durationMs: 1,
          },
          result: { status: 'succeeded' as const, exitCode: 0, durationMs: 1 },
        }),
      );
      jest.mocked(resumedHookRunBody).mockReturnValue({ execute });
      const { InitiatedWorkEngine } =
        await import('@canopy/core-runtime/node/initiated-work');
      const { OperationService } =
        await import('@canopy/core-runtime/node/operations');
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      const { createHookResumer } = jest.requireActual<typeof RecoveryModule>(
        '../lib/hook-recovery',
      );
      const { operationId } = await runIdentity(PULL_REQUEST, 'queued');
      const run = (): Promise<OperationRecord | null> =>
        mockRuntime.operations.get(operationId);
      return {
        files,
        execute,
        run,
        openMain: async (totalMs = 60_000): Promise<void> => {
          mockRuntime.operations.close();
          const operations = new OperationService({
            openLedger: (): ReturnType<typeof OperationLedger.open> =>
              OperationLedger.open(join(dir, 'operation-ledger.sqlite')),
          });
          const engine = new InitiatedWorkEngine({
            operations,
            recoverableOrigins: ['hook'],
          });
          mockRuntime = { ...mockRuntime, operations, engine };
          engine.registerResumer(
            'hook',
            createHookResumer(() => null, undefined, {
              initialMs: 5,
              maxMs: 10,
              totalMs,
            }),
          );
          jest.mocked(resolveHookForRun).mockClear();
          await operations.ready();
        },
        cancel: (): Promise<unknown> =>
          mockRuntime.operations.cancel(operationId, {
            requestedBy: 'user',
            reason: 'Stop',
          }),
        waits: async (): Promise<void> => {
          await until(
            async () =>
              jest.mocked(resolveHookForRun).mock.calls.length > 2 ||
              (await run())?.status !== 'paused',
            'the pull request to be read again',
          );
          expect(await run()).toMatchObject({ status: 'paused', error: null });
          expect(execute).not.toHaveBeenCalled();
        },
        runsOnce: async (): Promise<void> => {
          await until(async () => {
            const status = (await run())?.status;
            return status === 'completed' || status === 'failed';
          }, 'the hook run to end');
          expect(await run()).toMatchObject({ status: 'completed' });
          expect(execute).toHaveBeenCalledTimes(1);
          expect(resumedHookRunBody).toHaveBeenCalledTimes(1);
          const currentSnapshot: unknown = expect.objectContaining({
            pr: { id: 1, number: PULL_REQUEST.number },
          });
          expect(resumedHookRunBody).toHaveBeenCalledWith(
            expect.objectContaining({ currentSnapshot }),
          );
        },
      };
    };

    it.each(['damaged', 'unreadable', 'incomplete', 'nameless'] as const)(
      'waits while its saved pull request is %s, then runs once',
      async (fault) => {
        const { files, openMain, waits, runsOnce } = await interruptRun();
        try {
          if (fault === 'unreadable') files.makeUnreadable('PR snapshot');
          else
            files.write(
              'PR snapshot',
              {
                damaged: '{ damaged',
                incomplete: '{"version":1}',
                nameless: files.good['PR snapshot'].replace(
                  ',"fullName":"acme/app"',
                  '',
                ),
              }[fault],
            );
          await openMain();
          await waits();
          files.write('PR snapshot');
          await runsOnce();
        } finally {
          files.cleanUp();
        }
      },
      RESTART_CASE_TIMEOUT_MS,
    );

    it.each(['the app quits', 'its retries run out'])(
      'stays saved when %s before its pull request can be read, then runs once after the next start',
      async (stop) => {
        const { files, openMain, waits, run, execute, runsOnce } =
          await interruptRun();
        try {
          files.write('PR snapshot', '{ damaged');
          if (stop === 'the app quits') {
            await openMain();
            await waits();
            mockShutdown.abort();
          } else await openMain(0);
          await mockRuntime.operations.whenReconciled();
          expect(await run()).toMatchObject({ status: 'paused', error: null });
          expect(execute).not.toHaveBeenCalled();
          mockShutdown = new AbortController();
          files.write('PR snapshot');
          await openMain();
          await runsOnce();
        } finally {
          files.cleanUp();
        }
      },
      RESTART_CASE_TIMEOUT_MS,
    );

    it(
      'can be cancelled while it waits and then never runs',
      async () => {
        const { files, openMain, waits, run, cancel, execute } =
          await interruptRun();
        try {
          files.write('PR snapshot', '{ damaged');
          await openMain();
          await waits();
          await cancel();
          files.write('PR snapshot');
          await mockRuntime.operations.whenReconciled();
          expect(await run()).toMatchObject({ status: 'cancelled' });
          await openMain();
          await mockRuntime.operations.whenReconciled();
          expect(await run()).toMatchObject({ status: 'cancelled' });
          expect(execute).not.toHaveBeenCalled();
        } finally {
          files.cleanUp();
        }
      },
      RESTART_CASE_TIMEOUT_MS,
    );

    it.each([
      ['is gone', 'This pull request is no longer tracked.'],
      [
        'names another one',
        'This worktree now tracks another pull request than the one this hook fired for.',
      ],
    ])(
      'still ends when its saved pull request %s',
      async (change, message) => {
        const { files, openMain, run, execute } = await interruptRun();
        try {
          if (change === 'is gone') files.remove('PR snapshot');
          else
            files.write(
              'PR snapshot',
              files.good['PR snapshot'].replace('"number":42', '"number":43'),
            );
          await openMain();
          await mockRuntime.operations.whenReconciled();
          expect(await run()).toMatchObject({
            status: 'failed',
            error: { message },
          });
          expect(execute).not.toHaveBeenCalled();
        } finally {
          files.cleanUp();
        }
      },
      RESTART_CASE_TIMEOUT_MS,
    );
  });

  it(
    'a Claude Code terminal chat opened without Plan mode waits once its hook asks for it',
    async () => {
      mainPromptHarness.useMainRoute();
      mockPreferences = {
        ...preferences(),
        defaultChatInterfaceMode: 'claude-code',
      };
      const action = { model: 'claude-sonnet-4-6' };
      const identity = await runIdentity();
      mockFault = {
        operation: 'core.chat.create',
        kind: 'dies_after',
        times: 1,
      };
      void launchAction(identity, action).catch(() => undefined);
      await until(() => mockOpenChats.has(chatId(identity)));
      configureHook({
        type: 'chat',
        prompt: 'Review',
        ...action,
        planMode: true,
      });
      mockActiveTargets = new Set(['p/w']);
      await restart();
      const retries = holdRetries();
      clearActivity();
      await until(
        () => retries.live() > 0 || mockTerminalLaunches.length > 0,
        'the Plan decision',
      );
      expect(retries.live()).toBe(1);
      expect(mockTerminalLaunches).toEqual([]);
      expect(operations()).toEqual(['core.chat.create']);
      expect((await saved(queueId(identity))).payload).toMatchObject({
        prompt: 'Review',
      });
      expect(mockStartedEvents.at(-1)?.queuedMessage).toMatchObject({
        queueId: queueId(identity),
        forceLocked: true,
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it('keeps an edit made while a recovered chat waits on a failed read, then starts it once', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const identity = await queueChat({ approvalMode: 'auto' });
    const id = queueId(identity);
    const target = {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    };
    const { OperationRecoveryUnavailableError } =
      await import('@canopy/core-runtime/node/operations/service');
    const retries = holdRetries(1_000);
    mockRevalidate.mockRejectedValueOnce(
      new OperationRecoveryUnavailableError('The hook could not be read.'),
    );
    await restart();
    replayPlaceholders(null);
    expect(retries.live()).toBe(1);
    expect((await queueOperation(id)).status).toBe('paused');
    expect(hookChat.hasQueuedHookChat(target)).toBe(true);
    await hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'ask' });
    await hookChat.flushPendingQueuedHookChatWrites(target);
    expect((await saved(id)).payload).toMatchObject({ approvalMode: 'ask' });
    retries.fire();
    clearActivity();
    await finished(id);
    expect(call('core.chat.message.send').params).toMatchObject({
      launchIntent: { approval: { mode: 'ask' } },
    });
    expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
  });

  it('holds a recovered chat to Ask while the approval settings cannot be read', async () => {
    mockWorkspaceDefaultMode = 'auto';
    const identity = await queueChat({ approvalMode: 'auto' });
    await restart();
    replayPlaceholders(null);
    mockApprovalsUnreadable = true;
    clearActivity();
    await finished(queueId(identity));
    expect(call('core.chat.message.send').params).toMatchObject({
      launchIntent: { approval: { mode: 'ask' } },
    });
  });

  it('checks a new chat again when it waited behind an unread recovered one', async () => {
    const first = await queueChat();
    const current = mockRevalidate.getMockImplementation();
    if (!current) throw new Error('Missing chat revalidation');
    const release = Promise.withResolvers<void>();
    mockRevalidate.mockImplementationOnce(async (...args) => {
      await release.promise;
      return current(...args);
    });
    mockRuntime.operations.close();
    mockRuntime = createTestInitiatedWork(dir);
    loadChat();
    await mockRuntime.operations.ready();
    await until(() => mockRevalidate.mock.calls.length > 0);
    const second = await queueChat();
    jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
      authority: 'ok',
      worktrees: [
        { ...legacyRow, uuid: 'w', pausedHookKeys: ['project:pr:create'] },
      ],
    });
    release.resolve();
    await mockRuntime.operations.whenReconciled();
    clearActivity();
    await failed(first);
    await failed(second);
    expect(operations()).toEqual([]);
  });

  it('holds a recovered hook chat when memory becomes high during its final check', async () => {
    const identity = await queueChat();
    const id = queueId(identity);
    await restart();
    replayPlaceholders(null);
    const retries = holdRetries();
    const release = Promise.withResolvers<void>();
    let checking = false;
    jest
      .mocked(readWorkspaceWorktreesDetailed)
      .mockImplementationOnce(async () => {
        checking = true;
        await release.promise;
        return {
          authority: 'ok',
          worktrees: [{ ...legacyRow, uuid: 'w' }],
        };
      });
    clearActivity();
    await until(() => checking, 'the final check');
    holdMemory();
    for (const listener of mockMemoryListeners) listener();
    release.resolve();
    await until(
      () => retries.live() === 1 || operations().length > 0,
      'the memory decision',
    );
    expect(operations()).toEqual([]);
    expect((await saved(id)).payload).toMatchObject({ prompt: 'Review' });
    expect(mockStartedEvents.at(-1)?.queuedMessage).toMatchObject({
      queueId: id,
      reason: 'Starts when memory frees up. Nothing is lost.',
    });
    retries.fire();
    expect(operations()).toEqual([]);
    mockMemoryHeld = false;
    for (const listener of mockMemoryListeners) listener();
    await finished(id);
    expect(operations()).toEqual(RAN);
  });

  it.each([
    ['chat', 'resumes after the lookup works'],
    ['pipeline', 'resumes after the lookup works'],
    ['chat', 'stops on quit'],
    ['pipeline', 'stops on quit'],
    ['pipeline', 'answers a cancel'],
  ] as const)(
    'keeps a saved hook %s while its checkout lookup fails and %s',
    async (kind, outcome) => {
      const { createDaemonHookQueueRoute } =
        await import('../canopy-runtime/daemon-hook-queue-route');
      const { toPortableHookQueuePayload } =
        await import('@canopy/core-runtime/node/initiated-work/hook-queue-portable');
      const identity = await queueChat();
      const id = queueId(identity);
      const operation = await queueOperation(id);
      const details = await saved(id);
      const payload = toPortableHookQueuePayload(
        kind,
        kind === 'chat'
          ? details.payload
          : {
              identity,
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
                hook_key: 'project:pr:create',
                hook_label: 'PR',
                trigger_name: 'pr:create',
                target: 'project',
                action_index: 0,
                triggered_at: '2026-11-05T08:00:00Z',
              },
              enqueuedAt: '2026-11-05T08:00:00Z',
            },
        '/project',
      );
      if (!payload) throw new Error('The saved details are not portable.');
      let push: (item: unknown) => void = () => undefined;
      const answers: unknown[] = [];
      const client = {
        signal: new AbortController().signal,
        openStream: (
          _name: string,
          _params: unknown,
          handlers: { onFrame(frame: unknown): void },
        ): Promise<{ close(): void }> => {
          push = (item): void => handlers.onFrame({ kind: 'item', item });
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
      let available = false;
      const base = jest.fn(() =>
        available
          ? Promise.resolve('/project')
          : Promise.reject(new Error('Checkout unavailable')),
      );
      const route = createDaemonHookQueueRoute({
        client: () => Promise.resolve(client as never),
        base,
        getOperation: (key) => mockRuntime.operations.get(key),
        cancelQueuedPipeline: () => Promise.resolve(false),
        onError: () => undefined,
      });
      const resume = jest.fn(() =>
        Promise.resolve({ status: 'queued' as const }),
      );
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
          queueId: id,
          operation,
        };
        push({
          ...entry,
          step: 'resume',
          requestId: 'resume-1',
          generation: 1,
          saved: {
            runOperationId: identity.operationId,
            actionIndex: 0,
            revision: details.revision,
            savedAt: '2026-11-05T10:00:00Z',
            payload,
          },
        });
        await until(
          () => retries.live() === 1 || answers.length > 0,
          'the checkout retry',
        );
        expect(answers).toEqual([]);
        expect(resume).not.toHaveBeenCalled();
        const lookups = base.mock.calls.length;
        if (outcome === 'answers a cancel') {
          push({ ...entry, step: 'cancelled' });
          await until(() => answers.length === 1, 'the answer');
          expect(answers).toMatchObject([{ status: 'invalidated' }]);
        } else if (outcome === 'stops on quit') {
          route.queue.stopRecovery?.();
          retries.fire();
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          expect(answers).toEqual([]);
        } else {
          available = true;
          retries.fire();
          await until(() => answers.length === 1, 'the answer');
          expect(answers).toEqual([{ status: 'queued' }]);
          expect(resume).toHaveBeenCalledTimes(1);
          return;
        }
        expect(resume).not.toHaveBeenCalled();
        expect(base).toHaveBeenCalledTimes(lookups);
      } finally {
        route.close();
      }
    },
  );

  it.each(['queued behind a chat', 'started at once'] as const)(
    'CAN-9907 L0-HM-8: a prompt of this session (%s) waits while a removal holds its chats, then runs once if the worktree stays',
    async (how) => {
      replayPlaceholders(null);
      const retries = holdRetries();
      mockCreateOutcome = 'rejected';
      mockCreateReason = 'Chat scope is being deleted';
      let identity: HookChatModule.HookChatLaunchIdentity;
      if (how === 'queued behind a chat') {
        identity = await queueChat();
        clearActivity();
      } else {
        identity = await runIdentity();
        await expect(launchAction(identity)).resolves.toMatchObject({
          status: 'queued',
        });
      }
      const id = queueId(identity);
      for (const tries of [1, 2]) {
        await until(
          () => retries.planned() === tries || mockNotices.length > 0,
          'the wait',
        );
        expect(mockNotices).toEqual([]);
        expect(retries.live()).toBe(1);
        await expect(claimState(identity)).resolves.toBe('pending');
        expect((await saved(id)).payload).toMatchObject({ prompt: 'Review' });
        if (tries === 1) retries.fire();
      }
      expect(operations()).toEqual(['core.chat.create', 'core.chat.create']);
      expect(mockStoredCreates.size).toBe(0);

      mockCreateOutcome = 'applied';
      mockCreateReason = undefined;
      retries.fire();
      await finished(id);
      expect(operations()).toEqual([
        'core.chat.create',
        'core.chat.create',
        ...RAN,
      ]);
      expect(mockStoredCreates.size).toBe(1);
      expect(mockStoredSends.size).toBe(1);
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
      await expect(claimState(identity)).resolves.toBe('accepted');
      expect(retries.live()).toBe(0);
      expect(mockNotices).toEqual([]);
    },
  );

  it('CAN-9907 L0-HM-8: a prompt held by a removal is cleared, with one notice and no turn, once the worktree is gone', async () => {
    replayPlaceholders(null);
    const retries = holdRetries();
    const identity = await queueChat();
    mockCreateOutcome = 'rejected';
    mockCreateReason = 'Chat scope is being deleted';
    clearActivity();
    await until(() => retries.live() === 1 || mockNotices.length > 0);
    expect(mockNotices).toEqual([]);
    mockWorkerRoot = null;
    retries.fire();
    await failed(identity);
    await until(() => mockNotices.length === 1, 'the notice');
    expect(shown()).toEqual([
      expect.stringContaining('This chat has no folder to run in.'),
    ]);
    await expect(claimState(identity)).resolves.toBe('not_accepted');
    expect(operations()).toEqual(['core.chat.create']);
    expect(mockTurnsRun).toEqual([]);
    expect(retries.live()).toBe(0);
  });

  it.each([
    ['core.chat.message.send', 'queued behind a chat'],
    ['core.chat.message.send', 'started at once'],
    ['core.chat.turn.launch', 'started at once'],
  ] as const)(
    'CAN-9907 L0-HC9-1: a prompt whose %s finds core-daemon away after its create (%s) stays saved, then runs once in the same chat',
    async (operation, how) => {
      replayPlaceholders(null);
      const retries = holdRetries();
      mockFault = { operation, kind: 'away', times: 2 };
      let identity: HookChatModule.HookChatLaunchIdentity;
      if (how === 'queued behind a chat') {
        identity = await queueChat();
        clearActivity();
      } else {
        identity = await runIdentity();
        await expect(launchAction(identity)).resolves.toMatchObject({
          status: 'queued',
        });
      }
      const id = queueId(identity);
      for (const tries of [1, 2]) {
        await until(
          () => retries.planned() === tries || mockNotices.length > 0,
          'the wait',
        );
        expect(mockNotices).toEqual([]);
        expect(retries.live()).toBe(1);
        await expect(claimState(identity)).resolves.toBe('pending');
        expect((await saved(id)).payload).toMatchObject({ prompt: 'Review' });
        expect([...mockOpenChats]).toEqual([chatId(identity)]);
        expect(mockTurnsRun).toEqual([]);
        retries.fire();
      }
      await finished(id);
      expect(mockStoredCreates.size).toBe(1);
      expect([...mockOpenChats]).toEqual([chatId(identity)]);
      expect(mockStoredSends.size).toBe(1);
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
      await expect(claimState(identity)).resolves.toBe('accepted');
      expect(retries.live()).toBe(0);
      expect(mockNotices).toEqual([]);
    },
  );

  it('CAN-9907 L0-HC9-1: a prompt kept while core-daemon was away is not sent again once the answer to its send is lost', async () => {
    replayPlaceholders(null);
    const retries = holdRetries();
    const identity = await runIdentity();
    mockFault = { operation: 'core.chat.message.send', kind: 'away', times: 1 };
    await expect(launchAction(identity)).resolves.toMatchObject({
      status: 'queued',
    });
    expect(mockStoredSends.size).toBe(0);
    noAnswer();
    retries.fire();
    await failed(identity);
    await until(() => mockNotices.length === 1, 'the notice');
    expect(shown()).toEqual([expect.stringContaining('may have started')]);
    await expect(claimState(identity)).resolves.toBe('not_accepted');
    expect(retries.planned()).toBe(1);
    expect(mockStoredSends.size).toBe(1);
    const calls = operations().length;
    clearActivity();
    await expect(launchAction(identity)).resolves.toMatchObject({
      status: 'removed',
    });
    expect(operations()).toHaveLength(calls);
    expect(mockTurnsRun).toEqual([]);
  });

  it('CAN-9907 L0-HC9-1: a prompt main hands over waits while core-daemon is away, with no error in its chat, then runs once', async () => {
    mainPromptHarness.useMainRoute();
    replayPlaceholders(null);
    const retries = holdRetries();
    mockMainDispatchError = unavailable();
    const identity = await runIdentity();
    await expect(launchAction(identity)).resolves.toMatchObject({
      status: 'queued',
    });
    expect(retries.live()).toBe(1);
    await expect(claimState(identity)).resolves.toBe('pending');
    expect(mainPromptHarness.chatErrors()).toEqual([]);
    expect(mockMainRuns).toEqual([]);
    mockMainDispatchError = undefined;
    retries.fire();
    await finished(queueId(identity));
    expect(mockStoredCreates.size).toBe(1);
    expect(mockMainRuns).toHaveLength(1);
    expect(mockNotices).toEqual([]);
  });

  it('CAN-9907 L0-HC9-1: a prompt main saved and took back because core-daemon went away is not tried again, and the person is told to send it', async () => {
    mainPromptHarness.useMainRoute();
    replayPlaceholders(null);
    const retries = holdRetries();
    const identity = await queueChat();
    mockMainFault = { kind: 'claim_away', times: 1 };
    clearActivity();
    await failed(identity);
    await until(() => mockNotices.length === 1, 'the notice');
    expect(shown()).toEqual([
      expect.stringMatching(
        /opened, but its prompt didn't run\. Send it again from the chat\.$/,
      ),
    ]);
    expect(retries.planned()).toBe(0);
    expect(mockMainDispatches).toHaveLength(1);
    expect(mockMainRuns).toEqual([]);
  });

  const waitsOnce = async (
    identity: HookChatModule.HookChatLaunchIdentity,
    retries: ReturnType<typeof holdRetries>,
  ): Promise<void> => {
    await until(
      () => retries.planned() === 1 || mockNotices.length > 0,
      'the wait',
    );
    expect(mockNotices).toEqual([]);
    expect(retries.live()).toBe(1);
    expect((await saved(queueId(identity))).payload).toMatchObject({
      prompt: 'Review',
    });
    expect(mockTurnsRun).toEqual([]);
  };
  const idsOf = (operation: string): unknown[] =>
    mockDaemonCalls
      .filter((entry) => entry.operation === operation)
      .map(({ params }) => [
        params.commandId ?? params.launchRequestId,
        params.chatId ?? (params.action as { tabId: string }).tabId,
        params.messageId,
      ]);
  const expectOneRun = async (
    identity: HookChatModule.HookChatLaunchIdentity,
    retries: ReturnType<typeof holdRetries>,
  ): Promise<void> => {
    await finished(queueId(identity));
    expect(mockStoredCreates.size).toBe(1);
    expect([...mockOpenChats]).toEqual([chatId(identity)]);
    expect(mockStoredSends.size).toBe(1);
    expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
    await expect(claimState(identity)).resolves.toBe('accepted');
    expect(retries.planned()).toBe(1);
    expect(retries.live()).toBe(0);
    expect(mockNotices).toEqual([]);
  };

  it.each(['claim', 'create'] as const)(
    'CAN-9907 L0-HC9-1 timeout: a prompt whose %s finds no connection in time, before its chat exists, stays saved, then runs once',
    async (step) => {
      replayPlaceholders(null);
      const retries = holdRetries();
      const identity = await queueChat();
      if (step === 'claim')
        jest
          .spyOn(mockRuntime.hookChatClaims, 'claim')
          .mockRejectedValueOnce(mockTimedOut());
      else
        mockFault = {
          operation: 'core.chat.create',
          kind: 'timed_out',
          times: 1,
        };
      clearActivity();
      await waitsOnce(identity, retries);
      expect(mockOpenChats.size).toBe(0);
      retries.fire();
      await expectOneRun(identity, retries);
      const creates = idsOf('core.chat.create');
      expect(creates).toHaveLength(step === 'claim' ? 1 : 2);
      expect(new Set(creates.map((ids) => JSON.stringify(ids))).size).toBe(1);
    },
  );

  it.each(['core.chat.message.send', 'core.chat.turn.launch'] as const)(
    'CAN-9907 L0-HC9-1 timeout: a prompt whose %s finds no connection in time, after its create, stays saved, then runs once in the same chat under the same ids',
    async (operation) => {
      replayPlaceholders(null);
      const retries = holdRetries();
      const identity = await queueChat();
      mockFault = { operation, kind: 'timed_out', times: 1 };
      clearActivity();
      await waitsOnce(identity, retries);
      expect([...mockOpenChats]).toEqual([chatId(identity)]);
      await expect(claimState(identity)).resolves.toBe('pending');
      retries.fire();
      await expectOneRun(identity, retries);
      for (const repeated of ['core.chat.create', operation]) {
        const [first, second, ...more] = idsOf(repeated);
        expect(first).toBeDefined();
        expect(second).toEqual(first);
        expect(more).toEqual([]);
      }
    },
  );

  it('CAN-9907 L0-HC9-1 timeout: a prompt that waited for a connection is not sent again once the answer to its send is lost', async () => {
    replayPlaceholders(null);
    const retries = holdRetries();
    const identity = await queueChat();
    mockFault = {
      operation: 'core.chat.message.send',
      kind: 'timed_out',
      times: 1,
    };
    clearActivity();
    await waitsOnce(identity, retries);
    expect(mockStoredSends.size).toBe(0);
    noAnswer();
    retries.fire();
    await failed(identity);
    await until(() => mockNotices.length === 1, 'the notice');
    expect(shown()).toEqual([expect.stringContaining('may have started')]);
    await expect(claimState(identity)).resolves.toBe('not_accepted');
    expect(retries.planned()).toBe(1);
    expect(retries.live()).toBe(0);
    expect(mockStoredSends.size).toBe(1);
    const calls = operations().length;
    clearActivity();
    await expect(launchAction(identity)).resolves.toMatchObject({
      status: 'removed',
    });
    expect(operations()).toHaveLength(calls);
    expect(mockTurnsRun).toEqual([]);
  });

  it('CAN-9907 L0-HC9-1 timeout: a prompt main hands over waits for a connection, with no error in its chat, then runs once', async () => {
    mainPromptHarness.useMainRoute();
    replayPlaceholders(null);
    const retries = holdRetries();
    const identity = await queueChat();
    mockMainDispatchError = mockTimedOut();
    clearActivity();
    await waitsOnce(identity, retries);
    expect(mainPromptHarness.chatErrors()).toEqual([]);
    expect(mockMainRuns).toEqual([]);
    mockMainDispatchError = undefined;
    retries.fire();
    await finished(queueId(identity));
    expect(mockStoredCreates.size).toBe(1);
    expect(mockMainDispatches.map(({ request }) => request.chatId)).toEqual([
      chatId(identity),
      chatId(identity),
    ]);
    expect(mockMainRuns).toHaveLength(1);
    expect(mockNotices).toEqual([]);
  });

  const endsStopped = async (
    identity: HookChatModule.HookChatLaunchIdentity,
    retries: ReturnType<typeof holdRetries>,
  ): Promise<void> => {
    await until(
      () => mockNotices.length === 1 || retries.planned() > 1,
      'the end of the stopped try',
    );
    expect(retries.planned()).toBe(1);
    expect(retries.live()).toBe(0);
    await failed(identity);
    expect(shown()).toEqual([expect.stringContaining('may have started')]);
    await expect(claimState(identity)).resolves.toBe('not_accepted');
    expect(mainPromptHarness.chatErrors()).toEqual([]);
    mockMainDispatchError = undefined;
    mockOnCreate = undefined;
    clearActivity();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(mockMainRuns).toEqual([]);
    expect(mockTerminalRuns).toEqual([]);
  };
  const readyPress = async (
    identity: HookChatModule.HookChatLaunchIdentity,
    byThisWindow = true,
  ): Promise<{ press: () => void; noted: () => boolean }> => {
    const { noteMainPromptStop } =
      await import('../services/main-prompt-stop-watch');
    let noted = false;
    return {
      press: (): void => {
        noted = noteMainPromptStop(
          { projectId: 'p', worktreeId: 'w', chatId: chatId(identity) },
          undefined,
          byThisWindow,
        );
      },
      noted: () => noted,
    };
  };
  const CANCELLED = { data: { type: 'result', result: 'Cancelled' } };

  it.each([
    ['this window, while its prompt connects', true, 'the send'],
    ['another device, while its prompt connects', false, 'the send'],
    ['this window, while its create connects', true, 'the create'],
  ] as const)(
    'CAN-9907 L0-HC9-1 stop: a second try stopped from %s, with core-daemon away again, never runs its prompt',
    async (_from, byThisWindow, step) => {
      mainPromptHarness.useMainRoute();
      replayPlaceholders(null);
      const retries = holdRetries();
      const identity = await queueChat();
      mockMainDispatchError = unavailable();
      clearActivity();
      await waitsOnce(identity, retries);
      const { press, noted } = await readyPress(identity, byThisWindow);
      mockOnCreate = (): void => {
        press();
        if (step === 'the create') throw unavailable();
      };
      retries.fire();
      await endsStopped(identity, retries);
      expect(noted()).toBe(true);
      expect(mockMainDispatches).toHaveLength(step === 'the send' ? 2 : 1);
      expect(mockChatEvents).toMatchObject(
        byThisWindow && step === 'the send' ? [CANCELLED] : [],
      );
    },
  );

  const queueTerminalChat =
    (): Promise<HookChatModule.HookChatLaunchIdentity> => {
      mainPromptHarness.useMainRoute();
      mockPreferences = {
        ...preferences(),
        defaultChatInterfaceMode: 'claude-code',
      };
      return queueChat({ model: 'claude-sonnet-4-6' });
    };

  it('CAN-9907 L0-HC9-1 stop: a second try of a terminal chat stopped while its prompt connects, with core-daemon away again, never starts its terminal', async () => {
    replayPlaceholders(null);
    const retries = holdRetries();
    const identity = await queueTerminalChat();
    mockFault = { operation: 'core.chat.message.send', kind: 'away', times: 2 };
    clearActivity();
    await waitsOnce(identity, retries);
    expect(mockChatEvents).toEqual([]);
    const { press, noted } = await readyPress(identity);
    mockOnCreate = press;
    retries.fire();
    await endsStopped(identity, retries);
    expect(noted()).toBe(true);
    expect(mockStoredSends.size).toBe(0);
    expect(mockChatEvents).toMatchObject([CANCELLED]);
  });

  it('CAN-9907 L0-HC9-1 stop: a first try of a terminal chat stopped while its prompt connects, with core-daemon away, ends quietly', async () => {
    replayPlaceholders(null);
    const retries = holdRetries();
    const identity = await queueTerminalChat();
    mockFault = { operation: 'core.chat.message.send', kind: 'away', times: 1 };
    const { press, noted } = await readyPress(identity);
    mockOnCreate = press;
    clearActivity();
    await until(
      async () =>
        retries.planned() > 0 ||
        (await queueOperation(queueId(identity))).status === 'completed',
      'the end of the stopped try',
    );
    expect(retries.planned()).toBe(0);
    await finished(queueId(identity));
    expect(noted()).toBe(true);
    expect(mockTerminalRuns).toEqual([]);
    expect(mockStoredSends.size).toBe(0);
    expect(mockChatEvents).toMatchObject([CANCELLED]);
    expect(mockNotices).toEqual([]);
  });

  it('CAN-9907 L0-HC9-1 timeout: a prompt main saved and took back when its connection timed out is not tried again, and the person is told to send it', async () => {
    mainPromptHarness.useMainRoute();
    replayPlaceholders(null);
    const retries = holdRetries();
    const identity = await queueChat();
    mockMainFault = { kind: 'claim_timed_out', times: 1 };
    clearActivity();
    await failed(identity);
    await until(() => mockNotices.length === 1, 'the notice');
    expect(shown()).toEqual([
      expect.stringMatching(
        /opened, but its prompt didn't run\. Send it again from the chat\.$/,
      ),
    ]);
    expect(retries.planned()).toBe(0);
    expect(mockMainDispatches).toHaveLength(1);
    expect(mockMainRuns).toEqual([]);
  });

  it(
    'a recovered hook chat that waits for a sign-in does not hold back the next one in its worktree (CAN-10760)',
    async () => {
      mainPromptHarness.useMainRoute();
      const refused = await queueChat();
      const ready = await queueChat();
      await restart();
      replayPlaceholders(null);
      const retries = holdRetries();
      mockTurnRefusal = (check, chat): Error | undefined =>
        check === 'sign-in' && chat === chatId(refused)
          ? new Error('Tracker needs to be reconnected.')
          : undefined;
      clearActivity();
      await finished(queueId(ready));
      expect(mockMainRuns).toMatchObject([{ chatId: chatId(ready) }]);
      expect((await saved(queueId(refused))).payload).toMatchObject({
        prompt: 'Review',
      });
      mockTurnRefusal = undefined;
      retries.fire();
      await finished(queueId(refused));
      expect(mockMainRuns).toMatchObject([
        { chatId: chatId(ready) },
        { chatId: chatId(refused) },
      ]);
      expect(mockNotices).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each([
    [
      'its organization',
      `org:${MAIN_PROMPT_OTHER_ORGANIZATION}`,
      'named',
      { kind: 'organization', organizationId: MAIN_PROMPT_OTHER_ORGANIZATION },
    ],
    ['nobody, where no owner can be read', 'personal', 'unreadable', undefined],
  ] as const)(
    "asks about a hook's turn before its create as the work of %s, never of the sidebar's organization (CAN-10760)",
    async (_whose, executionContext, workspace, owner) => {
      mainPromptHarness.useMainRoute();
      mockWorkspaceOwner = workspace;
      const identity = await runIdentity();
      await expect(
        launchAction(identity, { executionContext }),
      ).resolves.toMatchObject({ status: 'started' });
      expect(mockGatewayAsks).toHaveLength(1);
      const [asked] = mockGatewayAsks;
      expect(asked?.created).toBe(0);
      if (typeof asked?.owner !== 'function')
        throw new Error('The owner is read only when a check needs it.');
      await expect(asked.owner()).resolves.toEqual(owner);
    },
  );

  const pauseHook = (): void => {
    jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
      authority: 'ok',
      worktrees: [
        { ...legacyRow, uuid: 'w', pausedHookKeys: ['project:pr:create'] },
      ],
    });
  };
  const hookSource = {
    hookKey: 'project:pr:create',
    triggerName: 'pr:create',
    target: 'project',
    pause: 'enforce',
  } as const;
  const openAtFullAccess = (
    route: 'core-daemon' | 'main' | 'terminal',
  ): SharedTypes.ChatHookAction => {
    if (route !== 'core-daemon') mainPromptHarness.useMainRoute();
    if (route === 'terminal')
      mockPreferences = {
        ...preferences(),
        defaultChatInterfaceMode: 'claude-code',
      };
    mockWorkspaceDefaultMode = 'full-access';
    const action: SharedTypes.ChatHookAction = {
      type: 'chat',
      prompt: 'Review',
      approvalMode: 'full-access',
      model: route === 'terminal' ? 'claude-sonnet-4-6' : 'gpt-5.5',
    };
    configureHook(action);
    return action;
  };
  const promptsRun = (): number =>
    mockTurnsRun.length + mockMainRuns.length + mockTerminalRuns.length;
  const modesRun = (): unknown[] => [
    ...mockDaemonCalls.flatMap(({ operation, params }) =>
      operation === 'core.chat.message.send' && params.launchIntent
        ? [
            z
              .looseObject({ approval: z.looseObject({ mode: z.string() }) })
              .parse(params.launchIntent).approval.mode,
          ]
        : [],
    ),
    ...mockMainRuns.map(({ approvalMode }) => approvalMode),
    ...mockTerminalLaunches.map(({ ceiling }) => ceiling),
  ];

  it.each<[string, 'conflicting send' | 'missing origin']>([
    ['gpt-5.5', 'conflicting send'],
    ['claude-sonnet-4-6', 'conflicting send'],
    ['gpt-5.5', 'missing origin'],
  ])(
    'does not replay a manual hook with uncertain handoff (%s, %s)',
    async (model, recovery) => {
      mainPromptHarness.useMainRoute();
      mainPromptHarness.missVariables();
      const action: SharedTypes.ChatHookAction = {
        type: 'chat',
        prompt: 'Review',
        approvalMode: 'ask',
        model,
      };
      configureHook(action);
      mockActiveTargets = new Set(['p/w']);
      mockHookBotPolicy = 'person';
      const identity = await runIdentity();
      const id = queueId(identity);
      const userMessageId = `msg-hook-${identity.operationId}-0`;
      try {
        await expect(
          hookChat.launchHookChat({
            identity,
            definitionSource: 'repo-canopy',
            projectId: 'p',
            worktreeId: 'w',
            action,
            actions: [action],
            prompt: 'Review',
            triggerName: 'pr:create',
            getWindow: () => null,
            botModeOrigins: [],
          }),
        ).resolves.toMatchObject({ status: 'queued' });
        mockMainFault = {
          kind:
            recovery === 'missing origin'
              ? 'dies_before_send'
              : 'dies_after_claim',
          times: 1,
        };
        clearActivity();
        await until(
          () =>
            recovery === 'missing origin'
              ? mockMainDispatches.length === 1
              : mockHostedPrompts.get(userMessageId) === 'claimed',
          'the admitted prompt',
        );
        await expect(claimState(identity)).resolves.toBe('pending');
        replayPlaceholders(null);
        mockActiveTargets = new Set(['p/w']);
        await restart();
        replayPlaceholders(null);
        clearActivity();
        await until(
          async () =>
            ['completed', 'failed'].includes((await queueOperation(id)).status),
          'the recovered hook',
          3_000,
        );
        expect((await queueOperation(id)).status).toBe('failed');
        expect(mockMainDispatches).toHaveLength(model === 'gpt-5.5' ? 1 : 2);
        expect(mockMainRuns).toEqual([]);
        await until(() => mockNotices.length > 0, 'the unknown outcome notice');
        expect(shown()[0]).toContain('may have started');
        expect(shown()[0]).not.toContain("didn't run");
        if (recovery === 'missing origin') {
          expect(shown()[0]).toContain("couldn't verify who started it");
          expect(shown()[0]).toContain('use Run in the Hooks panel');
        }
      } finally {
        mockHookBotPolicy = undefined;
      }
    },
  );

  it('ends a restored configured hook with an unverified origin', async () => {
    const action = openAtFullAccess('main');
    const identity = await queueChat(action);
    await restart();
    replayPlaceholders(null);
    mockHookBotPolicy = 'unknown';
    try {
      const retries = holdRetries();
      clearActivity();
      await until(
        async () =>
          (await queueOperation(queueId(identity))).status === 'failed' ||
          retries.live() > 0,
        'the refused hook to settle or retry',
        3_000,
      );
      expect((await queueOperation(queueId(identity))).status).toBe('failed');
      expect(mockMainRuns).toEqual([]);
      await until(() => mockNotices.length > 0, 'the refusal notice');
      expect(shown()[0]).toContain('Run the hook manually');
    } finally {
      mockHookBotPolicy = undefined;
    }
  });

  it.each(
    (['core-daemon', 'main', 'terminal'] as const).flatMap((route) =>
      (['paused', 'restricted to Ask', 'unreadable'] as const).map(
        (change) => [change, route] as const,
      ),
    ),
  )(
    'CAN-9907 last check: a hook %s after its chat is created and before its prompt leaves never runs with its old settings (%s)',
    async (change, route) => {
      const action = openAtFullAccess(route);
      const identity = await queueChat(action);
      const id = queueId(identity);
      await restart();
      replayPlaceholders(null);
      const retries = holdRetries();
      const config = jest.mocked(readWorkspaceConfigDetailed);
      mockOnCreate = (): void => {
        mockOnCreate = undefined;
        if (change === 'paused') pauseHook();
        else if (change === 'restricted to Ask')
          configureHook({ ...action, approvalMode: 'ask' });
        else config.mockRejectedValue(new Error('Settings unavailable'));
      };
      clearActivity();
      if (change === 'paused') {
        await failed(identity);
        await until(() => mockNotices.length === 1, 'the pause notice');
        expect(shown()[0]).toContain("prompt didn't run");
        expect(shown()[0]).toContain('paused');
        expect(promptsRun()).toBe(0);
        expect(retries.live()).toBe(0);
        return;
      }
      if (change === 'unreadable') {
        await until(
          () =>
            retries.live() === 1 || mockNotices.length > 0 || promptsRun() > 0,
          'the entry to wait',
        );
        expect(retries.live()).toBe(1);
        expect(mockNotices).toEqual([]);
        expect(promptsRun()).toBe(0);
        expect((await saved(id)).payload).toMatchObject({ prompt: 'Review' });
        config.mockResolvedValue(manifestSnapshot);
        retries.fire();
      }
      await finished(id);
      expect(call('core.chat.create').params).toMatchObject({
        action: { approvalMode: 'full-access' },
      });
      expect(mockStoredCreates.size).toBe(1);
      expect(promptsRun()).toBe(1);
      expect(modesRun().at(-1)).toBe(
        change === 'unreadable' ? 'full-access' : 'ask',
      );
      expect(mockNotices).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it(
    'CAN-9907 last check: a hook paused during the immediate retry of an unanswered send is not sent again',
    async () => {
      const action = openAtFullAccess('main');
      const identity = await queueChat(action);
      await restart();
      replayPlaceholders(null);
      mainPromptHarness.setMainFault('send_reply_lost');
      let creates = 0;
      mockOnCreate = (): void => {
        creates += 1;
        if (creates === 2) pauseHook();
      };
      clearActivity();
      await failed(identity);
      await until(() => mockNotices.length === 1, 'the notice');
      expect(creates).toBe(2);
      expect(mockMainDispatches).toHaveLength(1);
      expect(mockMainRuns).toEqual([]);
      expect(shown()).toEqual([expect.stringContaining('may have started')]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each([
    'paused',
    'paused, but run by hand',
    'restricted to Ask',
    'given another prompt',
    'unreadable',
    'unchanged',
  ] as const)(
    'CAN-9907 last check: a hook that waited in this session is read again before it starts (%s)',
    async (change) => {
      const action = openAtFullAccess('core-daemon');
      mockActiveTargets = new Set(['p/w']);
      const identity = await runIdentity();
      await expect(
        hookChat.launchHookChat({
          definitionSource: 'repo-canopy',
          identity,
          projectId: 'p',
          worktreeId: 'w',
          actions: [action],
          action,
          prompt: 'Review',
          triggerName: 'pr:create',
          hookSource: {
            ...hookSource,
            pause: change === 'paused, but run by hand' ? 'bypass' : 'enforce',
          },
          getWindow: () => null,
        }),
      ).resolves.toMatchObject({ status: 'queued' });
      replayPlaceholders(null);
      const retries = holdRetries();
      const config = jest.mocked(readWorkspaceConfigDetailed);
      if (change.startsWith('paused')) pauseHook();
      if (change === 'restricted to Ask')
        configureHook({ ...action, approvalMode: 'ask' });
      if (change === 'given another prompt')
        configureHook({ ...action, prompt: 'Inspect' });
      if (change === 'unreadable')
        config.mockRejectedValue(new Error('Settings unavailable'));
      const mark = jest.spyOn(mockRuntime.hookQueue, 'markStarting');
      clearActivity();
      if (change === 'paused') {
        await failed(identity);
        await until(() => mockNotices.length === 1, 'the pause notice');
        expect(shown()[0]).toContain('paused');
        expect(operations()).toEqual([]);
        return;
      }
      if (change === 'unreadable') {
        await until(
          () => retries.live() === 1 || operations().length > 0,
          'the entry to wait',
        );
        expect(operations()).toEqual([]);
        expect((await saved(queueId(identity))).payload).toMatchObject({
          prompt: 'Review',
        });
        config.mockResolvedValue(manifestSnapshot);
        retries.fire();
      }
      await finished(queueId(identity));
      const narrowed =
        change === 'restricted to Ask' || change === 'given another prompt';
      expect(call('core.chat.create').params).toMatchObject({
        action: { approvalMode: narrowed ? 'ask' : 'full-access' },
      });
      expect(modesRun()).toEqual([narrowed ? 'ask' : 'full-access']);
      expect(mockTurnsRun).toHaveLength(1);
      if (change !== 'unreadable') expect(mark).toHaveBeenCalledTimes(1);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  const queueInThisSession = async (
    action: SharedTypes.ChatHookAction,
  ): Promise<HookChatModule.HookChatLaunchIdentity> => {
    mockActiveTargets = new Set(['p/w']);
    const identity = await runIdentity();
    await expect(
      hookChat.launchHookChat({
        definitionSource: 'repo-canopy',
        identity,
        projectId: 'p',
        worktreeId: 'w',
        actions: [action],
        action,
        prompt: 'Review',
        triggerName: 'pr:create',
        hookSource,
        getWindow: () => null,
      }),
    ).resolves.toMatchObject({ status: 'queued' });
    return identity;
  };

  it(
    'CAN-9907 last check: a hook that gains Plan mode while it waits keeps waiting where Plan mode cannot run',
    async () => {
      const action = openAtFullAccess('core-daemon');
      const identity = await queueInThisSession(action);
      replayPlaceholders(null);
      const retries = holdRetries();
      configureHook({ ...action, planMode: true });
      clearActivity();
      for (const tries of [1, 2]) {
        await until(
          () =>
            retries.planned() === tries ||
            operations().length > 0 ||
            mockNotices.length > 0,
          `try ${tries}`,
        );
        expect(operations()).toEqual([]);
        expect(mockNotices).toEqual([]);
        expect(retries.live()).toBe(1);
        if (tries === 1) retries.fire();
      }
      expect((await saved(queueId(identity))).payload).toMatchObject({
        prompt: 'Review',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each([
    ['only Plan mode changed', 'full-access'],
    ['restricted to Ask as well', 'ask'],
  ] as const)(
    'CAN-9907 last check: a hook that gains Plan mode while it waits and then loses it runs once (%s)',
    async (_change, approvalMode) => {
      const action = openAtFullAccess('core-daemon');
      const identity = await queueInThisSession(action);
      replayPlaceholders(null);
      const retries = holdRetries();
      configureHook({ ...action, approvalMode, planMode: true });
      clearActivity();
      await until(
        () =>
          retries.planned() > 0 ||
          operations().length > 0 ||
          mockNotices.length > 0,
        'the entry to wait',
      );
      expect(operations()).toEqual([]);
      expect(mockNotices).toEqual([]);
      expect(retries.live()).toBe(1);

      configureHook({ ...action, approvalMode });
      retries.fire();
      await until(
        () =>
          promptsRun() > 0 || retries.planned() > 1 || mockNotices.length > 0,
        'the prompt to run',
      );
      expect(mockNotices).toEqual([]);
      expect(retries.planned()).toBe(1);
      await finished(queueId(identity));
      const { params } = call('core.chat.create');
      expect(params).toMatchObject({ action: { approvalMode } });
      expect(params).not.toHaveProperty('action.planMode', true);
      expect(mockStoredCreates.size).toBe(1);
      expect(modesRun()).toEqual([approvalMode]);
      expect(promptsRun()).toBe(1);
      expect(mockNotices).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  type StopSource = 'this computer' | 'another device';
  const PLACES = {
    main: 'a chat main runs',
    terminal: 'a terminal chat',
    'core-daemon': 'a chat core-daemon runs',
  } as const;
  const WAITED = ['in this session', 'after a restart'] as const;
  const queueToStart = async (
    route: keyof typeof PLACES,
    waited: (typeof WAITED)[number],
  ): Promise<HookChatModule.HookChatLaunchIdentity> => {
    const action = openAtFullAccess(route);
    const identity =
      waited === 'in this session'
        ? await queueInThisSession(action)
        : await queueChat(action);
    if (waited === 'after a restart') await restart();
    replayPlaceholders(null);
    return identity;
  };
  const readyStop = async (
    identity: HookChatModule.HookChatLaunchIdentity,
    route: keyof typeof PLACES,
    from: StopSource,
  ): Promise<() => void> => {
    const chat = { projectId: 'p', worktreeId: 'w', chatId: chatId(identity) };
    if (route === 'core-daemon') {
      const { endDaemonSendWaits } =
        await import('../canopy-runtime/daemon-chat-send-launch');
      return () => endDaemonSendWaits(chat);
    }
    const { noteMainPromptStop } =
      await import('../services/main-prompt-stop-watch');
    return () => {
      noteMainPromptStop(chat, undefined, from === 'this computer');
    };
  };
  const failLastCheck = (during: () => void = () => undefined): void => {
    jest.mocked(readWorkspaceConfigDetailed).mockImplementation(() => {
      during();
      return Promise.reject(new Error('Settings unavailable'));
    });
  };
  const waitsOrEnds = async (
    identity: HookChatModule.HookChatLaunchIdentity,
    retries: ReturnType<typeof holdRetries>,
  ): Promise<void> => {
    await until(async () => {
      const { status } = await queueOperation(queueId(identity));
      return (
        retries.live() > 0 || status === 'completed' || status === 'failed'
      );
    }, 'the entry to wait or end');
  };
  it.each(['main', 'terminal'] as const)(
    'a recovered %s chat shows no failure while waiting to confirm its owner and runs once',
    async (route) => {
      const identity = await queueToStart(route, 'after a restart');
      const retries = holdRetries();
      mockOwnerAtTurn = 'unread';
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(retries.live()).toBe(1);
      expect(promptsRun()).toBe(0);
      expect(mainPromptHarness.chatErrors()).toEqual([]);
      expect(mockNotices).toEqual([]);
      mockOwnerAtTurn = undefined;
      retries.fire();
      await finished(queueId(identity));
      expect(mockStoredCreates.size).toBe(1);
      expect(promptsRun()).toBe(1);
      expect(mainPromptHarness.chatErrors()).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  const staysEnded = async (
    identity: HookChatModule.HookChatLaunchIdentity,
    status: 'completed' | 'failed',
  ): Promise<void> => {
    expect((await queueOperation(queueId(identity))).status).toBe(status);
    jest
      .mocked(readWorkspaceConfigDetailed)
      .mockResolvedValue(manifestSnapshot);
    const calls = operations().length;
    await restart();
    replayPlaceholders(null);
    clearActivity();
    expect((await queueOperation(queueId(identity))).status).toBe(status);
    expect(operations()).toHaveLength(calls);
    expect(promptsRun()).toBe(0);
  };

  it.each(
    (
      [
        ['this computer', 'main'],
        ['another device', 'main'],
        ['this computer', 'terminal'],
        ['another device', 'terminal'],
        ['this computer', 'core-daemon'],
      ] as const
    ).flatMap(([from, route]) =>
      WAITED.map((waited) => [from, PLACES[route], waited, route] as const),
    ),
  )(
    'CAN-9907 stopped hook: a Stop from %s during the last check in %s ends the hook for good (%s)',
    async (from, _place, waited, route) => {
      const identity = await queueToStart(route, waited);
      const retries = holdRetries();
      const stop = await readyStop(identity, route, from);
      mockOnCreate = (): void => {
        mockOnCreate = undefined;
        failLastCheck(stop);
      };
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(retries.live()).toBe(0);
      expect(promptsRun()).toBe(0);
      const quiet = from === 'this computer' && route !== 'core-daemon';
      if (quiet) {
        expect(mockNotices).toEqual([]);
        expect(mockChatEvents).toMatchObject([
          { data: { type: 'result', result: 'Cancelled' } },
        ]);
      } else {
        await until(() => mockNotices.length === 1, 'the notice');
        expect(shown()[0]).toContain("prompt didn't run");
        expect(shown()[0]).toContain('was stopped before its prompt was sent');
        expect(mainPromptHarness.chatErrors()).toEqual(
          route === 'core-daemon'
            ? []
            : ["The chat was created, but its prompt didn't run."],
        );
      }
      await staysEnded(identity, quiet ? 'completed' : 'failed');
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it(
    'CAN-9907 stopped hook: a Stop while an unanswered create is asked about again ends the hook for good',
    async () => {
      const identity = await queueToStart('main', 'after a restart');
      const retries = holdRetries();
      const stop = await readyStop(identity, 'main', 'this computer');
      const { CanopyOutcomeUnknownError } =
        await import('@canopy/core-client/outcome');
      mockOnCreate = (): void => {
        mockOnCreate = undefined;
        failLastCheck(stop);
        throw new CanopyOutcomeUnknownError();
      };
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(retries.live()).toBe(0);
      await until(() => mockNotices.length === 1, 'the notice');
      expect(shown()[0]).toContain('may have started');
      await staysEnded(identity, 'failed');
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(WAITED)(
    'CAN-9907 stopped while away: a Stop on a second try whose last check fails because core-daemon is away again ends the hook for good (%s)',
    async (waited) => {
      const identity = await queueToStart('main', waited);
      const retries = holdRetries();
      mockMainDispatchError = unavailable();
      clearActivity();
      await waitsOnce(identity, retries);
      const { press, noted } = await readyPress(identity);
      mockOnCreate = (): void => {
        press();
        jest.mocked(resolveHookForRun).mockRejectedValueOnce(unavailable());
      };
      retries.fire();
      await endsStopped(identity, retries);
      expect(noted()).toBe(true);
      expect(mockMainDispatches).toHaveLength(1);
      expect(mockChatEvents).toMatchObject([CANCELLED]);
      await staysEnded(identity, 'failed');
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(
    (['main', 'terminal', 'core-daemon'] as const).flatMap((route) =>
      WAITED.map((waited) => [PLACES[route], waited, route] as const),
    ),
  )(
    'CAN-9907 stopped hook: with no Stop, a last check that fails shows no error in %s, and the hook waits and runs once (%s)',
    async (_place, waited, route) => {
      const identity = await queueToStart(route, waited);
      const retries = holdRetries();
      mockOnCreate = (): void => {
        mockOnCreate = undefined;
        failLastCheck();
      };
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(retries.live()).toBe(1);
      expect(promptsRun()).toBe(0);
      expect(mockNotices).toEqual([]);
      expect(mainPromptHarness.chatErrors()).toEqual([]);
      jest
        .mocked(readWorkspaceConfigDetailed)
        .mockResolvedValue(manifestSnapshot);
      retries.fire();
      await finished(queueId(identity));
      expect(mockStoredCreates.size).toBe(1);
      expect(promptsRun()).toBe(1);
      expect(mockNotices).toEqual([]);
      expect(mainPromptHarness.chatErrors()).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(['another message', 'its own prompt'] as const)(
    'CAN-9907 named stop: with two sends in one chat, a Stop of %s during the last check decides only for that message',
    async (stopped) => {
      const identity = await queueToStart('core-daemon', 'in this session');
      const retries = holdRetries();
      const { endDaemonSendWaits, routeChatSendToDaemon } =
        await import('../canopy-runtime/daemon-chat-send-launch');
      const chat = {
        projectId: 'p',
        worktreeId: 'w',
        chatId: chatId(identity),
      };
      const other = 'msg-typed-beside';
      const held = Promise.withResolvers<void>();
      const checking = jest.fn(() => held.promise);
      const send = jest.fn(() => Promise.reject(new Error('Never sent.')));
      let typed: Promise<unknown> | undefined;
      mockOnCreate = (): void => {
        mockOnCreate = undefined;
        typed = routeChatSendToDaemon(
          { ...chat, userMessageId: other, text: 'And this' },
          {
            caller: () => WINDOW_CALLER,
            route: () => 'daemon',
            platform: () => 'darwin',
            resolveCwd: () => '/host/only/w',
            findWorkerRoot: () => Promise.resolve({ id: 'root-w' }),
            approvalRevision: () => 3,
            assertCanRun: checking,
            send,
          },
        ).catch(() => undefined);
        failLastCheck(() =>
          endDaemonSendWaits({
            ...chat,
            expectedUserMessageId:
              stopped === 'another message'
                ? other
                : hookChat.hookChatIds(identity).userMessageId,
          }),
        );
      };
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(checking).toHaveBeenCalledTimes(1);
      held.reject(new Error('Not sent.'));
      await typed;
      expect(send).not.toHaveBeenCalled();
      expect(promptsRun()).toBe(0);
      if (stopped === 'its own prompt') {
        expect(retries.live()).toBe(0);
        await until(() => mockNotices.length === 1, 'the notice');
        expect(shown()[0]).toContain('was stopped before its prompt was sent');
        await staysEnded(identity, 'failed');
        return;
      }
      expect(retries.live()).toBe(1);
      expect(mockNotices).toEqual([]);
      jest
        .mocked(readWorkspaceConfigDetailed)
        .mockResolvedValue(manifestSnapshot);
      retries.fire();
      await finished(queueId(identity));
      expect(mockStoredCreates.size).toBe(1);
      expect(mockTurnsRun).toEqual([
        hookChat.hookChatIds(identity).userMessageId,
      ]);
      expect(mockNotices).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(
    WAITED.flatMap((waited) =>
      (['core.chat.message.send', 'core.chat.turn.launch'] as const).map(
        (operation) => [operation, waited] as const,
      ),
    ),
  )(
    'CAN-9907 lost Stop: a Stop during a first %s that fails because core-daemon is away ends the hook for good (%s)',
    async (operation, waited) => {
      const identity = await queueToStart('core-daemon', waited);
      const retries = holdRetries();
      const during = await readyStop(identity, 'core-daemon', 'this computer');
      mockFault = { operation, kind: 'away', times: 1, during };
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(mockFault.times).toBe(0);
      expect(retries.live()).toBe(0);
      expect(promptsRun()).toBe(0);
      await until(() => mockNotices.length === 1, 'the notice');
      expect(shown()[0]).toContain("prompt didn't run");
      expect(shown()[0]).toContain('was stopped before its prompt was sent');
      await expect(claimState(identity)).resolves.toBe('not_accepted');
      await staysEnded(identity, 'failed');
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(WAITED)(
    'CAN-9907 lost Stop: a Stop during a first send whose answer is lost is not followed by another send, and the hook may have started (%s)',
    async (waited) => {
      const identity = await queueToStart('core-daemon', waited);
      const retries = holdRetries();
      const during = await readyStop(identity, 'core-daemon', 'this computer');
      mockFault = {
        operation: 'core.chat.message.send',
        kind: 'reply_lost',
        times: 1,
        during,
      };
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(retries.live()).toBe(0);
      expect(
        operations().filter((name) => name === 'core.chat.message.send'),
      ).toHaveLength(1);
      expect(promptsRun()).toBe(0);
      await until(() => mockNotices.length === 1, 'the notice');
      expect(shown()[0]).toContain('may have started');
      await expect(claimState(identity)).resolves.toBe('not_accepted');
      await staysEnded(identity, 'failed');
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each([
    ['in this session', 'nothing happens'],
    ['after a restart', 'nothing happens'],
    ['after a restart', 'the app quits'],
  ] as const)(
    'CAN-9907 no Stop: a hook whose first send fails because core-daemon is away waits, then runs once (%s, %s during the send)',
    async (waited, event) => {
      const identity = await queueToStart('core-daemon', waited);
      const retries = holdRetries();
      const quits = event === 'the app quits';
      mockFault = {
        operation: 'core.chat.message.send',
        kind: 'away',
        times: 1,
        ...(quits && { during: (): void => mockShutdown.abort() }),
      };
      clearActivity();
      await waitsOrEnds(identity, retries);
      expect(retries.live()).toBe(1);
      expect(promptsRun()).toBe(0);
      expect(mockNotices).toEqual([]);
      await expect(claimState(identity)).resolves.toBe('pending');
      if (quits) {
        mockShutdown = new AbortController();
        await restart();
        replayPlaceholders(null);
        clearActivity();
      } else retries.fire();
      await finished(queueId(identity));
      expect(mockStoredCreates.size).toBe(1);
      expect(mockStoredSends.size).toBe(1);
      expect(mockTurnsRun).toEqual([
        hookChat.hookChatIds(identity).userMessageId,
      ]);
      expect(mockNotices).toEqual([]);
      expect(mainPromptHarness.chatErrors()).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it('CAN-9907 last check: approvals tightened while a waiting hook is marked as starting narrow that start, marked once', async () => {
    mockWorkspaceDefaultMode = 'full-access';
    mockActiveTargets = new Set(['p/w']);
    const identity = await runIdentity();
    const action: SharedTypes.ChatHookAction = {
      type: 'chat',
      prompt: 'Review',
      model: 'gpt-5.5',
    };
    await expect(
      hookChat.launchHookChat({
        definitionSource: 'repo-canopy',
        identity,
        projectId: 'p',
        worktreeId: 'w',
        actions: [action],
        action,
        prompt: 'Review',
        triggerName: 'pr:create',
        hookSource,
        getWindow: () => null,
      }),
    ).resolves.toMatchObject({ status: 'queued' });
    const queue = mockRuntime.hookQueue;
    const markStarting = queue.markStarting.bind(queue);
    const mark = jest
      .spyOn(queue, 'markStarting')
      .mockImplementation(async (operationId) => {
        const marked = await markStarting(operationId);
        mockWorkspaceDefaultMode = 'ask';
        return marked;
      });
    clearActivity();
    await finished(queueId(identity));
    expect(mark).toHaveBeenCalledTimes(1);
    expect(modesRun()).toEqual(['ask']);
  });

  it(
    'replays the original create after two restarts, though the hook became stricter',
    async () => {
      mockWorkspaceDefaultMode = 'auto';
      const action = {
        type: 'chat' as const,
        prompt: 'Review',
        model: 'gpt-5.5',
        approvalMode: 'auto' as const,
      };
      const identity = await runIdentity();
      mockFault = {
        operation: 'core.chat.create',
        kind: 'dies_after',
        times: 1,
      };
      void launchAction(identity, action).catch(() => undefined);
      await until(() => mockOpenChats.has(chatId(identity)));
      configureHook(
        { ...action, approvalMode: 'ask' },
        { type: 'chat', prompt: 'Publish', approvalMode: 'auto' },
      );
      mockRevalidate.mockImplementation(
        jest.requireActual<typeof RecoveryModule>('../lib/hook-recovery')
          .revalidateQueuedHookWork,
      );
      mockActiveTargets = new Set(['p/w']);
      for (let restarts = 1; restarts <= 2; restarts++) {
        await restart();
        expect((await queueOperation(queueId(identity))).status).toBe('queued');
      }
      clearActivity();
      await finished(queueId(identity));
      const creates = mockDaemonCalls.filter(
        ({ operation }) => operation === 'core.chat.create',
      );
      expect(creates).toHaveLength(2);
      expect(creates[0]?.params.action).toMatchObject({ approvalMode: 'auto' });
      expect(creates[1]?.params).toEqual(creates[0]?.params);
      expect(call('core.chat.message.send').params).toMatchObject({
        launchIntent: { approval: { mode: 'ask' } },
      });
      expect(mockTurnsRun).toHaveLength(1);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each([
    "main's own lock",
    "core-daemon's refusal of the prompt",
    "core-daemon's refusal of the launch",
  ] as const)(
    'CAN-9905 row 211: a hook chat a Split PR holds back by %s waits, and runs once when the split is over',
    async (by) => {
      replayPlaceholders(null);
      const retries = holdRetries();
      if (by === "main's own lock") mockSplitLocked = true;
      else if (by === "core-daemon's refusal of the launch")
        mockLaunchSplitLocked = true;
      else
        mockSendError = new CanopyOperationError({
          kind: 'failed_precondition',
          message: 'This worktree is locked while a Split PR is in progress.',
          details: { reason: 'split_locked' },
          retry: { kind: 'never' },
        });
      const identity = await runIdentity();
      const holds = (worktreeId = 'w'): Promise<boolean> =>
        hasWaitingHookChat({ projectId: 'p', worktreeId });
      await expect(holds()).resolves.toBe(false);
      await expect(launchAction(identity)).resolves.toMatchObject({
        status: 'queued',
      });
      await expect(holds()).resolves.toBe(true);
      await expect(holds('w-other')).resolves.toBe(false);
      expect(mockStoredCreates.size).toBe(by === "main's own lock" ? 0 : 1);
      retries.fire();
      await until(() => retries.planned() === 2, 'the second wait');
      expect(mockTurnsRun).toEqual([]);
      expect(mockNotices).toHaveLength(0);
      expect((await queueOperation(queueId(identity))).status).not.toBe(
        'failed',
      );
      await expect(claimState(identity)).resolves.toBe('pending');

      mockSplitLocked = false;
      mockSendError = undefined;
      mockLaunchSplitLocked = false;
      await expect(holds()).resolves.toBe(true);
      retries.fire();
      await finished(queueId(identity));
      await until(async () => !(await holds()), 'the start to be over');
      expect(mockTurnsRun).toHaveLength(1);
      expect(mockStoredCreates.size).toBe(1);
      expect(mockStoredSends.size).toBe(1);
      expect(mockNotices).toHaveLength(0);
    },
  );

  it(
    'CAN-9907 L0-SH-1: shows a queued hook chat whose recovery failed, in a fixed sentence without the raw error',
    async () => {
      await queueChat();
      const error = new Error(RAW_ERROR);
      mockRevalidate.mockRejectedValueOnce(error);
      await restart();
      replayPlaceholders(null);
      expect(shown()).toEqual([
        expect.stringMatching(/^Couldn't start the chat for the /),
      ]);
      expect(shown()).toEqual([expect.stringMatching(UNEXPECTED)]);
      expect(JSON.stringify(mockNotices)).not.toContain('/Users/ada');
      expect(mockLoggedErrors).toContain(error);
      expect(mockDaemonCalls).toHaveLength(0);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  const openWhileQuitting = async (
    step: 'reconcile' | 'resume',
    quit: 'before' | 'during',
  ): Promise<{ answered: () => boolean }> => {
    mockRuntime.operations.close();
    mockRuntime = createTestInitiatedWork(dir);
    if (quit === 'before') mockHooksHeld = true;
    loadChat();
    const wrapped = registeredChatHost;
    if (!wrapped) throw new Error('No hook chat host');
    const asked = jest.spyOn(wrapped, step);
    void mockRuntime.operations.ready().catch(() => undefined);
    await until(() => asked.mock.calls.length > 0, step);
    let answered = false;
    const settled = (): void => {
      answered = true;
    };
    const [first] = asked.mock.results;
    if (!first) throw new Error(`No ${step} result`);
    void (first.value as Promise<unknown>).then(settled, settled);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    return { answered: () => answered };
  };
  const nextLaunch = async (): Promise<void> => {
    mockHooksHeld = false;
    await restart();
    clearActivity();
  };

  it(
    'CAN-9905 I-1: a quit before the recovery of a hook chat that may have started leaves it saved, and the next launch runs it once',
    async () => {
      const identity = await runIdentity();
      mockFault = {
        operation: 'core.chat.create',
        kind: 'dies_before',
        times: 1,
      };
      void launchAction(identity).catch(() => undefined);
      await until(() => operations().includes('core.chat.create'));
      const { answered } = await openWhileQuitting('reconcile', 'before');
      expect(answered()).toBe(false);
      expect((await queueOperation(queueId(identity))).status).not.toBe(
        'failed',
      );
      await expect(saved(queueId(identity))).resolves.toBeDefined();
      replayPlaceholders(null);
      expect(mockNotices).toHaveLength(0);
      await nextLaunch();
      await finished(queueId(identity));
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
      expect(mockStoredSends.size).toBe(1);
      replayPlaceholders(null);
      expect(shown()).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each([
    ['before it is asked', 'before'],
    ['while its recovery finds it invalid', 'during'],
  ] as const)(
    'CAN-9905 I-1: a quit %s leaves a waiting hook chat saved with no notice, and the next launch runs it once',
    async (_name, quit) => {
      const identity = await queueChat();
      if (quit === 'during')
        mockRevalidate.mockImplementationOnce(() => {
          mockHooksHeld = true;
          return Promise.resolve({
            status: 'invalidated' as const,
            message: 'The repository is no longer in the project.',
          });
        });
      const revalidated = mockRevalidate.mock.calls.length;
      const { answered } = await openWhileQuitting('resume', quit);
      expect(
        quit === 'before' ? mockRevalidate.mock.calls.length - revalidated : 0,
      ).toBe(0);
      expect(answered()).toBe(false);
      expect((await queueOperation(queueId(identity))).status).not.toBe(
        'failed',
      );
      await expect(saved(queueId(identity))).resolves.toBeDefined();
      replayPlaceholders(null);
      expect(mockNotices).toHaveLength(0);
      await nextLaunch();
      await finished(queueId(identity));
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
      replayPlaceholders(null);
      expect(shown()).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  type HookQueueRoute = ReturnType<
    typeof HookQueueRouteModule.createDaemonHookQueueRoute
  >;
  type QueueFault = 'reject' | 'drop-release' | 'lose-answer' | 'lose-outcome';
  async function openDaemonQueue(clock = Date.now): Promise<{
    ledger: TestInitiatedWork['operations'];
    attach: (fault?: QueueFault) => HookQueueRoute;
    replies: string[];
    queuedReplies: unknown[];
    reservedIds: string[];
    reopen: (owner: string) => Promise<void>;
    queue: TestInitiatedWork['hookQueue'];
    saves: string;
    steps: string[];
  }> {
    mockRuntime.operations.close();
    const steps: string[] = [];
    const replies: string[] = [];
    const queuedReplies: unknown[] = [];
    let disconnect = (): void => {
      throw new Error('No subscription');
    };

    const { createDaemonHookQueueRoute } =
      await import('../canopy-runtime/daemon-hook-queue-route');
    const { createDaemonHookQueue } =
      await import('@canopy/core-runtime/node/initiated-work/daemon-hook-queue');
    const { InitiatedWorkEngine } =
      await import('@canopy/core-runtime/node/initiated-work');
    const { OperationService } =
      await import('@canopy/core-runtime/node/operations');
    const { OperationLedger } =
      await import('@canopy/core-runtime/node/operations/ledger');
    const reservedIds: string[] = [];
    const openLedger = (): InstanceType<typeof OperationService> =>
      new OperationService({
        openLedger: (): ReturnType<typeof OperationLedger.open> =>
          OperationLedger.open(join(dir, 'operation-ledger.sqlite'), { clock }),
      });
    let ledger = openLedger();
    const openQueue = (): ReturnType<typeof createDaemonHookQueue> =>
      createDaemonHookQueue({
        dataRoot: dir,
        operations: ledger,
        checkoutDir: () => Promise.resolve('/project'),
      });
    let daemon = openQueue();
    let engine = new InitiatedWorkEngine({ operations: ledger });
    const attach = (fault?: QueueFault): HookQueueRoute => {
      let answerLost = false;
      const signal = new AbortController().signal;
      const context = {
        caller: { clientInstanceId: 'main', grants: [] },
        signal,
      };
      type Handler = (...args: unknown[]) => Promise<unknown>;
      const handler = (
        kind: 'queries' | 'instructions' | 'streams',
        name: string,
      ): Handler =>
        (daemon.module.handlers[kind] as unknown as Record<string, Handler>)[
          name
        ];
      const route = createDaemonHookQueueRoute({
        client: () =>
          Promise.resolve({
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
            query: (name: string, params: unknown) =>
              handler('queries', name)(params, context),
            instruction: (name: string, params: unknown) => {
              if (name === 'core.initiatedWork.queue.resume') {
                const reply = z
                  .object({ answer: z.object({ status: z.string() }) })
                  .parse(params);
                replies.push(reply.answer.status);
                if (
                  fault === 'lose-answer' &&
                  reply.answer.status === 'cancelled' &&
                  !answerLost
                ) {
                  answerLost = true;
                  disconnect();
                  return Promise.reject(new Error('Cancel answer lost'));
                }
                if (reply.answer.status === 'queued') {
                  queuedReplies.push(reply);
                  if (fault === 'reject' && queuedReplies.length === 1)
                    return Promise.reject(new Error('Reply never delivered.'));
                }
              }
              return handler('instructions', name)(params, context);
            },
            openStream: async (
              name: string,
              params: unknown,
              { onFrame }: { onFrame: (frame: unknown) => void },
            ) => {
              disconnect = (): void =>
                onFrame({ kind: 'end', outcome: 'error' });
              return {
                close: (await handler('streams', name)(params, context, {
                  emit: (item: unknown) => {
                    const step = z
                      .object({ step: z.string() })
                      .parse(item).step;
                    steps.push(step);
                    if (step === 'reserve')
                      reservedIds.push(
                        z.object({ queueId: z.string() }).parse(item).queueId,
                      );
                    if (fault === 'drop-release' && steps.at(-1) === 'released')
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
                })) as () => void,
              };
            },
          } as never),
        base: () => Promise.resolve('/project'),
        getOperation: (operationId) => ledger.get(operationId),
        cancelQueuedPipeline: () => Promise.resolve(false),
        onError: (): void => undefined,
      });
      mockRuntime = {
        operations: ledger,
        engine,
        hookChatClaims: route.claims,
        hookQueue: route.queue,
      } as unknown as TestInitiatedWork;
      loadChat();
      return route;
    };
    return {
      get ledger() {
        return ledger;
      },
      reservedIds,
      async reopen(owner) {
        disconnect();
        await ledger.whenReconciled();
        ledger.close();
        ledger = openLedger();
        daemon = openQueue();
        engine = new InitiatedWorkEngine({ operations: ledger });
        mockRuntime = { ...mockRuntime, operations: ledger, engine };
        await ledger.runAsOwner(owner);
      },
      attach,
      queue: daemon.queue,
      steps,
      replies,
      queuedReplies,
      saves: join(dir, 'initiated-work', 'hook-queue'),
    };
  }

  function readChatDefinitions(...actions: SharedTypes.ChatHookAction[]): void {
    jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
      authority: 'ok',
      worktrees: [{ ...legacyRow, uuid: 'w' }],
    });
    mockRevalidate.mockImplementation(
      jest.requireActual<typeof RecoveryModule>('../lib/hook-recovery')
        .revalidateQueuedHookWork,
    );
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
        actions,
      },
    });
  }

  const GATEWAY_MODEL = 'custom@org-1';
  const registerGatewayModel = (
    recommendedHarness: 'claude' | 'codex' = 'codex',
    types: typeof SharedTypes = models,
  ): void => {
    const model = {
      recommendedHarness,
      contextWindow: 200_000,
      supportsPromptCaching: false,
      supportedThinkingLevels: [],
      toolSchemaProfile: 'standard' as const,
    };
    types.initAiGatewayModels(
      [{ ...model, id: GATEWAY_MODEL, label: 'Custom' }],
      [
        {
          ...model,
          modelId: GATEWAY_MODEL,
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
  const assignGatewayHarness = (
    harness: 'claude' | 'codex',
    defaultHarness: 'claude' | 'codex',
  ): void =>
    models.initModelHarnessAssignments({
      revision: 1,
      assignments: [
        {
          modelId: GATEWAY_MODEL,
          source: 'ai-gateway',
          harness,
          defaultHarness,
          configurable: true,
          overridden: harness !== defaultHarness,
        },
      ],
    });

  it('CAN-9907 round 9: unseen chats retain acceptance order across pages when the second page fails once', async () => {
    let now = Date.now();
    const box = await openDaemonQueue(() => now);
    await box.ledger.runAsOwner('main-1');
    let route = box.attach();
    const firstRead = Promise.withResolvers<void>();
    try {
      const first = await queueChat();
      const second = await queueChat();
      now += 1;
      const third = await queueChat();
      const accepted = [first, second, third];
      expect((await queueOperation(queueId(first))).createdAt).toBe(
        (await queueOperation(queueId(second))).createdAt,
      );
      route.close();
      await box.ledger.runAsOwner('main-2');
      await box.ledger.whenReconciled();
      await box.reopen('main-2');

      let pages = 0;
      const read = (): void => {
        if (++pages === 2) throw new Error('Ledger temporarily unavailable');
      };
      const unfinished = box.ledger.listUnfinished.bind(box.ledger);
      const history = box.ledger.list.bind(box.ledger);
      jest
        .spyOn(box.ledger, 'listUnfinished')
        .mockImplementation(async (query) => {
          read();
          return unfinished({ ...query, limit: 1 });
        });
      const old = jest
        .spyOn(box.ledger, 'list')
        .mockImplementation(async (query) => {
          if (!query.statuses?.includes('paused')) return history(query);
          read();
          return history({ ...query, limit: 1 });
        });
      const original = { type: 'chat' as const, prompt: 'Review' };
      readChatDefinitions(original);
      const validate = jest.requireActual<typeof RecoveryModule>(
        '../lib/hook-recovery',
      ).revalidateQueuedHookWork;
      mockRevalidate.mockImplementation(async (...args) => {
        if (args[0].scope.chatId === chatId(first)) await firstRead.promise;
        return validate(...args);
      });
      const retry = holdRetries(1_000);
      route = box.attach();
      await route.queue.attachedOwnerClient?.();
      await until(() => retry.live() > 0 || pages > 1, 'the failing page');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(retry.live()).toBe(1);
      retry.fire();
      await until(() => box.queuedReplies.length === 2, 'two later answers');
      old.mockRestore();
      expect(pages).toBeGreaterThanOrEqual(3);
      expect(box.reservedIds).toEqual(accepted.map(queueId));
      clearActivity();
      expect(mockTurnsRun).toEqual([]);
      firstRead.resolve();
      await finished(queueId(third), box.saves);
      expect(mockTurnsRun).toEqual(
        accepted.map((item) => hookChat.hookChatIds(item).userMessageId),
      );
      expect(box.queuedReplies).toHaveLength(3);
      expect(box.steps.filter((step) => step === 'resume')).toHaveLength(3);
    } finally {
      firstRead.resolve();
      route.close();
    }
  });

  it.each(['lose-answer', 'lose-outcome'] as const)(
    'CAN-9907 round 9: a prompt cancelled over a lost reply never runs once the desktop reconnects (%s)',
    async (fault) => {
      const box = await openDaemonQueue();
      await box.ledger.runAsOwner('main-1');
      let route = box.attach();
      try {
        const id = queueId(await queueChat());
        route.close();
        await box.ledger.runAsOwner('main-2');
        await box.ledger.whenReconciled();
        readChatDefinitions({ type: 'chat', prompt: 'Edited' });
        const retry = holdRetries(1_000);
        route = box.attach(fault);
        const owner = await route.queue.attachedOwnerClient?.();
        await until(() => retry.live() > 0, 'the held prompt');
        await owner
          ?.instruction('core.initiatedWork.queue.chat.cancel', { queueId: id })
          .catch(() => undefined);
        expect((await queueOperation(id)).status).toBe(
          fault === 'lose-answer' ? 'paused' : 'cancelled',
        );
        expect(mockRemovedEvents).toEqual([]);
        await box.reopen('main-2');
        readChatDefinitions({ type: 'chat', prompt: 'Review' });
        await route.queue.attachedOwnerClient?.();
        retry.fire();
        expect((await queueOperation(id)).status).toBe('cancelled');
        expect(mockRemovedEvents).toMatchObject([{ queueId: id }]);
        const next = await queueChat();
        clearActivity();
        await finished(queueId(next), box.saves);
        expect(mockTurnsRun).toEqual([
          hookChat.hookChatIds(next).userMessageId,
        ]);
      } finally {
        route.close();
      }
    },
  );

  it.each(['was moved to another harness', 'has a harness not read yet'])(
    'CAN-9907: after a restart a saved prompt whose gateway model %s runs once as it was saved',
    async (change) => {
      const moved = change === 'was moved to another harness';
      const recommended = moved ? 'codex' : 'claude';
      const createTypes = await import('@canopy/desktop-shared/types');
      const box = await openDaemonQueue();
      await box.ledger.runAsOwner('main-1');
      let route = box.attach();
      try {
        registerGatewayModel(recommended, createTypes);
        registerGatewayModel(recommended);
        assignGatewayHarness('codex', recommended);
        const identity = await queueChat({ model: GATEWAY_MODEL });
        const id = queueId(identity);
        const { payload } = z
          .object({ payload: z.looseObject({}) })
          .parse(
            JSON.parse(await readFile(join(box.saves, `${id}.json`), 'utf8')),
          );
        const pinned = { providerType: 'codex', executionHarness: 'codex' };
        expect(payload).toMatchObject({ model: GATEWAY_MODEL, ...pinned });
        route.close();
        await box.ledger.runAsOwner('main-2');
        await box.ledger.whenReconciled();
        route = box.attach();
        registerGatewayModel(recommended);
        if (moved) assignGatewayHarness('claude', recommended);
        expect(models.getProviderForModel(GATEWAY_MODEL)).toBe('claude');
        await until(
          async () =>
            box.steps.includes('released') ||
            (await queueOperation(id)).status === 'failed',
          'the recovered prompt',
        );
        clearActivity();
        await finished(id, box.saves);
        expect(operations()).toEqual(RAN);
        expect(call('core.chat.create').params).toMatchObject({
          action: { model: GATEWAY_MODEL, ...pinned },
        });
        expect(mockTurnsRun).toEqual([
          hookChat.hookChatIds(identity).userMessageId,
        ]);

        expect(hookChat.parseQueuedHookChatPayload(payload)).toMatchObject(
          pinned,
        );
        for (const damaged of [
          { providerType: 'cursor', executionHarness: 'cursor' },
          {
            model: 'gpt-5.5',
            providerType: 'claude',
            executionHarness: 'claude',
          },
        ])
          expect(
            hookChat.parseQueuedHookChatPayload({ ...payload, ...damaged }),
          ).toBeNull();
      } finally {
        createTypes.initAiGatewayModels([], []);
        route.close();
      }
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it.each(['reply in flight', 'release in flight'] as const)(
    'CAN-9907 round 8: one surviving desktop after a daemon restart (%s)',
    async (phase) => {
      const box = await openDaemonQueue();
      await box.ledger.runAsOwner('main-1');
      let route = box.attach();
      try {
        const identity = await queueChat();
        const id = queueId(identity);
        route.close();
        await box.ledger.runAsOwner('main-2');
        await box.ledger.whenReconciled();
        readChatDefinitions({ type: 'chat', prompt: 'Review' });
        const retries = holdRetries(1_000);
        route = box.attach(
          phase === 'reply in flight' ? 'reject' : 'drop-release',
        );
        await until(
          () =>
            phase === 'release in flight'
              ? box.steps.includes('released')
              : retries.live() > 0,
          'the first recovery',
        );
        expect((await queueOperation(id)).status).toBe(
          phase === 'release in flight' ? 'queued' : 'paused',
        );
        await box.reopen('main-2');
        box.steps.length = 0;
        retries.fire();
        await route.queue.attachedOwnerClient?.();
        if (phase !== 'release in flight')
          await until(
            () => box.steps.includes('released'),
            'the replacement release',
          );
        else expect(box.steps).not.toContain('resume');
        mockStartedEvents.length = 0;
        replayPlaceholders(null);
        expect(mockStartedEvents).toMatchObject([
          { queuedMessage: { queueId: id } },
        ]);
        clearActivity();
        await until(() => mockTurnsRun.length === 1, 'a send after reconnect');
        await finished(id, box.saves);
        expect(operations()).toEqual(RAN);
        expect(mockTurnsRun).toEqual([
          hookChat.hookChatIds(identity).userMessageId,
        ]);
        mockStartedEvents.length = 0;
        replayPlaceholders(null);
        expect(mockStartedEvents).toEqual([]);
      } finally {
        route.close();
      }
    },
  );

  const queueWorkflow = async (route: HookQueueRoute): Promise<string> => {
    const identity = await runIdentity();
    const entry = await route.queue.enqueue({
      kind: 'pipeline',
      queueId: 'queue-workflow',
      runOperationId: identity.operationId,
      actionIndex: 0,
      scope: { workspaceId: 'p', worktreeId: 'w', executionId: 'exec-1' },
      payload: {
        identity: { operationId: identity.operationId, actionIndex: 0 },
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
          hook_key: 'project:pr:create',
          hook_label: 'PR',
          trigger_name: 'pr:create',
          target: 'project',
          action_index: 0,
          triggered_at: '2026-11-05T08:00:00Z',
        },
        enqueuedAt: '2026-11-05T08:00:00Z',
      },
    });
    if (entry.status !== 'queued') throw new Error('Expected a new workflow');
    return entry.operationId;
  };

  it('CAN-9907: a workflow that has to wait keeps its saved file and is asked again', async () => {
    const { ledger, attach, saves, replies } = await openDaemonQueue();
    await ledger.runAsOwner('main-1');
    let route = attach();
    try {
      const operationId = await queueWorkflow(route);
      route.close();
      await ledger.runAsOwner('main-2');
      await ledger.whenReconciled();
      const retries = holdRetries(1_000);
      route = attach();
      let asked = 0;
      route.queue.registerHost('pipeline', {
        reserve: () => undefined,
        release: () => undefined,
        cancel: () => Promise.resolve(),
        reconcile: () => Promise.resolve({ status: 'lost' as const }),
        resume: () => {
          asked += 1;
          return asked === 1
            ? Promise.reject(
                Object.assign(new Error('Waiting.'), {
                  name: 'OperationRecoveryUnavailableError',
                }),
              )
            : Promise.resolve({ status: 'queued' as const });
        },
      });
      await until(
        () => replies.length > 0 || (asked === 1 && retries.live() > 0),
        'the first answer',
      );
      expect(replies).toEqual([]);
      expect(await ledger.get(operationId)).toMatchObject({
        status: 'paused',
        error: null,
      });
      await access(join(saves, 'queue-workflow.json'));
      retries.fire();
      await until(
        async () => (await ledger.get(operationId))?.status === 'queued',
        'the workflow to be queued again',
      );
      expect(asked).toBe(2);
      expect(replies).toEqual(['queued']);
    } finally {
      route.close();
    }
  });

  it('CAN-9907 recovery guard: cancellation during a workflow read still delivers its resume answer', async () => {
    const { ledger, attach, steps, replies } = await openDaemonQueue();
    await ledger.runAsOwner('main-1');
    let route = attach();
    const read = Promise.withResolvers<void>();
    try {
      const operationId = await queueWorkflow(route);
      route.close();
      await ledger.runAsOwner('main-2');
      await ledger.whenReconciled();
      route = attach();
      const started = Promise.withResolvers<void>();
      route.queue.registerHost('pipeline', {
        reserve: () => undefined,
        release: () => undefined,
        cancel: () => Promise.resolve(),
        reconcile: () => Promise.resolve({ status: 'lost' as const }),
        resume: async () => {
          started.resolve();
          await read.promise;
          return {
            status: 'invalidated',
            message: 'This queued workflow was cancelled.',
          };
        },
      });
      await started.promise;
      const result = await ledger.cancel(operationId, {
        requestedBy: 'user',
        reason: 'Stop',
      });
      expect(result.operation.status).toBe('cancelled');
      expect(steps).toContain('cancelled');
      read.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(replies).toEqual(['cancelled', 'invalidated']);
      await ledger.whenReconciled();
      expect(steps.filter((step) => step === 'resume')).toHaveLength(1);
    } finally {
      read.resolve();
      route.close();
    }
  });

  it.each(['before create', 'after create'] as const)(
    'CAN-9907: a claim left %s keeps its saved prompt without a desktop and runs it once on reconnect',
    async (stop) => {
      const { ledger, attach, queue, saves, steps } = await openDaemonQueue();
      await ledger.runAsOwner('main-1');
      let route = attach();
      try {
        mockWorkspaceDefaultMode = 'auto';
        const identity = await runIdentity();
        const id = queueId(identity);
        if (stop !== 'after create') {
          const claim = route.claims.claim.bind(route.claims);
          jest
            .spyOn(route.claims, 'claim')
            .mockImplementationOnce(async (request) => {
              await claim(request);
              return new Promise<never>(() => undefined);
            });
        } else {
          mockFault = {
            operation: 'core.chat.create',
            kind: 'dies_after',
            times: 1,
          };
        }
        void launchAction(identity).catch(() => undefined);
        await until(
          async () => (await claimState(identity)) === 'pending',
          'the claim',
        );
        if (stop === 'after create')
          await until(() => mockOpenChats.has(chatId(identity)), 'the create');
        else expect(operations()).toEqual([]);
        route.close();

        await ledger.runAsOwner('main-2');
        await ledger.whenReconciled();
        await queue.sweep();
        expect(await queueOperation(id)).toMatchObject({
          status: 'paused',
          error: null,
          restart: { disposition: 'awaiting-resume' },
        });
        expect(
          JSON.parse(await readFile(join(saves, `${id}.json`), 'utf8')),
        ).toMatchObject({
          payload: { prompt: 'Review', approvalMode: 'auto' },
        });
        expect(mockStoredSends.size).toBe(0);
        expect(mockTurnsRun).toEqual([]);

        mockWorkspaceDefaultMode = 'ask';
        const before = mockDaemonCalls.length;
        route = attach();
        await finished(id, saves);
        const replay = mockDaemonCalls.slice(before);
        expect(steps).toContain('reconcile');
        expect(steps).toContain('resume');
        expect(replay.map(({ operation }) => operation)).toEqual(RAN);
        expect(replay[0]?.params).toMatchObject({
          action: { approvalMode: stop === 'after create' ? 'auto' : 'ask' },
        });
        expect(replay[1]?.params).toMatchObject({
          text: 'Review',
          launchIntent: { approval: { mode: 'ask' } },
        });
        expect(mockRevalidate).toHaveBeenCalled();
        expect(mockStoredSends.size).toBe(1);
        expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
        replayPlaceholders(null);
        expect(shown()).toEqual([]);

        if (stop === 'before create') {
          route.close();
          await ledger.runAsOwner('main-3');
          await ledger.whenReconciled();
          const priorSteps = steps.length;
          route = attach();
          await route.queue.attachedOwnerClient?.();
          const next = await runIdentity();
          await expect(launchAction(next)).resolves.toMatchObject({
            status: 'started',
            chatId: chatId(next),
          });
          await finished(queueId(next), saves);
          expect(steps.slice(priorSteps)).not.toContain('reserve');
          expect(mockTurnsRun).toEqual([
            `msg-hook-${identity.operationId}-0`,
            `msg-hook-${next.operationId}-0`,
          ]);
        }
      } finally {
        route.close();
      }
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it('CAN-9907: an accepted claim survives main stopping before queue finish without a notice or another turn', async () => {
    const { ledger, attach, saves } = await openDaemonQueue();
    await ledger.runAsOwner('main-1');
    let route = attach();
    try {
      const identity = await runIdentity();
      const finish = jest
        .spyOn(route.queue, 'finishStarted')
        .mockImplementationOnce(never);
      void launchAction(identity).catch(() => undefined);
      await until(() => finish.mock.calls.length === 1, 'queue finish');
      await expect(claimState(identity)).resolves.toBe('accepted');
      expect(operations()).toEqual(RAN);
      route.close();
      route = attach();
      await route.queue.attachedOwnerClient?.();
      await ledger.runAsOwner('main-2');
      await ledger.whenReconciled();
      await finished(queueId(identity), saves);
      replayPlaceholders(null);
      expect(shown()).toEqual([]);
      expect(mockRemovedEvents).toEqual([]);
      expect(operations()).toEqual(RAN);
      expect(mockTurnsRun).toEqual([`msg-hook-${identity.operationId}-0`]);
    } finally {
      route.close();
    }
  });

  it('CAN-9905 row 35: a hook chat whose save lost its answer holds its worktree, though main knew every earlier one', async () => {
    const holds = (worktreeId = 'w'): Promise<boolean> =>
      hasWaitingHookChat({ projectId: 'p', worktreeId });
    const known = await queueChat();
    await expect(holds()).resolves.toBe(true);
    clearActivity();
    await finished(queueId(known));
    await until(async () => !(await holds()), 'the known one to have run');

    const { hookQueue } = mockRuntime;
    const enqueue = hookQueue.enqueue.bind(hookQueue);
    jest.spyOn(hookQueue, 'enqueue').mockImplementationOnce(async (request) => {
      await enqueue(request);
      throw new Error('The connection was lost.');
    });
    mockActiveTargets = new Set(['p/w']);
    const lost = await runIdentity();
    await expect(launchAction(lost)).rejects.toThrow(
      'The connection was lost.',
    );
    clearActivity();
    expect((await queueOperation(queueId(lost))).status).toBe('queued');
    await expect(holds()).resolves.toBe(true);
    await expect(holds('w-other')).resolves.toBe(false);
  });

  it(
    'a refused start is recorded as failed, never as started, and never tried again',
    async () => {
      mockLaunchDisposition = 'rejected';
      const identity = await runIdentity();
      await expect(launchAction(identity)).rejects.toMatchObject({
        payload: { details: { reason: 'harness_unavailable' } },
      });
      expect((await queueOperation(queueId(identity))).status).toBe('failed');
      await expect(claimState(identity)).resolves.toBe('not_accepted');
      mockLaunchDisposition = 'accepted';
      await expect(launchAction(identity)).resolves.toMatchObject({
        status: 'removed',
      });
      await restart();
      await expect(launchAction(identity)).resolves.toMatchObject({
        status: 'removed',
      });
      expect(operations()).toEqual(RAN);
      expect(mockTurnsRun).toEqual([]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it('a cancel while the start still reads the approval mode is accepted and creates nothing', async () => {
    const identity = await queueChat();
    let reading = false;
    let release: () => void = () => undefined;
    mockBeforePrepare = (): Promise<void> => {
      reading = true;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    clearActivity();
    await until(() => reading, 'the approval mode read');
    const operation = await queueOperation(queueId(identity));
    const cancelled = mockRuntime.operations.cancel(operation.operationId, {
      requestedBy: 'portal-client',
      reason: 'stop',
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    mockBeforePrepare = undefined;
    release();
    await cancelled;
    expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
    expect(mockDaemonCalls).toHaveLength(0);
    replayPlaceholders(null);
    expect(shown()).toEqual([]);
  });

  it.each([
    ['claude-sonnet-4-6', undefined, true],
    ['claude-sonnet-4-6', false, false],
    ['gpt-5.5', undefined, true],
    ['gpt-5.5', true, true],
    ['gpt-5.5', false, false],
  ] as const)(
    'a %s hook chat with the tools permission %s launches with it %s and no notice',
    async (model, allowed, launched) => {
      const identity = await queueChat({ model });
      if (allowed !== undefined)
        hookChat.updateQueuedHookChatPluginSelections({
          projectId: 'p',
          worktreeId: 'w',
          chatId: chatId(identity),
          deferredToolsAllowed: allowed,
        });
      clearActivity();
      await finished(queueId(identity));
      expect(call('core.chat.message.send').params).toMatchObject({
        launchIntent: { capabilities: { deferredToolsAllowed: launched } },
      });
      const { action } = call('core.chat.create').params as {
        action: { seedTab: { messages: unknown[] } };
      };
      expect(action.seedTab.messages).toHaveLength(1);
    },
  );

  describe('a plugin change while a hook chat waits (CAN-9908)', () => {
    type SavePlugins = typeof ChatSessionsRouteModule.updateDaemonChatPlugins;
    const PICKED = {
      collectionIds: ['picked-while-waiting'],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
    };
    const chatOf = (
      identity: HookChatModule.HookChatLaunchIdentity,
    ): { projectId: string; worktreeId: string; chatId: string } => ({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    });
    const savePlugins = async (
      identity: HookChatModule.HookChatLaunchIdentity,
      outcome: 'not_found' | 'applied',
      options: Parameters<SavePlugins>[1] = {},
      onAnswer: () => void = (): void => undefined,
    ): Promise<Awaited<ReturnType<SavePlugins>>> => {
      const answers: Awaited<ReturnType<SavePlugins>>[] = [];
      jest.doMock('../lib/hook-chat', () => hookChat);
      jest.doMock('../pipelines/daemon-pipeline-owner', () => ({
        ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
          Promise.resolve(),
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { updateDaemonChatPlugins } =
            await import('../canopy-runtime/daemon-chat-sessions-route');
          answers.push(
            await updateDaemonChatPlugins(
              {
                ...chatOf(identity),
                basedOnChatPlugins: {},
                pluginSelections: PICKED,
                deferredToolsAllowed: false,
              },
              {
                storedSettings: () =>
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
                updateTerminal: () => Promise.resolve(),
                session: () =>
                  Promise.resolve({
                    instruction: (
                      _operation: string,
                      params: { commandId: string },
                    ): Promise<unknown> => {
                      onAnswer();
                      return Promise.resolve({
                        commandId: params.commandId,
                        revision: 1,
                        outcome,
                      });
                    },
                    query: () => Promise.reject(new Error('Unexpected read')),
                  } as never),
                ...options,
              },
            ),
          );
        });
      } finally {
        jest.dontMock('../lib/hook-chat');
        jest.dontMock('../pipelines/daemon-pipeline-owner');
      }
      return answers[0] ?? null;
    };

    it('is saved with the waiting chat, which then starts with it', async () => {
      mockMainRoute = true;
      mockOffersServed = true;
      const identity = await queueChat({ model: 'claude-sonnet-4-6' });
      await expect(savePlugins(identity, 'not_found')).resolves.toMatchObject({
        pluginSelections: PICKED,
        deferredToolsAllowed: false,
      });
      await hookChat.flushPendingQueuedHookChatWrites(chatOf(identity));
      expect((await saved(queueId(identity))).payload).toMatchObject({
        pluginSelections: PICKED,
        deferredToolsAllowed: false,
      });
      clearActivity();
      await finished(queueId(identity));
      expect(mockMainRuns).toMatchObject([
        { pluginSelections: PICKED, deferredToolsAllowed: false },
      ]);
    });

    it('also reaches the queue when the chat exists and only its first message waits', async () => {
      const identity = await queueChat({ model: 'claude-sonnet-4-6' });
      await savePlugins(identity, 'applied');
      await hookChat.flushPendingQueuedHookChatWrites(chatOf(identity));
      expect((await saved(queueId(identity))).payload).toMatchObject({
        pluginSelections: PICKED,
        deferredToolsAllowed: false,
      });
    });

    it('is refused when the paired session ends during the save, and changes nothing', async () => {
      const identity = await queueChat({ model: 'claude-sonnet-4-6' });
      let pairingHolds = true;
      await expect(
        savePlugins(
          identity,
          'not_found',
          { remote: true, canCommitSettings: () => pairingHolds },
          () => {
            pairingHolds = false;
          },
        ),
      ).rejects.toThrow('The paired session no longer authorizes this change.');
      await hookChat.flushPendingQueuedHookChatWrites(chatOf(identity));
      expect(
        JSON.stringify((await saved(queueId(identity))).payload),
      ).not.toContain('picked-while-waiting');
    });

    it('is refused when neither core-daemon nor the queue has the chat', async () => {
      await expect(
        savePlugins(await runIdentity(), 'not_found'),
      ).rejects.toThrow('The chat plugins were not saved.');
    });
  });

  it("takes a hook's banner only from main's own hook chats", async () => {
    const { routeChatLifecycleInstructions } =
      await import('../canopy-runtime/daemon-chat-lifecycle-instructions-route');
    const { mainPromptFeatureCaller } = await import('../lib/main-prompt-chat');
    await launchAction(await runIdentity());
    const { params } = call('core.chat.create');
    const written: unknown[] = [];
    const inProcess = (): Promise<never> =>
      Promise.reject(new Error('Never in process.'));
    const routed = routeChatLifecycleInstructions(
      {
        'core.chat.fork': inProcess,
        'core.chat.archive': inProcess,
        'core.chat.delete': inProcess,
        'core.chat.create': inProcess,
        'core.chat.update': inProcess,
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
            written.push(params);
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
    expect(written).toHaveLength(0);
    await expect(
      create(mainPromptFeatureCaller('hook-chat')),
    ).resolves.toMatchObject({ outcome: 'applied' });
  });

  const WINDOW_CALLER = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: ['core.chat.read' as const, 'core.chat.write' as const],
  };
  const rebase = async (
    overrides: {
      caller?: typeof WINDOW_CALLER;
      window?: boolean;
    } = {},
  ): Promise<{ chatId: string }> => {
    const types = await import('@canopy/desktop-shared/types');
    types.initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
    const { launchRebaseResolutionChat } =
      await import('../lib/rebase-resolution-chat');
    const window = { isDestroyed: (): boolean => false } as unknown;
    return launchRebaseResolutionChat({
      projectId: 'p',
      worktreeId: 'w',
      prefs: { ...preferences(), agentRebaseResolutionModel: 'gpt-5.5' },
      context: {
        kind: 'rebase_conflict',
        repoName: 'canopy',
        branchName: 'feature/x',
        repoPath: '/host/only/w',
        errorMessage: 'CONFLICT (content)',
      },
      getWindow: () =>
        overrides.window === false ? null : (window as Electron.BrowserWindow),
      caller: 'caller' in overrides ? overrides.caller : WINDOW_CALLER,
    });
  };

  it('a rebase conflict chat that cannot start says why, and whether a chat was left behind', async () => {
    for (const overrides of [
      { window: false },
      { caller: { ...WINDOW_CALLER, clientInstanceId: 'device-relay:phone' } },
      { caller: undefined },
    ])
      await expect(rebase(overrides)).rejects.toMatchObject({
        name: 'RebaseResolutionChatNotStartedError',
        message: expect.stringContaining('No agent was started') as string,
      });
    expect(mockDaemonCalls).toHaveLength(0);
    mockWorkspaceDefaultMode = 'auto';
    mockLaunchDisposition = 'rejected';
    await expect(rebase()).rejects.toMatchObject({
      name: 'RebaseResolutionChatNotStartedError',
      message: expect.stringContaining("its agent didn't start") as string,
    });
    expect(call('core.chat.create').params).toMatchObject({
      action: { approvalMode: 'auto' },
    });
    expect(call('core.chat.message.send').params).toMatchObject({
      launchIntent: { approval: { mode: 'auto' } },
    });
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    mockSendError = new CanopyOutcomeUnknownError();
    await expect(rebase()).rejects.toMatchObject({
      message: expect.stringContaining('may already be running') as string,
    });
  });

  it('CAN-9909: a rebase conflict chat names the account that will pay for it', async () => {
    const [owner, { CORE_CHAT_TURN_LAUNCH_BILLING_REVISION }] =
      await Promise.all([
        import('../canopy-runtime/electron-daemon-owner'),
        import('@canopy/protocol/canopy-core'),
      ]);
    mockServiceRevisions.set(
      'core.chat.turn.launch',
      CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
    );
    const payer = jest.spyOn(owner, 'chatTurnPayer');
    const named = async (): Promise<unknown> => {
      mockDaemonCalls.length = 0;
      await rebase();
      return Reflect.get(
        Object(call('core.chat.message.send').params.launchIntent) as object,
        'billing',
      );
    };
    try {
      payer.mockResolvedValue('account_proxy');
      await expect(named()).resolves.toEqual({
        from: 'composer',
        displayed: 'account_proxy',
        choice: { kind: 'default' },
      });
      expect(payer.mock.lastCall?.[2]).not.toHaveProperty('executionContext');
      payer.mockRejectedValue(new Error('Unread.'));
      await expect(named()).resolves.toBeUndefined();
    } finally {
      payer.mockRestore();
      mockServiceRevisions.clear();
    }
  });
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
  runIdentity,
  launchHookChat: (identity, action) =>
    hookChat.launchHookChat({
      definitionSource: 'repo-canopy',
      identity,
      projectId: 'p',
      worktreeId: 'w',
      actions: [{ type: 'chat', prompt: 'Review', ...action }],
      action: { type: 'chat', prompt: 'Review', ...action },
      prompt: 'Review',
      triggerName: 'pr:create',
      getWindow: () => null,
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
  launchRebaseChat: async (model) => {
    const types = await import('@canopy/desktop-shared/types');
    types.initClaudeModels([{ id: 'claude-sonnet-4-6', label: 'Sonnet' }]);
    types.initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
    const { launchRebaseResolutionChat } =
      await import('../lib/rebase-resolution-chat');
    const window = { isDestroyed: (): boolean => false } as unknown;
    return launchRebaseResolutionChat({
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
      getWindow: () => window as Electron.BrowserWindow,
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:7',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.chat.read', 'core.chat.write'],
      },
    });
  },
  restart: async (which) => {
    await restart(which);
  },
  finished: (identity) => finished(queueId(identity)),
  queueStatus: async (identity) =>
    (await queueOperation(queueId(identity))).status,
  until: (check, label) => until(check, label),
  restartTimeoutMs: RESTART_CASE_TIMEOUT_MS,
};
it.each([false, true])(
  'a verified hook starts only for its checked owner (changed: %s)',
  async (changed) => {
    mainPromptHarness.useMainRoute();
    mainPromptHarness.releaseWorktree();
    const { TOOLS_ON_GAPS } =
      await import('@canopy/core-runtime/node/agent/tools-on-turns');
    const ready = jest.replaceProperty(TOOLS_ON_GAPS, 'claude', {
      ...TOOLS_ON_GAPS.claude,
      everyChat: [],
    });
    try {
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
                  { type: 'hook_info', triggerName: 'pr:create', timestamp: 1 },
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
      if (changed)
        mockOnCreate = (): void => {
          mockOwnerAtTurn = 'other';
        };
      if (changed) {
        await expect(admitted.start()).rejects.toMatchObject({
          payload: { details: { reason: 'account_changed' } },
        });
        expect(mockStoredSends.size).toBe(0);
      } else {
        await expect(admitted.start()).resolves.toBe('started');
        expect(mockStoredSends.size).toBe(1);
        expect(
          mockDaemonCalls.find(
            ({ operation }) => operation === 'core.chat.message.send',
          )?.params,
        ).toMatchObject({
          hostSend: { feature: 'hook-chat', botModeOrigins: [] },
          launchIntent: { capabilities: { deferredToolsAllowed: true } },
        });
      }
      expect(mainPromptHarness.mainDispatches()).toEqual([]);
    } finally {
      ready.restore();
    }
  },
);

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

describe('CAN-9912: what caused a hook run', () => {
  type FireRequest = HookFireRequest<null>;
  const hook = {
    hookKey: 'project:pr:create',
    triggerName: 'pr:create',
    target: 'project' as const,
  };
  const PERSON: HookRunCause = { kind: 'person' };
  const PULL_REQUEST_EVENT = pullRequestHookCause(
    { repository: 'acme/app', number: 42 },
    'pr:create',
  );
  const WORKFLOW: HookRunCause = { kind: 'workflow', executionId: 'run-1' };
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

  const fireChat = async (
    request: Partial<
      Pick<FireRequest, 'cause' | 'invocation' | 'pause' | 'occurrenceKey'>
    > = {},
    during?: () => Promise<void>,
  ): Promise<HookChatModule.HookChatLaunchIdentity> => {
    const started: HookChatModule.HookChatLaunchIdentity[] = [];
    await firing().fire({
      workspaceId: 'p',
      worktreeId: 'w',
      hook,
      invocation: 'automatic',
      pause: 'enforce',
      ...request,
      prepare: () =>
        Promise.resolve({
          kind: 'ready',
          actions: [{ type: 'chat' }],
          execute: async ({ operationId }) => {
            const identity = { operationId, actionIndex: 0 };
            started.push(identity);
            await launch(identity);
            await during?.();
            return ranOnce;
          },
        }),
    });
    const [identity] = started;
    if (!identity) throw new Error('The hook did not run.');
    return identity;
  };

  const causeOf = (runOperationId: string): Promise<HookRunCause | null> =>
    readHookRunCause(mockRuntime.operations, runOperationId);

  const causeOfWaitingChat = async (
    identity: HookChatModule.HookChatLaunchIdentity,
  ): Promise<HookRunCause | null> => {
    const entry = z
      .object({ runOperationId: z.string() })
      .parse(
        JSON.parse(
          await readFile(
            join(dir, 'hook-queue', `${queueId(identity)}.json`),
            'utf8',
          ),
        ),
      );
    return causeOf(entry.runOperationId);
  };

  it.each<[string, HookRunCause]>([
    ['a person', PERSON],
    ['a pull request event', PULL_REQUEST_EVENT],
    ['a workflow', WORKFLOW],
  ])('a queued chat still names %s after a restart', async (_label, cause) => {
    const identity = await fireChat({ cause });
    expect(await causeOfWaitingChat(identity)).toEqual(cause);
    await restart();
    expect((await queueOperation(queueId(identity))).status).toBe('queued');
    expect(await causeOfWaitingChat(identity)).toEqual(cause);
    clearActivity();
    await finished(queueId(identity));
    expect(startedChats()).toEqual([chatId(identity)]);
    expect(await causeOf(identity.operationId)).toEqual(cause);
  });

  it.each(['automatic', 'manual'] as const)(
    'a run saved without a cause stays unknown after a restart (%s)',
    async (invocation) => {
      const identity = await fireChat({
        invocation,
        pause: invocation === 'manual' ? 'bypass' : 'enforce',
      });
      expect(await causeOfWaitingChat(identity)).toBeNull();
      await restart();
      expect(await causeOfWaitingChat(identity)).toBeNull();
    },
  );

  it('keeps the cause of a run that was accepted and not started before the app closed', async () => {
    const [accepted] = await firing().acceptOccurrence({
      workspaceId: 'p',
      worktreeId: 'w',
      head: { source: 'github', subject: 'p/w', value: 'head-1' },
      firings: [{ hook, occurrenceKey: 'event-1', cause: PULL_REQUEST_EVENT }],
    });
    if (accepted?.status !== 'accepted') throw new Error('Not accepted.');
    const { operationId } = accepted;
    mockRuntime.operations.close();
    const resumed = createTestInitiatedWork(dir, ['hook']);
    mockRuntime = resumed;
    loadChat();
    const ran = jest.fn<void, [string]>();
    resumed.engine.registerResumer('hook', {
      targetKey: () => 'target',
      resume: () =>
        Promise.resolve({
          status: 'resume',
          request: {
            gates: [],
            execute: async (control) => {
              ran(control.operationId);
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
    await resumed.operations.ready();
    await until(
      async () =>
        (await resumed.operations.get(operationId))?.status === 'completed',
      'the accepted run',
    );
    expect(ran.mock.calls).toEqual([[operationId]]);
    expect(await causeOfWaitingChat({ operationId, actionIndex: 0 })).toEqual(
      PULL_REQUEST_EVENT,
    );
  });

  it("does not save a person as the cause of a hook that a person's hook led to", async () => {
    const later: string[] = [];
    const first = await fireChat(
      { cause: PERSON, invocation: 'manual', pause: 'bypass' },
      async () => {
        const other = { ...hook, hookKey: 'project:other' };
        for (const cause of [undefined, PULL_REQUEST_EVENT]) {
          const [accepted] = await firing().acceptOccurrence({
            workspaceId: 'p',
            worktreeId: 'w',
            head: { source: 'github', subject: 'p/w', value: 'head-1' },
            firings: [
              {
                hook: other,
                occurrenceKey: `later-${String(later.length)}`,
                ...(cause && { cause }),
              },
            ],
          });
          if (accepted?.status !== 'accepted') throw new Error('Not accepted.');
          later.push(accepted.operationId);
        }
      },
    );
    await restart();
    expect(await causeOf(first.operationId)).toEqual(PERSON);
    expect(await Promise.all(later.map(causeOf))).toEqual([
      null,
      PULL_REQUEST_EVENT,
    ]);
  });

  it('names the workflow behind a failed commit, and nothing when a hook started that workflow', async () => {
    const { runDaemonCommitHooks } =
      await import('../pipelines/daemon-pipeline-commit-hooks');
    const fire = jest
      .fn<Promise<void>, [{ cause?: HookRunCause }]>()
      .mockResolvedValue(undefined);
    for (const id of ['run-1', 'run-2']) {
      const state = {
        id,
        jobs: {
          commit: {
            steps: {
              push: { status: 'failure', outputs: { results_json: '[]' } },
            },
          },
        },
        job_definitions: {
          commit: { steps: [{ id: 'push', uses: 'builtin/git-commit-push' }] },
        },
        pipeline_snapshot: { jobs: {} },
        ...(id === 'run-2' && { trigger_source: { kind: 'hook' } }),
      };
      await runDaemonCommitHooks({
        state: state as unknown as Parameters<
          typeof runDaemonCommitHooks
        >[0]['state'],
        executionsDir: join(dir, 'executions'),
        scope: { projectId: 'p', worktreeId: 'w' },
        handled: new Set(),
        ports: { fire, warn: jest.fn() },
      });
    }
    expect(fire.mock.calls.map(([args]) => args.cause)).toEqual([
      WORKFLOW,
      undefined,
    ]);
  });

  it('keeps the saved run readable by an older version, which starts its chat once', async () => {
    const identity = await fireChat({ cause: PERSON });
    const run = await mockRuntime.operations.get(identity.operationId);
    const queued = await queueOperation(queueId(identity));
    for (const operation of [run, queued])
      expect(
        InitiatedWorkHookOriginContextSchema.parse(operation?.origin.context),
      ).not.toHaveProperty('cause');
    const { items } = await mockRuntime.operations.list({
      parentOperationId: identity.operationId,
      limit: 10,
    });
    expect(items).toMatchObject([
      { kind: 'core.initiatedWork.hookRunCause', status: 'completed' },
    ]);
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(startedChats()).toEqual([chatId(identity)]);
  });

  it('reads a cause that a newer version saved as unknown, and still starts the chat once', async () => {
    const identity = await fireChat({}, async () => {
      const [run] = (
        await mockRuntime.operations.list({
          kinds: ['core.initiatedWork.run'],
          limit: 1,
        })
      ).items;
      await mockRuntime.operations.admitInitiatedRuns({
        runs: [
          {
            request: {
              kind: 'core.initiatedWork.hookRunCause',
              parentOperationId: run.operationId,
              origin: { ...run.origin, context: { kind: 'later-kind' } },
              owner: run.owner,
              scope: run.scope,
            },
            finishAs: { status: 'completed' },
          },
        ],
      });
    });
    await restart();
    expect(await causeOf(identity.operationId)).toBeNull();
    clearActivity();
    await finished(queueId(identity));
    expect(startedChats()).toEqual([chatId(identity)]);
  });

  it('runs the hook with an unknown cause when the cause cannot be saved', async () => {
    jest
      .spyOn(mockRuntime.operations, 'admitInitiatedRuns')
      .mockRejectedValueOnce(new Error('The ledger is busy.'));
    const identity = await fireChat({ cause: PERSON });
    expect(await causeOf(identity.operationId)).toBeNull();
    clearActivity();
    await finished(queueId(identity));
    expect(startedChats()).toEqual([chatId(identity)]);
  });

  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };
  it.each<[string, CanopyCallerDescriptor, HookRunCause | null]>([
    ["the app's own window", WINDOW, PERSON],
    [
      'a paired device',
      remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 7 }, []),
      null,
    ],
    [
      "an agent through the app's main process",
      { ...WINDOW, clientInstanceId: 'desktop-main:agent-chat-send' },
      null,
    ],
  ])(
    'a manual run from %s saves what is known before its first action',
    async (_from, caller, expected) => {
      await ownProject('personal');
      const handlers = new Map<
        string,
        (event: unknown, request: unknown) => Promise<unknown>
      >();
      const signal = new AbortController().signal;
      const seen: Array<HookRunCause | null> = [];
      let answer: typeof HooksRouteModule.answerDaemonHookAction | undefined;
      const client = {
        signal,
        manifest: {
          has: (): boolean => true,
          schemaRevisions: new Map([['core.initiatedWork.hookRun.start', 4]]),
        },
        openStream: (): Promise<unknown> =>
          Promise.resolve({
            onFrame: (listener: (frame: unknown) => void): (() => void) => {
              setTimeout(() => listener({ kind: 'end' }), 0);
              return () => undefined;
            },
            close: () => undefined,
          }),
        instruction: async (
          _operation: string,
          params: { runId: string },
        ): Promise<unknown> => {
          const { operationId } = await runIdentity();
          await answer?.({
            step: 'hookAction',
            requestId: 'request',
            generation: 1,
            kind: 'chat',
            runId: params.runId,
            runOperationId: operationId,
            actionIndex: 0,
            hookKey: hook.hookKey,
            scope: { workspaceId: 'p', worktreeId: 'w' },
          } as unknown as Parameters<typeof answer>[0]);
          seen.push(await causeOf(operationId));
          return {
            runId: params.runId,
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
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown, request: unknown) => Promise<unknown>,
          ): void => {
            handlers.set(channel, handler);
          },
        },
        '../canopy-runtime/electron-daemon-access': {
          getElectronDaemonFilesContext: (): Promise<unknown> =>
            Promise.resolve({ authorityId: 'local' }),
          getElectronDaemonConnections: (): unknown => ({
            get: () => Promise.resolve({ client }),
          }),
        },
        '../canopy-runtime/electron-daemon-health': {
          getElectronDaemonHealth: (): unknown => ({
            isLatched: () => false,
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
          const route = jest.requireActual<typeof HooksRouteModule>(
            '../canopy-runtime/daemon-hooks-route',
          );
          answer = route.answerDaemonHookAction;
          const adapter = jest
            .requireActual<typeof HookRunAdapterModule>(
              '../canopy-runtime/core-initiated-work-hook-run-adapter',
            )
            .createCoreInitiatedWorkHookRunAdapter();
          jest
            .requireActual<typeof HooksIpcModule>('../ipc/hooks')
            .registerHookHandlers(() => null, {
              resolveCaller: () => caller,
              dispatcher: {
                query: jest.fn(),
                instruction: (
                  _operation: string,
                  params: never,
                  options: { caller: CanopyCallerDescriptor },
                ) =>
                  adapter.instructions['core.initiatedWork.hookRun.start'](
                    params,
                    { caller: options.caller } as never,
                  ),
              } as unknown as Parameters<
                typeof HooksIpcModule.registerHookHandlers
              >[1]['dispatcher'],
            });
        });
        const run = handlers.get(models.IPC_CHANNELS.hookRun);
        if (!run) throw new Error('No hook run handler.');
        await run(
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
      expect(seen).toEqual([expected]);
    },
  );
});
