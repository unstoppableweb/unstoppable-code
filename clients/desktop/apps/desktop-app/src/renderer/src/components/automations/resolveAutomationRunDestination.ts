import { botTargetName } from '@canopy/protocol/ui-labels';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  type ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { resolveChatOwner } from '@/lib/bots/bot-chat-owner';
import { brandText } from '@/lib/brand';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { openPipelineExecutionPanel } from '@/lib/panels/open-pipeline-execution';

export type AutomationRunDestination =
  | {
      kind: 'app-advisor-chat';
      botId?: BotId;
      chatId: string;
      delegationId?: string;
      userMessageId?: string;
    }
  | {
      kind: 'cowork-chat';
      workspaceId: string;
      chatId: string;
      userMessageId?: string;
    }
  | {
      kind: 'worktree-chat';
      projectId: string;
      worktreeId: string;
      chatId: string;
      userMessageId?: string;
    }
  | {
      kind: 'pipeline-execution';
      executionId: string;
      projectId?: string;
      worktreeId?: string;
      jobId?: string;
    }
  | { kind: 'none'; reason: string };

export type OpenAutomationRunDestinationResult =
  | { ok: true }
  | { ok: false; error: string };

export function automationRunDestinationLabel(
  destination: AutomationRunDestination,
  botName: (botId: string) => string | undefined,
): string {
  switch (destination.kind) {
    case 'app-advisor-chat':
      return `Open in ${botTargetName(destination.botId ?? APP_ADVISOR_BOT_ID, botName)}`;
    case 'cowork-chat':
    case 'worktree-chat':
      return 'Open chat';
    case 'pipeline-execution':
      return 'Open run';
    case 'none':
      return '';
  }
}

function noneReasonForRun(run: ScheduledActivityRun): string {
  switch (run.status) {
    case 'running':
      return 'Still running.';
    case 'missed':
      return `Missed while ${brandText.appName} was closed.`;
    case 'canceled':
      return 'Canceled before it started.';
    case 'skipped':
      return 'Skipped, so nothing was started.';
    case 'failure':
      return 'Failed before it started anything.';
    case 'success':
      return 'Nothing to open for this run.';
  }
}

export function resolveAutomationRunDestination(
  run: ScheduledActivityRun,
): AutomationRunDestination {
  const result = run.result;
  if (!result) {
    return { kind: 'none', reason: noneReasonForRun(run) };
  }

  if (result.appAdvisorChatId) {
    return {
      ...botChatDestination(
        result.projectId !== undefined && isBotProjectId(result.projectId)
          ? result.projectId
          : APP_ADVISOR_PROJECT_ID,
        result.appAdvisorChatId,
      ),
      ...(result.userMessageId ? { userMessageId: result.userMessageId } : {}),
    };
  }

  if (result.standaloneChatId) {
    const workspaceId = result.projectId ?? run.target?.workspaceId;
    if (!workspaceId) {
      return { kind: 'none', reason: 'Nothing to open for this run.' };
    }
    return {
      kind: 'cowork-chat',
      workspaceId,
      chatId: result.standaloneChatId,
      ...(result.userMessageId ? { userMessageId: result.userMessageId } : {}),
    };
  }

  if (result.chatId) {
    const projectId = result.projectId ?? run.target?.workspaceId;
    const worktreeId = result.worktreeId ?? run.target?.worktreeId;
    if (projectId !== undefined && isBotProjectId(projectId)) {
      return {
        ...botChatDestination(projectId, result.chatId),
        ...(result.userMessageId
          ? { userMessageId: result.userMessageId }
          : {}),
      };
    }
    if (!projectId || !worktreeId) {
      return { kind: 'none', reason: 'Nothing to open for this run.' };
    }
    return {
      kind: 'worktree-chat',
      projectId,
      worktreeId,
      chatId: result.chatId,
      ...(result.userMessageId ? { userMessageId: result.userMessageId } : {}),
    };
  }

  if (result.pipelineExecutionId) {
    const projectId = result.projectId;
    const worktreeId = result.worktreeId;
    return {
      kind: 'pipeline-execution',
      executionId: result.pipelineExecutionId,
      ...(projectId ? { projectId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
    };
  }

  return { kind: 'none', reason: noneReasonForRun(run) };
}

export function botChatDestination(
  projectId: string,
  chatId: string,
): Extract<AutomationRunDestination, { kind: 'app-advisor-chat' }> {
  const botId = botIdForProjectId(projectId);
  return {
    kind: 'app-advisor-chat',
    ...(botId === null || botId === APP_ADVISOR_BOT_ID ? {} : { botId }),
    chatId,
  };
}

const CHAT_UNAVAILABLE_REASON = 'That chat is no longer available.';
const PIPELINE_UNAVAILABLE_REASON =
  'That workflow execution is no longer available.';
const APP_ADVISOR_PREFLIGHT_ATTEMPTS = 5;
const APP_ADVISOR_PREFLIGHT_RETRY_MS = 250;

function waitForAppAdvisorChatMaterialization(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, APP_ADVISOR_PREFLIGHT_RETRY_MS);
  });
}

