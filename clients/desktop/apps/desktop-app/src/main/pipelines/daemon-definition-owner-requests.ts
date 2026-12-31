import { PipelineDefinitionSourceError } from '@canopy/core-runtime/node/pipeline';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineHostResult,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { hashPipelinePackageYaml } from '@canopy/desktop-shared/node';
import { prunePipelinePreferenceSelections } from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import {
  getStoredPipelineBySource,
  getStoredPipelineIndexEntry,
  getStoredPipelineText,
  readStoredPipelineIndexStatus,
  readStoredPipelinePresence,
} from '@canopy/execution-engine/pipelines/store-read';
import {
  readSharedItemSubscriptionLedger,
  recordSharedItemLocalUninstall,
} from '../canopy-cloud/shared-item-subscriptions';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import {
  applyUserPipelineDeleteEffects,
  applyUserPipelineSaveEffects,
  assertPersonalProjectCopy,
  assertWritableContext,
  readPipelineCopySource,
  recordPipelineCopyOrigin,
} from './core-pipeline-definition-sources';
import {
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from './daemon-pipeline-owner';
import {
  pendingCompensation,
  takeCompensationEffects,
  claimPendingDefinitionOwner,
  clearDefinitionOwnerInFlight,
  isDefinitionOwnerInFlight,
  isOwnerlessDefinitionWrite,
  markDefinitionOwnerInFlight,
  pendingDefinitionOwner,
} from './daemon-definition-pending-owners';
import { recordRoutedPipelineEnabled } from './pipeline-enablement-commit';
import {
  isPipelineDefinitionClaimed,
  openInstallDefinitionIds,
  whenPipelineDefinitionRecovered,
} from './pipeline-install-intents';
import {
  deleteUserPipelineLocalMetadata,
  recordUserPipelineOwnerReported,
  userPipelineLocalMetadataIds,
} from './pipeline-local-metadata-store';
import {
  copyPackageInstall,
  flushPendingPipelinePackageDetaches,
  listPackageInstalls,
  removePackageInstall,
} from './pipeline-package-service';
import { bindPipelinePackageRetirementInStore } from './pipeline-package-install-store';
import { getDataDir } from '../lib/paths';
import { pipelineResourceContextEnabled } from './resource-lanes';
import { assertStoredPipelineContext } from './pipeline-install-context';

/*
 * Electron main answers the definitions' owner requests (CAN-7522) for a
 * daemon that commits definition writes: the checks it runs before an
 * in-process write, the desktop's own effects around the commit, and a
 * reconcile pass whenever it attaches. Every effect is keyed by the
 * definition, so applying one twice leaves the same state.
 */

type DefinitionAction = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.definition.precheck' | 'owner.definition.effects' }
>;

const EFFECTS_APPLIED: WorkerPipelineHostResult = {
  status: 'owner',
  value: { kind: 'definition.effects' },
};

const STORED_USER_PREFIX = 'stored:user:';

type PrecheckAnswer = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'definition.precheck' }
>['answer'];

type CopyPin = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'definition.effects' }
>['pinned'];

type CopyOrigin = NonNullable<DefinitionAction['origin']>;

const PACKAGE_MOVED = 'Source workflow no longer matches its installed package';

async function packageInstallOf(
  localPipelineId: string,
): Promise<
  Awaited<ReturnType<typeof listPackageInstalls>>[number] | undefined
> {
  return (await listPackageInstalls()).find(
    (install) => install.localPipelineId === localPipelineId,
  );
}

/** Whether `id`'s stored bytes are the ones `contentHash` pins. */
function holdsPinnedBytes(id: string, contentHash: string): boolean {
  const text = getStoredPipelineText(id);
  return (
    text.success &&
    text.data !== undefined &&
    hashPipelinePackageYaml(text.data) === contentHash
  );
}

/**
 * The pin of a copy's package-installed source (CAN-7590): the hash its
 * install record pins, bound to the source, while the source still holds
 * those bytes. A stored source with no install record has none.
 */
