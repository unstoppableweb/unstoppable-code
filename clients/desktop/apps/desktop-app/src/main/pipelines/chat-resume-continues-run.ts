import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { z } from 'zod';
import { hostArtifactsDir } from '@canopy/core-runtime/node/pipeline/host/step-artifacts';
import { resolveTurnSuccession } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import { listExecutionSummaries } from '@canopy/execution-engine/node/pipelines/executor';
import { buildPipelineHostIdempotencyKey } from '@canopy/execution-engine/pipelines/host-actions';
import type {
  ExecutionState,
  PipelineStatusReason,
} from '@canopy/execution-engine/types/pipeline';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { writeFileAtomically } from '../lib/atomic-file';
import { readCommittedChatTurns } from '../lib/committed-chat-scope';
import { isMissingFileError } from '../lib/fs-utils';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { getDataDir } from '../lib/paths';
import { onDaemonChatScopeChanged } from '../services/daemon-chat-turn-ends';
import { createElectronExecutionRuntime } from './execution-runtime';
import { getActiveExecutionHandle } from './pipeline-execution-registry';
import { resumePipelineExecutionFromMain } from './pipeline-resume-service';
import {
  isPipelineCancelRequested,
  readStoredPipelineExecution,
} from './pipeline-worker-host';

const REPLY_STEP = 'builtin/wait-for-agent-reply';
const SENT_MESSAGE =
  /^\$\{\{\s*steps\.([A-Za-z0-9_-]+)\.outputs\.message_id\s*\}\}$/;

const WaitingRunSchema = z.strictObject({
  executionId: z.string().min(1),
  statusReasonIds: z.array(z.string().min(1)).min(1),
  projectId: z.string().min(1),
  worktreeId: z.string().min(1),
  chatId: z.string().min(1),
  turnId: z.string().min(1),
  keepsStarter: z.literal(true).optional(),
});
const FileSchema = z.strictObject({
  version: z.literal(1),
  runs: z.array(WaitingRunSchema),
});
const PinSchema = z.object({
  chatId: z.string(),
  turnId: z.string().min(1).optional(),
  queuedUserMessageId: z.string().min(1).optional(),
});

type WaitingRun = z.infer<typeof WaitingRunSchema>;
type GetWindow = () => BrowserWindow | null;
interface ResumedChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}
interface AwaitedTurn {
  readonly chatId: string;
  readonly turnId: string;
}

const notesFile = (): string => join(getDataDir(), 'chat-resume-runs.json');

function parseNotes(text: string): WaitingRun[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const file = FileSchema.safeParse(value);
  return file.success ? file.data.runs : null;
}

