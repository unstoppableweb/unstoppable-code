import {
  isWorkspaceTargetRemovalPending,
  subscribeWorkspaceTargetRemoval,
  whenWorkspaceTargetRemovalSettled,
} from '../lib/workspace-target-exclusion';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { resolveClaudeCompatibleInvocation } from '@canopy/desktop-shared/node/claude/ollama-claude-compatible';
import { recordWorktreeDiscovery } from '../lib/worktree-repair';
import {
  BrowserWindow,
  type BrowserWindow as ElectronBrowserWindow,
} from 'electron';
import {
  IPC_CHANNELS,
  WORKSPACE_ROOT_REPO_ID,
  type AgentProviderType,
  type ChatTabPluginSelections,
  type SlashCommandData,
  type WorktreeDiscovery,
  type WorktreeDiscoveryEvent,
  type WorktreeDiscoveryRequest,
} from '@canopy/desktop-shared/types';
import { sendToWindow, type SendableBrowserWindow } from '../lib/window-send';
import { validateId } from '../lib/validation';
import { discoverWorktreeEnvironmentInDaemon } from '../lib/workspace-reference-repo';
import { registerIpcHandler } from './register';
import {
  detachedWorkCallback,
  trackDetachedWork,
} from '@canopy/desktop-shared/node/lib/detached-work';

interface InflightDiscovery {
  controller: AbortController;
  removalAborted: boolean;
  completeEmpty: () => void;
}

const inflight = new Map<string, InflightDiscovery>();

const lastChatDiscovery = new Map<
  string,
  {
    readonly event: WorktreeDiscoveryEvent & { discovery: WorktreeDiscovery };
    readonly getWindow: () => SendableBrowserWindow | null;
    readonly requesterWindow: SendableBrowserWindow | null | undefined;
  }
>();

export function readLatestChatDiscovery(
  projectId: string,
  worktreeId: string,
  chatId: string,
): WorktreeDiscovery | undefined {
  return lastChatDiscovery.get(`${projectId}/${worktreeId}/${chatId}`)?.event
    .discovery;
}

subscribeWorkspaceTargetRemoval((projectId, worktreeId) => {
  const prefix = `${projectId}/${worktreeId}`;
  for (const key of lastChatDiscovery.keys()) {
    if (key.startsWith(`${prefix}/`)) lastChatDiscovery.delete(key);
  }
  for (const [key, run] of inflight) {
    if (
      (key !== prefix && !key.startsWith(`${prefix}/`)) ||
      run.controller.signal.aborted
    )
      continue;
    run.removalAborted = true;
    run.controller.abort();
    detachedWorkCallback(async () => {
      await whenWorkspaceTargetRemovalSettled(projectId, worktreeId);
      if (inflight.get(key) !== run) return;
      try {
        run.completeEmpty();
      } finally {
        if (inflight.get(key) === run) inflight.delete(key);
      }
    })();
  }
});

function emit(
  getWindow: () => SendableBrowserWindow | null,
  event: WorktreeDiscoveryEvent,
  requesterWindow?: SendableBrowserWindow | null,
): void {
  const { chatId, discovery } = event;
  if (chatId !== undefined && discovery !== null) {
    lastChatDiscovery.set(`${event.projectId}/${event.worktreeId}/${chatId}`, {
      event: { ...event, discovery },
      getWindow,
      requesterWindow,
    });
  }
  const primaryWindow = getWindow();
  sendToWindow(primaryWindow, IPC_CHANNELS.worktreeDiscoveryEvent, event);
  if (requesterWindow && requesterWindow !== primaryWindow) {
    sendToWindow(requesterWindow, IPC_CHANNELS.worktreeDiscoveryEvent, event);
  }
}

function daemonDiscoveryProvider(
  providerType: AgentProviderType,
): 'claude' | 'codex' | 'ollama' {
  if (providerType === 'codex' || providerType === 'ollama') {
    return providerType;
  }
  return 'claude';
}

async function prepareDiscoveryProvider(
  providerType: AgentProviderType,
): Promise<void> {
  if (providerType !== 'ollama') return;
  await resolveClaudeCompatibleInvocation(undefined, {
    providerType: 'ollama',
    ensureRunningReason: 'chat',
  });
}

function isRetiringTarget(projectId: string, worktreeId: string): boolean {
  return (
    !isBotProjectId(projectId) &&
    isWorkspaceTargetRemovalPending(projectId, worktreeId)
  );
}

export interface RunProviderDiscoveryOptions {
  providerType: AgentProviderType;
  projectId: string;
  worktreeId: string;
  chatId: string;
  pluginSelections?: ChatTabPluginSelections;
}

export async function runProviderDiscovery(
  options: RunProviderDiscoveryOptions,
): Promise<WorktreeDiscovery | null> {
  if (isRetiringTarget(options.projectId, options.worktreeId)) return null;
  await prepareDiscoveryProvider(options.providerType);
  const result = await discoverWorktreeEnvironmentInDaemon({
    workspaceId: options.projectId,
    worktreeId: options.worktreeId,
    chatId: options.chatId,
    providerType: daemonDiscoveryProvider(options.providerType),
    ...(options.pluginSelections !== undefined && {
      pluginSelections: options.pluginSelections,
    }),
  });
  return result.discovery;
}

