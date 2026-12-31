import { useState, type JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';

export interface OrgProjectRelationshipActions {
  dismiss: () => Promise<void>;
  view: () => Promise<void>;
}
interface OrgProjectRelationshipNoticeProps {
  actions: OrgProjectRelationshipActions;
  onSetupSeparately: () => void;
}
export function OrgProjectRelationshipNotice({
  actions,
  onSetupSeparately,
}: OrgProjectRelationshipNoticeProps): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const perform = (action: () => Promise<void>): void => {
    setPending(true);
    setError(null);
    void action()
      .catch((): void => setError('Could not update repository relationship'))
      .finally((): void => setPending(false));
  };
  return (
    <Notice
      data-testid="org-project-relationship-notice"
      role="none"
      actionsPlacement="below"
      detail={error ?? undefined}
      announceDetail
      actions={
        <>
          <NoticeButton
            disabled={pending}
            onClick={(): void => perform(actions.dismiss)}
          >
            Dismiss
          </NoticeButton>
          <NoticeButton disabled={pending} onClick={onSetupSeparately}>
            Set up separately
          </NoticeButton>
          <NoticeButton
            disabled={pending}
            onClick={(): void => perform(actions.view)}
          >
            View organization project
          </NoticeButton>
        </>
      }
    >
      You already have this repository in Personal
    </Notice>
  );
}
