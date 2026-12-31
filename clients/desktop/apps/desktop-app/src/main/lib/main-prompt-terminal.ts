import type { BrowserWindow } from 'electron';
import { buildHookTerminalPrompt } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type {
  ApprovalMode,
  ClaudeTerminalLaunchRequest,
  FileReference,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { HOOK_CHAT_FEATURE } from '../canopy-runtime/daemon-chat-seed-trust';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import type { MainPromptStopWatch } from '../services/main-prompt-stop-watch';
import { HookTerminalLaunchSupersededError } from '../terminal/hook-terminal-launch-error';
import { lessPermissiveApprovalMode } from './approval-mode-resolution';
import { buildSubmittedMessageText } from './chat-submitted-message';
import { bindWorkOwner } from './main-prompt-account';
import { logMainProcessWarn } from './main-process-logging';
import { isOutcomeUnknown } from './rebase-resolution-launch-error';
import { resolveWorktreeCwd } from './resolve-worktree';

interface MainPromptTerminalStart {
  readonly checkedOwner: WorkOwner | undefined;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly tab: PersistedChatTab;
  readonly userMessageId: string;
  readonly text: string;
  readonly fileReferences: readonly FileReference[];
  readonly caller: CanopyCallerDescriptor;
  readonly getWindow: () => BrowserWindow | null;
  readonly approvalCeiling?: () => Promise<ApprovalMode>;
  readonly confirmSend?: () => Promise<ApprovalMode | undefined>;
  readonly stop: MainPromptStopWatch;
  readonly onLaunching: () => void;
  readonly onHandOver: () => void;
}

export type MainPromptTerminalOutcome =
  | 'started'
  | 'stopped'
  | 'not_submitted'
  | 'removed';

async function storeAccount({
  projectId,
  worktreeId,
  tab,
}: MainPromptTerminalStart): Promise<void> {
  if (tab.executionContext === undefined) return;
  const { setDaemonChatExecutionContext } =
    await import('../canopy-runtime/daemon-chat-scope-context-route');
  await setDaemonChatExecutionContext(
    { projectId, worktreeId },
    tab.id,
    tab.executionContext,
    undefined,
    () => undefined,
    new Date(Date.now() + 10_000).toISOString(),
    'hookStart',
  );
}

export async function storeHookTerminalPrompt({
  projectId,
  worktreeId,
  tab,
  userMessageId,
  text,
  fileReferences,
  caller,
}: MainPromptTerminalStart): Promise<'stored' | 'already_stored' | 'removed'> {
  const {
    runAsComposedChatSend,
    runAsTrustedAttachmentSend,
    runAsTrustedHostSend,
  } = await import('../canopy-runtime/daemon-host-send-trust');
  const { params, metadata } = buildHookTerminalPrompt({
    scope: { workspaceId: projectId, worktreeId },
    chatId: tab.id,
    messageId: userMessageId,
    text,
    fileReferences: [...fileReferences],
  });
  const { outcome } = await runAsComposedChatSend(params.commandId, () =>
    runAsTrustedHostSend(
      HOOK_CHAT_FEATURE,
      () =>
        runAsTrustedAttachmentSend(() =>
          getDesktopCanopyRuntime().instruction(
            'core.chat.message.send',
            params,
            { caller, metadata },
          ),
        ),
      params,
    ),
  );
  if (outcome === 'applied') return 'stored';
  if (outcome === 'already_applied') return 'already_stored';
  if (outcome === 'not_found') return 'removed';
  throw new Error('The prompt could not be saved in its chat.');
}

async function mayHaveLaunched({
  userMessageId,
  projectId,
  worktreeId,
  tab,
}: MainPromptTerminalStart): Promise<boolean> {
  const { readClaudeTerminalChatOnDaemon } =
    await import('../terminal/daemon-claude-terminal-chat-route');
  try {
    const chat = await readClaudeTerminalChatOnDaemon(
      { projectId, worktreeId, chatId: tab.id },
      { includeHookPrompt: true },
    );
    if (!chat) return true;
    const { state, hookTerminalPrompt } = chat;
    if (!hookTerminalPrompt) return state !== undefined;
    return !(
      hookTerminalPrompt.messageId === userMessageId &&
      hookTerminalPrompt.handedOver === false &&
      state !== undefined &&
      hookTerminalPrompt.sessionKey === state.sessionKey &&
      state.terminalId === undefined
    );
  } catch {
    return true;
  }
}

function launchRequest({
  projectId,
  worktreeId,
  tab,
  text,
  fileReferences,
}: MainPromptTerminalStart): ClaudeTerminalLaunchRequest {
  return {
    projectId,
    worktreeId,
    chatId: tab.id,
    initialPrompt: buildSubmittedMessageText({
      text,
      fileReferences: [...fileReferences],
      cwd: resolveWorktreeCwd(projectId, worktreeId, tab.selectedRepoId),
    }),
    interfaceMode: tab.interfaceMode,
    cols: 80,
    rows: 24,
    ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
  };
}

export async function startMainPromptTerminal(
  start: MainPromptTerminalStart,
): Promise<MainPromptTerminalOutcome> {
  const { projectId, worktreeId, tab } = start;
  const isStopped = (): boolean => start.stop.stopped;
  await bindWorkOwner(start, start.checkedOwner, () => storeAccount(start));
  const stored = await storeHookTerminalPrompt(start);
  if (stored === 'removed') return 'removed';
  if (stored === 'already_stored' && (await mayHaveLaunched(start)))
    throw new CanopyOutcomeUnknownError();
  const { getClaudeTerminalSessionService } =
    await import('../integration/claude-terminal-session-service');
  if (isStopped()) return 'stopped';
  const terminals = getClaudeTerminalSessionService();
  const prompt = { handedOver: false };
  const launching = terminals.launch(launchRequest(start), {
    getWindow: start.getWindow,
    ...(tab.executionContext !== undefined && {
      executionContext: tab.executionContext,
    }),
    initialPromptOrigin: 'main',
    hookPromptMessageId: start.userMessageId,
    pluginSelections: tab.pluginSelections ?? {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
    },
    approvalCeiling: async () => {
      const mode = tab.approvalMode ?? 'ask';
      const ceiling = start.approvalCeiling
        ? lessPermissiveApprovalMode(mode, await start.approvalCeiling())
        : mode;
      const confirmed = prompt.handedOver
        ? undefined
        : await start.confirmSend?.();
      return confirmed === undefined
        ? ceiling
        : lessPermissiveApprovalMode(ceiling, confirmed);
    },
    beforeSpawn: () => {
      if (isStopped())
        throw new Error('This chat was stopped before its terminal started.');
      prompt.handedOver = true;
      start.onHandOver();
    },
  });
  start.onLaunching();
  let submitted: boolean | undefined;
  try {
    ({ initialPromptSubmitted: submitted } = await launching);
  } catch (error) {
    if (!prompt.handedOver) {
      if (isStopped()) return 'stopped';
      if (
        error instanceof HookTerminalLaunchSupersededError ||
        isOutcomeUnknown(error)
      )
        return 'not_submitted';
      throw error;
    }
    logMainProcessWarn(
      `[main-prompt-chat] The terminal of chat ${tab.id} did not start as expected.`,
      error,
    );
    throw isOutcomeUnknown(error) ? error : new CanopyOutcomeUnknownError();
  }
  if (!prompt.handedOver || submitted !== true) return 'not_submitted';
  if (!isStopped()) return 'started';
  await terminals
    .cleanup({ projectId, worktreeId, chatId: tab.id, reason: 'manual' })
    .catch((error: unknown) =>
      logMainProcessWarn(
        `[main-prompt-chat] Could not end the stopped terminal of chat ${tab.id}.`,
        error,
      ),
    );
  return 'stopped';
}
