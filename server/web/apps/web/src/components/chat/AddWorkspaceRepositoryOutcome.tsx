'use client';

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

export type RepositoryCreateStep =
  | { readonly kind: 'close' }
  | { readonly kind: 'message'; readonly message: string }
  | {
      readonly kind: 'outcome';
      readonly outcome: AddWorkspaceRepositoryOutcomeState;
    }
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
  readonly cloudGit: AddProjectCloudGit | undefined;
  readonly controller: GitHubCloudConnectionController | null;
  readonly onClose: () => void;
  readonly setSubmitting: (submitting: boolean) => void;
  readonly onMessage: (message: string | null) => void;
}

export interface AddWorkspaceRepositoryCreate {
  readonly outcome: AddWorkspaceRepositoryOutcomeState | null;
  readonly failure: CloudWorkspaceCreateFailure | null;
  readonly clearFailure: () => void;
  readonly submit: (
    create: (
      name: string,
      blueprint: undefined,
      repository: CloudRepositorySourceInput,
    ) => Promise<string | null | CloudWorkspaceCreateOutcome>,
    submission: AddWorkspaceRepositorySubmission,
  ) => Promise<void>;
}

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

interface OutcomeView {
  readonly failure: CloudWorkspaceCreateFailure | null;
  readonly running: boolean;
  readonly stalled: boolean;
  readonly detail: string | undefined;
  readonly offerCheck: boolean;
}

function describeOutcome(
  outcome: AddWorkspaceRepositoryOutcomeState,
  setup: CloudRepositorySetupController,
): OutcomeView {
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
    initial: pending?.repository ?? null,
    retryAfterSeconds: pending?.retryAfterSeconds ?? null,
    active: visible,
    onReady: () => onReady(workspaceId),
  });

  const regionRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    regionRef.current?.focus();
  }, []);

  const view = describeOutcome(outcome, setup);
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