async function sourcePin(origin: CopyOrigin): Promise<CopyPin | 'moved'> {
  if (origin.source !== 'user' && origin.source !== 'bundled') return undefined;
  const record = await packageInstallOf(origin.definitionId);
  if (!record) return undefined;
  if (!holdsPinnedBytes(origin.definitionId, record.pipelineContentHash))
    return 'moved';
  return {
    definitionId: origin.definitionId,
    contentHash: record.pipelineContentHash,
  };
}

function precheckResult(answer: PrecheckAnswer): WorkerPipelineHostResult {
  return { status: 'owner', value: { kind: 'definition.precheck', answer } };
}

/**
 * A stored workflow a copy reads must be one the copy's workspace may use,
 * as main's read of it checked before the daemon held the definitions
 * (CAN-9910); one it may not is refused as a context mismatch.
 */
async function assertStoredCopyContext(
  definitionId: string,
  workspaceId: string | undefined,
): Promise<void> {
  try {
    await assertStoredPipelineContext(definitionId, workspaceId);
  } catch (error) {
    throw new PipelineDefinitionSourceError(
      'core.pipeline.contextMismatch',
      error instanceof Error ? error.message : 'Workflow unavailable.',
    );
  }
}

async function precheck(
  action: Extract<DefinitionAction, { action: 'owner.definition.precheck' }>,
  signal: AbortSignal,
): Promise<WorkerPipelineHostResult> {
  try {
    if (action.op === 'duplicate') {
      if (!action.origin) throw new Error('A copy names its source.');
      // An organization's project workflow is never copied out as Personal.
      if (
        action.origin.source === 'project' &&
        pipelineResourceContextEnabled()
      )
        await assertPersonalProjectCopy(action.scope.workspaceId);
      // The daemon reads a stored source itself, so the copy's workspace
      // check is made here, as main's own read of it made it (CAN-9910).
      if (action.origin.source === 'user')
        await assertStoredCopyContext(
          action.origin.definitionId,
          action.scope.workspaceId,
        );
      const source = await readPipelineCopySource(
        action.origin,
        action.scope,
        signal,
      );
      const pinned = await sourcePin(action.origin);
      if (pinned === 'moved')
        return precheckResult({
          allowed: false,
          code: 'packageMismatch',
          message: `${PACKAGE_MOVED}. Update or reinstall the package, then copy it again.`,
        });
      return precheckResult({
        allowed: true,
        ...(source && { source }),
        ...(pinned && { pinned }),
      });
    }
    // A share link (CAN-7524, precheck revision 3): the share flow already
    // checked the share's context and audience, so a link on a definition
    // runs its context check, as an edit does, and a clear only unlinks.
    if (action.op === 'remoteClear') return precheckResult({ allowed: true });
    if (action.op === 'remoteSet') {
      if (action.definitionId === null)
        throw new Error('A share link names its definition.');
      await assertWritableContext(action.definitionId);
      return precheckResult({ allowed: true });
    }
    if (action.definitionId === null)
      throw new Error('An edit or delete names its definition.');
    // The install journal undo this app sent puts back the state from before
    // the install, so its context check is skipped (CAN-7524). Every other
    // edit or delete runs it.
    const compensation = pendingCompensation(
      action.ownerKey,
      action.definitionId,
      action.op,
    );
    if (!compensation?.journal)
      await assertWritableContext(action.definitionId);
    if (compensation?.unlistedSha256)
      return precheckResult({
        allowed: true,
        unlistedSha256: compensation.unlistedSha256,
      });
    if (!compensation) {
      const installState = isPipelineDefinitionClaimed(action.definitionId)
        ? 'installing'
        : await whenPipelineDefinitionRecovered(action.definitionId);
      if (installState !== 'ready' && installState !== 'removed')
        throw new PipelineDefinitionSourceError(
          'core.pipeline.sourceUnavailable',
          "Couldn't save the workflow while its installation is pending.",
        );
    }
    return precheckResult({ allowed: true });
  } catch (error) {
    if (
      error instanceof PipelineDefinitionSourceError &&
      (error.code === 'core.pipeline.contextMismatch' ||
        error.code === 'core.pipeline.definitionNotFound' ||
        error.code === 'core.pipeline.sourceUnavailable')
    )
      return precheckResult({
        allowed: false,
        code:
          error.code === 'core.pipeline.contextMismatch'
            ? 'contextMismatch'
            : error.code === 'core.pipeline.sourceUnavailable'
              ? 'packageMismatch'
              : 'definitionNotFound',
        message: error.message.slice(0, 1024),
      });
    throw error;
  }
}

