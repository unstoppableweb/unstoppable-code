import type { JSX } from 'react';
import type { OrgMemberFolderInspection } from '@canopy/desktop-shared/types';
import { Notice, NoticeButton, TRYING_AGAIN_LABEL } from '@canopy/ui-shared';
import { DesktopRestartAppAction } from '@/components/shared/DesktopRestartAppAction';
import { brandText } from '@/lib/brand';
import {
  orgCloneRefusalRemedy,
  orgCreateFolderRefusalText,
  type OrgCreateFolderCheck,
} from '@/lib/orgCreateProject';

interface AddOrgProjectRecovery {
  readonly title?: string;
  readonly recovery?: 'restart_app';
}

export type AddOrgProjectCreateError =
  | ({
      readonly kind: 'failed';
      readonly message: string;
    } & AddOrgProjectRecovery)
  | { readonly kind: 'limit-reached'; readonly message: string }
  | ({
      readonly kind: 'setup-failed';
      readonly message: string;
    } & AddOrgProjectRecovery);

export function OrgProjectOwnershipNotice({
  organizationName,
  requiresActivitySharing,
}: {
  readonly organizationName: string;
  readonly requiresActivitySharing: boolean;
}): JSX.Element | null {
  if (!requiresActivitySharing) return null;
  return (
    <Notice data-testid="add-workspace-org-notice">
      {`${organizationName} requires your chats here to sync to ${brandText.appName} Cloud, where ${organizationName} can see them.`}
    </Notice>
  );
}

export function OrgProjectCreateErrorNotice({
  error,
}: {
  readonly error: AddOrgProjectCreateError;
}): JSX.Element {
  const recovery = error.kind === 'limit-reached' ? undefined : error;
  return (
    <Notice
      errorSource="add-workspace-org-error"
      data-testid="add-workspace-org-error"
      data-error-kind={error.kind}
      intent={error.kind === 'limit-reached' ? 'attention' : 'destructive'}
      {...(recovery?.title === undefined ? {} : { title: recovery.title })}
      {...(recovery?.recovery === 'restart_app'
        ? { actions: <DesktopRestartAppAction /> }
        : {})}
    >
      {error.message}
    </Notice>
  );
}

export function OrgCloneRefusalNotice({
  organizationName,
  inspection,
  busy,
  checking,
  onChooseFolder,
  onCheckAgain,
}: {
  readonly organizationName: string;
  readonly inspection: Extract<OrgMemberFolderInspection, { kind: 'refused' }>;
  readonly busy: boolean;
  readonly checking: boolean;
  readonly onChooseFolder: () => void;
  readonly onCheckAgain: () => void;
}): JSX.Element {
  const remedy = orgCloneRefusalRemedy(inspection.reason);
  return (
    <Notice
      intent="attention"
      data-testid="add-workspace-org-folder-kind"
      data-folder-kind="refused"
      data-refusal-reason={inspection.reason}
      {...(remedy === null
        ? {}
        : {
            actions: (
              <NoticeButton
                variant="primary"
                data-testid={
                  remedy === 'choose-folder'
                    ? 'add-workspace-org-clone-choose-folder'
                    : 'add-workspace-org-clone-check-again'
                }
                busy={checking}
                busyLabel={TRYING_AGAIN_LABEL}
                aria-disabled={busy || undefined}
                onClick={
                  remedy === 'choose-folder' ? onChooseFolder : onCheckAgain
                }
              >
                {remedy === 'choose-folder'
                  ? 'Choose another folder'
                  : 'Try again'}
              </NoticeButton>
            ),
          })}
    >
      {orgCreateFolderRefusalText(
        inspection.reason,
        organizationName,
        inspection.repositories,
      )}
    </Notice>
  );
}

export function OrgFolderOutcome({
  organizationName,
  folderCheck,
  personalProjectName,
}: {
  readonly organizationName: string;
  readonly folderCheck: OrgCreateFolderCheck;
  readonly personalProjectName: string | null;
}): JSX.Element | null {
  if (folderCheck.status === 'checking')
    return (
      <p
        role="status"
        className="text-xs fg-secondary"
        data-testid="add-workspace-org-folder-kind"
        data-folder-kind="checking"
      >
        Checking this folder…
      </p>
    );
  const { inspection } = folderCheck;
  if (inspection.kind === 'cowork') return null;
  if (inspection.kind === 'refused')
    return (
      <Notice
        className=""
        intent="attention"
        data-testid="add-workspace-org-folder-kind"
        data-folder-kind="refused"
        data-refusal-reason={inspection.reason}
      >
        {orgCreateFolderRefusalText(
          inspection.reason,
          organizationName,
          inspection.repositories,
        )}
      </Notice>
    );
  if (inspection.kind === 'multi-repo')
    return inspection.personalWorkspaceId === undefined ? null : (
      <Notice
        className=""
        data-testid="add-workspace-org-folder-kind"
        data-folder-kind="personal"
      >
        {`Your Personal project${personalProjectName === null ? '' : ` ${personalProjectName}`} moves to ${organizationName}. You can move it back.`}
      </Notice>
    );
  const linked =
    inspection.target === 'new'
      ? null
      : `This folder is already in ${organizationName} as ${inspection.target.projectName}.`;
  if (inspection.personalWorkspaceId !== undefined) {
    const moves = `Your Personal project${personalProjectName === null ? '' : ` ${personalProjectName}`} moves to ${organizationName}. You can move it back.`;
    return (
      <Notice
        className=""
        data-testid="add-workspace-org-folder-kind"
        data-folder-kind="personal"
      >
        {linked === null ? moves : `${linked} ${moves}`}
      </Notice>
    );
  }
  if (linked !== null)
    return (
      <Notice
        className=""
        data-testid="add-workspace-org-folder-kind"
        data-folder-kind="linked"
      >
        {`${linked} It'll be linked, not copied.`}
      </Notice>
    );
  return null;
}