function listedWorktreeId(
  projectId: string,
  savedWorktreeId: string,
): string | undefined {
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === projectId);
  return project && project.type !== 'cowork'
    ? project.worktrees.find((worktree) =>
        isSavedReferenceOfWorktreeRow(worktree, savedWorktreeId),
      )?.uuid
    : undefined;
}

async function pipelineExecutionExists(executionId: string): Promise<boolean> {
  try {
    return (
      (await usePipelineRunsStore
        .getState()
        .loadExecutionDetails(executionId)) !== null
    );
  } catch {
    return false;
  }
}

function normalizeCoworkChatDestination(
  destination: AutomationRunDestination,
): AutomationRunDestination {
  if (destination.kind !== 'worktree-chat') return destination;
  const isCowork = useProjectsStore
    .getState()
    .projects.some(
      (project) =>
        project.id === destination.projectId && project.type === 'cowork',
    );
  if (!isCowork) return destination;
  return {
    kind: 'cowork-chat',
    workspaceId: destination.projectId,
    chatId: destination.chatId,
    ...(destination.userMessageId
      ? { userMessageId: destination.userMessageId }
      : {}),
  };
}

export async function resolveAvailableAutomationRunDestination(
  rawDestination: AutomationRunDestination,
): Promise<AutomationRunDestination> {
  const destination = normalizeCoworkChatDestination(rawDestination);
  switch (destination.kind) {
    case 'none':
      return destination;
    case 'worktree-chat': {
      const worktreeId = listedWorktreeId(
        destination.projectId,
        destination.worktreeId,
      );
      if (worktreeId === undefined) {
        return { kind: 'none', reason: CHAT_UNAVAILABLE_REASON };
      }
      try {
        const tabs = await window.api.chat.loadTabs({
          projectId: destination.projectId,
          worktreeId,
        });
        return tabs.tabs.some((tab) => tab.id === destination.chatId)
          ? { ...destination, worktreeId }
          : { kind: 'none', reason: CHAT_UNAVAILABLE_REASON };
      } catch {
        return { kind: 'none', reason: CHAT_UNAVAILABLE_REASON };
      }
    }
    case 'cowork-chat': {
      const workspaceExists = useProjectsStore
        .getState()
        .projects.some(
          (project) =>
            project.id === destination.workspaceId && project.type === 'cowork',
        );
      if (!workspaceExists) {
        return { kind: 'none', reason: CHAT_UNAVAILABLE_REASON };
      }
      try {
        const resolved = await window.api.workEntries.resolveChat({
          projectId: destination.workspaceId,
          chatId: destination.chatId,
        });
        if (resolved.entryId !== null || resolved.archivedInEntryId !== null) {
          return destination;
        }
        const legacy = await window.api.standaloneChat.list(
          destination.workspaceId,
        );
        return legacy.chats.some((chat) => chat.id === destination.chatId)
          ? destination
          : { kind: 'none', reason: CHAT_UNAVAILABLE_REASON };
      } catch {
        return { kind: 'none', reason: CHAT_UNAVAILABLE_REASON };
      }
    }
    case 'app-advisor-chat': {
      for (
        let attempt = 0;
        attempt < APP_ADVISOR_PREFLIGHT_ATTEMPTS;
        attempt += 1
      ) {
        try {
          const resolved = await resolveChatOwner(
            projectIdForBotId(destination.botId ?? APP_ADVISOR_BOT_ID),
            destination.chatId,
          );
          if (
            resolved.entryId !== null ||
            resolved.archivedInEntryId !== null
          ) {
            return destination;
          }
          const legacy =
            destination.botId === undefined
              ? await window.api.chat.loadArchives({
                  projectId: APP_ADVISOR_PROJECT_ID,
                  worktreeId: APP_ADVISOR_WORKTREE_ID,
                })
              : [];
          if (legacy.some((chat) => chat.chatId === destination.chatId)) {
            return destination;
          }
        } catch {}
        if (attempt + 1 < APP_ADVISOR_PREFLIGHT_ATTEMPTS) {
          await waitForAppAdvisorChatMaterialization();
        }
      }
      return { kind: 'none', reason: CHAT_UNAVAILABLE_REASON };
    }
    case 'pipeline-execution': {
      const project = destination.projectId
        ? useProjectsStore
            .getState()
            .projects.find(
              (candidate) => candidate.id === destination.projectId,
            )
        : undefined;
      if (
        destination.projectId &&
        (!project ||
          (project.type !== 'cowork' &&
            destination.worktreeId &&
            listedWorktreeId(destination.projectId, destination.worktreeId) ===
              undefined))
      ) {
        return { kind: 'none', reason: PIPELINE_UNAVAILABLE_REASON };
      }
      return (await pipelineExecutionExists(destination.executionId))
        ? destination
        : { kind: 'none', reason: PIPELINE_UNAVAILABLE_REASON };
    }
  }
}

