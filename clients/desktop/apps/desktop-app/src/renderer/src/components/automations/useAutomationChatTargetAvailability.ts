import { useEffect, useState } from 'react';
import { getExecutionHarnessForModel } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import {
  getAutomationChatRunMode,
  getAutomationExistingChatTarget,
} from '@canopy/desktop-shared/lib/automations';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { useProjectsStore } from '@/stores/projectsStore';

export interface AutomationChatTargetAvailability {
  blocked: boolean;
}

export function useAutomationChatTargetAvailability(
  activity: ScheduledActivity | null,
): AutomationChatTargetAvailability {
  const projects = useProjectsStore((state) => state.projects);
  const chatRunMode = activity
    ? getAutomationChatRunMode(activity.action)
    : undefined;
  const existingTarget =
    activity && chatRunMode === 'existing_chat'
      ? getAutomationExistingChatTarget(activity.action)
      : undefined;
  const hasExistingTarget = existingTarget !== undefined;
  const sessionWorkspaceId = existingTarget?.workspaceId ?? '';
  const sessionWorktreeId = existingTarget?.worktreeId ?? '';
  const sessionChatId = existingTarget?.chatId ?? '';
  const sessionIsAppAdvisor = isBotProjectId(sessionWorkspaceId);
  const sessionIsCowork = projects.some(
    (project) => project.id === sessionWorkspaceId && project.type === 'cowork',
  );
  const chatTargetKey = JSON.stringify([
    sessionWorkspaceId,
    sessionWorktreeId,
    sessionChatId,
  ]);
  const [chatTargetValidation, setChatTargetValidation] = useState<{
    key: string;
    availability: 'pending' | 'available' | 'unavailable';
  }>({ key: '', availability: 'pending' });
  const chatTargetAvailability =
    chatTargetValidation.key === chatTargetKey
      ? chatTargetValidation.availability
      : 'pending';
  const chatTargetBlocked =
    chatRunMode === 'existing_chat' && chatTargetAvailability !== 'available';

  useEffect(() => {
    if (!hasExistingTarget) {
      setChatTargetValidation({
        key: chatTargetKey,
        availability: 'available',
      });
      return undefined;
    }
    let cancelled = false;
    const settle = (availability: 'available' | 'unavailable'): void => {
      if (cancelled) return;
      setChatTargetValidation({ key: chatTargetKey, availability });
    };
    setChatTargetValidation({
      key: chatTargetKey,
      availability: 'pending',
    });
    void (async (): Promise<void> => {
      try {
        const project = projects.find(
          (candidate) => candidate.id === sessionWorkspaceId,
        );
        let worktreeId = sessionWorktreeId;
        if (sessionIsAppAdvisor || sessionIsCowork) {
          const listed = await window.api.workEntries.list({
            projectId: sessionWorkspaceId,
          });
          const entry = listed.entries.find(
            (candidate) => candidate.id === sessionWorktreeId,
          );
          if (!entry) {
            settle('unavailable');
            return;
          }
        } else {
          const worktree =
            project && project.type !== 'cowork'
              ? project.worktrees.find((row) =>
                  isSavedReferenceOfWorktreeRow(row, sessionWorktreeId),
                )
              : undefined;
          if (!worktree) {
            settle('unavailable');
            return;
          }
          worktreeId = worktree.uuid;
        }
        if (!sessionChatId) {
          settle('available');
          return;
        }
        const tabs = await window.api.chat.loadTabs({
          projectId: sessionWorkspaceId,
          worktreeId,
        });
        const available = tabs.tabs.some(
          (tab) =>
            tab.id === sessionChatId &&
            (tab.kind ?? 'chat') === 'chat' &&
            tab.readOnly !== true &&
            tab.providerType !== 'cursor' &&
            tab.executionHarness !== 'cursor' &&
            (!tab.model || getExecutionHarnessForModel(tab.model) !== 'cursor'),
        );
        settle(available ? 'available' : 'unavailable');
      } catch {
        settle('unavailable');
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [
    chatTargetKey,
    hasExistingTarget,
    sessionChatId,
    sessionIsAppAdvisor,
    sessionIsCowork,
    sessionWorkspaceId,
    sessionWorktreeId,
    projects,
  ]);

  return {
    blocked: chatTargetBlocked,
  };
}
