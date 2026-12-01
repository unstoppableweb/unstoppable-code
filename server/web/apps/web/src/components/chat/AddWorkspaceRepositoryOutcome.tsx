'use client';

// ---------------------------------------------------------------------------
// What Add project shows once a repository project exists but is not set up
// yet (REG-3021): its setup is still running (`pending`), or it stopped
// (`failed-with-workspace`). The project is never created again here: the
// view reads its stored setup through `useCloudRepositorySetup` (only while
// the page is visible, bounded), offers Check again and, only when the server
// says it can help, Retry setup, and always Open project settings, where the
// same recovery lives. READY closes the dialog and lands on the project.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState, type JSX } from 'react';
import {
  Button,
  LoadingSpinner,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import type {
  CloudRepositorySourceInput,
  CloudWorkspaceRepositoryDto,
} from '@/lib/cloud/cloud-repository-contracts';
import type { GitHubCloudConnectionController } from '@/components/github-cloud/use-github-cloud-connection';
import {
  isGitHubCloudConnectionChangedCode,
  type AddWorkspaceRepositorySubmission,
} from './AddWorkspaceCloudGitSource';
import type { AddProjectCloudGit } from './add-project-param';
import { clearRepositoryCreateDraft } from './cloud-repository-create-draft';
import {
  CLOUD_REPOSITORY_SETUP_COPY,
  type CloudRepositoryCreateHost,
  type CloudWorkspaceCreateFailure,
  type CloudWorkspaceCreateOutcome,
} from './cloud-workspace-create-payload';
import {
  useCloudRepositorySetup,
  type CloudRepositorySetupController,
} from './use-cloud-repository-setup';
import { usePageVisible } from './use-page-visible';
import {
  CloudRepositorySetupButtons,
  setupOffersCheck,
} from './CloudRepositorySetupButtons';
import { linkedRepositoriesSummary } from './cloud-workspace-repository-presentation';

/** A repository project the create answered with, before it is set up. */
export type AddWorkspaceRepositoryOutcomeState =
  | {
      readonly kind: 'pending';
      readonly workspaceId: string;
      readonly repository: CloudWorkspaceRepositoryDto | null;
      readonly retryAfterSeconds: number | null;
    }
  | {
      readonly kind: 'failed-with-workspace';
      readonly workspaceId: string;
      readonly failure: CloudWorkspaceCreateFailure;
    };

/** What a repository create's answer does to the dialog (B2's model). */
export type RepositoryCreateStep =
  /** READY (or an older host's success): close. */
  | { readonly kind: 'close' }
  /** An older host's failure message. */
  | { readonly kind: 'message'; readonly message: string }
  /** The project exists but is not set up: show its setup state. */
  | {
      readonly kind: 'outcome';
      readonly outcome: AddWorkspaceRepositoryOutcomeState;
    }
  /** Nothing was created: show why, with its recovery. */
  | { readonly kind: 'failure'; readonly failure: CloudWorkspaceCreateFailure };

export function repositoryCreateStep(
  result: string | null | CloudWorkspaceCreateOutcome,
): RepositoryCreateStep {
  if (result === null) return { kind: 'close' };
  if (typeof result === 'string') return { kind: 'message', message: result };
  switch (result.kind) {
    case 'ready':
      return { kind: 'close' };
    case 'pending':
      return {
        kind: 'outcome',
        outcome: {
          kind: 'pending',
          workspaceId: result.workspaceId,
          repository: result.repository,
          retryAfterSeconds: result.retryAfterSeconds,
        },
      };
    case 'failed-with-workspace':
      return {
        kind: 'outcome',
        outcome: {
          kind: 'failed-with-workspace',
          workspaceId: result.workspaceId,
          failure: result.failure,
        },
      };
    case 'failed-before-workspace':
      return { kind: 'failure', failure: result.failure };
  }
}

export interface UseAddWorkspaceRepositoryCreateOptions {
  /** Cloud Git's entry; the account's draft is released on completion. */
  readonly cloudGit: AddProjectCloudGit | undefined;
  /** The dialog's one controller, checked again when a create met a changed connection. */
  readonly controller: GitHubCloudConnectionController | null;
  readonly onClose: () => void;
  readonly setSubmitting: (submitting: boolean) => void;
  /** Shows (or, with null, clears) a message on the destination's error line. */
  readonly onMessage: (message: string | null) => void;
}

export interface AddWorkspaceRepositoryCreate {
  /** The project the create made and is still setting up, or null. */
  readonly outcome: AddWorkspaceRepositoryOutcomeState | null;
  /** Why the last create made nothing, with its recovery; or null. */
  readonly failure: CloudWorkspaceCreateFailure | null;
  readonly clearFailure: () => void;
  /** Sends one create through the host (never with a Blueprint) and settles it. */
  readonly submit: (
    create: (
      name: string,
      blueprint: undefined,
      repository: CloudRepositorySourceInput,
    ) => Promise<string | null | CloudWorkspaceCreateOutcome>,
    submission: AddWorkspaceRepositorySubmission,
  ) => Promise<void>;
}

/**
 * One repository create from Add project and what its answer does to the
 * dialog: READY releases the draft and closes; a project not set up yet shows
 * its setup; a create that made nothing keeps the form with the reason. Never
 * sent twice by itself.
 */
export function useAddWorkspaceRepositoryCreate({
  cloudGit,
  controller,
  onClose,
  setSubmitting,
  onMessage,
}: UseAddWorkspaceRepositoryCreateOptions): AddWorkspaceRepositoryCreate {
  const [outcome, setOutcome] =
    useState<AddWorkspaceRepositoryOutcomeState | null>(null);
  const [failure, setFailure] = useState<CloudWorkspaceCreateFailure | null>(
    null,
  );

  const settle = (
    result: string | null | CloudWorkspaceCreateOutcome,
  ): void => {
    const step = repositoryCreateStep(result);
    switch (step.kind) {
      case 'close':
        // Completion releases the request before the dialog closes, so
        // closing never keeps a finished claim (B1); the host already landed.
        if (cloudGit !== undefined) clearRepositoryCreateDraft(cloudGit.userId);
        onClose();
        return;
      case 'message':
        onMessage(step.message);
        return;
      case 'outcome':
        setOutcome(step.outcome);
        return;
      case 'failure':
        setFailure(step.failure);
        // The connection changed under the create: let the Connect step say
        // what to do (Reconnect, Install) after one fresh check.
        if (isGitHubCloudConnectionChangedCode(step.failure.code)) {
          void controller?.verify();
        }
    }
  };

  return {
    outcome,
    failure,
    clearFailure: () => setFailure(null),
    submit: async (create, submission) => {
      setSubmitting(true);
      setFailure(null);
      onMessage(null);
      try {
        settle(await create(submission.name, undefined, submission.repository));
      } catch (cause) {
        onMessage(
          cause instanceof Error && cause.message.trim()
            ? cause.message
            : 'Unable to create the project.',
        );
      } finally {
        setSubmitting(false);
      }
    },
  };
}

/** How the setup state reads in the dialog. */
interface OutcomeView {
  /** A failure to show as the state itself (setup stopped). */
  readonly failure: CloudWorkspaceCreateFailure | null;
  /** Setup is running: the spinner shows. */
  readonly running: boolean;
  /** The bounded wait ended: Check again (and maybe Retry setup). */
  readonly stalled: boolean;
  /** A failed Check again or Retry setup, said under the pending state. */
  readonly detail: string | undefined;
  readonly offerCheck: boolean;
}

function describeOutcome(
  outcome: AddWorkspaceRepositoryOutcomeState,
  setup: CloudRepositorySetupController,
): OutcomeView {
  // Until its stored setup is read, a failed create is shown as it failed.
  const answered =
    outcome.kind === 'failed-with-workspace' && setup.phase === 'loading'
      ? outcome.failure
      : null;
  const failure = setup.failure ?? answered;
  const running =
    (setup.phase === 'loading' && answered === null) ||
    setup.phase === 'pending';
  const stalled = setup.phase === 'stalled';
  return {
    failure: running || stalled ? null : failure,
    running,
    stalled,
    detail: stalled && failure !== null ? failure.message : undefined,
    offerCheck: setupOffersCheck(setup.phase),
  };
}

interface OutcomeActionsProps {
  readonly workspaceId: string;
  readonly setup: CloudRepositorySetupController;
  readonly host: CloudRepositoryCreateHost | undefined;
  readonly offerCheck: boolean;
}

/** Open project settings always; Check again and Retry setup when they help. */
function OutcomeActions({
  workspaceId,
  setup,
  host,
  offerCheck,
}: OutcomeActionsProps): JSX.Element {
  return (
    <>
      {host ? (
        <NoticeButton
          variant="secondary"
          data-testid="chat-add-workspace-open-settings"
          onClick={() => host.openSettings(workspaceId)}
        >
          {CLOUD_REPOSITORY_SETUP_COPY.openSettings}
        </NoticeButton>
      ) : null}
      <CloudRepositorySetupButtons
        setup={setup}
        offerCheck={offerCheck}
        testIdPrefix="chat-add-workspace"
      />
    </>
  );
}

export interface AddWorkspaceRepositoryOutcomeProps {
  readonly userKey: string;
  readonly outcome: AddWorkspaceRepositoryOutcomeState;
  readonly host: CloudRepositoryCreateHost | undefined;
  /** Setup reached READY: the dialog closes and the host lands on it. */
  readonly onReady: (workspaceId: string) => void;
  readonly onClose: () => void;
}

export function AddWorkspaceRepositoryOutcome({
  userKey,
  outcome,
  host,
  onReady,
  onClose,
}: AddWorkspaceRepositoryOutcomeProps): JSX.Element {
  const visible = usePageVisible();
  const { workspaceId } = outcome;
  const pending = outcome.kind === 'pending' ? outcome : null;
  const setup = useCloudRepositorySetup({
    webCore: host?.webCore ?? null,
    userKey,
    workspaceId,
    // A failure reads its stored state first; a pending answer is known.
    initial: pending?.repository ?? null,
    retryAfterSeconds: pending?.retryAfterSeconds ?? null,
    active: visible,
    onReady: () => onReady(workspaceId),
  });

  // The form this replaced held focus; keep it inside the dialog.
  const regionRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    regionRef.current?.focus();
  }, []);

  const view = describeOutcome(outcome, setup);
  // A multi-repo project (REG-3023) says what it brings in beside the root.
  const linkedCount = (setup.repository?.children ?? []).length;
  const actions = (
    <OutcomeActions
      workspaceId={workspaceId}
      setup={setup}
      host={host}
      offerCheck={view.offerCheck}
    />
  );

  return (
    <div
      ref={regionRef}
      tabIndex={-1}
      data-testid="chat-add-workspace-outcome"
      data-setup-phase={setup.phase}
      className="flex flex-col gap-4 outline-none"
    >
      {view.failure ? (
        <Notice
          errorSource="chat-add-workspace-error-repository-outcome"
          intent="destructive"
          data-testid="chat-add-workspace-error"
          actions={actions}
          actionsPlacement="below"
        >
          {view.failure.message}
        </Notice>
      ) : (
        <Notice
          // A running setup is announced politely; it is not an error.
          role="status"
          icon={view.running ? <LoadingSpinner decorative quiet /> : undefined}
          intent={view.stalled ? 'attention' : 'neutral'}
          title={CLOUD_REPOSITORY_SETUP_COPY.pendingTitle}
          data-testid="chat-add-workspace-pending"
          detail={view.detail}
          actions={actions}
          actionsPlacement="below"
        >
          {view.stalled
            ? CLOUD_REPOSITORY_SETUP_COPY.stalledMessage
            : CLOUD_REPOSITORY_SETUP_COPY.pendingMessage}
        </Notice>
      )}
      {view.failure || linkedCount === 0 ? null : (
        <p
          data-testid="chat-add-workspace-linked-repositories"
          className="text-s fg-secondary"
        >
          {linkedRepositoriesSummary(linkedCount)}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="button" variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  );
}
