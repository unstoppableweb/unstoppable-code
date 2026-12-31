import { basename, join } from 'node:path';
import type { CloudAccountAuthority } from '@canopy/core-runtime/node/cloud-account/daemon';
import type { OrgProjectCatalogService } from '@canopy/core-runtime/node/org-projects/catalog-service';
import type { PipelineNoAppOwner } from '@canopy/core-runtime/node/pipeline/host';
import type { W5CommitEventSource } from '@canopy/core-runtime/node/w5/commit-events';
import type { RecordedWorkOwnership } from '@canopy/core-runtime/node/agent/host-requests';
import type {
  DaemonDefinitionVisibility,
  DaemonDefinitionVisibilityReader,
} from '@canopy/core-runtime/node/pipeline/daemon';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  findLocalInstallReceipt,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import {
  readPersistedWorkspaceSelection,
  type DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  decideAccountResourceContext,
  type ResourceContextAccount,
  type ResourceContextInput,
} from '@canopy/core-runtime/node/workspace/resource-context-guard';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  serializeWorkspaceContext,
  PERSONAL_WORKSPACE_CONTEXT,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { createDaemonWorkOwnershipReader } from './daemon-work-ownership';
import { createDaemonPipelineLocalMetadataStore } from './pipeline-local-metadata';
import {
  resourceContextPolicy,
  type WorkAccount,
} from './resource-context-ports';

export interface DaemonDefinitionVisibilityOptions {
  readonly dataRoot: string;
  readonly workspaceContext: () =>
    | Pick<DaemonWorkspaceContextStore, 'hold' | 'isCurrent'>
    | undefined;
  readonly account: () => Promise<WorkAccount>;
  readonly workOwnership?: (
    workspaceId: string,
  ) => Promise<RecordedWorkOwnership>;
}

export function createWorkAccessGuard(options: {
  readonly workspaceContext: DaemonDefinitionVisibilityOptions['workspaceContext'];
  readonly authority?: Pick<
    CloudAccountAuthority,
    'onAccountChanged' | 'onCustodyInvalidated'
  >;
  readonly catalog?: Pick<OrgProjectCatalogService, 'subscribe'>;
  readonly events?: Pick<W5CommitEventSource, 'observe'>;
  readonly linkRevision?: () => number | null;
}): NonNullable<PipelineNoAppOwner['guardAccess']> {
  const accessTimeoutMs = 10 * 60_000;
  return async (signal, check) => {
    let invalid = false;
    const invalidate = (): void => {
      invalid = true;
    };
    const off: Array<() => void> = [];
    let expire: () => void;
    const stopped = new Promise<'expired'>((resolve) => {
      expire = (): void => resolve('expired');
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      invalid = true;
      dispose();
      expire();
    };
    const dispose = (): void => {
      clearTimeout(timer);
      timer = undefined;
      signal.removeEventListener('abort', stop);
      for (const unsubscribe of off.splice(0)) unsubscribe();
    };
    try {
      const { authority, catalog, events } = options;
      if (authority) {
        off.push(authority.onAccountChanged(invalidate));
        if (authority.onCustodyInvalidated)
          off.push(authority.onCustodyInvalidated(invalidate));
      }
      let selectedCatalog: string | undefined;
      if (catalog)
        off.push(
          catalog.subscribe((snapshot) => {
            if (
              !snapshot ||
              selectedCatalog === undefined ||
              snapshot.context === selectedCatalog
            )
              invalidate();
          }),
        );
      if (events)
        off.push(
          events.observe((change) => {
            if (
              change.kind === 'invalidated' ||
              change.request.files.some(
                (file) => basename(file.path) === 'workspace.json',
              )
            )
              invalidate();
          }),
        );
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) {
        stop();
        return () => 'expired' as const;
      }
      timer = setTimeout(stop, accessTimeoutMs);
      timer.unref?.();
      const links = options.linkRevision?.();
      const held = await Promise.race([
        options.workspaceContext()?.hold((current) => Promise.resolve(current)),
        stopped,
      ]);
      if (held === 'expired' || timer === undefined)
        return () => 'expired' as const;
      if (held?.snapshot.context.kind === 'organization')
        selectedCatalog = serializeWorkspaceContext(held.snapshot.context);
      const result = await Promise.race([check(), stopped]);
      if (result === 'expired') return () => 'expired' as const;
      return (): boolean | 'expired' => {
        try {
          if (timer === undefined) return 'expired';
          const store = options.workspaceContext();
          return (
            !signal.aborted &&
            !invalid &&
            links !== null &&
            links === options.linkRevision?.() &&
            (held ? store?.isCurrent(held) === true : store === undefined)
          );
        } finally {
          dispose();
        }
      };
    } catch (error) {
      dispose();
      throw error;
    }
  };
}

