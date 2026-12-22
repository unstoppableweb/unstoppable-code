import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  findLocalInstallReceipt,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  decideAccountResourceContext,
  type ResourceContextAccount,
  type ResourceContextInput,
} from '@canopy/core-runtime/node/workspace/resource-context-guard';
import type {
  AutomationSharedSaveImpactResult,
  CoreWorkspaceContextSnapshot,
} from '@canopy/protocol/canopy-core';
import type { InstallReceipt } from '@canopy/protocol/install-receipt';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  readResourceContextAccount,
  resourceContextPolicy as policy,
} from './resource-context-ports';

/*
 * CAN-9910 W623: `pipelines:shared-update-impact` on core-daemon. Before a
 * publisher saves shared workflow `remoteId`, the editor asks which
 * schedules the save would affect:
 *  - `installed`: a schedule that runs the shared workflow at an install pin;
 *  - `shared`: a schedule this device shared whose hosted copy runs it. A
 *    share that can't be read can't prove it unaffected, so it counts.
 * The schedules are the daemon's committed automations; each linked share
 * is read under the daemon's cloud account. A schedule the selected
 * workspace context can't see is named only once per kind, as
 * `Another workflow`, so a save still asks first without naming it.
 *
 * Main ran the same context check and, for an installed share, also
 * refreshed its install receipt. That refresh is not this read's job: the
 * receipts are read here, never written, and main's list and install paths
 * keep refreshing them. Whatever this check cannot decide (custody behind
 * the synced account, an unreadable receipt, a share read that failed) hides
 * the name, never shows it.
 */

/** The fields of a stored schedule the impact reads (automations.json). */
export interface SaveImpactActivity {
  readonly id: string;
  readonly name: string;
  readonly action: Record<string, unknown>;
  readonly remoteId?: string;
  readonly installedFrom?: {
    readonly sourceKind?: string;
    readonly remoteId?: string;
  };
  readonly publicInstallContext?: unknown;
}

/** A share's detail, as far as the impact reads it. */
export interface SaveImpactShareDetail {
  readonly owner?: unknown;
  readonly automation: Record<string, unknown>;
}

/**
 * The selected context's view: whether one schedule is visible in it. Built
 * once per read; `settle` refuses the read if the selection or account moved
 * while it was made (main's snapshot fence).
 */
export interface SaveImpactVisibility {
  visible(
    activity: SaveImpactActivity,
    share: (remoteId: string) => Promise<SaveImpactShareDetail>,
  ): Promise<boolean>;
  settle(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/** One stored schedule, or null for a row the impact can't read. */
export function readSaveImpactActivity(
  raw: unknown,
): SaveImpactActivity | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id);
  if (!id || !isRecord(raw.action)) return null;
  const remoteId = isRecord(raw.remote) ? text(raw.remote.remoteId) : undefined;
  const installedFrom = isRecord(raw.installedFrom)
    ? {
        ...(text(raw.installedFrom.sourceKind) && {
          sourceKind: text(raw.installedFrom.sourceKind),
        }),
        ...(text(raw.installedFrom.remoteId) && {
          remoteId: text(raw.installedFrom.remoteId),
        }),
      }
    : undefined;
  return {
    id,
    name: typeof raw.name === 'string' ? raw.name : '',
    action: raw.action,
    ...(remoteId && { remoteId }),
    ...(installedFrom && { installedFrom }),
    ...(raw.publicInstallContext !== undefined && {
      publicInstallContext: raw.publicInstallContext,
    }),
  };
}

function pinsSharedWorkflow(
  activity: SaveImpactActivity,
  remoteId: string,
): boolean {
  const { action } = activity;
  const shared = isRecord(action.sharedPipeline)
    ? action.sharedPipeline
    : undefined;
  return (
    action.type === 'worktree_pipeline' &&
    action.pipelineSource === 'shared' &&
    shared?.remoteId === remoteId &&
    Boolean(shared.installPin)
  );
}

function shareRunsWorkflow(
  detail: SaveImpactShareDetail,
  remoteId: string,
): boolean {
  const action = isRecord(detail.automation.action)
    ? detail.automation.action
    : undefined;
  const pipeline =
    action && isRecord(action.pipeline) ? action.pipeline : undefined;
  return (
    action?.type === 'worktree_pipeline' &&
    pipeline?.source === 'shared' &&
    pipeline.remoteId === remoteId
  );
}

/** Share reads in flight at once for one impact read. */
export const SHARE_READ_CONCURRENCY = 8;

