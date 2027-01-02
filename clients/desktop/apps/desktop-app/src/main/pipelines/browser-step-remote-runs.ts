import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import type {
  PipelineAgentChatAddress,
  PipelineExecutionInitiator,
  PipelineTurnOrigin,
} from '@canopy/execution-engine/types/pipeline';
import { startedWorkBotModeOrigins } from '../bots/bot-mode-origins';
import { isMissingFileError } from '../lib/fs-utils';
import { readTurnOrigin } from '../remote-control/host/remote-turn';
import {
  pipelineExecutionFolder,
  readStoredPipelineExecution,
} from './pipeline-worker-host';
import { forgetBotsBehindRun, noteBotsBehindRun } from './run-bots';

export const REMOTE_BROWSER_REFUSED =
  "Open Browser from the other computer's own window.";

export const UNKNOWN_ORIGIN_REFUSED =
  "This run's browser step didn't run, because the app couldn't confirm that the run was started from this computer. Start the workflow yourself. If a schedule started it, save the schedule yourself first.";

type RunOrigin = PipelineTurnOrigin | 'webhook';

export function strictestOrigin(
  ...origins: PipelineTurnOrigin[]
): PipelineTurnOrigin {
  if (origins.includes('remote')) return 'remote';
  return origins.includes('unknown') ? 'unknown' : 'local';
}

async function recordOf(executionId: string): Promise<string> {
  return path.join(
    await pipelineExecutionFolder(executionId),
    'host',
    'turn-origin',
  );
}

export async function recordRunOrigin(
  executionId: string,
  origin: RunOrigin,
): Promise<void> {
  const record = await recordOf(executionId);
  await mkdir(path.dirname(record), { recursive: true });
  await writeFile(record, origin);
}

async function removeEmptyFolder(folder: string): Promise<void> {
  try {
    await rmdir(folder);
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error ? error.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
  }
}

export async function forgetRefusedRunOrigin(
  executionId: string,
): Promise<void> {
  try {
    const record = await recordOf(executionId);
    const host = path.dirname(record);
    await rm(record, { force: true });
    await forgetBotsBehindRun(executionId);
    await removeEmptyFolder(host);
    await removeEmptyFolder(path.dirname(host));
  } catch (error) {
    reportMainAppError(error, { source: 'workflow_run_origin_discard' });
  }
}

async function recordedOrigin(
  executionId: string,
): Promise<RunOrigin | undefined> {
  try {
    const origin = await readFile(await recordOf(executionId), 'utf8');
    return origin === 'local' || origin === 'remote' || origin === 'webhook'
      ? origin
      : 'unknown';
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

async function tracedOrigin(executionId: string): Promise<RunOrigin> {
  const seen = new Set<string>();
  let next = executionId;
  while (!seen.has(next)) {
    seen.add(next);
    const recorded = await recordedOrigin(next);
    if (recorded === 'remote' || recorded === 'unknown') return recorded;
    const state = await readStoredPipelineExecution(next);
    if (state === null) return 'unknown';
    if (state.parent_execution_id === undefined) return recorded ?? 'unknown';
    if (recorded === 'webhook') return 'unknown';
    next = state.parent_execution_id;
  }
  return 'unknown';
}

export async function originOfRun(
  executionId: string,
): Promise<PipelineTurnOrigin> {
  const origin = await tracedOrigin(executionId);
  return origin === 'webhook' ? 'unknown' : origin;
}

async function originOfStart(
  initiator: PipelineExecutionInitiator,
): Promise<PipelineTurnOrigin> {
  switch (initiator.kind) {
    case 'user':
    case 'hook':
    case 'automation':
      return 'local';
    case 'agent':
    case 'app_advisor':
      return initiator.chat === undefined
        ? 'unknown'
        : readTurnOrigin(initiator.chat);
    default:
      return 'unknown';
  }
}

export async function recordStartOrigin(
  executionId: string,
  initiator: PipelineExecutionInitiator,
  turnOrigin: PipelineTurnOrigin = 'local',
): Promise<void> {
  await recordRunOrigin(
    executionId,
    initiator.kind === 'webhook' && turnOrigin === 'local'
      ? 'webhook'
      : strictestOrigin(turnOrigin, await originOfStart(initiator)),
  );
}

export async function noteTurnContinuesRun(
  executionId: string,
  chat: PipelineAgentChatAddress,
): Promise<void> {
  if ((await readStoredPipelineExecution(executionId)) === null) return;
  const origin = await readTurnOrigin(chat);
  if (origin !== 'local') await recordRunOrigin(executionId, origin);
  await noteBotsBehindRun(executionId, await startedWorkBotModeOrigins(chat));
}

export async function runOriginRefusal(
  executionId: string,
  webhookRefusal: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const origin = await tracedOrigin(executionId);
  if (origin === 'local') return undefined;
  if (origin === 'webhook') return webhookRefusal();
  return origin === 'remote' ? REMOTE_BROWSER_REFUSED : UNKNOWN_ORIGIN_REFUSED;
}