async function applyEffects(
  action: Extract<DefinitionAction, { action: 'owner.definition.effects' }>,
  signal: AbortSignal,
): Promise<void> {
  if (action.op === 'reconcile') {
    await reconcileDaemonDefinitionOwnerState(signal);
    return;
  }
  const { definitionId } = action;
  if (definitionId === null) throw new Error('A write names its definition.');
  if (action.op === 'setEnabled') {
    if (action.enabled === undefined)
      throw new Error('A setEnabled names its state.');
    await recordRoutedPipelineEnabled(
      action.ownerKey,
      definitionId,
      action.enabled,
    );
    return;
  }
  if (action.phase === 'beforeCommit' && action.ownerKey !== undefined) {
    assertOwnerRegistered(action.ownerKey, action.ownerRequired === true);
    const compensation = pendingCompensation(
      action.ownerKey,
      definitionId,
      action.op,
    );
    if (compensation) compensation.armed = true;
    else recordPendingOwner(action.ownerKey, definitionId);
  } else if (action.phase === 'afterCommit')
    clearDefinitionOwnerInFlight(definitionId);
  switch (action.op) {
    case 'upsert':
      if (action.phase === 'beforeCommit') {
        if (
          action.ownerKey !== undefined &&
          !pendingCompensation(action.ownerKey, definitionId, action.op)
        )
          await bindPipelinePackageRetirementInStore(
            getDataDir(),
            definitionId,
            { op: 'upsert', ownerKey: action.ownerKey },
          );
        return;
      }
      if (action.phase !== 'afterCommit') return;
      if (takeCompensationEffects(action.ownerKey, definitionId, action.op))
        notifyDesktopInventoryChanged(['pipelines']);
      else {
        const replay =
          action.ownerKey !== undefined
            ? ({ op: 'upsert', ownerKey: action.ownerKey } as const)
            : undefined;
        await applyUserPipelineSaveEffects(definitionId, replay);
      }
      return;
    case 'import':
      if (action.phase === 'afterCommit')
        notifyDesktopInventoryChanged(['pipelines']);
      return;
    case 'delete':
      if (action.phase === 'beforeCommit') {
        if (
          action.ownerKey !== undefined &&
          !pendingCompensation(action.ownerKey, definitionId, action.op)
        )
          await bindPipelinePackageRetirementInStore(
            getDataDir(),
            definitionId,
            { op: 'delete', ownerKey: action.ownerKey },
          );
        return;
      }
      if (action.phase !== 'afterCommit') return;
      if (takeCompensationEffects(action.ownerKey, definitionId, action.op))
        notifyDesktopInventoryChanged(['pipelines']);
      else {
        const replay =
          action.ownerKey !== undefined
            ? ({ op: 'delete', ownerKey: action.ownerKey } as const)
            : undefined;
        await applyUserPipelineDeleteEffects(definitionId, replay);
      }
      return;
    case 'duplicate':
      // A copy refused before its commit leaves no package install.
      if (action.phase === 'rollback') {
        const observed = await packageInstallOf(definitionId);
        if (observed && readDefinitionPresence(definitionId) === 'absent')
          await removePackageInstall(definitionId, observed);
        return;
      }
      if (action.phase === 'beforeCommit' && action.origin) {
        await recordPipelineCopyOrigin(action.origin, definitionId);
        // A stored source's package install carries over before the copy
        // commits (CAN-7590), so no committed copy lacks its record.
        if (
          action.origin.source === 'user' ||
          action.origin.source === 'bundled'
        ) {
          await copyPackageInstall(action.origin.definitionId, definitionId);
          // A run can drop the record before the copy holds the bytes it
          // pins; the copy is refused for a resend rather than committed
          // without it.
          if (
            (await packageInstallOf(action.origin.definitionId)) &&
            !(await packageInstallOf(definitionId))
          )
            throw new PipelineDefinitionSourceError(
              'core.pipeline.sourceUnavailable',
              'The workflow copy lost its package install before it was saved.',
            );
        }
      } else if (action.phase === 'afterCommit')
        notifyDesktopInventoryChanged(['pipelines']);
      return;
  }
}

