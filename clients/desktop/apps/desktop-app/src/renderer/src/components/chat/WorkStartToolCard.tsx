import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { orchestratorDisplayName } from '@canopy/protocol/ui-labels';
import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  useBotIdentity,
  WorkCard,
  type WorkCardRow,
  type WorkCardStatus,
  type WorkStart,
} from '@canopy/ui-shared/components/bots';
import {
  BranchIcon,
  ChatIcon,
  FolderIcon,
  TaskIcon,
  WorkflowIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { useActivityStore } from '@/stores/activityStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { usePipelineExecutionSummaryInterest } from '@/stores/pipelineDetailCoordinator';
import { openAgentArtifactNavigation } from './agent-artifact-navigation';
import { useDisplayedTaskReply } from './displayed-transcript';
import {
  readCodeChatTurn,
  readWorkEntryStopped,
  useWorkCardProject,
  type ChatTurnRead,
} from './work-card-sources';
import { useBotHeldTask } from '@canopy/ui-app/bots';
import {
  pollsFast,
  runCardStatus,
  taskCardStatus,
  workOpenRoute,
  type TaskSignals,
  type WorkEntryState,
  type WorkOpenRoute,
} from './work-start-model';
import { useWorkCardStackAttributes } from './work-card-stack';

const requestedRows = new Set<string>();

function hasKey(list: string, key: string): boolean {
  return list !== '' && list.split(',').includes(key);
}

function useMirrorSignals(key: string | null): TaskSignals {
  const needsYou = useChatSidebarStore((s) => {
    if (key === null) return false;
    const badges = s.badgeKeys;
    return (
      hasKey(badges.awaiting, key) ||
      hasKey(badges.question, key) ||
      hasKey(badges.toolApproval, key)
    );
  });
  const working = useChatSidebarStore(
    (s) => key !== null && hasKey(s.badgeKeys.streaming, key),
  );
  const mirrorBackground = useChatSidebarStore(
    (s) =>
      key !== null &&
      s.badgeKeys.background
        .split(',')
        .some((pair) => pair.startsWith(`${key}=`) && !pair.endsWith('=0')),
  );
  const activityBackground = useActivityStore(
    (s) =>
      key !== null &&
      (s.bgProcesses[key] ?? []).some(
        (process) =>
          process.status === 'running' || process.status === 'queued',
      ),
  );
  return {
    needsYou,
    working,
    background: mirrorBackground || activityBackground,
  };
}

const POLL_FAST_MS = 5000;
const POLL_SLOW_MS = 20000;

type TaskStateSource =
  | {
      readonly kind: 'work-entry';
      readonly projectId: string;
      readonly taskId: string;
    }
  | {
      readonly kind: 'code-chat';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    };

async function readTaskTurn(
  source: TaskStateSource,
  held: boolean,
): Promise<ChatTurnRead | 'unsupported' | null> {
  if (source.kind === 'code-chat') return readCodeChatTurn(source);
  const response = await window.api.workEntries.list({
    projectId: source.projectId,
  });
  const entry = response.entries.find(
    (candidate) => candidate.id === source.taskId,
  );
  if (entry === undefined) {
    return response.entries.length === 0 ? 'unsupported' : null;
  }
  const unread = (entry.unreadChats?.length ?? 0) > 0;
  const active = entry.hasActiveChat === true;
  return {
    active,
    replyShown: unread || entry.lastMessageAt !== undefined,
    stopped:
      !active &&
      !held &&
      (await readWorkEntryStopped({
        projectId: source.projectId,
        entryId: source.taskId,
      })),
    unread,
  };
}

function sourceKey(source: TaskStateSource | null): string | null {
  if (source === null) return null;
  return source.kind === 'work-entry'
    ? `work-entry:${source.projectId}/${source.taskId}`
    : `code-chat:${source.projectId}/${source.worktreeId}/${source.chatId}`;
}

function useTaskState(
  source: TaskStateSource | null,
  visible: boolean,
  fast: boolean,
  held: boolean,
): WorkEntryState | null {
  const [state, setState] = useState<WorkEntryState | null>(null);
  const seenActive = useRef(false);
  const unsupported = useRef(false);
  const reportedFailure = useRef(false);
  const fastRef = useRef(fast);
  fastRef.current = fast;
  const heldRef = useRef(held);
  heldRef.current = held;
  const key = sourceKey(source);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const readKey = useRef(key);
  if (readKey.current !== key) {
    readKey.current = key;
    seenActive.current = false;
    unsupported.current = false;
    reportedFailure.current = false;
  }
  useEffect(() => {
    const current = sourceRef.current;
    if (current === null || !visible) return;
    if (unsupported.current) return;
    let cancelled = false;
    let timer: number | undefined;
    const schedule = (): void => {
      if (cancelled || unsupported.current) return;
      timer = window.setTimeout(
        read,
        fastRef.current ? POLL_FAST_MS : POLL_SLOW_MS,
      );
    };
    const read = (): void => {
      void readTaskTurn(current, heldRef.current)
        .then((turn) => {
          if (cancelled || turn === null) return;
          if (turn === 'unsupported') {
            unsupported.current = true;
            return;
          }
          if (turn.active) seenActive.current = true;
          const next: WorkEntryState = {
            active: turn.active,
            replied: !turn.active && (seenActive.current || turn.replyShown),
            stopped: !turn.active && turn.stopped === true,
            unread: turn.unread,
          };
          fastRef.current = fastRef.current || turn.active;
          setState((previous) =>
            previous !== null &&
            previous.active === next.active &&
            previous.replied === next.replied &&
            previous.stopped === next.stopped &&
            previous.unread === next.unread
              ? previous
              : next,
          );
        })
        .catch((error: unknown) => {
          if (reportedFailure.current) return;
          reportedFailure.current = true;
          reportClientAppError(error);
        })
        .finally(schedule);
    };
    read();
    return (): void => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [key, visible]);
  return key === null ? null : state;
}

function useOnScreen(ref: RefObject<HTMLElement | null>): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const element = ref.current;
    if (element === null || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver((records) => {
      setVisible(records.some((record) => record.isIntersecting));
    });
    observer.observe(element);
    return (): void => observer.disconnect();
  }, [ref]);
  return visible;
}