export interface SignedInViewer {
  readonly account: WorkAccount;
  readonly stored: WorkAccount;
  readonly context: WorkspaceContext | null;
  readonly savedContext: WorkspaceContext | null;
  readonly fence: string | null;
}

type Verdict = 'shown' | 'hidden' | 'unknown';

const UNAVAILABLE: WorkAccount = {
  status: 'unavailable',
  entry: null,
};

export async function readSignedInViewer(
  options: Pick<
    DaemonDefinitionVisibilityOptions,
    'dataRoot' | 'workspaceContext' | 'account'
  >,
  needsSelection = true,
): Promise<SignedInViewer> {
  const held = await options
    .workspaceContext()
    ?.hold((current) => Promise.resolve(current));
  const synced = held !== undefined && held.snapshot.accountEpoch !== 0;
  let read = await options.account().catch(() => UNAVAILABLE);
  const lookupId = read.entry?.accountId;
  let saved: WorkspaceContext | null | undefined;
  if (needsSelection && !synced && lookupId) {
    saved = await readPersistedWorkspaceSelection(
      options.dataRoot,
      lookupId,
    ).catch(() => undefined);
    read = await options.account().catch(() => UNAVAILABLE);
  }
  const store = options.workspaceContext();
  if (held ? !store?.isCurrent(held) : store !== undefined)
    return {
      account: UNAVAILABLE,
      stored: read,
      context: null,
      savedContext: null,
      fence: null,
    };
  const accountId = read.entry?.accountId ?? null;
  const account =
    held?.accountUnavailable ||
    (synced && held.accountId !== accountId) ||
    (lookupId ?? null) !== accountId
      ? UNAVAILABLE
      : read;
  const viewer = (context: WorkspaceContext | null): SignedInViewer => ({
    account,
    stored: read,
    context,
    savedContext: synced ? held.snapshot.context : (saved ?? null),
    fence: JSON.stringify([
      read,
      context,
      held?.instanceId,
      held?.snapshot.accountEpoch,
      held?.snapshot.revision,
    ]),
  });
  if (!needsSelection || account.status !== 'ok') return viewer(null);
  if (synced) return viewer(held.snapshot.context);
  if (accountId === null) return viewer(PERSONAL_WORKSPACE_CONTEXT);
  if (saved === undefined) return viewer(null);
  const member =
    saved?.kind === 'organization' &&
    account.entry?.organizations?.some(
      ({ id }) => id.toLowerCase() === saved.organizationId.toLowerCase(),
    ) === true;
  return viewer(member ? saved : PERSONAL_WORKSPACE_CONTEXT);
}

async function targetOf(
  options: DaemonDefinitionVisibilityOptions,
  workspaceId: string,
): Promise<ResourceContextInput['target'] | undefined> {
  const read =
    options.workOwnership ??
    createDaemonWorkOwnershipReader({
      dataRoot: options.dataRoot,
      workspaceContext: options.workspaceContext,
    });
  const owner = await read(workspaceId).catch(() => null);
  if (owner?.kind === 'personal')
    return { workspaceOwner: PERSONAL_WORKSPACE_CONTEXT };
  if (owner?.kind === 'organization')
    return {
      workspaceOwner: {
        kind: 'organization',
        organizationId: owner.organizationId,
      },
    };
  return undefined;
}

function resourceOf(owner: WorkspaceContext): { owner: unknown } {
  return {
    owner:
      owner.kind === 'organization'
        ? { type: 'organization', id: owner.organizationId, name: null }
        : { type: 'user', id: 'local', name: null },
  };
}