/**
 * A write main sent is marked as its own (CAN-7524, CAN-7729): its effect is
 * refused, so nothing commits, unless main still holds what it registered
 * for it, an owner or no owner to record. Lost on a restart, or gone once
 * expired or released, it is resent with the same key. Another client's
 * write is never marked.
 */
function assertOwnerRegistered(ownerKey: string, required: boolean): void {
  if (
    required &&
    pendingDefinitionOwner(ownerKey) === undefined &&
    !isOwnerlessDefinitionWrite(ownerKey)
  )
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      'This app no longer holds the owner of the workflow change it sent, so nothing was changed. Try again.',
    );
}

/**
 * Records the owner main registered for a routed create, import or copy
 * before its commit (CAN-7507). A key with no owner registered in this
 * owner session, such as another client's write, records nothing. A save
 * that can't be shown durable refuses the write for a same-key resend, so
 * nothing is committed without its owner. An agent write, an edit included,
 * is only marked pending here, as an in-process marker write is before its
 * commit: its content is refused for runs until main records its author
 * once it answers, and a person's approval stays until then. Main takes
 * the mark back when the daemon refuses the commit. A person's write has
 * only its owner recorded here.
 */
function recordPendingOwner(ownerKey: string, definitionId: string): void {
  const pending = pendingDefinitionOwner(ownerKey);
  if (!pending) return;
  const agentWrite = pending.agentAuthor !== null;
  if (!agentWrite && pending.owner === undefined) return;
  markDefinitionOwnerInFlight(definitionId);
  const { outcome, wasPending } = recordUserPipelineOwnerReported(
    definitionId,
    { owner: pending.owner, ...(agentWrite && { markPending: true }) },
  );
  if (outcome === 'written') {
    if (agentWrite)
      claimPendingDefinitionOwner(ownerKey, {
        definitionId,
        markedPending: !wasPending,
      });
    return;
  }
  clearDefinitionOwnerInFlight(definitionId);
  throw new PipelineDefinitionSourceError(
    'core.pipeline.sourceUnavailable',
    `The workflow's owner could not be saved before it was written (${outcome}).`,
  );
}

type DefinitionPresence = 'present' | 'absent' | 'unreadable';

/**
 * Whether the user store holds a definition, as the store reads it: a row
 * whose document is gone, or a document no row lists, holds none. A
 * malformed row, a read that fails, a document that doesn't parse, or an
 * index that isn't sound is unreadable.
 */
function readDefinitionPresence(id: string): DefinitionPresence {
  const indexed = readStoredPipelinePresence(id);
  // Read after the presence, so an index that went missing during it counts.
  if (readStoredPipelineIndexStatus() !== 'ok') return 'unreadable';
  if (indexed !== 'present') return indexed;
  return getStoredPipelineBySource('user', id).success
    ? 'present'
    : 'unreadable';
}

/**
 * Leaves the desktop's state as if every committed write's effects had run
 * (CAN-7522): the local metadata, plugin collection preferences,
 * subscription-ledger entries and package installs of a definition the store
 * no longer holds go, as does a package install whose copy was edited.
 *
 * Each definition's absence is read from the store right before its
 * sidecar is removed, never inferred from a listing. A definition that can't
 * be read keeps everything, and the pass fails so the next attach asks
 * again. A definition an open install names keeps all of them until the
 * install settles (CAN-7524). A withdrawn request stops before its next
 * removal.
 */