const NO_EXECUTIONS: readonly string[] = [];

function useRunStatus(executionId: string | null): WorkCardStatus | null {
  const interestIds = useMemo(
    () => (executionId === null ? NO_EXECUTIONS : [executionId]),
    [executionId],
  );
  usePipelineExecutionSummaryInterest(interestIds);
  const status = usePipelineRunsStore((s) =>
    executionId === null ? undefined : s.rowStatesById[executionId]?.status,
  );
  const loadRowState = usePipelineRunsStore((s) => s.loadExecutionRowState);
  useEffect(() => {
    if (executionId === null || status !== undefined) return;
    if (requestedRows.has(executionId)) return;
    requestedRows.add(executionId);
    void loadRowState(executionId)
      .catch((error: unknown) => {
        reportClientAppError(error);
      })
      .finally(() => requestedRows.delete(executionId));
  }, [executionId, loadRowState, status]);
  return runCardStatus(status);
}

function kindIcon(work: WorkStart): ReactNode {
  switch (work.kind) {
    case 'workflow-run':
      return <WorkflowIcon />;
    case 'worktree':
      return <BranchIcon />;
    case 'chat':
      return <ChatIcon />;
    case 'task':
      return work.botId !== null ? <TaskIcon /> : <FolderIcon />;
  }
}

function defaultTitle(work: WorkStart): string {
  switch (work.kind) {
    case 'workflow-run':
      return 'Workflow run';
    case 'worktree':
      return 'New worktree';
    case 'chat':
      return 'New chat';
    case 'task':
      return 'New task';
  }
}

function open(route: WorkOpenRoute): void {
  void openAgentArtifactNavigation(route.target);
}

function taskStateSource(
  work: WorkStart,
  project: SidebarItem | undefined,
): TaskStateSource | null {
  if (work.kind === 'workflow-run') return null;
  if (work.kind === 'worktree' && work.chatId === null) return null;
  if (work.taskId === null) return null;
  if (work.botId !== null) {
    return isBotId(work.botId)
      ? {
          kind: 'work-entry',
          projectId: projectIdForBotId(work.botId),
          taskId: work.taskId,
        }
      : null;
  }
  if (work.projectId === null || project === undefined) return null;
  if (project.type === 'cowork') {
    return {
      kind: 'work-entry',
      projectId: work.projectId,
      taskId: work.taskId,
    };
  }
  return work.chatId === null
    ? null
    : {
        kind: 'code-chat',
        projectId: work.projectId,
        worktreeId: work.taskId,
        chatId: work.chatId,
      };
}

