import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  OrgProjectRelationshipNotice,
  type OrgProjectRelationshipActions,
} from './OrgProjectRelationshipNotice';
import {
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
  type RefObject,
  type JSX,
} from 'react';
import {
  Button,
  ProjectCloneDestination,
  DialogModal,
  ProjectRepositorySummary,
  Stack,
} from '@canopy/ui-shared/components';
import type {
  OrgProjectPlaceholderState,
  OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import { CHAT_LABEL } from '@canopy/protocol';
import { useOrgCloneDestination } from './useOrgCloneDestination';
import { ORG_PROJECT_STATE_TEXT } from './orgProjectStateText';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';

interface OrgProjectSetupDialogProps {
  relationship?: OrgProjectRelationshipActions;
  project: OrgProjectSummary;
  state?: OrgProjectPlaceholderState;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  unfinished?: boolean;
  onStart: (projectId: string, destinationRoot?: string) => Promise<void>;
  onStartFromFolder: (projectId: string, path: string) => Promise<void>;
  onClose: () => void;
}

export function OrgProjectSetupDialog({
  project,
  relationship,
  state = 'ready-to-set-up',
  restoreFocusRef,
  unfinished = false,
  onStart,
  onStartFromFolder,
  onClose,
}: OrgProjectSetupDialogProps): JSX.Element {
  const [separate, setSeparate] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const pending = useRef(false);
  const closed = useRef(false);
  const [error, setError] = useState<InlineFailure | null>(null);
  const canStart = state === 'ready-to-set-up' && !unfinished;
  const cowork = project.kind === 'COWORK';
  const withoutRepository = cowork === false && project.repository === null;
  const canChooseFolder = state === 'choose-folder' && !unfinished;
  const folder = useOrgCloneDestination(
    canStart && !cowork && !withoutRepository,
  );
  const { destination } = folder;
  const latestEligibility = useRef(false);
  useLayoutEffect((): void => {
    latestEligibility.current =
      project.capabilities.use &&
      (canChooseFolder ||
        (canStart && (cowork || Boolean(project.repository))));
  }, [
    canStart,
    canChooseFolder,
    cowork,
    project.repository,
    project.capabilities.use,
  ]);
  const close = (): void => {
    closed.current = true;
    onClose();
  };
  useCurrentUiStateReporter('orgProjectSetup.modal', {
    open: true,
    projectId: project.id,
    name: project.name,
    state,
    kind: project.kind,
    canStart:
      canStart &&
      (cowork ||
        (!folder.busy && Boolean(destination) && Boolean(project.repository))),
  });
  useEffect((): (() => void) => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const perform = async (action: () => Promise<void>): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && !closed.current)
        setError(inlineFailure(appError, "Couldn't set up the project."));
    } finally {
      pending.current = false;
      if (!closed.current) setSubmitting(false);
    }
  };
  return (
    <DialogModal
      title={
        canStart && !cowork ? `Clone ${project.name}` : `Add ${project.name}`
      }
      maxWidth="md"
      headerBorder={false}
      footer={
        <>
          <Button
            size="compact"
            variant="secondary"
            data-testid="org-project-setup-cancel"
            onClick={close}
          >
            Cancel
          </Button>
          {canStart && (
            <Button
              size="compact"
              variant="primary"
              data-testid="org-project-setup-start"
              disabled={
                submitting ||
                (!cowork &&
                  (folder.busy || !destination || !project.repository))
              }
              onClick={(): void => {
                void perform(async (): Promise<void> => {
                  if (closed.current || !latestEligibility.current) return;
                  await onStart(project.id, cowork ? undefined : destination);
                  if (!closed.current) close();
                });
              }}
            >
              {cowork ? 'Add project' : 'Clone'}
            </Button>
          )}
          {canChooseFolder && (
            <Button
              size="compact"
              variant="primary"
              disabled={submitting}
              data-testid="org-project-setup-choose-folder"
              onClick={(): void => {
                void perform(async (): Promise<void> => {
                  const selected = await window.api.browseForRepo();
                  if (selected === null) return;
                  if (closed.current || !latestEligibility.current) return;
                  await onStartFromFolder(project.id, selected.path);
                  if (!closed.current) close();
                });
              }}
            >
              Add folder
            </Button>
          )}
        </>
      }
      dataTestId="org-project-setup-dialog"
      onClose={close}
      trapFocus
      restoreFocusRef={restoreFocusRef}
      closeOnBackdrop
      closeOnEscape
      showCloseButton
    >
      <Stack gap="group">
        {relationship && separate === false && (
          <OrgProjectRelationshipNotice
            actions={relationship}
            onSetupSeparately={(): void => setSeparate(true)}
          />
        )}
        {!cowork && project.repository && (
          <Stack gap="inline">
            <ProjectRepositorySummary
              repositories={
                project.topology === 'multi-repo'
                  ? (project.repositories ?? [])
                  : [project.repository]
              }
            />
            {canStart && (
              <ProjectCloneDestination
                testId="org-project-setup-destination"
                destination={destination}
                disabled={folder.busy || submitting}
                chooseDestination={() => {
                  setError(null);
                  void folder.chooseDestination();
                }}
              />
            )}
          </Stack>
        )}
        {cowork ? (
          <p
            className="text-s fg-secondary"
            data-testid="org-project-setup-cowork-disclosure"
          >
            {`Creates an empty ${CHAT_LABEL} project on this computer. Chats stay on this computer.`}
          </p>
        ) : withoutRepository ? (
          state === 'choose-folder' && (
            <p
              className="text-s fg-secondary"
              data-testid="org-project-setup-folder-disclosure"
            >
              This project has no GitHub repository to clone. Choose its folder
              on this computer. Its files stay where they are.
            </p>
          )
        ) : (
          canStart && (
            <p className="text-xs fg-secondary">
              {project.repository?.defaultBranch
                ? `Clone the ${project.repository.defaultBranch} branch with your Git credentials. `
                : 'Clone with your Git credentials. '}
              No scripts run until you open a task.
            </p>
          )
        )}
        {state !== 'ready-to-set-up' && state !== 'choose-folder' && (
          <p role="status" className="text-s fg-secondary">
            {ORG_PROJECT_STATE_TEXT[state]}
          </p>
        )}
        <DesktopErrorBanner
          errorSource="org-project-setup-dialog"
          className=""
          error={error?.error ?? (folder.error || undefined)}
          {...(error?.details === undefined ? {} : { details: error.details })}
        />
      </Stack>
    </DialogModal>
  );
}
