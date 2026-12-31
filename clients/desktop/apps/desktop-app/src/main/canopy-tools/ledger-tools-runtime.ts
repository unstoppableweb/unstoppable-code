import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  LEDGER_GRANTS,
  type CanopyCallerDescriptor,
  type LedgerContainer,
  type LedgerGlobalOwner,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_WORKSPACE_FILE_ROOT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import {
  LedgerChatToolsSession,
  type LedgerChatScope,
  type LedgerChatTarget,
  type LedgerChatToolsSessionOptions,
  type LedgerDelegateCaller,
  type LedgerHarness,
  type LedgerPipelineAgentCaller,
  type LedgerToolsDispatcher,
  type LedgerToolsHost,
} from '@canopy/execution-engine/node/ledger-tools/runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getFeatureFlagService } from '../feature-flags';
import { readLedgerContainerLiveChats } from '../ledger/actor-directory';
import { getLedgerCallerBindingRegistry } from '../ledger/caller-bindings';
import { ledgerDatabaseMayExist } from '../ledger/lifecycle';
import { isSafeLedgerContainerId } from '../ledger/lifecycle-containers';
import { resolveLedgerContainerCreatedAt } from '../ledger/scope-bindings';
import {
  peekPreferencesLoadError,
  readPreferencesFile,
} from '../lib/preferences-store';
import { getWorkspaceType } from '../lib/workspace-registry';
import { buildLedgerToolPrompt, type LedgerToolNames } from './prompting';
import { agentCoreOperations } from './agent-core-operations';

export {
  LedgerChatToolsSession,
  executeLedgerInjectedTool,
  ledgerUnavailableResult,
  type LedgerChatSettings,
  type LedgerChatTarget,
  type LedgerDelegationFeedEntrySnapshot,
  type LedgerDelegationFeedRuntime,
  type LedgerDelegationFeedValidation,
  type LedgerHarness,
  type LedgerToolInvocation,
  type LedgerToolKey,
  type LedgerToolsHost,
  type LedgerToolsRuntime,
} from '@canopy/execution-engine/node/ledger-tools/runtime';

const NON_LEDGER_PROJECT_IDS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
]);

let boundDispatcher: LedgerToolsDispatcher | null = null;

export function bindLedgerToolsDispatcher(
  dispatcher: LedgerToolsDispatcher | null,
): void {
  boundDispatcher = dispatcher;
}

function isLedgerFlagEnabled(): boolean {
  try {
    return getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key,
    );
  } catch {
    return false;
  }
}

async function readAgentRecordingEnabled(): Promise<boolean> {
  try {
    const preferences = await readPreferencesFile();
    if (peekPreferencesLoadError() !== null) return false;
    return preferences.ledgerAgentRecordingEnabled !== false;
  } catch {
    return false;
  }
}

async function readChatTitle(
  container: LedgerContainer,
  chatId: string,
): Promise<string | null> {
  const chats = await readLedgerContainerLiveChats(container);
  return chats.find((chat) => chat.chatId === chatId)?.title ?? null;
}

export const DESKTOP_LEDGER_TOOLS_HOST: LedgerToolsHost = {
  dispatcher: (): LedgerToolsDispatcher | null => boundDispatcher,
  agentDispatcher: (dispatcher) => agentCoreOperations('ledger', dispatcher),
  caller: callerFor,
  systemPrompt: (options) => ledgerToolPromptFor(options),
  registry: getLedgerCallerBindingRegistry,
  isFlagEnabled: isLedgerFlagEnabled,
  isRecordingEnabled: readAgentRecordingEnabled,
  workspaceType: getWorkspaceType,
  containerCreatedAt: (container): Promise<string | null> =>
    resolveLedgerContainerCreatedAt(container),
  chatTitle: readChatTitle,
  databaseMayExist: ledgerDatabaseMayExist,
  onUnexpectedError: (error) => {
    reportMainAppError(error, { source: 'ledger_tool' });
  },
};

export function ledgerChatContainerFor(
  target: Pick<LedgerChatTarget, 'projectId' | 'worktreeId' | 'assistantMode'>,
  host: Pick<LedgerToolsHost, 'workspaceType'> = DESKTOP_LEDGER_TOOLS_HOST,
): LedgerContainer | null {
  if (target.projectId === APP_ADVISOR_PROJECT_ID) {
    return target.assistantMode === 'app-advisor' &&
      isSafeLedgerContainerId(target.worktreeId)
      ? {
          kind: 'advisor_entry',
          appWorkspaceId: APP_ADVISOR_PROJECT_ID,
          entryId: target.worktreeId,
        }
      : null;
  }
  if ((target.assistantMode ?? 'default') !== 'default') return null;
  if (NON_LEDGER_PROJECT_IDS.has(target.projectId)) return null;
  if (
    !isSafeLedgerContainerId(target.projectId) ||
    !isSafeLedgerContainerId(target.worktreeId)
  ) {
    return null;
  }
  switch (host.workspaceType(target.projectId)) {
    case 'cowork':
      return {
        kind: 'cowork_entry',
        workspaceId: target.projectId,
        entryId: target.worktreeId,
      };
    case 'single-repo':
    case 'multi-repo':
      return {
        kind: 'code_worktree',
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
      };
    case null:
      return null;
  }
}

export function mayExposeLedgerTools(
  target: LedgerChatTarget,
  host: LedgerToolsHost = DESKTOP_LEDGER_TOOLS_HOST,
): boolean {
  return host.isFlagEnabled() && ledgerChatContainerFor(target, host) !== null;
}