/** Runs at most `max` tasks at once, in the order they were asked for. */
function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    // A finished task hands its slot straight to the next waiter.
    if (active >= max)
      await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

/**
 * The impact rows, in schedule order: pinned installs first, then shared
 * schedules (main listed the shared ones as their reads settled).
 */
export async function computeSharedSaveImpact(input: {
  readonly remoteId: string;
  readonly activities: readonly SaveImpactActivity[];
  readonly share: (remoteId: string) => Promise<SaveImpactShareDetail>;
  /** Null: no workspace context policy applies, every schedule is visible. */
  readonly visibility: SaveImpactVisibility | null;
  /** A cancelled read fails as cancelled, never as affected or hidden rows. */
  readonly signal?: AbortSignal;
}): Promise<AutomationSharedSaveImpactResult> {
  const { remoteId, activities, visibility, signal } = input;
  const rethrowIfAborted = (error: unknown): void => {
    if (signal?.aborted) throw error;
  };
  // One read per share for the impact and the context check, at most
  // SHARE_READ_CONCURRENCY at a time.
  const reads = new Map<string, Promise<SaveImpactShareDetail>>();
  const limit = createLimiter(SHARE_READ_CONCURRENCY);
  const share = (id: string): Promise<SaveImpactShareDetail> => {
    let read = reads.get(id);
    if (!read) {
      read = limit(() => input.share(id));
      reads.set(id, read);
    }
    return read;
  };
  const visible = (activity: SaveImpactActivity): Promise<boolean> =>
    visibility
      ? visibility.visible(activity, share).catch((error: unknown) => {
          rethrowIfAborted(error);
          return false;
        })
      : Promise.resolve(true);

  const installed = activities.filter((activity) =>
    pinsSharedWorkflow(activity, remoteId),
  );
  const linked = await Promise.all(
    activities.map(async (activity): Promise<boolean> => {
      if (!activity.remoteId) return false;
      try {
        return shareRunsWorkflow(await share(activity.remoteId), remoteId);
      } catch (error) {
        rethrowIfAborted(error);
        // A failed lookup cannot prove the shared automation is unaffected.
        return true;
      }
    }),
  );
  const shared = activities.filter((_activity, index) => linked[index]);
  const rows: AutomationSharedSaveImpactResult['automations'] = [];
  const hiddenKinds = new Set<'shared' | 'installed'>();
  for (const [kind, impacted] of [
    ['installed', installed],
    ['shared', shared],
  ] as const) {
    const seen = await Promise.all(impacted.map(visible));
    impacted.forEach((activity, index) => {
      if (seen[index]) {
        rows.push({ id: activity.id, name: activity.name, kind });
        return;
      }
      if (hiddenKinds.has(kind)) return;
      hiddenKinds.add(kind);
      rows.push({ id: `hidden-${kind}`, name: 'Another workflow', kind });
    });
  }
  await visibility?.settle();
  return { automations: rows };
}

/** The daemon's committed schedules; a missing file has none. */
export async function readCommittedSaveImpactActivities(
  dataRoot: string,
): Promise<SaveImpactActivity[]> {
  let raw: string;
  try {
    raw = await readFile(join(dataRoot, 'automations.json'), 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return [];
    throw unreadable(error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw unreadable(error);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.activities))
    throw unreadable();
  return parsed.activities.flatMap((row: unknown) => {
    const activity = readSaveImpactActivity(row);
    return activity ? [activity] : [];
  });
}

function unreadable(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.automation.shared.failed',
      message: 'Automation storage is unavailable.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

/** Main's `publicInstallOwner` (automations/activity-owner.ts). */
function publicInstallOwner(activity: SaveImpactActivity): unknown {
  if (activity.publicInstallContext === undefined)
    return { shareScope: 'private' };
  const context =
    typeof activity.publicInstallContext === 'string'
      ? parseWorkspaceContext(activity.publicInstallContext)
      : null;
  if (!context) return undefined;
  return context.kind === 'organization'
    ? { type: 'organization', id: context.organizationId, name: null }
    : { shareScope: 'private' };
}

export interface SaveImpactVisibilityPorts {
  readonly context: Pick<
    DaemonWorkspaceContextStore,
    'get' | 'organizationProjectsAvailable' | 'accountId'
  >;
  readonly account: () => Promise<ResourceContextAccount>;
  /** The read-only install receipt lookup; throws on an unreadable file. */
  readonly findReceipt: (
    localId: string,
  ) => Promise<{ accountId: string; receipt: InstallReceipt } | undefined>;
}

function contextMoved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.automation.shared.failed',
    message: 'The workspace context changed while the impact was read.',
    retry: { kind: 'never' },
  });
}

