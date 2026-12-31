import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/desktop-shared/types';
import { ChatStorageV2 } from './chat-storage-v2';
import {
  completedMigrationKeys,
  hasMigrationRun,
  markMigrationRun,
} from './migrations';
import { getWorkspaceChatTabsFilePath } from './paths';

export const COWORK_WORK_ENTRIES_MIGRATION_KEY = 'cowork_work_entries';

const DELIVERED_LATE = 'cowork_late_tabs:';
const LATE_SPLIT_DONE = 'cowork_late_tabs_split:';
const TABS_PAYLOAD = 'cowork_tabs_payload:';

export interface AwaitedCoworkTabs {
  readonly workspaceIds: ReadonlySet<string>;
  readonly complete: boolean;
}

const NONE_AWAITED: AwaitedCoworkTabs = {
  workspaceIds: new Set(),
  complete: true,
};
let awaited = NONE_AWAITED;

export function awaitedCoworkTabs(): AwaitedCoworkTabs {
  return awaited;
}

export function setAwaitedCoworkTabs(next = NONE_AWAITED): void {
  awaited = next;
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

const payloadKey = (
  legacyId: string,
  source: string,
  payloadHash: string,
): string => `${TABS_PAYLOAD}${legacyId}:${sha256(source)}:${payloadHash}`;

export async function noteCoworkTabsPayload(
  legacyId: string,
  source: string,
  payload: string,
): Promise<void> {
  await markMigrationRun(payloadKey(legacyId, source, sha256(payload)));
}

export async function wereCoworkTabsConverted(
  legacyId: string,
  workspaceId: string,
  source: string,
): Promise<boolean> {
  const prefix = payloadKey(legacyId, source, '');
  const noted = await completedMigrationKeys(prefix);
  if (noted.length === 0) return false;
  const converted = await homeStorage(
    workspaceId,
    COWORK_HOME_WORKTREE_ID,
  ).convertedLiveFileHash();
  return converted !== undefined && noted.includes(`${prefix}${converted}`);
}

function homeStorage(workspaceId: string, slotId: string): ChatStorageV2 {
  return new ChatStorageV2(
    dirname(dirname(getWorkspaceChatTabsFilePath(workspaceId, slotId))),
    slotId,
  );
}

export async function hasV2ChatStorage(
  workspaceId: string,
  slotId: string,
): Promise<boolean> {
  return (await homeStorage(workspaceId, slotId).authority()) === 'v2';
}

export interface LateCoworkTabs {
  readonly workspaceId: string;
  readonly migrationKey: string;
}

async function lateDeliveries(): Promise<
  Array<LateCoworkTabs & { readonly noteKey: string; readonly split: boolean }>
> {
  const split = new Set(await completedMigrationKeys(LATE_SPLIT_DONE));
  return (await completedMigrationKeys(DELIVERED_LATE)).map((key) => {
    const delivery = key.slice(DELIVERED_LATE.length);
    const migrationKey = `${LATE_SPLIT_DONE}${delivery}`;
    return {
      workspaceId: delivery.slice(0, delivery.lastIndexOf(':')),
      migrationKey,
      noteKey: key,
      split: split.has(migrationKey),
    };
  });
}

export async function lateCoworkTabsToSplit(): Promise<LateCoworkTabs[]> {
  return (await lateDeliveries()).filter(
    ({ workspaceId, split }) => !split && isValidId(workspaceId),
  );
}

export async function noteLateCoworkTabs(workspaceId: string): Promise<void> {
  if (!(await hasMigrationRun(COWORK_WORK_ENTRIES_MIGRATION_KEY))) return;
  const earlier = (await lateDeliveries()).filter(
    (delivery) => delivery.workspaceId === workspaceId,
  );
  const pending = earlier.find(({ split }) => !split);
  if (pending) {
    await markMigrationRun(pending.noteKey);
    return;
  }
  await markMigrationRun(`${DELIVERED_LATE}${workspaceId}:${earlier.length}`);
}
