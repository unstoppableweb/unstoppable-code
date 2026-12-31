import { useMemo, useRef, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  MultiRepoSidebarItem,
  SingleRepoSidebarItem,
  WorkspaceOwnerBinding,
} from '@canopy/desktop-shared/types';
import {
  POSTHOG_REPLAY_BLOCK_CLASS,
  POSTHOG_REPLAY_MASK_CLASS,
} from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { useIssueTrackerOffers } from '@/hooks/useIssueTrackerOffers';
import {
  createDesktopProjectLocalSetup,
  projectLocalSetupKey,
} from '@/lib/projectLocalSetup';
import { ProjectSetupPanel } from '@canopy/ui-app/capability/project-setup/ProjectSetupPanel';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';

const REPLAY_PRIVACY = {
  blockClassName: POSTHOG_REPLAY_BLOCK_CLASS,
  maskClassName: POSTHOG_REPLAY_MASK_CLASS,
} as const;

function useProjectSetupClient(): AccountOrganizationSettingsClient | null {
  const client = useOptionalCanopyClient();
  return client?.capabilities.accountOrganizationSettings === true
    ? (client.settings ?? null)
    : null;
}

export function useShowsProjectSharedSetup(
  owner: WorkspaceOwnerBinding | undefined,
): boolean {
  const client = useProjectSetupClient();
  return client !== null && owner?.type === 'organization';
}

export function ProjectSharedSetupPage({
  workspace,
  onClose,
}: {
  workspace: SingleRepoSidebarItem | MultiRepoSidebarItem;
  onClose: () => void;
}): JSX.Element | null {
  const client = useProjectSetupClient();
  const latest = useRef(workspace);
  latest.current = workspace;
  const close = useRef(onClose);
  close.current = onClose;
  const key = projectLocalSetupKey(workspace);
  const localSetup = useMemo(
    () =>
      createDesktopProjectLocalSetup(
        () => latest.current,
        () => close.current(),
      ),
    [key],
  );
  const agentsAndPipelinesEnabled = useCanopyOrgProjectsEnabled();
  const issueTrackerOffers = useIssueTrackerOffers();
  const owner = workspace.owner;
  if (client === null || owner?.type !== 'organization') return null;
  return (
    <ProjectSetupPanel
      client={client}
      projectId={owner.projectId}
      localSetup={localSetup}
      privacy={REPLAY_PRIVACY}
      agentsAndPipelinesEnabled={agentsAndPipelinesEnabled}
      openSignIn={openAuthenticatedCloudPage}
      issueTrackerOffers={issueTrackerOffers}
    />
  );
}