export async function reconcileDaemonDefinitionOwnerState(
  signal: AbortSignal,
): Promise<void> {
  const status = readStoredPipelineIndexStatus();
  if (status !== 'ok')
    throw new Error(
      `The workflow list is ${status}, so nothing was reconciled.`,
    );
  // A definition an open install names is mid-change: its install record,
  // local metadata and other records are the install journal's to put back
  // or finish (CAN-7524). The installs are read from their records on disk,
  // so this holds at startup, before recovery has listed them.
  const open = await openInstallDefinitionIds();
  if (open === null)
    throw new Error(
      'An install record could not be read, so nothing was reconciled.',
    );
  const unreadable = new Set<string>();
  // Each read and the removal it allows run with no await between them.
  const absent = (id: string): boolean => {
    signal.throwIfAborted();
    if (open.has(id)) return false;
    const presence = readDefinitionPresence(id);
    if (presence === 'unreadable') unreadable.add(id);
    return presence === 'absent';
  };

  // Drain durable pending-detach markers from edits/deletes whose daemon
  // removal did not complete before an outage or desktop restart (CAN-9910).
  await flushPendingPipelinePackageDetaches(signal, open);

  for (const install of await listPackageInstalls()) {
    const id = install.localPipelineId;
    if (open.has(id)) continue;
    if (absent(id)) {
      // A bundled definition keeps its install; a user copy shadows it.
      if (getStoredPipelineIndexEntry(id, 'bundled') === null)
        await removePackageInstall(id, install);
      continue;
    }
    if (unreadable.has(id)) continue;
    const text = getStoredPipelineText(id);
    if (
      text.success &&
      text.data !== undefined &&
      hashPipelinePackageYaml(text.data) !== install.pipelineContentHash
    ) {
      signal.throwIfAborted();
      await removePackageInstall(id, install);
    }
  }

  const metadataIds = await userPipelineLocalMetadataIds();
  if (metadataIds === null) throw new Error('Workflow owners are unreadable.');
  for (const id of metadataIds) {
    if (
      !isDefinitionOwnerInFlight(id) &&
      absent(id) &&
      deleteUserPipelineLocalMetadata(id) === 'unreadable'
    )
      unreadable.add(id);
  }

  signal.throwIfAborted();
  await prunePipelinePreferenceSelections((entries) => {
    let changed = false;
    for (const [key, entry] of Object.entries(entries)) {
      if (signal.aborted) return changed;
      if (!key.startsWith(STORED_USER_PREFIX)) continue;
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !('plugin_collections' in entry)
      )
        continue;
      if (!absent(key.slice(STORED_USER_PREFIX.length))) continue;
      Reflect.deleteProperty(entry, 'plugin_collections');
      changed = true;
    }
    return changed;
  }, 'electron_main');

  signal.throwIfAborted();
  const ledger = await readSharedItemSubscriptionLedger();
  for (const install of ledger.installs)
    if (install.kind === 'pipeline')
      for (const localId of install.localIds)
        if (absent(localId))
          recordSharedItemLocalUninstall({ kind: 'pipeline', localId });

  notifyDesktopInventoryChanged(['pipelines']);
  if (unreadable.size > 0)
    throw new Error(
      `${unreadable.size} workflow${unreadable.size === 1 ? '' : 's'} could not be read, so their records were kept.`,
    );
}

/*
 * A reconcile runs alone: the checks and effects of writes wait for it, and
 * it waits for those in flight. The daemon asks for no write's check while
 * its reconcile request is pending, but it stops waiting at the deadline or
 * a withdrawal; until this side's pass has stopped too, no edit, delete or
 * copy can be checked, so none can commit under it.
 */
let reconciling: Promise<void> | null = null;
let requestsInFlight = 0;
const requestsDone: (() => void)[] = [];

