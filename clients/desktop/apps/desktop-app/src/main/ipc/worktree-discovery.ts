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

// Keep removal-aborted runs until settlement, even if the provider already exits.
const inflight = new Map<string, InflightDiscovery>();

/** Each chat's last discovery and where it went, for the session's additions. */
const lastChatDiscovery = new Map<
  string,
  {
    readonly event: WorktreeDiscoveryEvent & { discovery: WorktreeDiscovery };
    readonly getWindow: () => SendableBrowserWindow | null;
    readonly requesterWindow: SendableBrowserWindow | null | undefined;
  }
>();

/**
 * The chat's latest discovery this process ran, which can be newer than the
 * tab's persisted copy. Read only; it never starts a discovery.
 */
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
    // Do not hold the removing lifecycle's storage admission while waiting for it.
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

/**
 * Ollama discovery: main prepares the managed server under the port it
 * reserves (`core.ollama.server.prepare`), as a chat launch does; the daemon
 * then only confirms that server's API under the request and never starts
 * one itself (CAN-7679).
 */
async function prepareDiscoveryProvider(
  providerType: AgentProviderType,
): Promise<void> {
  if (providerType !== 'ollama') return;
  await resolveClaudeCompatibleInvocation(undefined, {
    providerType: 'ollama',
    ensureRunningReason: 'chat',
  });
}

/** Removal belongs to main: a retiring code worktree is never sent. */
function isRetiringTarget(projectId: string, worktreeId: string): boolean {
  return (
    !isBotProjectId(projectId) &&
    isWorkspaceTargetRemovalPending(projectId, worktreeId)
  );
}

export interface RunProviderDiscoveryOptions {
  cwd: string;
  providerType: AgentProviderType;
  projectId: string;
  worktreeId: string;
  chatId: string;
  selectedRepoId?: string;
  pluginSelections?: ChatTabPluginSelections;
  /**
   * Applies the global default-plugin overlay during resolution so discovery
   * surfaces the commands/servers a session would actually get.
   */
  applyGlobalDefaults?: boolean;
  draftPluginSelections?: boolean;
  strictEmptyMcpConfig?: boolean;
  safeProjectDiscovery?: boolean;
  signal: AbortSignal;
  /** Real-row callers own membership admission; reserved scopes only probe cwd. */
  canDiscover?: () => Promise<boolean>;
}

/**
 * Provider discovery via core-daemon (`core.workspace.worktreeEnvironment.discover`,
 * CAN-9912). Electron main spawns no provider process and runs no in-process
 * SDK or Codex discovery.
 */
export async function runProviderDiscovery(
  options: RunProviderDiscoveryOptions,
): Promise<WorktreeDiscovery | null> {
  if (
    options.signal.aborted ||
    isRetiringTarget(options.projectId, options.worktreeId) ||
    (options.canDiscover && !(await options.canDiscover()))
  ) {
    return null;
  }
  await prepareDiscoveryProvider(options.providerType);
  const result = await discoverWorktreeEnvironmentInDaemon(
    {
      workspaceId: options.projectId,
      worktreeId: options.worktreeId,
      chatId: options.chatId,
      providerType: daemonDiscoveryProvider(options.providerType),
      ...(options.selectedRepoId !== undefined && {
        selectedRepoId: options.selectedRepoId,
      }),
      ...(options.pluginSelections !== undefined && {
        pluginSelections: options.pluginSelections,
      }),
    },
    options.signal,
  );
  if (
    options.signal.aborted ||
    (options.canDiscover && !(await options.canDiscover()))
  ) {
    return null;
  }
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
  // When chatId is provided, key by chat tab to avoid clobbering other tabs.
  const key = chatId
    ? `${projectId}/${worktreeId}/${chatId}`
    : `${projectId}/${worktreeId}`;

  // Cancel any existing in-flight discovery for this key.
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

  // Signal loading to the renderer.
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
    // The signal is aborted by this target's removal (above), which cancels
    // the daemon request and its provider.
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

    // Only a worktree-level discovery (no chat, no child repo) is saved, in
    // the worktree's discovery sidecar through the worktree list writer, by
    // the row's normalized identity; a failed record fails the run. A Mod
    // forecast is current state; the saved record never keeps it.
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
  pluginSelections?: ChatTabPluginSelections,
  chatId?: string,
  providerType?: AgentProviderType,
  selectedRepoId?: string,
): void {
  trackDetachedWork(() =>
    runDiscovery(
      projectId,
      worktreeId,
      getWindow,
      pluginSelections,
      chatId,
      providerType,
      selectedRepoId,
    ),
  );
}

/**
 * Adds the commands a live Claude session reports that the chat's discovery
 * lacks. A Mod registers its commands as the session starts, which the
 * discovery session, sent no prompt, never does. `describe` is asked only
 * when a name is missing. Nothing changes for a chat with no discovery yet,
 * or one discovered for another provider.
 */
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
  // A newer discovery may have landed meanwhile; add to that one.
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
      // Fire and forget — results arrive via worktreeDiscoveryEvent.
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
