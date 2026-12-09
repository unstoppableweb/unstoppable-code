import {
  CORE_PUBLICATION_SHARED_CONTAINER_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_SHARED_CONTAINER_QUERY_DEFINITIONS,
  CORE_SHARED_CONTAINER_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type {
  ListAcceptedSharedContainersResponse,
  ReadSharedContainerForkProvenanceRequest,
  SaveSharedContainerFileScopeRequest,
  SharedContainerForkProvenance,
  SharedContainerRunStatus,
  SharedContainerRunStatusRequest,
  SaveSharedContainerFileScopeResponse,
  SharedContainerPreviewRequest,
  SharedContainerSharePreview,
} from '@canopy/desktop-shared/types';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import {
  committedTooLarge,
  instructOnce,
  isRemoteWindow,
  outcomeUnknown,
  query,
  refusedForSize,
  valueOf,
} from './relay-call';

/*
 * The main window's Share dialog reads its preview and saves its approved
 * scope through core.publication on the renderer relay (CAN-6501 PR 7a).
 * They answer what the shared-containers preview and save-file-scope channels
 * answer; a remote window keeps those channels.
 */

const PREVIEW_GET =
  CORE_PUBLICATION_SHARED_CONTAINER_QUERY_DEFINITIONS[
    'core.publication.preview.get'
  ];
const FILE_SCOPE_UPDATE =
  CORE_PUBLICATION_SHARED_CONTAINER_INSTRUCTION_DEFINITIONS[
    'core.publication.fileScope.update'
  ];

// The relay carries JSON only, so an absent optional field stays absent.
function defined(request: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(request).filter(([, value]) => value !== undefined),
  );
}

/**
 * The share preview. A preview too large for the relay is read over the
 * channel instead.
 * shortcut: such a preview is built twice, GitHub probes included, until
 * CAN-7665 keeps preview.get under the relay's reply cap.
 */
export async function getSharePreview(
  request: SharedContainerPreviewRequest,
): Promise<SharedContainerSharePreview> {
  if (isRemoteWindow()) return window.api.sharedContainers.preview(request);
  const reply = await query('core.publication.preview.get', defined(request));
  if (refusedForSize(reply))
    return window.api.sharedContainers.preview(request);
  return PREVIEW_GET.result.parse(valueOf(reply));
}

/**
 * A save the dialog can't settle from its reply: its outcome was lost (a
 * deadline, a cancellation or a lost reply), or it committed with a reply too
 * large to cross (`committed`), or its reply arrived but won't parse. The
 * caller reads the scope fresh from core.
 */
export class ShareScopeUnconfirmedError extends Error {
  readonly committed: boolean;

  constructor(committed: boolean) {
    super('The share scope save is unconfirmed.');
    this.name = 'ShareScopeUnconfirmedError';
    this.committed = committed;
  }
}

/**
 * Saves the approved scope as one keyed write, sent once: a re-send of a save
 * core abandoned could run it after a newer save. A save its reply doesn't
 * settle rejects with ShareScopeUnconfirmedError instead of being re-sent.
 */
export async function saveShareFileScope(
  request: SaveSharedContainerFileScopeRequest,
): Promise<SaveSharedContainerFileScopeResponse> {
  if (isRemoteWindow()) {
    try {
      return await window.api.sharedContainers.saveFileScope(request);
    } catch (error) {
      // The other computer's keyed save ran out of time after it was sent,
      // as `outcomeUnknown` reads a reply here (CAN-8398 2a).
      if (
        resolveIpcOperationFailure(error)?.retry.kind === 'same_idempotency_key'
      )
        throw new ShareScopeUnconfirmedError(false);
      throw error;
    }
  }
  const reply = await instructOnce(
    'core.publication.fileScope.update',
    defined(request),
  );
  if (outcomeUnknown(reply)) throw new ShareScopeUnconfirmedError(false);
  if (committedTooLarge(reply)) throw new ShareScopeUnconfirmedError(true);
  // A reply that arrived but won't parse doesn't say whether it saved.
  const parsed = FILE_SCOPE_UPDATE.result.safeParse(valueOf(reply));
  if (!parsed.success) throw new ShareScopeUnconfirmedError(false);
  return parsed.data;
}

/*
 * The recipient's local reads go through core.sharedContainer on the renderer
 * relay too (CAN-6501 PR 7b): the acceptance list, a fork's provenance and a
 * share's run status. They answer what the list-accepted, read-fork-provenance
 * and run-status channels answer; a remote window keeps those channels, and a
 * reply too large for the relay is read over the channel instead.
 */

const SHARED_CONTAINER_READS = CORE_SHARED_CONTAINER_QUERY_DEFINITIONS;

export async function listAcceptedSharedContainers(): Promise<ListAcceptedSharedContainersResponse> {
  if (isRemoteWindow()) return window.api.sharedContainers.listAccepted();
  const reply = await query('core.sharedContainer.acceptance.list', {});
  if (refusedForSize(reply)) return window.api.sharedContainers.listAccepted();
  return SHARED_CONTAINER_READS[
    'core.sharedContainer.acceptance.list'
  ].result.parse(valueOf(reply));
}

export async function readSharedContainerForkProvenance(
  request: ReadSharedContainerForkProvenanceRequest,
): Promise<SharedContainerForkProvenance | null> {
  if (isRemoteWindow())
    return window.api.sharedContainers.readForkProvenance(request);
  const params = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const reply = await query('core.sharedContainer.forkProvenance.get', params);
  if (refusedForSize(reply))
    return window.api.sharedContainers.readForkProvenance(request);
  return SHARED_CONTAINER_READS[
    'core.sharedContainer.forkProvenance.get'
  ].result.parse(valueOf(reply)).provenance;
}

/*
 * A share's run status. The caller reads any rejection as "Run unsupported",
 * which tears down the share's terminals, so any relay failure (a deadline a
 * large run copy's measurement outlasts, a busy or closed relay, a size or
 * sender refusal) is read again over the channel, as develop read it. A
 * refusal core really gives is given again there; the handler derives its own
 * caller from the IPC sender, so the channel grants nothing the relay refused.
 */
export async function getSharedContainerRunStatus(
  request: SharedContainerRunStatusRequest,
): Promise<SharedContainerRunStatus> {
  if (isRemoteWindow()) return window.api.sharedContainers.runStatus(request);
  const params = {
    containerId: request.containerId,
    revisionId: request.revisionId,
  };
  const reply = await query('core.sharedContainer.run.get', params);
  if (!reply.ok) return window.api.sharedContainers.runStatus(request);
  return SHARED_CONTAINER_READS['core.sharedContainer.run.get'].result.parse(
    valueOf(reply),
  );
}
