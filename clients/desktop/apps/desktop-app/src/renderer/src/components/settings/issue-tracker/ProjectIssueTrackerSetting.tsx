import { useRef, useState, type JSX } from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import { IssueTrackerChoiceRow } from '@canopy/ui-app/issue-trackers';
import { Surface, type SettingsRowFailure } from '@canopy/ui-shared/components';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import { useIssueTrackerOffers } from '@/hooks/useIssueTrackerOffers';
import { useProjectIssueTracker } from '@/lib/projectIssueTracker';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  issueTrackerSaveFailure,
  type ProjectIssueTrackerDraft,
} from './useProjectIssueTrackerDraft';

interface ProjectIssueTrackerSettingProps {
  project: Pick<SidebarItem, 'id' | 'owner'>;
  surface: 'row' | 'card';
  draft?: ProjectIssueTrackerDraft;
  providers?: readonly IssueTrackerProviderDescriptor[];
}

export function ProjectIssueTrackerSetting({
  project,
  surface,
  draft,
  providers,
}: ProjectIssueTrackerSettingProps): JSX.Element | null {
  const offers = useIssueTrackerOffers(providers);
  const saved = useProjectIssueTracker(project.id);
  const setWorkspaceIssueTracker = useProjectsStore(
    (s) => s.setWorkspaceIssueTracker,
  );
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<SettingsRowFailure | null>(null);
  const latestSaveRef = useRef(0);
  const save = async (next: IssueTrackerConnection | null): Promise<void> => {
    const attempt = ++latestSaveRef.current;
    setSaving(true);
    setFailure(null);
    try {
      await setWorkspaceIssueTracker(project.id, next);
    } catch (error) {
      const appError = toAppError(resolveClientAppError(error));
      if (latestSaveRef.current === attempt)
        setFailure(issueTrackerSaveFailure(appError, () => void save(next)));
    } finally {
      if (latestSaveRef.current === attempt) setSaving(false);
    }
  };
  if (offers.length === 0 || project.owner?.type === 'organization')
    return null;
  const row = (
    <IssueTrackerChoiceRow
      id="project-issue-tracker"
      value={draft ? draft.value : saved}
      offers={offers}
      defaultLabel="Automatic"
      description="Where this project looks up issues. Automatic uses the trackers you’ve connected."
      onChange={draft ? draft.setValue : (next): void => void save(next)}
      busy={saving}
      failure={draft ? draft.failure : failure}
    />
  );
  return surface === 'row' ? (
    row
  ) : (
    <Surface variant="outline" padding="default">
      {row}
    </Surface>
  );
}
