import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  AutomationManageOwnership,
  AutomationManageViewer,
} from '@canopy/core-runtime/node/automation/module';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  readReceipts,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  NO_RECEIPTS,
  belongsReader,
  destinationOf,
  otherAccountUsedDataRoot,
  type ScheduleOwnershipScope,
} from './automation-schedule-ownership';
import {
  createDaemonDefinitionVisibility,
  readSignedInViewer,
  type DaemonDefinitionVisibilityOptions,
  type SignedInViewer,
} from './pipeline-definition-visibility';
import type { PersonalOrgLinkResolver } from './telemetry-sync/data-root-readers';

export type DaemonScheduleOwnershipOptions = Pick<
  DaemonDefinitionVisibilityOptions,
  'dataRoot' | 'workspaceContext' | 'account'
> & { readonly personalOrgLink: PersonalOrgLinkResolver };

const loggedOut = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'Log in on this computer to manage its schedules.',
    retry: { kind: 'never' },
  });

const viewerUnknown = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't tell which account and organization this computer is using. Try again.",
    retry: { kind: 'never' },
  });

function scheduleViewer(viewer: SignedInViewer): ScheduleOwnershipScope {
  const { stored, account, context, savedContext } = viewer;
  if (viewer.fence === null || stored.status !== 'ok') throw viewerUnknown();
  const accountId = stored.entry?.accountId;
  if (!accountId || stored.credentialRefused === true) throw loggedOut();
  if (account.status !== 'ok' || context === null) throw viewerUnknown();
  const organizations = account.entry?.organizations;
  if (organizations === undefined && savedContext?.kind === 'organization')
    throw viewerUnknown();
  if (
    context.kind === 'organization' &&
    organizations?.some(
      ({ id }) => id.toLowerCase() === context.organizationId.toLowerCase(),
    ) !== true
  )
    throw viewerUnknown();
  return { accountId, context };
}

const sameViewer = (
  left: ScheduleOwnershipScope,
  right: ScheduleOwnershipScope,
): boolean =>
  left.accountId === right.accountId &&
  serializeWorkspaceContext(left.context) ===
    serializeWorkspaceContext(right.context);

export function createDaemonScheduleOwnership(
  options: DaemonScheduleOwnershipOptions,
): AutomationManageOwnership {
  const { dataRoot } = options;
  const visibility = createDaemonDefinitionVisibility(options);
  const readViewer = async (): Promise<ScheduleOwnershipScope> =>
    scheduleViewer(await readSignedInViewer(options));

  const ownedBy = async (
    viewer: ScheduleOwnershipScope,
    activities: readonly unknown[],
    only: string | undefined,
  ): Promise<ReadonlySet<string>> => {
    const records = activities.flatMap((row) =>
      isRecord(row) && typeof row.id === 'string'
        ? [{ ...row, id: row.id }]
        : [],
    );
    const receipts = await readReceipts(
      join(dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME),
    ).catch(() => null);
    if (receipts === null) return new Set();
    const belongs = belongsReader(
      options,
      viewer,
      receipts,
      await otherAccountUsedDataRoot(
        dataRoot,
        viewer.accountId,
        receipts,
        records,
      ),
    );
    const owned = new Set<string>();
    const hidden = new Set<string>();
    for (const record of records) {
      if (only !== undefined && record.id !== only) continue;
      ((await belongs(record)) === 'ours' ? owned : hidden).add(record.id);
    }
    return new Set([...owned].filter((id) => !hidden.has(id)));
  };

  return {
    changed: viewerUnknown,
    viewer: async (signal): Promise<AutomationManageViewer> => {
      signal.throwIfAborted();
      const viewer = await readViewer();
      return {
        accountId: viewer.accountId,
        executionContext: serializeWorkspaceContext(viewer.context),
        owned: (activities, id) => ownedBy(viewer, activities, id),
        creates: (action, executionContext) =>
          belongsReader(
            options,
            viewer,
            NO_RECEIPTS,
            false,
          )({
            id: 'candidate',
            action,
            createdByAccountId: viewer.accountId,
            executionContext:
              executionContext ??
              (destinationOf(action).kind === 'none'
                ? serializeWorkspaceContext(viewer.context)
                : undefined),
          }),
        workflows: async (pipelineIds) => {
          const { visible, omitted } = await visibility(
            pipelineIds.map((definitionId) => ({
              source: 'user',
              definitionId,
            })),
            {},
          );
          return { own: new Set(visible.keys()), undecided: omitted };
        },
        current: async () =>
          readViewer().then(
            (now) => sameViewer(now, viewer),
            () => false,
          ),
      };
    },
  };
}