async function runDiscovery(
  projectId: string,
  worktreeId: string,
  getWindow: () => SendableBrowserWindow | null,
  pluginSelections?: ChatTabPluginSelections,
  chatId?: string,
  providerType: AgentProviderType = 'claude',
  selectedRepoId?: string,
  requesterWindow?: SendableBrowserWindow | null,
): Promise<void> {
  const key = chatId
    ? `${projectId}/${worktreeId}/${chatId}`
    : `${projectId}/${worktreeId}`;

  inflight.get(key)?.controller.abort();
  const ac = new AbortController();
  const run: InflightDiscovery = {
    controller: ac,
    removalAborted: false,
    completeEmpty: (): void => {
      if (inflight.get(key) !== run) return;
      emit(
        getWindow,
        {
          projectId,
          worktreeId,
          chatId,
          discovery: {
            slashCommands: [],
            mcpServers: [],
            discoveredAt: new Date().toISOString(),
            providerType,
          },
        },
        requesterWindow,
      );
    },
  };
  inflight.set(key, run);
  const finishWithoutDiscovery = (): void => {
    if (!ac.signal.aborted) run.completeEmpty();
  };

  emit(
    getWindow,
    { projectId, worktreeId, chatId, discovery: null },
    requesterWindow,
  );

  try {
    if (isRetiringTarget(projectId, worktreeId)) {
      finishWithoutDiscovery();
      return;
    }
    await prepareDiscoveryProvider(providerType);
    if (ac.signal.aborted) return;
    const { discovery } = await discoverWorktreeEnvironmentInDaemon(
      {
        workspaceId: projectId,
        worktreeId,
        ...(chatId !== undefined && { chatId }),
        providerType: daemonDiscoveryProvider(providerType),
        ...(selectedRepoId !== undefined && { selectedRepoId }),
        ...(pluginSelections !== undefined && { pluginSelections }),
      },
      ac.signal,
    );

    if (ac.signal.aborted) return;
    if (!discovery || isRetiringTarget(projectId, worktreeId)) {
      finishWithoutDiscovery();
      return;
    }

    if (
      !chatId &&
      (selectedRepoId === undefined ||
        selectedRepoId === WORKSPACE_ROOT_REPO_ID)
    ) {
      const { skippedMods: _forecast, ...persistedDiscovery } = discovery;
      void _forecast;
      await recordWorktreeDiscovery({
        kind: 'environment',
        workspaceId: projectId,
        worktreeId,
        discovery: persistedDiscovery,
      });
    }

    if (ac.signal.aborted || inflight.get(key) !== run) return;
    emit(
      getWindow,
      { projectId, worktreeId, chatId, discovery },
      requesterWindow,
    );
  } catch (err) {
    if (!ac.signal.aborted) {
      // eslint-disable-next-line no-console
      console.warn('Worktree discovery failed:', err);
      finishWithoutDiscovery();
    }
  } finally {
    if (!run.removalAborted && inflight.get(key) === run) {
      inflight.delete(key);
    }
  }
}

export function triggerDiscovery(
  projectId: string,
  worktreeId: string,
  getWindow: () => SendableBrowserWindow | null,
): void {
  trackDetachedWork(() => runDiscovery(projectId, worktreeId, getWindow));
}

export async function addSessionSlashCommands(
  chat: { projectId: string; worktreeId: string; chatId: string },
  names: readonly string[],
  describe: () => Promise<readonly SlashCommandData[]>,
): Promise<void> {
  const key = `${chat.projectId}/${chat.worktreeId}/${chat.chatId}`;
  const known = lastChatDiscovery.get(key);
  if (
    known === undefined ||
    (known.event.discovery.providerType ?? 'claude') !== 'claude'
  )
    return;
  const listed = new Set(
    known.event.discovery.slashCommands.map((c) => c.name),
  );
  if (names.every((name) => listed.has(name))) return;
  const described = await describe();
  const latest = lastChatDiscovery.get(key);
  if (latest === undefined) return;
  const present = new Set(
    latest.event.discovery.slashCommands.map((c) => c.name),
  );
  const missing = described.filter((command) => !present.has(command.name));
  if (missing.length === 0) return;
  emit(
    latest.getWindow,
    {
      ...latest.event,
      discovery: {
        ...latest.event.discovery,
        slashCommands: [
          ...latest.event.discovery.slashCommands,
          ...missing.map((command) => ({
            name: command.name,
            description: command.description,
            argumentHint: command.argumentHint ?? '',
          })),
        ],
      },
    },
    latest.requesterWindow,
  );
}

export function cancelAllDiscoveries(): void {
  for (const run of Array.from(inflight.values())) {
    run.controller.abort();
  }
  inflight.clear();
}

export function registerWorktreeDiscoveryHandlers(
  getWindow: () => ElectronBrowserWindow | null,
): void {
  registerIpcHandler(
    IPC_CHANNELS.worktreeDiscover,
    (event, request: WorktreeDiscoveryRequest): void => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      if (request.chatId) {
        validateId(request.chatId, 'chatId');
      }
      const requesterWindow = BrowserWindow.fromWebContents(event.sender);
      trackDetachedWork(() =>
        runDiscovery(
          request.projectId,
          request.worktreeId,
          getWindow,
          request.pluginSelections,
          request.chatId,
          request.providerType,
          request.selectedRepoId,
          requesterWindow,
        ),
      );
    },
  );
}
