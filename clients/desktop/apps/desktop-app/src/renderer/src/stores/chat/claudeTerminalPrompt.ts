import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isTerminalBackedInterfaceMode } from '@canopy/desktop-shared/types';
import { useClaudeTerminalStore } from '@/stores/claudeTerminalStore';
import { worktreeKey } from './utils';
import { resolveTabProviderType } from './tab-utils';
import { chatStoreApi } from './store-ref';
import type {
  ChatSendMessageRequest,
  FileReference,
  TerminalWriteDisposition,
  TerminalWriteRequest,
} from '@canopy/desktop-shared/types';
import { formatPendingSystemInstructionBlock } from '@canopy/desktop-shared/lib/pending-system-instructions';
import { issueSnapshotAttachments } from '@canopy/protocol/issue-trackers';
import {
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
  TERMINAL_ENTER_KEY,
} from './constants';

export function buildClaudeTerminalPromptText(
  text: string,
  fileReferences: FileReference[] | undefined,
  attachmentPaths: string[] | undefined,
  attachmentPromptContexts:
    | ChatSendMessageRequest['attachmentPromptContexts']
    | undefined,
  hiddenContext: ChatSendMessageRequest['hiddenContext'] | undefined,
  pendingSystemInstructions:
    | ChatSendMessageRequest['pendingSystemInstructions']
    | undefined,
): string {
  const browserResourcePathSet = new Set(
    (attachmentPromptContexts ?? [])
      .filter((context) => context.promptKind === 'in-app-browser-resource')
      .map((context) => context.attachmentPath),
  );
  const issueSnapshots = issueSnapshotAttachments(attachmentPromptContexts);
  const issueSnapshotPathSet = issueSnapshots.paths;
  const referencedPaths = [
    ...(fileReferences?.map(
      (reference) => reference.absolutePath || reference.displayPath,
    ) ?? []),
    ...((attachmentPaths ?? []).filter(
      (attachmentPath) =>
        !browserResourcePathSet.has(attachmentPath) &&
        !issueSnapshotPathSet.has(attachmentPath),
    ) ?? []),
  ].filter((value, index, array) => value && array.indexOf(value) === index);
  const browserResourcePaths = (attachmentPaths ?? []).filter(
    (attachmentPath, index, array) =>
      browserResourcePathSet.has(attachmentPath) &&
      array.indexOf(attachmentPath) === index,
  );
  const issueSnapshotPaths = (attachmentPaths ?? []).filter(
    (attachmentPath, index, array) =>
      issueSnapshotPathSet.has(attachmentPath) &&
      array.indexOf(attachmentPath) === index,
  );

  const parts = [
    formatPendingSystemInstructionBlock(pendingSystemInstructions),
    hiddenContext?.text?.trim() ?? '',
    text,
    browserResourcePaths.length > 0
      ? `In-app browser resource attachments:\nThese were captured from the in-app browser session and may reference selected UI elements, page URL/title, locators, DOM excerpts, screenshots, viewport/theme, and recent console/network diagnostics.\n${browserResourcePaths
          .map((reference) => `- ${reference}`)
          .join('\n')}`
      : '',
    issueSnapshotPaths.length > 0
      ? `${issueSnapshots.heading}:\nRead the referenced markdown file(s) and treat the ticket as the task's source context.\n${issueSnapshotPaths
          .map((reference) => `- ${reference}`)
          .join('\n')}`
      : '',
    referencedPaths.join('\n'),
  ].filter((part) => part.length > 0);

  return parts.join('\n\n');
}

export function buildClaudeTerminalPasteData(promptText: string): string {
  const normalizedPrompt = promptText
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  return `${TERMINAL_BRACKETED_PASTE_START}${normalizedPrompt}${TERMINAL_BRACKETED_PASTE_END}`;
}

export const CLAUDE_TERMINAL_CLEAR_SEQUENCE_KEYS = [
  '\x1b',
  ' ',
  '\x1b',
] as const;

export const CLAUDE_TERMINAL_CLEAR_SEQUENCE_DELAY_MS = 75;

export const CLAUDE_TERMINAL_PASTE_SUBMIT_DELAY_MS = 150;

export type ClaudeTerminalClearStep = 'clear' | 'guarded' | 'forced';

