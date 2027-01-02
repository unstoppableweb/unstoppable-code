import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  authorBotModeOrigins,
  BOT_MODE_ORIGINS_FLOOR,
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import { isMissingFileError } from '../lib/fs-utils';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import {
  isPipelineLocalMetadataReadable,
  readPipelineLocalMetadata,
} from './pipeline-local-metadata-store';
import { storedUserPipeline } from './pipeline-person-approval';
import {
  pipelineExecutionFolder,
  readStoredPipelineExecution,
} from './pipeline-worker-host';

const recordOf = async (executionId: string): Promise<string> =>
  path.join(await pipelineExecutionFolder(executionId), 'host', 'bots-behind');

export async function noteBotsBehindRun(
  executionId: string,
  bots: StoredBotModeOrigins | undefined,
): Promise<void> {
  if (bots === undefined || bots.length === 0) return;
  const record = await recordOf(executionId);
  await mkdir(path.dirname(record), { recursive: true });
  await appendFile(record, `${JSON.stringify(bots)}\n`);
}

export async function forgetBotsBehindRun(executionId: string): Promise<void> {
  await rm(await recordOf(executionId), { force: true });
}

async function savedBotsBehind(
  executionId: string,
): Promise<StoredBotModeOrigins | undefined> {
  let saved: string;
  try {
    saved = await readFile(await recordOf(executionId), 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
  return unionStoredBotModeOrigins(
    ...saved
      .split('\n')
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line)),
  );
}

function botsThatWrote(value: string): StoredBotModeOrigins | undefined {
  if (!isPipelineLocalMetadataReadable()) return BOT_MODE_ORIGINS_FLOOR;
  const { agentAuthor } = readPipelineLocalMetadata({
    type: 'stored',
    source: 'user',
    value,
  });
  return authorBotModeOrigins(runAgentAuthor(agentAuthor));
}

export const noteWorkflowWriter = (
  executionId: string,
  pipelineId: string,
): Promise<void> => noteBotsBehindRun(executionId, botsThatWrote(pipelineId));

function botsThatWroteWorkflow({
  pipeline_id: pipelineId,
  shared_pipeline_source: shared,
}: ExecutionState): StoredBotModeOrigins | undefined {
  return shared === undefined && storedUserPipeline(pipelineId)
    ? botsThatWrote(pipelineId)
    : undefined;
}

async function readBotsBehindRun(
  executionId: string,
): Promise<StoredBotModeOrigins | undefined> {
  const seen = new Set<string>();
  let bots: StoredBotModeOrigins | undefined;
  let next: string | undefined = executionId;
  while (next !== undefined && !seen.has(next)) {
    seen.add(next);
    const state: ExecutionState | null =
      await readStoredPipelineExecution(next);
    bots = unionStoredBotModeOrigins(
      bots,
      await savedBotsBehind(next),
      state ? botsThatWroteWorkflow(state) : undefined,
    );
    next = state?.parent_execution_id;
  }
  return bots;
}

export async function botsBehindRun(
  executionId: string,
): Promise<StoredBotModeOrigins | undefined> {
  try {
    return await readBotsBehindRun(executionId);
  } catch (error) {
    logMainProcessWarn(
      `[pipelines] Couldn't read which Bots are behind run ${executionId}, so its scheduled messages ask for approvals`,
      error,
    );
    return BOT_MODE_ORIGINS_FLOOR;
  }
}
