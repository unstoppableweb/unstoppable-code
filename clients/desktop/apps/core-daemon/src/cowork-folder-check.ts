import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CloudAccountAuthorityRead } from '@canopy/core-runtime/node/cloud-account/authority';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import type { W5DaemonMetadataBinding } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import { checkExternalCoworkRoot } from '@canopy/core-runtime/node/workspace/cowork-folder';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  CORE_COWORK_FOLDER_INSTRUCTIONS,
  CORE_COWORK_FOLDER_QUERIES,
  type CoworkFolderStatus,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isOrgTeamsLapsed } from '@canopy/protocol/canopy-server/org-billing-state-parsing';
import { readCoworkWorkspaceId } from './chat-host-fork';
import {
  rollbackCoworkSendInDaemon,
  type DaemonCoworkSendRollbackOptions,
} from './cowork-send-rollback';

/*
 * CAN-9912 L6 ghref B: `core.workspace.cowork.folder.check`, core-daemon's
 * alone (Mike 12:14Z, Ruling 13:12 Q5). The rule is Electron main's
 * `requireCoworkFolderProject` in the same order: a cowork workspace in the
 * committed W5 index, a readable saved owner, and for an organization owner
 * eligibility from this daemon's own Cloud account. Every refusal is the same
 * `not_found`. The answer is only managed or the folder's present/missing.
 *
 * The type and root come straight from the W5 index and manifest, the same
 * records main's process-global workspace registry caches; the daemon keeps
 * no registry root of its own.
 */

export interface DaemonCoworkFolderCheckOptions {
  readonly dataRoot: string;
  readonly records: {
    readonly index: Pick<W5DaemonMetadataBinding['index'], 'read'>;
    readonly readManifest: W5DaemonMetadataBinding['readManifest'];
  };
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  /** The hosted-features flag (local-only builds have no org projects). */
  readonly organizationProjectsAvailable: () => boolean;
  /** This daemon's Cloud account; absent where Cloud custody isn't composed. */
  readonly readAccount?: () => Promise<CloudAccountAuthorityRead>;
  /**
   * Optional rollback host (CAN-9912 L6, stacked on CAN-6995): when the
   * daemon composes the chat host, the same module also serves
   * `core.workspace.cowork.send.rollback`.
   */
  readonly rollback?: Omit<DaemonCoworkSendRollbackOptions, 'folderCheck'>;
}

const ORG_PROJECTS_CAPABILITY = 'org-projects-v1';

function notFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'Chat project not found',
    retry: { kind: 'never' },
  });
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "This project's folder couldn't be checked. Reload the project and try again.",
    retry: { kind: 'same_request' },
  });
}

/**
 * Main's `isOrgCoworkOperationEligible(scope: 'membership')` over the
 * daemon's account record. Without composed Cloud custody no organization is
 * eligible, as for an account without the capability.
 */
async function organizationEligible(
  options: DaemonCoworkFolderCheckOptions,
  organizationId: string,
): Promise<boolean> {
  if (!options.organizationProjectsAvailable() || !options.readAccount)
    return false;
  const read = await options.readAccount();
  if (read.kind !== 'ok') throw unavailable();
  const record = read.record;
  if (!record) return false;
  if (!record.organizationIds.includes(organizationId.toLowerCase()))
    return false;
  if (isOrgTeamsLapsed(record.orgBillingStates, organizationId)) return false;
  const capabilities: unknown = record.entry['capabilities'];
  return (
    Array.isArray(capabilities) &&
    capabilities.includes(ORG_PROJECTS_CAPABILITY)
  );
}

export async function requireCoworkWorkspaceInDaemon(
  options: DaemonCoworkFolderCheckOptions,
  projectId: string,
): Promise<{
  readonly workspaceId: string;
  readonly externalPath: string | null;
}> {
  validateId(projectId, 'projectId');
  let workspaceId: string;
  try {
    workspaceId = await readCoworkWorkspaceId(options.dataRoot, projectId);
  } catch {
    throw unavailable();
  }
  // Main assigns Bot projects the owner kind `none`, even with a saved manifest.
  if (isBotProjectId(workspaceId)) throw notFound();
  const index = await options.records.index.read();
  const entry = index.entries.find(({ id }) => id === workspaceId);
  if (!entry) {
    if (index.authority === 'unreadable') throw unavailable();
    throw notFound();
  }
  if (entry.type !== 'cowork') throw notFound();
  const detail = options.normalizer.normalizeWorkspaceConfig(
    await options.records.readManifest(workspaceId),
  );
  // An unreadable or malformed owner is `unknown`, which main refuses.
  if (detail.authority !== 'ok' || detail.ownerMalformed) throw notFound();
  const owner = detail.config.owner;
  if (owner && !(await organizationEligible(options, owner.organizationId)))
    throw notFound();
  return {
    workspaceId,
    externalPath: detail.config.externalPath ?? null,
  };
}

export async function checkCoworkFolderInDaemon(
  options: DaemonCoworkFolderCheckOptions,
  projectId: string,
): Promise<CoworkFolderStatus> {
  const { workspaceId, externalPath } = await requireCoworkWorkspaceInDaemon(
    options,
    projectId,
  );
  return externalPath === null
    ? { kind: 'managed' }
    : checkExternalCoworkRoot(workspaceId, externalPath);
}

export function createDaemonCoworkFolderCheckModule(
  options: DaemonCoworkFolderCheckOptions,
): RuntimeModule {
  const rollback = options.rollback;
  if (rollback) {
    return defineRuntimeModule({
      name: 'core.workspace.cowork.folder',
      plane: 'core',
      services: [],
      definitions: {
        queries: CORE_COWORK_FOLDER_QUERIES,
        instructions: CORE_COWORK_FOLDER_INSTRUCTIONS,
        streams: {},
      },
      handlers: {
        queries: {
          'core.workspace.cowork.folder.check': ({ workspaceId }) =>
            checkCoworkFolderInDaemon(options, workspaceId),
        },
        instructions: {
          'core.workspace.cowork.send.rollback': (params, context) =>
            rollbackCoworkSendInDaemon(
              { ...rollback, folderCheck: options },
              params,
              context,
            ),
        },
        streams: {},
      },
    });
  }
  return defineRuntimeModule({
    name: 'core.workspace.cowork.folder',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_COWORK_FOLDER_QUERIES,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.cowork.folder.check': ({ workspaceId }) =>
          checkCoworkFolderInDaemon(options, workspaceId),
      },
      instructions: {},
      streams: {},
    },
  });
}
