import type { WorkspaceType } from '@canopy/desktop-shared/types';
import { readWorkspaceIndexEntry } from './sidebar-items';

export interface WorkspaceRecordingSnapshot {
  name: string;
  type?: WorkspaceType;
}

export async function resolveWorkspaceRecordingSnapshot(
  workspaceId: string,
): Promise<WorkspaceRecordingSnapshot> {
  try {
    const entry = await readWorkspaceIndexEntry(workspaceId);
    return {
      name: entry?.name ?? '',
      ...(entry?.type ? { type: entry.type } : {}),
    };
  } catch {
    return { name: '' };
  }
}
