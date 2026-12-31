import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { resolveNativePipelineModel } from '@canopy/protocol/canopy-core';
import type { DaemonPipelineModelSelection } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';

/*
 * The model catalog a daemon run's launch carried (CAN-9909). The daemon
 * resolves the run's models against that catalog, again on every control
 * (it replays the retained launch), not against the app's current one. So
 * a control that must know which harness a model step will run on in the
 * daemon reads this saved copy. It sits beside the run's daemon mark in the
 * main-owned host folder.
 */

const DAEMON_LAUNCH_CATALOG = 'daemon-launch-catalog.json';

export type DaemonLaunchCatalog = Readonly<Record<string, string>>;

function catalogPath(executionsDir: string, executionId: string): string {
  return path.join(executionsDir, executionId, 'host', DAEMON_LAUNCH_CATALOG);
}

/** Saves a launch's catalog for a run the daemon took; none clears it. */
export async function recordDaemonLaunchCatalog(
  executionsDir: string,
  executionId: string,
  catalog: Readonly<Record<string, string | undefined>> | undefined,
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
    `${JSON.stringify({ version: 1, catalog: entries })}\n`,
    { mode: 0o600 },
  );
}

/**
 * A run's saved launch catalog, or null when there is none or it can't be
 * read as one this app writes. Null never proves a harness.
 */
export async function readDaemonLaunchCatalog(
  executionsDir: string,
  executionId: string,
): Promise<DaemonLaunchCatalog | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readFile(catalogPath(executionsDir, executionId), 'utf8'),
    );
  } catch {
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Reflect.get(parsed, 'version') !== 1
  )
    return null;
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

/** A control that starts a new execution keeps its source run's catalog. */
export async function copyDaemonLaunchCatalog(
  executionsDir: string,
  fromExecutionId: string,
  toExecutionId: string,
): Promise<void> {
  await recordDaemonLaunchCatalog(
    executionsDir,
    toExecutionId,
    (await readDaemonLaunchCatalog(executionsDir, fromExecutionId)) ??
      undefined,
  );
}

/**
 * Whether an agent step may run in the daemon without a Claude terminal
 * worker's strict fallback: only when its model resolves to Codex in the
 * launch's own catalog. A model-free step runs on Claude; a missing catalog
 * or a model it can't resolve proves nothing.
 */
export function isCodexInLaunchCatalog(
  selection: Pick<DaemonPipelineModelSelection, 'model'>,
  catalog: DaemonLaunchCatalog | null,
): boolean {
  if (!catalog || selection.model === null) return false;
  return (
    resolveNativePipelineModel(selection.model, catalog)?.harness === 'codex'
  );
}
