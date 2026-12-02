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

/**
 * What the Add project dialog says, in an organization, around the options it
 * shares with Personal (CAN-3453, CAN-3534): who the project will belong to,
 * what a chosen folder becomes, and what went wrong with the last create.
 * Presentational: the dialog owns the draft, the folder check and the create.
 */

/**
 * A failure only a relaunch can recover (CAN-7137): the catalog's title leads,
 * its description follows as `message`, and the notice offers Restart app.
 */
interface AddOrgProjectRecovery {
  readonly title?: string;
  readonly recovery?: 'restart_app';
}

/** What went wrong with the last create, as the dialog shows it. */
export type AddOrgProjectCreateError =
  /** Nothing was created; the fields stay editable. */
  | ({
      readonly kind: 'failed';
      readonly message: string;
    } & AddOrgProjectRecovery)
  /** The per-member cap: the create action stays disabled, with no Try again. */
  | { readonly kind: 'limit-reached'; readonly message: string }
  /**
   * The project exists in the organization but not on this computer. The
   * fields lock and Try again only sets up that same project.
   */
  | ({
      readonly kind: 'setup-failed';
      readonly message: string;
    } & AddOrgProjectRecovery);

/**
 * Shown above every option that makes a project the organization owns, only
 * when the organization requires chat sync: the dialog title already names the
 * organization, and a new project starts private to its member (CAN-3909).
 * Project privacy and the transcript sync are separate, so neither is called
 * "sharing" here.
 */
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

/**
 * A refused clone on Remote (CAN-8418), in place of Clone and add: cloning
 * again would only offer the same copy back. Its action keeps the clone and
 * either picks another download folder or checks the same copy again. It
 * stays up while that check runs.
 */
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
  /** Try again is checking the same copy. */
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
                // Keeps focus on the button through Try again, so a refusal
                // that comes back finds it where the member left it.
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

/**
 * The chosen folder's check, and any outcome the member should know before it
 * is added: a Personal project that moves, a link to a project the
 * organization already has, or a refusal.
 */
export function OrgFolderOutcome({
  organizationName,
  folderCheck,
  personalProjectName,
}: {
  readonly organizationName: string;
  readonly folderCheck: OrgCreateFolderCheck;
  /** The Personal project on the chosen folder, when the sidebar knows its name. */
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
  // A folder without a repository is a routine Cowork project.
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
  // A multi-repo project only needs saying when it moves a Personal one.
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
  // Moving a Personal project is the consequential part, so it is said before
  // the project is added whether or not the folder also links to an existing
  // project.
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
  // A routine outcome is what the option already says a git repository
  // becomes, and it is added on pick, so there is nothing more to say.
  return null;
}
