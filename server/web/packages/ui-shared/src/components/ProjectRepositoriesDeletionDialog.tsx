'use client';

import { useId, useState, type JSX } from 'react';
import type { ManagedFolderReview } from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import { PROJECT_DELETION_ARCHIVES } from '../lib/project-deletion-discard-copy';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import {
  ConfirmDialog,
  type ConfirmDialogErrorProps,
} from '../primitives/ConfirmDialog';
import { TextInput } from '../primitives/Field';
import { FormField } from '../primitives/FormField';

export const PROJECT_REPOSITORIES_DELETION_DIALOG_TEST_ID =
  'project-repositories-deletion-dialog';

interface ProjectRepositoriesDeletionDialogBaseProps {
  readonly projectName: string;
  readonly review: ManagedFolderReview | null;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onRetryCheck: () => void;
  readonly onCancel: () => void;
}

export type ProjectRepositoriesDeletionDialogProps =
  ProjectRepositoriesDeletionDialogBaseProps & ConfirmDialogErrorProps;

function consequence({ repositories, search }: ManagedFolderReview): string {
  if (repositories.length === 0)
    return "This project's folder couldn't be fully checked for Git repositories. Any in it are deleted with the project, including work you haven't pushed. This can't be undone.";
  return repositories.length === 1
    ? `This Git repository is deleted with the project, including work you haven't pushed. This can't be undone.${search === 'complete' ? '' : UNFINISHED}`
    : `These ${repositories.length} Git repositories are deleted with the project, including work you haven't pushed. This can't be undone.${search === 'complete' ? '' : UNFINISHED}`;
}

function comparableName(name: string): string {
  return name.normalize('NFC').replace(/\s+/g, ' ').trim();
}

const UNNAMED_PHRASE = 'delete';

const UNFINISHED =
  " The folder couldn't be fully checked, so there may be more.";

export function ProjectRepositoriesDeletionDialog({
  projectName,
  review,
  busy,
  onConfirm,
  onRetryCheck,
  onCancel,
  ...errorProps
}: ProjectRepositoriesDeletionDialogProps): JSX.Element {
  const [typedName, setTypedName] = useState('');
  const inputId = useId();
  const testId = PROJECT_REPOSITORIES_DELETION_DIALOG_TEST_ID;
  const found = review?.repositories.length ?? 0;
  const checkFailed = !review && !!errorProps.errorMessage;
  const comparableProjectName = comparableName(projectName);
  const nameMatches =
    comparableName(typedName) === (comparableProjectName || UNNAMED_PHRASE);
  return (
    <ConfirmDialog
      dataTestId={testId}
      confirmTestId={`${testId}-confirm`}
      cancelTestId={`${testId}-cancel`}
      title={
        <>
          Delete project{' '}
          <span className={REPLAY_MASK_CLASS}>“{projectName}”</span>
          {found === 0
            ? ''
            : found === 1
              ? ' and its repository'
              : ' and its repositories'}
          ?
        </>
      }
      message={
        review ? (
          <div className="flex flex-col gap-2">
            <p>
              {consequence(review)} {PROJECT_DELETION_ARCHIVES}
            </p>
            {found > 0 ? (
              <ul
                className="flex max-h-40 flex-col gap-1 overflow-y-auto"
                data-testid={`${testId}-repositories`}
              >
                {review.repositories.map(({ path }) => (
                  <li
                    key={path}
                    className={`${REPLAY_BLOCK_CLASS} text-xs wrap-anywhere select-text fg-primary${path === '.' ? '' : ' font-mono'}`}
                  >
                    {path === '.' ? 'The project folder itself' : path}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : checkFailed ? null : (
          "Checking the project's folder for Git repositories…"
        )
      }
      confirmLabel={
        checkFailed
          ? 'Try again'
          : found === 0
            ? 'Delete project'
            : found === 1
              ? 'Delete project and repository'
              : 'Delete project and repositories'
      }
      busyLabel="Deleting…"
      busy={busy}
      destructive={!checkFailed}
      confirmDisabled={!checkFailed && (!review || !nameMatches)}
      {...errorProps}
      onConfirm={checkFailed ? onRetryCheck : onConfirm}
      onCancel={onCancel}
    >
      {review ? (
        <FormField
          id={inputId}
          label={comparableProjectName ? 'Project name' : 'Confirmation'}
          description={
            comparableProjectName
              ? "Type the project's name to confirm."
              : `Type “${UNNAMED_PHRASE}” to confirm.`
          }
        >
          <TextInput
            id={inputId}
            value={typedName}
            disabled={busy}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(event) => setTypedName(event.target.value)}
            data-testid={`${testId}-name`}
          />
        </FormField>
      ) : null}
    </ConfirmDialog>
  );
}
