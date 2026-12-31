import { readdir } from 'node:fs/promises';
import * as path from 'node:path';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  isWorkflowBrowserRunChatId,
  workflowBrowserExecutionId,
  workflowBrowserStepKey,
  type WorkflowBrowserChat,
} from '@canopy/protocol/bots/workflow-browser-chat';
import { listBotApprovalsInDaemon } from '../lib/daemon-bots-route';
import { isMissingFileError } from '../lib/fs-utils';
import type { ExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import { readBrowserStepJournal } from './browser-step-journal';
import {
  resumePausedBrowserStep,
  type BrowserStepPlace,
} from './browser-step-resume';
import { isBrowserStepLive } from './host-browser-actions';
import {
  listPausedPipelineExecutions,
  pipelineExecutionFolder,
  readStoredPipelineExecution,
} from './pipeline-worker-host';

const EXPIRY_CHECK_MIN_MS = 1_000;
const EXPIRY_CHECK_MAX_MS = 60 * 60 * 1_000;
const UNREADABLE_CHECK_MS = 60_000;
const CHILDREN_MAX = 32;

const continuing = new Set<string>();
const checks = new Map<string, ReturnType<typeof setTimeout>>();

function checkLater(
  key: string,
  waitMs: number,
  checkNow: () => Promise<void>,
): void {
  clearTimeout(checks.get(key));
  const check = setTimeout(
    () => {
      checks.delete(key);
      checkNow().catch((error: unknown) =>
        reportMainAppError(error, {
          source: 'workflow_browser_step_expiry',
        }),
      );
    },
    Math.min(Math.max(waitMs, EXPIRY_CHECK_MIN_MS), EXPIRY_CHECK_MAX_MS),
  );
  check.unref();
  checks.set(key, check);
}

async function hostDirOf(executionId: string): Promise<string> {
  return path.join(await pipelineExecutionFolder(executionId), 'host');
}

async function hostStepNames(hostDir: string): Promise<string[]> {
  try {
    const entries = await readdir(hostDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name);
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
}

async function waitingPlace(
  executionId: string,
  stepKey: string,
): Promise<BrowserStepPlace | null> {
  const hostDir = await hostDirOf(executionId);
  const step = (await hostStepNames(hostDir)).find((name) =>
    name.startsWith(stepKey),
  );
  if (step === undefined) return null;
  let jobId: string | undefined;
  let pauseId: string | undefined;
  for (const entry of await readBrowserStepJournal(path.join(hostDir, step))) {
    if (entry.event === 'step') ({ jobId } = entry);
    if (entry.event === 'paused') ({ pauseId } = entry);
  }
  return jobId === undefined || pauseId === undefined
    ? null
    : { executionId, jobId, pauseId };
}

export async function continueAnsweredBrowserStep(
  chat: WorkflowBrowserChat,
): Promise<void> {
  const executionId = workflowBrowserExecutionId(chat.chatId);
  const stepKey = workflowBrowserStepKey(chat.chatId);
  if (executionId === null || stepKey === null) return;
  if (isBrowserStepLive(chat.chatId) || continuing.has(chat.chatId)) return;
  continuing.add(chat.chatId);
  try {
    const rows = await listBotApprovalsInDaemon({ chat });
    const checkAgain = (waitMs: number): void =>
      checkLater(chat.chatId, waitMs, () => continueAnsweredBrowserStep(chat));
    if (rows === null) return checkAgain(UNREADABLE_CHECK_MS);
    const expiries = rows
      .filter(({ state }) => state === 'pending')
      .map(({ expiresAt }) => Date.parse(expiresAt));
    if (expiries.length > 0)
      return checkAgain(
        Math.min(...expiries) - Date.now() + EXPIRY_CHECK_MIN_MS,
      );
    const place = await waitingPlace(executionId, stepKey);
    if (place === null) return;
    await resumePausedBrowserStep({
      place: () => place,
      pausedAlready: true,
      done: () => isBrowserStepLive(chat.chatId),
    });
  } finally {
    continuing.delete(chat.chatId);
  }
}

async function uploadPause(
  run: ExecutionState,
  pause: ExecutionState['status_reasons'][number],
): Promise<BrowserStepPlace | null> {
  let state: ExecutionState | null = run;
  let reason: ExecutionState['status_reasons'][number] | undefined = pause;
  for (let depth = 0; depth <= CHILDREN_MAX; depth += 1) {
    if (state === null || reason === undefined) return null;
    const source: ExecutionState['status_reasons'][number]['source'] =
      reason.source;
    if (source.child_execution_id === undefined)
      return {
        executionId: state.id,
        jobId: source.job_id,
        pauseId: reason.id,
      };
    state = await readStoredPipelineExecution(source.child_execution_id);
    reason = state?.status_reasons.find(
      ({ id }) => id === source.child_reason_id,
    );
  }
  return null;
}

async function isBrowserStepPause({
  executionId,
  pauseId,
}: BrowserStepPlace): Promise<boolean> {
  const hostDir = await hostDirOf(executionId);
  for (const step of await hostStepNames(hostDir)) {
    try {
      const journal = await readBrowserStepJournal(path.join(hostDir, step));
      if (
        journal.some(
          (entry) => entry.event === 'paused' && entry.pauseId === pauseId,
        )
      )
        return true;
    } catch (error) {
      reportMainAppError(error, { source: 'workflow_browser_step_restart' });
    }
  }
  return false;
}

async function forgottenPlace(
  run: ExecutionState,
  pause: ExecutionState['status_reasons'][number],
  asked: ReadonlySet<string | null>,
): Promise<BrowserStepPlace | null> {
  try {
    const place = await uploadPause(run, pause);
    return place !== null &&
      !asked.has(place.executionId) &&
      (await isBrowserStepPause(place))
      ? place
      : null;
  } catch (error) {
    reportMainAppError(error, { source: 'workflow_browser_step_restart' });
    return null;
  }
}

async function continueForgottenBrowserSteps(
  asked: ReadonlySet<string | null>,
): Promise<void> {
  const pauses: BrowserStepPlace[] = [];
  for (const state of await listPausedPipelineExecutions())
    for (const reason of state.status_reasons) {
      if (reason.kind !== 'action_paused') continue;
      const place = await forgottenPlace(state, reason, asked);
      if (place !== null) pauses.push(place);
    }
  await Promise.all(
    pauses.map((place) =>
      resumePausedBrowserStep({
        place: () => place,
        pausedAlready: true,
        done: () => false,
      }),
    ),
  );
}

export async function continueAnsweredBrowserSteps(): Promise<void> {
  const rows = await listBotApprovalsInDaemon({});
  if (rows === null)
    return checkLater('all', UNREADABLE_CHECK_MS, continueAnsweredBrowserSteps);
  const chats = new Map(
    rows
      .filter((row) => isWorkflowBrowserRunChatId(row.chat.chatId))
      .map((row) => [row.chat.chatId, row.chat]),
  );
  await Promise.all([
    ...[...chats.values()].map(continueAnsweredBrowserStep),
    continueForgottenBrowserSteps(
      new Set([...chats.keys()].map(workflowBrowserExecutionId)),
    ),
  ]);
}