async function readNotesText(): Promise<string | null> {
  try {
    return await readFile(notesFile(), 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

async function notesToChange(): Promise<WaitingRun[]> {
  const text = await readNotesText();
  if (text === null) return [];
  const runs = parseNotes(text);
  if (runs) return runs;
  await writeFileAtomically(`${notesFile()}.unreadable-${Date.now()}`, text, {
    mode: 0o600,
  });
  logMainProcessWarn(
    '[chat-resume] Set aside a damaged list of workflow runs to continue; it starts afresh',
  );
  return [];
}

let writes: Promise<unknown> = Promise.resolve();

function changeNotes(
  change: (runs: readonly WaitingRun[]) => WaitingRun[],
): Promise<void> {
  const next = writes.then(async () => {
    const runs = change(await notesToChange());
    await writeFileAtomically(
      notesFile(),
      JSON.stringify({ version: 1, runs }),
      { mode: 0o600 },
    );
  });
  writes = next.catch(() => undefined);
  return next;
}

const sameRun = (left: WaitingRun, right: WaitingRun): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const forget = (run: WaitingRun): Promise<void> =>
  changeNotes((runs) => runs.filter((noted) => !sameRun(noted, run)));

function heldOnlyByQuit(state: ExecutionState): boolean {
  return (
    ['paused', 'pending', 'running'].includes(state.status) &&
    state.parent_execution_id === undefined &&
    state.pending_pauses.length === 0 &&
    state.pending_input === undefined &&
    state.authentication_pause === undefined &&
    state.status_reasons.length > 0 &&
    state.status_reasons.every(
      ({ kind, source, auto_resume_suppressed: suppressed }) =>
        kind === 'app_shutdown' &&
        !suppressed &&
        source.child_execution_id === undefined,
    )
  );
}

async function pinnedTurn(
  state: ExecutionState,
  { source }: PipelineStatusReason,
): Promise<AwaitedTurn | null> {
  const job = state.jobs[source.job_id];
  const key = buildPipelineHostIdempotencyKey({
    executionId: state.id,
    jobId: source.job_id,
    stepId: source.step_id,
    attempt: job?.retry_count ?? 0,
    iteration: job?.iteration_count ?? 1,
  });
  const { executionsDir } = createElectronExecutionRuntime();
  let text: string;
  try {
    text = await readFile(
      join(hostArtifactsDir(executionsDir, state.id, key), 'binding.json'),
      'utf8',
    );
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
  const pin = PinSchema.parse(JSON.parse(text));
  const turnId = pin.turnId ?? pin.queuedUserMessageId;
  return turnId === undefined ? null : { chatId: pin.chatId, turnId };
}

async function awaitedTurn(
  state: ExecutionState,
  reason: PipelineStatusReason,
): Promise<AwaitedTurn | null> {
  const { job_id: jobId, step_id: stepId } = reason.source;
  const step = state.job_definitions[jobId]?.steps.find(
    ({ id }) => id === stepId,
  );
  if (step?.uses !== REPLY_STEP) return null;
  const pinned = await pinnedTurn(state, reason);
  if (pinned) return pinned;
  const messageId: unknown = step.with?.message_id;
  const sentBy =
    typeof messageId === 'string'
      ? SENT_MESSAGE.exec(messageId.trim())?.[1]
      : undefined;
  const sent =
    sentBy === undefined
      ? undefined
      : state.jobs[jobId]?.steps[sentBy]?.chat_send;
  return sent
    ? {
        chatId: sent.address.chatId,
        turnId: sent.turnId ?? sent.userMessageId,
      }
    : null;
}

async function turnStateOf(
  chat: ResumedChat,
  turnId: string,
): Promise<'cut_off' | 'resumed' | 'other'> {
  const saved = await readCommittedChatTurns(chat);
  const tab = saved?.tabsFile.tabs.find(({ id }) => id === chat.chatId);
  if (tab?.interruptedTurns?.[turnId] === undefined) return 'other';
  const { abandoned, awaitingResume } = resolveTurnSuccession(
    tab.interruptedTurns,
    turnId,
  );
  if (abandoned) return 'other';
  return awaitingResume ? 'cut_off' : 'resumed';
}

async function waitingRunsOf(
  state: ExecutionState,
  chat: ResumedChat,
): Promise<WaitingRun[]> {
  const reasonIdsByTurn = new Map<string, string[]>();
  for (const reason of state.status_reasons) {
    const turn = await awaitedTurn(state, reason);
    if (
      turn?.chatId !== chat.chatId ||
      (await turnStateOf(chat, turn.turnId)) !== 'cut_off'
    )
      continue;
    reasonIdsByTurn.set(turn.turnId, [
      ...(reasonIdsByTurn.get(turn.turnId) ?? []),
      reason.id,
    ]);
  }
  return Array.from(reasonIdsByTurn, ([turnId, statusReasonIds]) => ({
    executionId: state.id,
    statusReasonIds,
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
    turnId,
  }));
}

async function runsWaitingOn(chat: ResumedChat): Promise<WaitingRun[]> {
  const runs: WaitingRun[] = [];
  const { executionsDir } = createElectronExecutionRuntime();
  for (const { id, status } of await listExecutionSummaries(executionsDir)) {
    if (['success', 'failure', 'cancelled'].includes(status)) continue;
    try {
      const state = await readStoredPipelineExecution(id);
      if (state && heldOnlyByQuit(state))
        runs.push(...(await waitingRunsOf(state, chat)));
    } catch (error) {
      logMainProcessWarn(
        '[chat-resume] A workflow run could not be checked for the chat it waits on',
        { executionId: id, error },
      );
    }
  }
  return runs;
}

const following = new Map<string, () => void>();
const resuming = new Map<string, Promise<void>>();

export async function resumeRunInTurn<T>(
  executionId: string,
  resume: () => Promise<T>,
): Promise<T> {
  const before = resuming.get(executionId) ?? Promise.resolve();
  const work = before.then(resume);
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  resuming.set(executionId, settled);
  try {
    return await work;
  } finally {
    if (resuming.get(executionId) === settled) resuming.delete(executionId);
  }
}

async function continueRun(
  run: WaitingRun,
  getWindow: GetWindow,
): Promise<void> {
  const { executionId } = run;
  const state = await readStoredPipelineExecution(executionId);
  if (!state || !heldOnlyByQuit(state)) return;
  const statusReasonIds = run.statusReasonIds.filter((id) =>
    state.status_reasons.some((reason) => reason.id === id),
  );
  if (
    statusReasonIds.length === 0 ||
    (await isPipelineCancelRequested(executionId))
  )
    return;
  if (state.status !== 'paused' && !getActiveExecutionHandle(executionId))
    throw new Error('The workflow run is under way outside this app.');
  const { status } = await resumePipelineExecutionFromMain({
    executionId,
    statusReasonIds,
    allowStaleNoop: true,
    initiationSource: 'automation',
    ...(run.keepsStarter && { keepsStarter: true }),
    getWindow,
  });
  logMainProcessInfo('[chat-resume] A workflow run went on with its chat', {
    executionId,
    status,
  });
}

async function continueRunOrRetry(
  run: WaitingRun,
  getWindow: GetWindow,
): Promise<void> {
  const { executionId } = run;
  const goOn = (): Promise<void> =>
    resumeRunInTurn(executionId, () => continueRun(run, getWindow));
  const before = getActiveExecutionHandle(executionId);
  try {
    await goOn();
  } catch (error) {
    const underWay = getActiveExecutionHandle(executionId) ?? before;
    if (!underWay) throw error;
    logMainProcessWarn(
      '[chat-resume] A workflow run under way did not take its resumed step; it is tried again once the run stops',
      { executionId, error },
    );
    await underWay.waitForCompletion();
    await goOn();
  }
}

function follow(
  run: WaitingRun,
  getWindow: GetWindow,
  onRefused: 'keep' | 'forget',
): void {
  const key = JSON.stringify([run.executionId, ...run.statusReasonIds]);
  following.get(key)?.();
  let stopped = false;
  let checking = false;
  let again = false;
  const check = async (): Promise<void> => {
    if (checking) {
      again = true;
      return;
    }
    checking = true;
    try {
      do {
        again = false;
        const turn = await turnStateOf(run, run.turnId);
        if (stopped) return;
        if (turn === 'cut_off') continue;
        stop();
        if (turn === 'resumed') {
          try {
            await continueRunOrRetry(run, getWindow);
          } catch (error) {
            logMainProcessWarn(
              '[chat-resume] A workflow run stays paused after its chat was resumed',
              { executionId: run.executionId, error },
            );
            if (onRefused === 'keep') return;
          }
        }
        await forget(run);
      } while (again && !stopped);
    } catch (error) {
      logMainProcessWarn(
        '[chat-resume] A resumed chat could not be checked for its workflow run',
        { executionId: run.executionId, error },
      );
    } finally {
      checking = false;
    }
  };
  const unsubscribe = onDaemonChatScopeChanged(run, () => void check());
  const stop = (): void => {
    stopped = true;
    unsubscribe();
    if (following.get(key) === stop) following.delete(key);
  };
  following.set(key, stop);
  void check();
}

export async function continueRunsOnceResumed(
  { projectId, worktreeId, chatId }: ResumedChat,
  getWindow: GetWindow,
  resumedInApp: boolean,
): Promise<void> {
  if (isBotProjectId(projectId)) return;
  try {
    const waiting = await runsWaitingOn({ projectId, worktreeId, chatId });
    const runs = waiting.map((run) => ({
      ...run,
      ...(resumedInApp && { keepsStarter: true as const }),
    }));
    if (runs.length === 0) return;
    await changeNotes((noted) => [
      ...noted.filter((old) => !runs.some((run) => sameRun(old, run))),
      ...runs,
    ]).catch((error: unknown) =>
      logMainProcessWarn(
        '[chat-resume] The workflow runs to continue could not be saved; they go on only while the app stays open',
        error,
      ),
    );
    for (const run of runs) follow(run, getWindow, 'keep');
  } catch (error) {
    logMainProcessWarn(
      '[chat-resume] The workflow runs that wait on a chat could not be found',
      error,
    );
  }
}

export async function continueNotedRunsAtStartup(
  getWindow: GetWindow,
): Promise<void> {
  const text = await readNotesText();
  const runs = text === null ? [] : parseNotes(text);
  if (!runs) {
    logMainProcessWarn(
      '[chat-resume] The list of workflow runs to continue is damaged; none is continued',
    );
    return;
  }
  for (const run of runs) follow(run, getWindow, 'forget');
}
