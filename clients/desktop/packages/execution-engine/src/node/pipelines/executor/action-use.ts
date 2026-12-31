import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomically } from '../../lib/atomic-file';
import { MAX_NESTED_STEP_DEPTH } from './nesting-limit';

const HOST_STEP_ID_MAX = 200;
const LOG_STEP_ID_MAX = 60;
const ACTION_LOG_MAX_BYTES = 1024 * 1024;
const STARTED_STEP = /^\[run\] (.+)$/gm;

export interface EarlierStep {
  readonly actionPath: string;
  readonly failed: boolean;
}

export interface HostStepUse {
  readonly actionPath: string;
  readonly earlierSteps: readonly EarlierStep[] | undefined;
  readonly logFileOf: (stepId: string) => string;
}

function digestOf(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sharedStepId(actionPath: string): string {
  return actionPath.split('/').slice(-2).join('/');
}

export function actionLogStepId(actionPath: string): string {
  const sharedId = sharedStepId(actionPath);
  if (sharedId === actionPath) return sharedId;
  const use = `.${digestOf(actionPath).slice(0, 8)}`;
  return sharedId.length > LOG_STEP_ID_MAX
    ? `${sharedId.slice(0, -use.length)}${use}`
    : `${sharedId}${use}`;
}

function logsOf(names: readonly string[], logFile: string): string[] {
  const base = path.basename(logFile, '.log');
  return names
    .filter(
      (name) =>
        name === `${base}.log` ||
        (name.startsWith(`${base}--recovery`) && name.endsWith('.log')),
    )
    .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }));
}

async function startedSteps(logFile: string): Promise<string[]> {
  try {
    if ((await fsp.stat(logFile)).size > ACTION_LOG_MAX_BYTES) return [];
    const text = await fsp.readFile(logFile, 'utf8');
    return Array.from(text.matchAll(STARTED_STEP), ([, stepId]) => stepId);
  } catch {
    return [];
  }
}

async function savedStepId(file: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function hostStepIdOf(use: HostStepUse): Promise<string> {
  const { actionPath, logFileOf } = use;
  const sharedId = sharedStepId(actionPath);
  if (sharedId === actionPath) return sharedId;
  const ownId =
    actionPath.length <= HOST_STEP_ID_MAX
      ? actionPath
      : `sha256-${digestOf(actionPath)}`;

  const ownLog = logFileOf(actionLogStepId(actionPath));
  const folder = path.join(path.dirname(path.dirname(ownLog)), 'host-keys');
  const file = path.join(
    folder,
    digestOf(`${path.basename(ownLog)}\n${actionPath}`),
  );
  const saved = await savedStepId(file);
  if (saved === ownId || saved === sharedId) return saved;
  const stepId = await stepIdFromLogs(use, sharedId, ownId);
  await fsp.mkdir(folder, { recursive: true });
  await writeFileAtomically(file, stepId, { encoding: 'utf8', durable: true });
  return stepId;
}

async function stepIdFromLogs(
  { earlierSteps, logFileOf }: HostStepUse,
  sharedId: string,
  ownId: string,
): Promise<string> {
  if (earlierSteps === undefined) return ownId;

  const sharedLog = logFileOf(sharedId);
  const folder = path.dirname(sharedLog);
  const names = await fsp.readdir(folder);
  if (logsOf(names, sharedLog).length === 0) return ownId;

  const reachedSharedStep = async (step: EarlierStep): Promise<boolean> => {
    if (step.actionPath.split('/').length > MAX_NESTED_STEP_DEPTH) return false;
    const stepIds = new Set([
      sharedStepId(step.actionPath),
      actionLogStepId(step.actionPath),
    ]);
    const logs = Array.from(stepIds, (id) =>
      logsOf(names, logFileOf(id)),
    ).flat();
    for (const [logIndex, log] of logs.entries()) {
      const started = await startedSteps(path.join(folder, log));
      for (const [index, stepId] of started.entries()) {
        const nested: EarlierStep = {
          actionPath: `${step.actionPath}/${stepId}`,
          failed:
            step.failed &&
            logIndex === logs.length - 1 &&
            index === started.length - 1,
        };
        const reached =
          sharedStepId(nested.actionPath) === sharedId
            ? !nested.failed
            : await reachedSharedStep(nested);
        if (reached) return true;
      }
    }
    return false;
  };
  for (const step of earlierSteps) {
    if (await reachedSharedStep(step)) return ownId;
  }
  return sharedId;
}