async function openWorktreeChat(
  destination: Extract<AutomationRunDestination, { kind: 'worktree-chat' }>,
): Promise<OpenAutomationRunDestinationResult> {
  const { projectId, chatId, userMessageId } = destination;
  const worktreeId = listedWorktreeId(projectId, destination.worktreeId);
  if (worktreeId === undefined) {
    return { ok: false, error: CHAT_UNAVAILABLE_REASON };
  }

  const chatStore = useChatStore.getState();
  try {
    await chatStore.loadTabsForTarget(projectId, worktreeId);
  } catch {
    return { ok: false, error: CHAT_UNAVAILABLE_REASON };
  }
  const key = `${projectId}/${worktreeId}`;
  const hydrated = useChatStore.getState().worktreeChats[key];
  if (!hydrated?.tabs.some((tab) => tab.id === chatId)) {
    return { ok: false, error: CHAT_UNAVAILABLE_REASON };
  }
  useChatStore.getState().switchTab(chatId, { projectId, worktreeId });
  const settled = useChatStore.getState().worktreeChats[key];
  if (
    settled?.activeTabId !== chatId ||
    !settled.tabs.some((tab) => tab.id === chatId)
  ) {
    return { ok: false, error: CHAT_UNAVAILABLE_REASON };
  }
  useNavigationStore.getState().navigate('main');
  useChatStore.getState().selectWorktree(projectId, worktreeId);
  if (userMessageId) {
    useNavigationStore.getState().openChatTurn({
      projectId,
      worktreeId,
      chatId,
      userMessageId,
    });
  }
  return { ok: true };
}

