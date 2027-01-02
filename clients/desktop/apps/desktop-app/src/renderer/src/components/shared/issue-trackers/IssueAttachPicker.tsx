import { useCallback, useMemo, type JSX } from 'react';
import {
  isKnownIssueTrackerProviderId,
  type IssueTrackerIssueSummary,
} from '@canopy/protocol/issue-trackers';
import { IssuePickerModal } from '@canopy/ui-app/issue-trackers';
import { useIssueTrackerAvailability } from '@/hooks/useIssueTrackerAvailability';
import {
  isLinkIntoTrackers,
  openIssueTrackerSettings,
  searchProjectIssueTrackers,
} from '@/lib/issueTrackers';

export interface IssueAttachPickerProps {
  projectId: string | null;
  onSelect: (issue: IssueTrackerIssueSummary) => void;
  onClose: () => void;
  ownerDocument?: Document;
}

export function IssueAttachPicker({
  projectId,
  onSelect,
  onClose,
  ownerDocument,
}: IssueAttachPickerProps): JSX.Element {
  const availability = useIssueTrackerAvailability(projectId);
  const { needsConnection, openable } = availability;
  const providers = useMemo(() => {
    const listed = availability.providers.filter(
      (entry) => entry.available || entry.tokenPresent,
    );
    return (listed.length > 0 ? listed : availability.providers).map(
      (entry) => entry.provider,
    );
  }, [availability.providers]);
  const trackerCount = availability.providers.length;
  const search = useCallback(
    (query: string) =>
      searchProjectIssueTrackers(query, { projectId, trackerCount }),
    [projectId, trackerCount],
  );
  const acceptsLink = useMemo(
    () =>
      openable.length === 0
        ? undefined
        : (query: string): boolean => isLinkIntoTrackers(query, openable),
    [openable],
  );
  return (
    <IssuePickerModal
      providers={providers}
      search={search}
      onSelect={onSelect}
      onClose={onClose}
      needsConnection={needsConnection !== null}
      {...(acceptsLink === undefined ? {} : { acceptsLink })}
      {...(needsConnection !== null &&
      isKnownIssueTrackerProviderId(needsConnection.id)
        ? {
            onConnect: (): void => {
              onClose();
              openIssueTrackerSettings(needsConnection.id);
            },
          }
        : {})}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
    />
  );
}