export async function resolveLedgerToolExposure(
  target: LedgerChatTarget,
  host: LedgerToolsHost = DESKTOP_LEDGER_TOOLS_HOST,
): Promise<LedgerChatScope | null> {
  try {
    if (!host.isFlagEnabled()) return null;
    const container = ledgerChatContainerFor(target, host);
    if (container === null) return null;
    if (!(await host.isRecordingEnabled())) return null;
    const containerCreatedAt = await host.containerCreatedAt(container);
    return containerCreatedAt === null
      ? null
      : { container, containerCreatedAt };
  } catch {
    return null;
  }
}

export async function resolveLedgerGlobalToolExposure(
  owner: LedgerGlobalOwner,
  host: LedgerToolsHost = DESKTOP_LEDGER_TOOLS_HOST,
): Promise<LedgerChatScope | null> {
  try {
    if (!host.isFlagEnabled()) return null;
    if (!(await host.isRecordingEnabled())) return null;
    const container: LedgerContainer = { kind: 'global', owner };
    const containerCreatedAt = await host.containerCreatedAt(container);
    return containerCreatedAt === null
      ? null
      : { container, containerCreatedAt };
  } catch {
    return null;
  }
}

export function ledgerReferenceRootIdFor(
  target: LedgerChatTarget,
  container: LedgerContainer,
  selectedRepoId: string | undefined,
  host: LedgerToolsHost = DESKTOP_LEDGER_TOOLS_HOST,
): string {
  if (container.kind === 'advisor_entry') return APP_ADVISOR_PROJECT_ID;
  if (container.kind === 'cowork_entry') return COWORK_WORKSPACE_FILE_ROOT_ID;
  return host.workspaceType(target.projectId) === 'multi-repo'
    ? (selectedRepoId ?? WORKSPACE_ROOT_REPO_ID)
    : target.projectId;
}

export function ledgerToolPromptFor(options: {
  readonly target: LedgerChatTarget;
  readonly scope: LedgerChatScope;
  readonly harness: LedgerHarness;
  readonly toolNames?: LedgerToolNames;
  readonly selectedRepoId?: string;
  readonly delegate?: LedgerDelegateCaller;
  readonly pipelineAgent?: LedgerPipelineAgentCaller;
  readonly host?: LedgerToolsHost;
}): string {
  if (options.scope.container.kind === 'global') {
    return buildLedgerToolPrompt(options.harness, {
      ...(options.toolNames ? { toolNames: options.toolNames } : {}),
      planModeException: false,
      pipelineAgent: true,
      globalScope: true,
    });
  }
  return buildLedgerToolPrompt(options.harness, {
    referenceRootId: ledgerReferenceRootIdFor(
      options.target,
      options.scope.container,
      options.selectedRepoId,
      options.host,
    ),
    ...(options.toolNames ? { toolNames: options.toolNames } : {}),
    ...(options.scope.container.kind === 'advisor_entry' ||
    options.delegate !== undefined ||
    options.pipelineAgent !== undefined
      ? { planModeException: false }
      : {}),
    ...(options.delegate !== undefined ? { delegate: true } : {}),
    ...(options.pipelineAgent !== undefined ? { pipelineAgent: true } : {}),
  });
}

type DesktopLedgerSessionOptions = Omit<
  LedgerChatToolsSessionOptions,
  'scope' | 'host'
> & { readonly host?: LedgerToolsHost };

async function openLedgerToolsSession(
  options: DesktopLedgerSessionOptions,
): Promise<LedgerChatToolsSession | null> {
  const host = options.host ?? DESKTOP_LEDGER_TOOLS_HOST;
  const scope = await resolveLedgerToolExposure(options.target, host);
  return scope === null
    ? null
    : new LedgerChatToolsSession({ ...options, host, scope });
}

export function openLedgerChatTools(
  options: Omit<DesktopLedgerSessionOptions, 'delegate' | 'pipelineAgent'>,
): Promise<LedgerChatToolsSession | null> {
  return openLedgerToolsSession(options);
}

export function openLedgerDelegateTools(
  options: Omit<DesktopLedgerSessionOptions, 'delegate' | 'pipelineAgent'> & {
    readonly delegate: LedgerDelegateCaller;
  },
): Promise<LedgerChatToolsSession | null> {
  return openLedgerToolsSession(options);
}

export async function openLedgerPipelineAgentTools(
  options: Omit<DesktopLedgerSessionOptions, 'delegate' | 'pipelineAgent'> & {
    readonly pipelineAgent: LedgerPipelineAgentCaller;
    readonly globalOwner?: LedgerGlobalOwner;
  },
): Promise<LedgerChatToolsSession | null> {
  const { globalOwner, ...session } = options;
  const host = options.host ?? DESKTOP_LEDGER_TOOLS_HOST;
  if (globalOwner !== undefined) {
    const scope = await resolveLedgerGlobalToolExposure(globalOwner, host);
    return scope === null
      ? null
      : new LedgerChatToolsSession({ ...session, host, scope });
  }
  const scope = await resolveLedgerToolExposure(options.target, host);
  return scope === null || scope.container.kind !== 'code_worktree'
    ? null
    : new LedgerChatToolsSession({ ...session, host, scope });
}

function callerFor(bindingId: string): CanopyCallerDescriptor {
  return {
    principalId: bindingId,
    clientInstanceId: 'desktop-main',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'daemon',
    grants: [LEDGER_GRANTS.read, LEDGER_GRANTS.write],
  };
}
