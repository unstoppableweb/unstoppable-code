import { join } from 'node:path';
import type { RecordedWorkOwnership } from '@canopy/core-runtime/node/agent/host-requests';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  PERSONAL_WORKSPACE_CONTEXT,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  isReadFailure,
  readConfinedFileUtf8,
  readWorkspaceConfigDetailedFromDataRoot,
  resolveShareRunWorkOwnerFromDataRoot,
  type PersonalOrgLinkResolver,
} from './telemetry-sync/data-root-readers';

/*
 * Who owns a workspace's work, from the daemon's own records only
 * (CAN-10760). The rule is Electron main's `resolveWorkOwner`:
 *
 * 1. `workspace.json` `owner` decides. A complete organization binding is
 *    that organization's work. A missing, unreadable or malformed manifest or
 *    owner is unknown; one a system error kept from being read is marked
 *    `unreadable`, since the next look may know.
 * 2. A Personal multi-repo or Cowork workspace is Personal.
 * 3. A Personal single-repo workspace belongs to the selected organization
 *    when it is linked to that organization's project. The selection comes
 *    from the daemon's workspace context (`workspace-context.json`) and the
 *    link from its organization project links.
 *
 * Bots and workflow assistants are unknown: their owner is in records this
 * reader does not have (a Bot's `ownerScope`, a workflow scope's pinned
 * owner). So are the shared chat scopes, which name no workspace.
 */

const CONTEXT_FILE = 'workspace-context.json';
const CONTEXT_FILE_MAX_BYTES = 1024 * 1024;
const LINK_UNKNOWN: PersonalOrgLinkResolver = () => Promise.resolve('unknown');

export interface DaemonWorkOwnershipOptions {
  readonly dataRoot: string;
  readonly workspaceContext: () =>
    | Pick<DaemonWorkspaceContextStore, 'hold'>
    | undefined;
  /** Absent: a link can't be ruled out while an organization is selected. */
  readonly resolvePersonalOrgLink?: PersonalOrgLinkResolver;
}

/**
 * Whether any account ever selected an organization on this data root. The
 * store loads its file only when a client names the account, so until then
 * its Personal context proves nothing by itself. Throws when the file is there
 * but a system error keeps it from being read.
 */
async function noOrganizationEverSelected(dataRoot: string): Promise<boolean> {
  let text: string;
  try {
    text = await readConfinedFileUtf8(
      dataRoot,
      join(dataRoot, CONTEXT_FILE),
      CONTEXT_FILE_MAX_BYTES,
    );
  } catch (error) {
    if (isReadFailure(error)) throw error;
    return isRecord(error) && error.code === 'ENOENT';
  }
  const file: unknown = JSON.parse(text);
  if (!isRecord(file) || file.version !== 1 || !isRecord(file.byAccount))
    return false;
  return Object.values(file.byAccount).every(
    (entry) =>
      isRecord(entry) &&
      typeof entry.context === 'string' &&
      parseWorkspaceContext(entry.context)?.kind === 'personal',
  );
}

/** The selected context, or `null` when the daemon can't tell. */
async function selectedContext(
  options: DaemonWorkOwnershipOptions,
): Promise<WorkspaceContext | null> {
  const held = await options.workspaceContext()?.hold((current) =>
    Promise.resolve({
      synced: current.accountId !== null,
      context: current.snapshot.context,
    }),
  );
  if (!held) return null;
  if (held.synced || held.context.kind === 'organization') return held.context;
  return (await noOrganizationEverSelected(options.dataRoot))
    ? PERSONAL_WORKSPACE_CONTEXT
    : null;
}

/**
 * Local fence around a full ownership read. An organization binding, a
 * missing manifest, an unreadable folder or an unreadable selection cannot
 * certify Personal work.
 * Include the type because only a single repository can become linked.
 */
export async function readSteerOwnerRevision(
  dataRoot: string,
  store: Pick<DaemonWorkspaceContextStore, 'hold'> | undefined,
  workspaceId: string,
): Promise<string | undefined> {
  let unreadable = false;
  const manifest = await readWorkspaceConfigDetailedFromDataRoot(
    dataRoot,
    workspaceId,
    () => {
      unreadable = true;
    },
  );
  if (
    // A fallback copy says nothing of a preferred folder that was unreadable.
    unreadable ||
    manifest.authority !== 'ok' ||
    manifest.ownerMalformed ||
    manifest.owner ||
    !manifest.type
  )
    return undefined;
  return store?.hold(({ instanceId, snapshot }) =>
    Promise.resolve(
      JSON.stringify([
        manifest.type,
        instanceId,
        snapshot.accountEpoch,
        snapshot.revision,
        snapshot.context,
      ]),
    ),
  );
}

export function createDaemonWorkOwnershipReader(
  options: DaemonWorkOwnershipOptions,
): (workspaceId: string) => Promise<RecordedWorkOwnership> {
  return async (workspaceId) => {
    if (
      isBotProjectId(workspaceId) ||
      workspaceId === PIPELINE_EDITOR_PROJECT_ID
    )
      return { kind: 'unknown' };
    let unreadable = false;
    const failed = (): void => {
      unreadable = true;
    };
    let contextUnread = false;
    const context = await selectedContext(options).catch((error: unknown) => {
      contextUnread = isReadFailure(error);
      return null;
    });
    const link = options.resolvePersonalOrgLink;
    let selectionUsed = false;
    const owner = await resolveShareRunWorkOwnerFromDataRoot(
      options.dataRoot,
      { projectId: workspaceId, worktreeId: '' },
      context === null
        ? {
            // An unknown selection: a workspace that could be linked is
            // unknown too. Every other workspace never asks.
            selectedOrganizationId: 'unknown',
            resolvePersonalOrgLink: (
              ...asked
            ): ReturnType<PersonalOrgLinkResolver> => {
              if (contextUnread) failed();
              return LINK_UNKNOWN(...asked);
            },
            onReadFailure: failed,
          }
        : {
            onSelectionUsed: (): void => {
              selectionUsed = true;
            },
            selectedOrganizationId:
              context.kind === 'organization' ? context.organizationId : null,
            ...(link && { resolvePersonalOrgLink: link }),
            onReadFailure: failed,
          },
    );
    // A fallback directory cannot establish ownership if the preferred
    // directory could not be checked.
    if (unreadable) return { kind: 'unknown', unreadable: true };
    if (owner.kind !== 'none') return owner;
    // A selection can change while the manifest or project link is being
    // read. Never certify Personal from a stale selection at publication.
    if (context && selectionUsed) {
      let current: WorkspaceContext | null;
      try {
        current = await selectedContext(options);
      } catch (error) {
        return isReadFailure(error)
          ? { kind: 'unknown', unreadable: true }
          : { kind: 'unknown' };
      }
      if (!current) return { kind: 'unknown' };
      if (!isSameWorkspaceContext(context, current))
        return { kind: 'unknown', unreadable: true };
    }
    return { kind: 'personal' };
  };
}