export async function writeClaudeTerminalClearSequence(
  terminalId: string,
  options?: {
    acceptedInputId?: string;
    idempotencyKey?: string;
    step?: ClaudeTerminalClearStep | 'undo';
  },
): Promise<TerminalWriteDisposition[]> {
  const idempotencyKey = options?.acceptedInputId ?? options?.idempotencyKey;
  const dispositions: TerminalWriteDisposition[] = [];
  for (
    let index = 0;
    index < CLAUDE_TERMINAL_CLEAR_SEQUENCE_KEYS.length;
    index += 1
  ) {
    const key = CLAUDE_TERMINAL_CLEAR_SEQUENCE_KEYS[index];
    const step =
      options?.step === 'forced' && index > 0
        ? 'guarded'
        : (options?.step ?? 'clear');
    dispositions.push(
      await window.api.terminal.write({
        terminalId,
        data: key,
        ...(idempotencyKey
          ? {
              idempotencyKey: `${idempotencyKey}-${step}-${index}`,
            }
          : {}),
      }),
    );
    await new Promise((resolve) =>
      setTimeout(resolve, CLAUDE_TERMINAL_CLEAR_SEQUENCE_DELAY_MS),
    );
  }
  return dispositions;
}

export function claudeTerminalInterrupt(
  terminalId: string,
  runNowInputId?: string,
): TerminalWriteRequest {
  const id = crypto.randomUUID();
  return {
    terminalId,
    data: '\x03',
    idempotencyKey:
      runNowInputId === undefined ? `stop-${id}` : `${runNowInputId}-now-${id}`,
  };
}

export const CLAUDE_TERMINAL_ATTACHMENT_SUBMIT_DELAY_MS = 750;

export async function writeClaudeTerminalPrompt(
  terminalId: string,
  promptText: string,
  options?: {
    acceptedInputId?: string;
    hasAttachments?: boolean;
    idempotencyKey?: string;
    maySubmit?: () => boolean;
    clearedWith?: ClaudeTerminalClearStep;
  },
): Promise<TerminalWriteDisposition[]> {
  const idempotencyKey = options?.acceptedInputId ?? options?.idempotencyKey;
  const pasteDisposition = await window.api.terminal.write({
    terminalId,
    data: buildClaudeTerminalPasteData(promptText),
    ...(idempotencyKey ? { idempotencyKey: `${idempotencyKey}-paste` } : {}),
  });
  await new Promise((resolve) =>
    setTimeout(
      resolve,
      options?.hasAttachments === true
        ? CLAUDE_TERMINAL_ATTACHMENT_SUBMIT_DELAY_MS
        : CLAUDE_TERMINAL_PASTE_SUBMIT_DELAY_MS,
    ),
  );
  if (options?.maySubmit?.() === false) {
    await writeClaudeTerminalClearSequence(terminalId, {
      idempotencyKey,
      step: options.clearedWith === 'clear' ? 'guarded' : 'clear',
    }).catch(reportClientAppError);
    throw new Error('Stopped before the prompt was submitted.');
  }
  const submitDisposition = await window.api.terminal
    .write({
      terminalId,
      data: TERMINAL_ENTER_KEY,
      ...(idempotencyKey ? { idempotencyKey: `${idempotencyKey}-submit` } : {}),
    })
    .catch(async (error: unknown) => {
      if (idempotencyKey)
        await writeClaudeTerminalClearSequence(terminalId, {
          idempotencyKey,
          step: 'undo',
        }).catch(() => undefined);
      throw error;
    });
  return [pasteDisposition, submitDisposition];
}

export function canSendToClaudeTerminalState(
  state:
    | {
        terminalId?: string;
        turnState?: string;
        readyForInput?: boolean;
      }
    | undefined,
): state is { terminalId: string; turnState?: string } {
  return (
    state !== undefined &&
    typeof state.terminalId === 'string' &&
    state.terminalId.length > 0 &&
    state.readyForInput === true &&
    state.turnState !== 'exited' &&
    state.turnState !== 'error' &&
    state.turnState !== 'cleaning_up' &&
    state.turnState !== 'uninitialized'
  );
}

export async function restartClaudeTerminalForSettingsChange(
  sel: { projectId: string; worktreeId: string },
  chatId: string,
): Promise<void> {
  const tab = chatStoreApi()
    .getState()
    .worktreeChats[worktreeKey(sel)]?.tabs.find((t) => t.id === chatId);
  if (!tab || !isTerminalBackedInterfaceMode(tab.interfaceMode)) return;
  if (resolveTabProviderType(tab) !== 'claude') return;
  const live = await window.api.claudeTerminal
    .getState(sel.projectId, sel.worktreeId, chatId)
    .catch(() => undefined);
  if (
    !live?.terminalId ||
    live.turnState === 'running' ||
    live.turnState === 'cleaning_up' ||
    live.turnState === 'exited' ||
    live.turnState === 'error'
  ) {
    return;
  }
  await useClaudeTerminalStore
    .getState()
    .cleanup(sel.projectId, sel.worktreeId, chatId, 'settings-change');
  if (tab.interfaceMode === 'claude-code') {
    await chatStoreApi()
      .getState()
      .ensureClaudeTerminal(chatId, sel)
      .catch(() => undefined);
  }
}