function decide(
  viewer: SignedInViewer,
  context: WorkspaceContext,
  owner: WorkspaceContext,
  target: ResourceContextInput['target'],
): Verdict {
  if (owner.kind === 'organization') {
    const { entry, status, credentialRefused } = viewer.account;
    if (status !== 'ok') return 'unknown';
    if (credentialRefused || !entry) return 'hidden';
    if (!entry.accountId || entry.organizations === undefined) return 'unknown';
  }
  const decision = decideAccountResourceContext(
    resourceContextPolicy,
    {
      resource: resourceOf(owner),
      ...(target && { target }),
      invocation: { mode: 'foreground', context },
    },
    viewer.account,
    context,
    false,
  );
  if (decision.allow) return 'shown';
  return viewer.account.status === 'ok' ? 'hidden' : 'unknown';
}

export async function canAccessWorkOwner(
  options: DaemonDefinitionVisibilityOptions,
  owner: RecordedWorkOwnership,
): Promise<boolean | undefined> {
  if (owner.kind === 'personal') return true;
  if (owner.kind === 'unknown') return false;
  const viewer = await readSignedInViewer(options, false);
  const access = decide(viewer, owner, owner, undefined);
  return access === 'unknown' ? undefined : access === 'shown';
}

export function createDaemonDefinitionVisibility(
  options: DaemonDefinitionVisibilityOptions,
): DaemonDefinitionVisibilityReader {
  const metadata = createDaemonPipelineLocalMetadataStore(options.dataRoot);
  const receipts = join(options.dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME);

  const savedOwner = (
    entry: Readonly<Record<string, unknown>> | undefined,
  ): WorkspaceContext | null | undefined => {
    const owner = entry?.owner;
    if (owner === undefined) return null;
    return typeof owner === 'string'
      ? (parseWorkspaceContext(owner) ?? undefined)
      : undefined;
  };

  const installed = async (
    definitionId: string,
    account: ResourceContextAccount,
  ): Promise<Verdict> => {
    try {
      const found = await findLocalInstallReceipt(
        receipts,
        'pipelines',
        definitionId,
      );
      if (!found) return 'shown';
      return account.status !== 'ok' ||
        found.accountId === account.entry?.accountId
        ? 'unknown'
        : 'hidden';
    } catch {
      return 'unknown';
    }
  };

  return async (definitions, scope): Promise<DaemonDefinitionVisibility> => {
    const viewer = await readSignedInViewer(options);
    const { context } = viewer;
    const target =
      scope.workspaceId === undefined
        ? undefined
        : await targetOf(options, scope.workspaceId);
    const targetUnknown =
      scope.workspaceId !== undefined && target === undefined;
    const file = metadata.read();
    const visible = new Map<string, string | null>();
    let omitted = false;
    for (const { source, definitionId } of definitions) {
      if (source !== 'user') {
        if (
          context === null ||
          targetUnknown ||
          decide(viewer, context, PERSONAL_WORKSPACE_CONTEXT, target) !==
            'hidden'
        )
          visible.set(definitionId, null);
        continue;
      }
      const saved =
        file.unreadable === true
          ? undefined
          : savedOwner(file.entries[metadata.userPipelineKey(definitionId)]);
      const rowOwner = saved ?? PERSONAL_WORKSPACE_CONTEXT;
      const rowContext =
        context ??
        (scope.workspaceId === undefined && rowOwner.kind === 'personal'
          ? PERSONAL_WORKSPACE_CONTEXT
          : null);
      let verdict: Verdict = 'unknown';
      if (saved !== undefined && rowContext !== null && !targetUnknown) {
        verdict = await installed(definitionId, viewer.account);
        if (verdict === 'shown')
          verdict = decide(viewer, rowContext, rowOwner, target);
      }
      if (verdict === 'shown')
        visible.set(
          definitionId,
          saved === null || saved === undefined
            ? null
            : saved.kind === 'personal'
              ? 'personal'
              : `org:${saved.organizationId}`,
        );
      else if (verdict === 'unknown') omitted = true;
    }
    const after = await readSignedInViewer(options);
    const moved =
      after.fence === null ||
      after.fence !== viewer.fence ||
      (viewer.context !== null &&
        after.context !== null &&
        !isSameWorkspaceContext(viewer.context, after.context));
    if (!moved) return { visible, omitted };
    return {
      visible: new Map(
        definitions.flatMap(({ source, definitionId }) =>
          source === 'user' ? [] : [[definitionId, null] as const],
        ),
      ),
      omitted: definitions.some(({ source }) => source === 'user'),
    };
  };
}
