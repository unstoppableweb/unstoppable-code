import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ServiceLastGoodStore } from './backend';
import {
  acquireServiceLock,
  errorCode,
  installedVersionNamed,
  readServiceTreeReceipt,
  serviceStateFolder,
  type InstalledVersion,
} from './layout';

export const SERVICE_LAST_GOOD_AFTER_MS = 60_000;

export interface ServiceReadyBuild {
  readonly executable: string;
  readonly cliName: string;
  readonly buildVersion: string;
  readonly store: ServiceLastGoodStore;
  readonly pointsAtCurrent: boolean;
  readonly isOlderBuild: (build: string, than: string) => boolean;
}

export type ServiceReadyRecord =
  | 'recorded'
  | 'unchanged'
  | 'not_installed'
  | 'not_current'
  | 'busy';

async function isCurrent(
  root: string,
  { name }: InstalledVersion,
): Promise<boolean> {
  try {
    return (
      (await fs.realpath(path.join(root, 'current'))) === path.join(root, name)
    );
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

export async function recordServiceReady(
  build: ServiceReadyBuild,
): Promise<ServiceReadyRecord> {
  const { cliName, buildVersion, store } = build;
  const tree = path.dirname(await fs.realpath(build.executable));
  const root = path.dirname(tree);
  const name = path.basename(tree);
  const receipt = await readServiceTreeReceipt(tree, cliName);
  if (receipt?.buildVersion !== buildVersion) return 'not_installed';
  const locked = await acquireServiceLock({ root });
  if (locked.kind === 'busy') return 'busy';
  try {
    const folders = { root, stateFolder: serviceStateFolder(root) };
    const running = await installedVersionNamed(root, name, cliName);
    if (running === null) return 'not_installed';
    if (build.pointsAtCurrent && !(await isCurrent(root, running)))
      return 'not_current';
    const recorded = await store.read(folders);
    if (recorded === name) return 'unchanged';
    const lastGood =
      recorded === null
        ? null
        : await installedVersionNamed(root, recorded, cliName);
    if (
      lastGood !== null &&
      !build.isOlderBuild(lastGood.buildVersion, buildVersion)
    )
      return 'unchanged';
    await store.write(folders, name);
    return 'recorded';
  } finally {
    await locked.lock.release();
  }
}
