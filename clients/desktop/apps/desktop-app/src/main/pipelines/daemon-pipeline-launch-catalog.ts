import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { resolveNativePipelineModel } from '@canopy/protocol/canopy-core';
import type { DaemonPipelineModelSelection } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';

const DAEMON_LAUNCH_CATALOG = 'daemon-launch-catalog.json';

export type DaemonLaunchCatalog = Readonly<Record<string, string>>;

function catalogPath(executionsDir: string, executionId: string): string {
  return path.join(executionsDir, executionId, 'host', DAEMON_LAUNCH_CATALOG);
}

export async function recordDaemonLaunchCatalog(
  executionsDir: string,
  executionId: string,
  catalog: Readonly<Record<string, string | undefined>> | undefined,
  claudeWorkerStrictMcp = false,
  listsAppTurns = false,
): Promise<void> {
  const file = catalogPath(executionsDir, executionId);
  if (!catalog) {
    await rm(file, { force: true });
    return;
  }
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(catalog))
    if (typeof value === 'string') entries[key] = value;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify({
      version: 1,
      catalog: entries,
      ...(claudeWorkerStrictMcp && { claudeWorkerStrictMcp }),
      ...(listsAppTurns && { listsAppTurns }),
    })}\n`,
    { mode: 0o600 },
  );
}

async function readLaunchText(
  executionsDir: string,
  executionId: string,
): Promise<string | null> {
  try {
    return await readFile(catalogPath(executionsDir, executionId), 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      Reflect.get(error, 'code') === 'ENOENT'
    )
      return null;
    throw error;
  }
}

export async function unsettleDaemonLaunch(
  executionsDir: string,
  executionId: string,
): Promise<() => Promise<void>> {
  const file = catalogPath(executionsDir, executionId);
  const before = await readLaunchText(executionsDir, executionId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify({ version: 1, unsettled: true })}\n`,
    { mode: 0o600 },
  );
  return () =>
    before === null
      ? rm(file, { force: true })
      : writeFile(file, before, { mode: 0o600 });
}

async function readSavedLaunch(
  executionsDir: string,
  executionId: string,
): Promise<object | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readFile(catalogPath(executionsDir, executionId), 'utf8'),
    );
  } catch {
    return null;
  }
  return typeof parsed === 'object' &&
    parsed !== null &&
    Reflect.get(parsed, 'version') === 1
    ? parsed
    : null;
}

export async function readDaemonLaunchStrictMcp(
  executionsDir: string,
  executionId: string,
): Promise<boolean | null> {
  const text = await readLaunchText(executionsDir, executionId).catch(() => '');
  if (text === null) return false;
  const saved = await readSavedLaunch(executionsDir, executionId);
  return saved === null || Reflect.get(saved, 'unsettled') !== undefined
    ? null
    : Reflect.get(saved, 'claudeWorkerStrictMcp') === true;
}

export async function readDaemonLaunchListsAppTurns(
  executionsDir: string,
  executionId: string,
): Promise<boolean> {
  const saved = await readSavedLaunch(executionsDir, executionId);
  return saved !== null && Reflect.get(saved, 'listsAppTurns') === true;
}

export async function readDaemonLaunchCatalog(
  executionsDir: string,
  executionId: string,
): Promise<DaemonLaunchCatalog | null> {
  const parsed = await readSavedLaunch(executionsDir, executionId);
  if (parsed === null) return null;
  const catalog: unknown = Reflect.get(parsed, 'catalog');
  if (typeof catalog !== 'object' || catalog === null || Array.isArray(catalog))
    return null;
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(catalog)) {
    if (typeof value !== 'string') return null;
    entries[key] = value;
  }
  return entries;
}

export async function copyDaemonLaunchCatalog(
  executionsDir: string,
  fromExecutionId: string,
  toExecutionId: string,
): Promise<void> {
  const strict = await readDaemonLaunchStrictMcp(
    executionsDir,
    fromExecutionId,
  );
  if (strict === null) {
    await unsettleDaemonLaunch(executionsDir, toExecutionId);
    return;
  }
  await recordDaemonLaunchCatalog(
    executionsDir,
    toExecutionId,
    (await readDaemonLaunchCatalog(executionsDir, fromExecutionId)) ??
      undefined,
    strict,
    await readDaemonLaunchListsAppTurns(executionsDir, fromExecutionId),
  );
}

export function isCodexInLaunchCatalog(
  selection: Pick<DaemonPipelineModelSelection, 'model'>,
  catalog: DaemonLaunchCatalog | null,
): boolean {
  if (!catalog || selection.model === null) return false;
  return (
    resolveNativePipelineModel(selection.model, catalog)?.harness === 'codex'
  );
}
