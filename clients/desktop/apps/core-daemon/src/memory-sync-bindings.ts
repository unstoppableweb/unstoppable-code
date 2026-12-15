import type { CloudProjectBinding } from '@canopy/protocol/memory-sync';
import { isNodeError } from '@canopy/memory-store/memory-files';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isSafeWorkspaceId } from '@canopy/core-runtime/node/identifiers';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
} from '@canopy/core-runtime/node/workspace/read-formats';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { WorkspaceMemoryBinding } from '@canopy/memory-store/sync/project-scopes';

/*
 * The project memory facts of each workspace, read from its `workspace.json`
 * (design §21.8, §22): the cloud project its binding names and for which
 * account, whether that binding was detached or its project moved, and
 * whether the project keeps private memory. A config that cannot be read, or
 * whose memory settings are malformed, reads as unreadable, which maps to no
 * project scope.
 */

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function hasMove(value: unknown): boolean {
  return typeof value === 'object' && value !== null;
}

function bindingFacts(
  binding: CloudProjectBinding | undefined,
): WorkspaceMemoryBinding['binding'] {
  if (binding === undefined) return null;
  return {
    projectId: binding.projectId,
    accountId: binding.accountId,
    detached: hasText(binding.detachedAt),
    moved: hasMove(binding.movedTo),
  };
}

async function readWorkspaceMemoryBinding(
  dataRoot: string,
  normalizer: WorkspaceConfigNormalizer,
  workspaceId: string,
): Promise<WorkspaceMemoryBinding> {
  try {
    const raw = await readFile(
      join(dataRoot, 'workspaces', workspaceId, 'workspace.json'),
      'utf8',
    );
    const manifest = readWorkspaceManifest({ state: 'present', raw });
    const detail = normalizer.normalizeWorkspaceConfig(
      manifest.authority === 'ok' ? { ...manifest, raw } : manifest,
    );
    if (
      detail.authority !== 'ok' ||
      detail.ownerMalformed ||
      detail.memoryMalformed
    ) {
      return {
        workspaceId,
        unreadable: true,
        privateMemory: false,
        binding: null,
      };
    }
    return {
      workspaceId,
      unreadable: false,
      privateMemory: detail.config.privateMemory === true,
      binding: bindingFacts(detail.config.cloudBinding),
    };
  } catch {
    return {
      workspaceId,
      unreadable: true,
      privateMemory: false,
      binding: null,
    };
  }
}

/** Every workspace in the index, as its file stands now. */
export async function readWorkspaceMemoryBindings(
  dataRoot: string,
  normalizer: WorkspaceConfigNormalizer,
): Promise<WorkspaceMemoryBinding[]> {
  let raw: string;
  try {
    raw = await readFile(join(dataRoot, 'workspaces', 'index.json'), 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return [];
    throw error;
  }
  const index = readWorkspaceIndex({ state: 'present', raw }, () => undefined);
  if (index.authority !== 'ok')
    throw new Error('Memory project index unavailable');
  return Promise.all(
    [...index.rawEntriesById.keys()]
      .filter(isSafeWorkspaceId)
      .map((id) => readWorkspaceMemoryBinding(dataRoot, normalizer, id)),
  );
}
