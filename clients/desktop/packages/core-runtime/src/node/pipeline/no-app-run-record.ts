import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import * as path from 'node:path';
import {
  WorkerPipelineExecutionStartParamsSchema,
  WorkerPipelineHostLaunchSchema,
  type WorkerPipelineHostLaunch,
} from '@canopy/protocol/canopy-core';
import { validateId } from '../identifiers';
import type { PipelineNoAppRunRecord } from './host/no-app-owner';
import type { PipelineAgentPayer } from './host/protocol';

const RECORD_FILE = 'no-app-run.json';
const IDENTITY_DIGEST = /^[a-f0-9]{64}$/;

const RECORDED_LAUNCH_MEMBERS = [
  'pipeline',
  'cwd',
  'bundledActionsDir',
  'repoPath',
  'pipelineFileDir',
  'pipelineDataDir',
  'assetsDir',
  'assetPaths',
  'executionCheckoutRoot',
  'target',
  'pipelinePreferenceLocator',
  'sharedPipelineSource',
  'curatedPipelineSource',
  'initiator',
  'ownerBound',
  'bundledResourcesDir',
  'tsxRuntime',
  'childWorkflows',
] as const satisfies readonly (keyof WorkerPipelineHostLaunch)[];

function recordPath(executionsDir: string, executionId: string): string {
  validateId(executionId, 'executionId');
  return path.join(executionsDir, executionId, 'host', RECORD_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbsent(error: unknown): boolean {
  return (
    isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

function readAgentPayer(value: unknown): PipelineAgentPayer | undefined {
  return isRecord(value) &&
    value.route === 'native' &&
    typeof value.identityDigest === 'string' &&
    IDENTITY_DIGEST.test(value.identityDigest)
    ? {
        route: value.route,
        identityDigest: value.identityDigest,
        ...(value.accountType === 'subscription' && {
          accountType: value.accountType,
        }),
      }
    : undefined;
}

function recordedLaunch(
  launch: WorkerPipelineHostLaunch,
): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const member of RECORDED_LAUNCH_MEMBERS)
    if (launch[member] !== undefined) kept[member] = launch[member];
  if (launch.nodeProcess)
    kept.nodeProcess = { command: launch.nodeProcess.command };
  return kept;
}

export async function saveNoAppRunRecord(
  executionsDir: string,
  {
    params,
    launch,
    outsideApp,
    projectFolder,
    agentPayer,
    reviewAccount,
  }: PipelineNoAppRunRecord,
): Promise<void> {
  const { secrets: _secrets, ...identity } = params;
  void _secrets;
  const file = recordPath(executionsDir, params.executionId);
  await mkdir(path.dirname(file), { recursive: true });
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(staged, 'wx', 0o600);
    try {
      await handle.writeFile(
        `${JSON.stringify({
          version: 1,
          outsideApp,
          projectFolder,
          agentPayer,
          reviewAccount,
          params: identity,
          launch: recordedLaunch(launch),
        })}\n`,
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staged, file);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
}

export async function hasNoAppRunRecord(
  executionsDir: string,
  executionId: string,
): Promise<boolean> {
  try {
    await lstat(recordPath(executionsDir, executionId));
    return true;
  } catch (error) {
    return !isAbsent(error);
  }
}

export async function loadNoAppRunRecord(
  executionsDir: string,
  executionId: string,
): Promise<PipelineNoAppRunRecord | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readFile(recordPath(executionsDir, executionId), 'utf8'),
    );
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.outsideApp !== 'boolean' ||
    !isRecord(parsed.launch)
  )
    return null;
  const { projectFolder } = parsed;
  if (projectFolder !== undefined && typeof projectFolder !== 'string')
    return null;
  const agentPayer = readAgentPayer(parsed.agentPayer);
  if (parsed.agentPayer !== undefined && !agentPayer) return null;
  const { reviewAccount } = parsed;
  if (
    reviewAccount !== undefined &&
    !(typeof reviewAccount === 'string' && IDENTITY_DIGEST.test(reviewAccount))
  )
    return null;
  const params = WorkerPipelineExecutionStartParamsSchema.safeParse(
    parsed.params,
  );
  const launch = WorkerPipelineHostLaunchSchema.safeParse({
    ...parsed.launch,
    env: {},
    secretEnv: {},
  });
  if (
    !params.success ||
    !launch.success ||
    params.data.executionId !== executionId ||
    params.data.secrets !== undefined ||
    params.data.portableLaunch !== undefined
  )
    return null;
  const kept = WorkerPipelineHostLaunchSchema.safeParse({
    ...recordedLaunch(launch.data),
    env: {},
    secretEnv: {},
  });
  return kept.success
    ? {
        params: params.data,
        launch: kept.data,
        outsideApp: parsed.outsideApp,
        ...(projectFolder !== undefined && { projectFolder }),
        ...(agentPayer && { agentPayer }),
        ...(reviewAccount !== undefined && { reviewAccount }),
      }
    : null;
}

export async function forgetNoAppRunRecord(
  executionsDir: string,
  executionId: string,
): Promise<void> {
  const file = recordPath(executionsDir, executionId);
  await rm(file, { force: true });
  const host = path.dirname(file);
  for (const folder of [host, path.dirname(host)])
    try {
      await rmdir(folder);
    } catch {
      return;
    }
}