export const WorkStartToolCard = memo(function WorkStartToolCard({
  work,
  toolUseId,
}: {
  work: WorkStart;
  toolUseId?: string;
}): JSX.Element {
  const stackAttributes = useWorkCardStackAttributes(toolUseId);
  const project = useWorkCardProject(
    work.botId === null ? work.projectId : null,
    work.botId === null ? work.taskId : null,
  );
  const worktree =
    project !== undefined && 'worktrees' in project && work.taskId !== null
      ? project.worktrees.find((candidate) => candidate.uuid === work.taskId)
      : undefined;
  const bot = useBotIdentity(work.botId ?? APP_ADVISOR_BOT_ID);

  const statusKey =
    work.taskId === null || work.kind === 'workflow-run'
      ? null
      : work.botId !== null && isBotId(work.botId)
        ? `${projectIdForBotId(work.botId)}/${work.taskId}`
        : work.projectId !== null
          ? `${work.projectId}/${work.taskId}`
          : null;
  const cardRef = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(cardRef);
  const signals = useMirrorSignals(statusKey);
  const lastFast = useRef(false);
  const held = useBotHeldTask(
    work.kind !== 'workflow-run' &&
      work.projectId !== null &&
      work.taskId !== null
      ? { projectId: work.projectId, taskId: work.taskId }
      : null,
  );
  const entryState = useTaskState(
    taskStateSource(work, project),
    onScreen,
    lastFast.current,
    held !== null,
  );
  const runStatus = useRunStatus(
    work.kind === 'workflow-run' ? work.executionId : null,
  );
  const reply = useDisplayedTaskReply(
    statusKey === null ? null : { key: statusKey, chatId: work.chatId },
  );
  const resultPosted = reply.posted;
  const taskStatus = taskCardStatus(
    signals,
    entryState,
    resultPosted,
    held !== null,
  );
  const status: WorkCardStatus =
    (work.kind === 'workflow-run' ? runStatus : taskStatus) ??
    work.receiptStatus;
  lastFast.current = pollsFast(status);
  const unread = work.kind !== 'workflow-run' && entryState?.unread === true;

  const projectName = project?.name ?? null;
  const botName =
    work.botId === null
      ? null
      : work.botId === APP_ADVISOR_BOT_ID
        ? orchestratorDisplayName(bot?.name)
        : (bot?.name ?? 'Bot');
  const kind =
    work.kind === 'workflow-run'
      ? 'Workflow run'
      : work.kind === 'worktree'
        ? 'Worktree'
        : botName !== null
          ? `${botName} · ${work.kind === 'chat' ? 'Chat' : 'Task'}`
          : (projectName ?? (work.kind === 'chat' ? 'Chat' : 'Task'));

  const branch = worktree?.branchName ?? work.branch;
  const rows: WorkCardRow[] = [];
  if (work.kind !== 'task' && work.kind !== 'chat' && projectName !== null) {
    rows.push({ label: 'Project', value: projectName });
  }
  if (branch !== null && branch !== undefined && branch !== '') {
    rows.push({ label: 'Branch', value: branch });
  } else if (
    worktree !== undefined &&
    work.kind === 'workflow-run' &&
    worktree.displayName !== ''
  ) {
    rows.push({ label: 'Task', value: worktree.displayName });
  }

  const title =
    work.title ??
    (worktree !== undefined && worktree.displayName !== ''
      ? worktree.displayName
      : defaultTitle(work));

  const route = workOpenRoute(work, { cowork: project?.type === 'cowork' });
  const { messageId: replyId, reveal } = reply;
  const viewReply =
    route === null && replyId !== null && reveal !== null
      ? (): void => reveal(replyId)
      : null;

  return (
    <div ref={cardRef} data-chat-work-card="" {...stackAttributes}>
      <WorkCard
        icon={kindIcon(work)}
        kind={kind}
        title={title}
        status={status}
        rows={rows}
        unread={unread}
        {...(route !== null
          ? { onOpen: (): void => open(route) }
          : viewReply !== null
            ? { onOpen: viewReply, openLabel: 'View' }
            : {})}
        testId="chat-work-card"
      />
    </div>
  );
});