async function besideOtherRequests<T>(run: () => Promise<T>): Promise<T> {
  while (reconciling) await reconciling;
  requestsInFlight += 1;
  try {
    return await run();
  } finally {
    requestsInFlight -= 1;
    if (requestsInFlight === 0)
      for (const done of requestsDone.splice(0)) done();
  }
}

async function alone(run: () => Promise<void>): Promise<void> {
  while (reconciling) await reconciling;
  const turn = (async (): Promise<void> => {
    if (requestsInFlight > 0)
      await new Promise<void>((done) => requestsDone.push(done));
    await run();
  })();
  // Every later caller waits while this is set, so nothing else replaces it.
  const ended = (): void => {
    reconciling = null;
  };
  reconciling = turn.then(ended, ended);
  return turn;
}

/**
 * Finishes the package install of a resent copy this app sent (CAN-7590):
 * carried over when a crash or an older build left the copy without it,
 * taken back when the source no longer holds the bytes it pins. Answers the
 * pin the copy's record holds now. A key this app holds no registration
 * for, as for another client's copy, is refused.
 */
async function finishCopy(
  action: Extract<DefinitionAction, { action: 'owner.definition.effects' }>,
): Promise<CopyPin> {
  const { origin, definitionId, ownerKey } = action;
  if (!origin || definitionId === null || ownerKey === undefined)
    throw new Error("A copy's finish names the copy, its source and its key.");
  if (
    pendingDefinitionOwner(ownerKey) === undefined &&
    !isOwnerlessDefinitionWrite(ownerKey)
  )
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      'This app did not send this workflow copy, so it was not finished.',
    );
  if (origin.source !== 'user' && origin.source !== 'bundled') return undefined;
  if (!(await packageInstallOf(origin.definitionId))) return undefined;
  const held = await packageInstallOf(definitionId);
  if (held && holdsPinnedBytes(definitionId, held.pipelineContentHash))
    return {
      definitionId: origin.definitionId,
      contentHash: held.pipelineContentHash,
    };
  await copyPackageInstall(origin.definitionId, definitionId);
  const record = await packageInstallOf(definitionId);
  if (!record) {
    if (!(await packageInstallOf(origin.definitionId))) return undefined;
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      'The workflow copy lost its package install while it was finished.',
    );
  }
  if (!holdsPinnedBytes(origin.definitionId, record.pipelineContentHash)) {
    await removePackageInstall(definitionId, record);
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      PACKAGE_MOVED,
    );
  }
  return {
    definitionId: origin.definitionId,
    contentHash: record.pipelineContentHash,
  };
}

/** One definition owner request, answered (CAN-7522). */
export async function answerDaemonDefinitionOwnerRequest(
  request: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  const action = request.request;
  if (action.action === 'owner.definition.precheck')
    return {
      result: await besideOtherRequests(() => precheck(action, signal)),
    };
  if (action.action === 'owner.definition.effects') {
    if (action.op === 'reconcile')
      await alone(() => applyEffects(action, signal));
    else if (action.phase === 'finish') {
      const pinned = await besideOtherRequests(() => finishCopy(action));
      return {
        result: {
          status: 'owner',
          value: { kind: 'definition.effects', ...(pinned && { pinned }) },
        },
      };
    } else await besideOtherRequests(() => applyEffects(action, signal));
    return { result: EFFECTS_APPLIED };
  }
  // The daemon's reads of what only main reads (CAN-9910).
  if (
    action.action === 'owner.definition.sources' ||
    action.action === 'owner.definition.visibility'
  ) {
    const { answerDaemonDefinitionOwnerRead } =
      await import('./daemon-definition-owner-reads');
    return { result: await answerDaemonDefinitionOwnerRead(action, signal) };
  }
  return {
    result: {
      status: 'failure',
      failureReason: null,
      message: 'This app does not answer that request for workflows.',
      outputs: {},
    },
  };
}

/** Answers the definitions' owner requests from now on; set once. */
export function registerDaemonDefinitionOwnerRequests(): void {
  setDaemonPipelineOwnerScopeHandler(
    'core:pipeline-definitions',
    answerDaemonDefinitionOwnerRequest,
  );
}
