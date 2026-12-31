import { useMemo, type JSX, type ReactNode } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { PipelineInfo } from '@canopy/protocol/pipelines';
import { workflowWebhookWorkflowKey } from '@canopy/protocol/workflow-webhooks';
import type { WorkflowWebhookRecentRun } from '@canopy/protocol/settings/account-workflow-webhooks';
import { SettingsHostProvider } from '@canopy/ui-app/settings/host';
import { WorkflowWebhooks } from '@canopy/ui-app/settings/webhook';
import type { PipelineTriggerWebhooks } from '@canopy/ui-app/workflows';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import { useDesktopStandaloneSettingsHost } from '@/components/settings/hosted/DesktopSettingsHost';
import { DesktopMessagingAppsProvider } from '@/components/settings/hosted/DesktopMessagingAppsSettings';

/**
 * A saved workflow's exact webhook identity, as the computer's catalog
 * names it: a library workflow by its saved ID, a repository workflow by its
 * project, repository and file. Null for a workflow a webhook can't run
 * (bundled, curated, a live share), which says why instead.
 */
export function workflowTriggerWebhookKey(
  info: PipelineInfo,
  project: { readonly projectId: string; readonly repoId?: string } | null,
): string | null {
  if (info.source === 'user')
    return workflowWebhookWorkflowKey({ source: 'user', pipelineId: info.id });
  if (info.source === 'project' && project !== null && info.filePath) {
    const fileName = info.filePath.split(/[\\/]/).pop() ?? '';
    return workflowWebhookWorkflowKey({
      source: 'project',
      pipelineId: info.id,
      projectId: project.projectId,
      ...(project.repoId === undefined ? {} : { repoId: project.repoId }),
      fileName,
    });
  }
  return null;
}

function blockedReason(
  info: PipelineInfo,
  key: string | null,
  manual: boolean,
  dirty: boolean,
): string | undefined {
  if (key === null)
    return info.source === 'shared'
      ? 'A shared workflow runs from a webhook as a reviewed local copy. Install it first.'
      : 'Only workflows saved in your library or a project can be started by a webhook.';
  if (!manual)
    return 'Webhooks start a workflow through its Manual trigger, which this workflow has none of. Adding a webhook never adds one.';
  if (dirty)
    return 'Webhooks run the saved version. Save your changes before adding or reviewing one.';
  return undefined;
}

function WorkflowTriggerWebhookRows({
  client,
  accountId,
  workflow,
  onOpenRun,
  children,
}: {
  readonly client: AccountOrganizationSettingsClient;
  readonly accountId: string;
  readonly workflow: { readonly key: string; readonly name: string };
  readonly onOpenRun: (run: WorkflowWebhookRecentRun) => void;
  readonly children: (rows: ReactNode | null) => ReactNode;
}): JSX.Element {
  const host = useDesktopStandaloneSettingsHost(client);
  return (
    <SettingsHostProvider host={host}>
      <DesktopMessagingAppsProvider>
        <WorkflowWebhooks
          userId={accountId}
          workflow={workflow}
          onOpenRun={onOpenRun}
        >
          {(part) =>
            children(
              part.available ? (
                <>
                  {part.rows}
                  {part.overlays}
                </>
              ) : null,
            )
          }
        </WorkflowWebhooks>
      </DesktopMessagingAppsProvider>
    </SettingsHostProvider>
  );
}

/**
 * The Webhooks section of a saved workflow's Trigger tab on desktop: the
 * shared Workflow webhooks rows for this exact workflow, on every visible
 * computer, through the standalone settings host. Absent without the hosted
 * settings client (signed out, or a host without account settings); the
 * shared rows hide themselves where workflow webhooks aren't offered.
 */
export function WorkflowTriggerWebhooks({
  info,
  project,
  manual,
  dirty,
  onOpenRun,
  children,
}: {
  readonly info: PipelineInfo;
  readonly project: {
    readonly projectId: string;
    readonly repoId?: string;
  } | null;
  readonly manual: boolean;
  readonly dirty: boolean;
  readonly onOpenRun: (run: WorkflowWebhookRecentRun) => void;
  readonly children: (
    webhooks: PipelineTriggerWebhooks | undefined,
  ) => ReactNode;
}): JSX.Element {
  const canopy = useOptionalCanopyClient();
  const accountId = useCanopyCloudAccountId();
  const client =
    canopy?.capabilities.accountOrganizationSettings === true
      ? (canopy.settings ?? null)
      : null;
  const key = workflowTriggerWebhookKey(info, project);
  const reason = blockedReason(info, key, manual, dirty);
  const workflow = useMemo(
    () => (key === null ? null : { key, name: info.name }),
    [info.name, key],
  );
  if (
    client === null ||
    accountId === null ||
    accountId === '' ||
    workflow === null
  )
    return <>{children(undefined)}</>;
  return (
    <WorkflowTriggerWebhookRows
      client={client}
      accountId={accountId}
      workflow={workflow}
      onOpenRun={onOpenRun}
    >
      {(rows) =>
        children(
          rows === null
            ? undefined
            : {
                rows,
                ...(reason === undefined ? {} : { blockedReason: reason }),
              },
        )
      }
    </WorkflowTriggerWebhookRows>
  );
}
