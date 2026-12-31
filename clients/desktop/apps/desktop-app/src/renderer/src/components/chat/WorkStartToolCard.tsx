/**
 * The inline work card for a Task, chat, worktree or workflow run a Bot
 * started from this chat (CAN-8874). The card sits in the transcript where
 * the call happened and opens a project Task's chat and a workflow run in
 * the main window through the agent-artifact navigation route
 * (`worktree_chat` and `pipeline_execution`). A Bot's own Task has no Open:
 * its result posts into that Bot's chat, so its card shows only the status
 * (CAN-8878).
 *
 * Status: Working while a turn runs or a message waits for one (a Bot or
 * Cowork Task's `workEntries.list` `hasActiveChat`, a code project chat's
 * `chat.activeSessions`, or a streaming mirror tab); Waiting while no turn
 * runs but a background job does (only where this renderer's stores know
 * it); Replied once the turn ended, with an unread dot for unread chats;
 * Needs you on a question or approval. Done and Failed are for real
 * terminal states only (a workflow run, from the pipeline runs store). A
 * worktree, and a code project Task whose receipt named no chat, show the
 * receipt's Started or Queued.
 *
 * The Orchestrator view never loads the projects store, so the card reads
 * the saved projects for a project's name, type and worktree branch
 * (`useWorkCardProject`).
 */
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

/**
 * Positive live signals this renderer's stores have for a Task: a question
 * or approval (Needs you), a streaming turn (Working), or a running
 * background job (Waiting: the sidebar mirror's background counts and the
 * activity store's background processes, the source of the "Agent
 * background processes" panel). These stores do not follow every project's
 * chats in this renderer (Cowork chats, for one), so an absent signal never
 * means idle; only `workEntries.list` says that.
 */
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

/**
 * Where a Task card reads its turn state: a Bot or Cowork Task's Work Entry
 * (`workEntries.list`, the list the Orchestrator's own sidebar reads:
 * `hasActiveChat` is derived live at list time, `unreadChats` from the
 * unread records), or a code project chat (`readCodeChatTurn`).
 */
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

/** One read; `unsupported` stops reading, null keeps the last status. */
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
    // Only once no turn runs, as a code chat's tab is read (CAN-10389).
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

/**
 * A Task's turn state, read while the card is on screen: every 5s while
 * `fast` (Working or Waiting), every 20s otherwise, and at once when the
 * card comes back into view. Never stops on a reply, since a later turn
 * makes it Working again. Null without a source or before the first read.
 */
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
  // Held outranks Stopped, so a held card skips the chat read (CAN-10389).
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
          // The card keeps its last status and reads again on the next
          // tick, so a passing failure never freezes it; reported once.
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

/** Whether the element is on screen (polls pause while it is scrolled away). */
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

/**
 * A workflow run's live state. The pipeline runs store keeps a row only
 * while it is in the current runs view or something registered interest in
 * it, and the Orchestrator view's runs view never holds a Bot's run. So the
 * card holds a summary interest for as long as it is mounted, as the chat
 * run cards do: the row survives list resets and later execution events keep
 * it current. The row is read once from main when not yet known; the
 * interest is registered first, so that read's result is kept.
 */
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

/**
 * A Task card's turn-state source: a Bot's Task or a Cowork Task reads its
 * Work Entry; a code project's Task or chat reads the chat the receipt
 * named, and so does a worktree that names a chat. A bare worktree or a
 * workflow run has none, and neither has a chat nobody named or a project
 * not yet read.
 */
function taskStateSource(
  work: WorkStart,
  project: SidebarItem | undefined,
): TaskStateSource | null {
  if (work.kind === 'workflow-run') return null;
  // A worktree card reads the chat folded into it (CAN-10391) or named by
  // its receipt; a bare worktree has none.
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
  /** The tool call this card shows; its place in a work card stack. */
  toolUseId?: string;
}): JSX.Element {
  const stackAttributes = useWorkCardStackAttributes(toolUseId);
  // A Bot's own Task names its Bot, not a project.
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
  // Polls fast while the card last showed Working or Waiting.
  const lastFast = useRef(false);
  // CAN-10389: a task held for a free slot reads Waiting with the hourglass.
  // Held tasks live in the person's projects, so the receipt's project and
  // task name it.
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
  // The task chat's replies in the transcript this card is shown in, live or
  // archived: a posted result (CAN-8875) and the latest reply View lands on.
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
  // The Orchestrator's own Tasks read plainly; a custom Bot's name its Bot.
  const botName =
    work.botId === null
      ? null
      : work.botId === APP_ADVISOR_BOT_ID
        ? ''
        : (bot?.name ?? 'Bot');
  const kind =
    work.kind === 'workflow-run'
      ? 'Workflow run'
      : work.kind === 'worktree'
        ? 'Worktree'
        : botName !== null
          ? `${botName === '' ? '' : `${botName} · `}${work.kind === 'chat' ? 'Chat' : 'Task'}`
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
  // A card with nothing to open (a Bot's own Task) whose reply is in this
  // transcript offers View. The transcript's reveal opens whatever folds the
  // reply away and lands on its row.
  const { messageId: replyId, reveal } = reply;
  const viewReply =
    route === null && replyId !== null && reveal !== null
      ? (): void => reveal(replyId)
      : null;

  return (
    // `data-chat-work-card` marks the card's slot for the work card stack
    // rules in globals.css, which read its place in the stack from the
    // attributes beside it (see `work-card-stack.ts`).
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