/**
 * Main's foreground check of each schedule (`assertAutomationContext` with
 * no caller context) over the daemon's workspace context, custody and the
 * install receipts main writes. Null while the policy plane is off
 * (no organization projects): every schedule is visible, as in main.
 */
export async function beginSaveImpactVisibility(
  ports: SaveImpactVisibilityPorts,
): Promise<SaveImpactVisibility | null> {
  if (!ports.context.organizationProjectsAvailable()) return null;
  const before: CoreWorkspaceContextSnapshot = await ports.context.get();
  const unavailable = { status: 'unavailable', entry: null } as const;
  const account = await ports.account().catch(() => unavailable);
  // Until the context and custody hold the account main synced, nothing is
  // known to be visible: every name stays hidden.
  const decided =
    before.accountEpoch !== 0 &&
    account.status === 'ok' &&
    (account.entry?.accountId ?? null) === ports.context.accountId();
  const accountId = account.entry?.accountId ?? undefined;
  const allows = (
    resource: ResourceContextInput<InstallReceipt>['resource'],
  ): boolean =>
    decideAccountResourceContext(
      policy,
      { resource, invocation: { mode: 'foreground', context: before.context } },
      account,
      before.context,
      false,
    ).allow;
  return {
    async visible(activity, share): Promise<boolean> {
      if (!decided) return false;
      const sourceKind = activity.installedFrom?.sourceKind;
      // Public and curated installs belong to the context they were
      // installed in.
      if (sourceKind === 'public' || sourceKind === 'curated')
        return allows({ owner: publicInstallOwner(activity) });
      // main's assertInstalledResourceContext: a receipt is provenance,
      // never a grant, so its share is read again.
      const binding = await ports.findReceipt(activity.id);
      if (!binding) {
        if (!allows({ owner: { type: 'user', id: 'local', name: null } }))
          return false;
      } else {
        if (!accountId || binding.accountId !== accountId) return false;
        const detail = await share(binding.receipt.remoteId);
        if (!allows({ owner: detail.owner, provenance: binding.receipt }))
          return false;
      }
      // Main also reads the share the schedule was installed from, whose
      // owner must be in the selected context.
      const from = activity.installedFrom?.remoteId;
      if (!from) return true;
      return allows({ owner: (await share(from)).owner });
    },
    async settle(): Promise<void> {
      const after = await ports.context.get();
      if (
        after.accountEpoch !== before.accountEpoch ||
        after.revision !== before.revision ||
        !isSameWorkspaceContext(after.context, before.context)
      )
        throw contextMoved();
    },
  };
}

/** Without a workspace context nothing is known to be visible. */
export const hiddenSaveImpactVisibility: SaveImpactVisibility = {
  visible: () => Promise.resolve(false),
  settle: () => Promise.resolve(),
};

/** The daemon's ports for {@link beginSaveImpactVisibility}. */
export function daemonSaveImpactVisibilityPorts(options: {
  readonly context: SaveImpactVisibilityPorts['context'];
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly dataRoot: string;
}): SaveImpactVisibilityPorts {
  const receipts = join(options.dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME);
  return {
    context: options.context,
    account: () => readResourceContextAccount(options.cloudAccount),
    findReceipt: (localId) =>
      findLocalInstallReceipt(receipts, 'automations', localId),
  };
}

/**
 * The daemon's `saveImpact` ports for `createDaemonAutomationSharedModule`:
 * its committed schedules and, with a workspace context, the selected
 * context's view (without one, nothing is known to be visible).
 */
export function daemonSaveImpactPorts(options: {
  readonly dataRoot: string;
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly context: SaveImpactVisibilityPorts['context'] | undefined;
}): {
  readonly activities: () => Promise<readonly SaveImpactActivity[]>;
  readonly visibility: () => Promise<SaveImpactVisibility | null>;
} {
  const { dataRoot, cloudAccount, context } = options;
  return {
    activities: () => readCommittedSaveImpactActivities(dataRoot),
    visibility: async () =>
      context
        ? beginSaveImpactVisibility(
            daemonSaveImpactVisibilityPorts({
              context,
              cloudAccount,
              dataRoot,
            }),
          )
        : hiddenSaveImpactVisibility,
  };
}