async function openCoworkChat(
  destination: Extract<AutomationRunDestination, { kind: 'cowork-chat' }>,
): Promise<OpenAutomationRunDestinationResult> {
  const { workspaceId, chatId, userMessageId } = destination;
  const exists = useProjectsStore
    .getState()
    .projects.some((project) => project.id === workspaceId);
  if (!exists) {
    return { ok: false, error: CHAT_UNAVAILABLE_REASON };
  }
  try {
    const switched = await useStandaloneChatStore
      .getState()
      .switchChatProject(workspaceId);
    if (!switched) {
      return { ok: false, error: CHAT_UNAVAILABLE_REASON };
    }
    const selected = await useStandaloneChatStore.getState().selectChat(chatId);
    if (!selected) {
      return { ok: false, error: CHAT_UNAVAILABLE_REASON };
    }
  } catch {
    return { ok: false, error: CHAT_UNAVAILABLE_REASON };
  }
  useNavigationStore.getState().navigate('chat');
  if (userMessageId) {
    useNavigationStore.getState().openChatTurn({
      projectId: workspaceId,
      chatId,
      userMessageId,
    });
  }
  return { ok: true };
}

async function openAppAdvisorChat(
  destination: Extract<AutomationRunDestination, { kind: 'app-advisor-chat' }>,
): Promise<OpenAutomationRunDestinationResult> {
  const appAdvisor = window.api?.appAdvisor;
  if (!appAdvisor?.openWindow) {
    return { ok: false, error: 'This chat is unavailable.' };
  }
  try {
    await appAdvisor.openWindow({
      ...(destination.botId === undefined ? {} : { botId: destination.botId }),
      chatId: destination.chatId,
      focus: true,
      ...(destination.delegationId !== undefined
        ? { delegationId: destination.delegationId }
        : {}),
      ...(destination.userMessageId
        ? { userMessageId: destination.userMessageId }
        : {}),
    });
  } catch {
    return { ok: false, error: CHAT_UNAVAILABLE_REASON };
  }
  return { ok: true };
}

async function openPipelineExecutionDestination(
  destination: Extract<
    AutomationRunDestination,
    { kind: 'pipeline-execution' }
  >,
): Promise<OpenAutomationRunDestinationResult> {
  const { executionId, projectId, worktreeId, jobId } = destination;
  const result = await openPipelineExecutionPanel({
    executionId,
    ...(projectId && worktreeId ? { owner: { projectId, worktreeId } } : {}),
    ...(jobId === undefined ? {} : { target: { jobId } }),
  });
  switch (result.status) {
    case 'applied':
    case 'ownerless':
      return { ok: true };
    case 'error':
      return {
        ok: false,
        error:
          result.code === 'not_found' || result.code === 'owner_missing'
            ? PIPELINE_UNAVAILABLE_REASON
            : result.message,
      };
  }
}

export async function openChatTurnDestination(link: {
  projectId: string;
  worktreeId?: string;
  chatId: string;
  userMessageId?: string;
}): Promise<OpenAutomationRunDestinationResult> {
  const turn = link.userMessageId ? { userMessageId: link.userMessageId } : {};
  if (isBotProjectId(link.projectId)) {
    return await openAppAdvisorChat({
      ...botChatDestination(link.projectId, link.chatId),
      ...turn,
    });
  }
  if (link.worktreeId) {
    return await openAutomationRunDestination({
      kind: 'worktree-chat',
      projectId: link.projectId,
      worktreeId: link.worktreeId,
      chatId: link.chatId,
      ...turn,
    });
  }
  return await openCoworkChat({
    kind: 'cowork-chat',
    workspaceId: link.projectId,
    chatId: link.chatId,
    ...turn,
  });
}

export async function openAutomationRunDestination(
  rawDestination: AutomationRunDestination,
): Promise<OpenAutomationRunDestinationResult> {
  const destination = normalizeCoworkChatDestination(rawDestination);
  switch (destination.kind) {
    case 'worktree-chat':
      return await openWorktreeChat(destination);
    case 'cowork-chat':
      return await openCoworkChat(destination);
    case 'app-advisor-chat':
      return await openAppAdvisorChat(destination);
    case 'pipeline-execution':
      return await openPipelineExecutionDestination(destination);
    case 'none':
      return { ok: false, error: destination.reason };
  }
}
