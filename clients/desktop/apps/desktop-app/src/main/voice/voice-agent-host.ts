import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import { openDaemonChatSession } from '../canopy-runtime/daemon-chat-session';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { createOrchestratorChatReads } from '../remote-control/host/hosted-chat-desktop';

function isPipelineEditorTarget(target: VoiceChatTarget): boolean {
  return (
    target.projectId === PIPELINE_EDITOR_PROJECT_ID ||
    target.worktreeId === PIPELINE_EDITOR_WORKTREE_ID
  );
}

export async function voiceChatWritable(
  target: VoiceChatTarget,
): Promise<boolean> {
  if (isPipelineEditorTarget(target)) return false;
  try {
    const state = await createOrchestratorChatReads(
      'desktop-main:voice-mode',
    ).getState({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    });
    return isVoiceChat(state.tabsFile.tabs, target.chatId);
  } catch (error) {
    logMainProcessWarn('Phone call chat read failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function isVoiceChat(
  tabs: readonly { id: string; readOnly?: boolean; kind?: string }[],
  chatId: string,
): boolean {
  const tab = tabs.find((candidate) => candidate.id === chatId);
  return (
    tab !== undefined &&
    tab.readOnly !== true &&
    (tab.kind ?? 'chat') === 'chat'
  );
}

export function onVoiceChatTurnEnded(
  target: VoiceChatTarget,
  listener: () => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const { projectId, worktreeId, chatId } = target;
  void openDaemonChatSession('electron-main:chat-events', ['core.chat.read'])
    .then(async (client) => {
      if (signal.aborted) return;
      const subscription = await client.openStream(
        'core.chat.events',
        { scope: { projectId, worktreeId } },
        {
          signal,
          onFrame(frame) {
            if (
              !signal.aborted &&
              frame.kind !== 'end' &&
              frame.item.changes.some(
                (change) =>
                  change.type === 'runtime.patched' &&
                  change.chatId === chatId &&
                  [
                    'idle',
                    'completed',
                    'failed',
                    'cancelled',
                    'interrupted',
                  ].includes(change.runtime.status),
              )
            )
              listener();
          },
        },
      );
      if (signal.aborted) subscription.close();
      else
        signal.addEventListener('abort', () => subscription.close(), {
          once: true,
        });
    })
    .catch(() => {
      if (!signal.aborted)
        logMainProcessWarn('Voice handoff event stream unavailable');
    });
  return () => controller.abort();
}
