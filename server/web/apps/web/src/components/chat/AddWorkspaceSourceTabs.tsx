'use client';

// ---------------------------------------------------------------------------
// The pieces Add project wraps around its repository sources (REG-3021): the
// source tabs over the cloud destination's form, the failure line with its
// recovery when a repository create made nothing.
// ---------------------------------------------------------------------------

import { useId, type JSX } from 'react';
import { Button, SegmentedControl, Notice } from '@canopy/ui-shared/components';
import type { GitHubCloudConnectionController } from '@/components/github-cloud/use-github-cloud-connection';
import {
  ADD_WORKSPACE_SOURCE_COPY,
  AddWorkspaceCloudGitSource,
  type AddWorkspaceCloudGit,
  type AddWorkspaceCloudSource,
  type AddWorkspaceRepositorySource,
} from './AddWorkspaceCloudGitSource';
import {
  CLOUD_REPOSITORY_SETUP_COPY,
  type CloudWorkspaceCreateFailure,
} from './cloud-workspace-create-payload';

/**
 * After a Create new whose outcome GitHub left unknown: add the repository
 * from GitHub or by its URL instead, which is a new request.
 */
export const ADD_WORKSPACE_RECOVERY_COPY = {
  github: 'Add from GitHub',
  url: 'Add by URL',
} as const;

const SOURCE_TAB_LABELS: Readonly<
  Record<AddWorkspaceRepositorySource, string>
> = {
  github: ADD_WORKSPACE_SOURCE_COPY.repositories,
  url: ADD_WORKSPACE_SOURCE_COPY.url,
  'create-new': ADD_WORKSPACE_SOURCE_COPY.createNew,
};

const SOURCE_TAB_ORDER: readonly AddWorkspaceRepositorySource[] = [
  'github',
  'url',
  'create-new',
];

export interface AddWorkspaceSubmitGate {
  /** The repository source a submit creates from, or null (the name form). */
  readonly repositorySource: AddWorkspaceRepositorySource | null;
  readonly canSubmit: boolean;
}

/** Which form a submit belongs to, and whether it can be sent now. */
export function addWorkspaceSubmitGate({
  sourcesShown,
  state,
  failure,
  ready,
  nameEntered,
}: {
  /** The source tabs show: the cloud destination, rollout on. */
  readonly sourcesShown: boolean;
  readonly state: AddWorkspaceCloudGit;
  /** The last repository create's failure, if it made nothing. */
  readonly failure: CloudWorkspaceCreateFailure | null;
  /** A destination can create and nothing is in flight. */
  readonly ready: boolean;
  /** The name form holds non-blank text. */
  readonly nameEntered: boolean;
}): AddWorkspaceSubmitGate {
  const repositorySource = sourcesShown ? state.repositorySource : null;
  if (repositorySource === null) {
    return { repositorySource, canSubmit: ready && nameEntered };
  }
  // GitHub may have created the repository: Create new is not sent again
  // until the user changes something or chooses GitHub or URL.
  const awaitsSourceChoice =
    repositorySource === 'create-new' && failure?.recovery === 'choose-source';
  return {
    repositorySource,
    canSubmit: ready && state.submission !== null && !awaitsSourceChoice,
  };
}

/** The submit button's label for the source being created from. */
export function addWorkspaceSubmitLabel(
  repositorySource: AddWorkspaceRepositorySource | null,
  submitting: boolean,
  /** The selected destination; its own busy label for the name form. */
  destination:
    | { readonly id: 'cloud' | 'device'; readonly pendingLabel: string }
    | undefined,
): string {
  if (repositorySource === 'create-new') {
    return submitting
      ? ADD_WORKSPACE_SOURCE_COPY.creating
      : ADD_WORKSPACE_SOURCE_COPY.createRepository;
  }
  if (repositorySource !== null) {
    return submitting
      ? ADD_WORKSPACE_SOURCE_COPY.adding
      : ADD_WORKSPACE_SOURCE_COPY.addProject;
  }
  if (submitting) return destination?.pendingLabel ?? '';
  return destination?.id === 'device' ? 'Clone and add' : 'Create project';
}

export interface AddWorkspaceSourceTabsProps {
  readonly state: AddWorkspaceCloudGit;
  readonly controller: GitHubCloudConnectionController;
  readonly repositorySource: AddWorkspaceRepositorySource;
  readonly busy: boolean;
  readonly onSelect: (source: AddWorkspaceCloudSource) => void;
  /** An input changed: a failure shown for the previous one no longer applies. */
  readonly onEdit: () => void;
}

/** Only mounted when the user asks to work from a GitHub repository. */
export function AddWorkspaceSourceTabs({
  state,
  controller,
  repositorySource,
  busy,
  onSelect,
  onEdit,
}: AddWorkspaceSourceTabsProps): JSX.Element {
  const ids = useId();
  const tabId = (source: AddWorkspaceRepositorySource): string =>
    `${ids}-source-${source}`;
  const panelId = `${ids}-source-panel`;
  return (
    <>
      <SegmentedControl
        value={repositorySource}
        options={SOURCE_TAB_ORDER.map((source) => ({
          value: source,
          label: SOURCE_TAB_LABELS[source],
          dataTestId: `chat-add-workspace-source-${source}`,
          id: tabId(source),
          controls: panelId,
        }))}
        onChange={onSelect}
        label={ADD_WORKSPACE_SOURCE_COPY.sourceGroup}
        semantics="tabs"
        width="fill"
        disabled={busy}
        dataTestId="chat-add-workspace-source"
      />
      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={tabId(repositorySource)}
      >
        <AddWorkspaceCloudGitSource
          state={state}
          controller={controller}
          source={repositorySource}
          busy={busy}
          onEdit={onEdit}
        />
      </div>
    </>
  );
}

export interface AddWorkspaceRepositoryFailureProps {
  readonly failure: CloudWorkspaceCreateFailure;
  readonly busy: boolean;
  /** GitHub or URL instead of a Create new GitHub may have performed. */
  readonly onRecover: (source: 'github' | 'url') => void;
  /** Start again (an idempotency conflict); absent when the host has none. */
  readonly onStartAgain: (() => void) | undefined;
}

/** Why a repository create made nothing, with the recovery it calls for. */
export function AddWorkspaceRepositoryFailure({
  failure,
  busy,
  onRecover,
  onStartAgain,
}: AddWorkspaceRepositoryFailureProps): JSX.Element {
  let recovery: JSX.Element | null = null;
  if (failure.recovery === 'choose-source') {
    recovery = (
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => onRecover('github')}
          data-testid="chat-add-workspace-recover-github"
        >
          {ADD_WORKSPACE_RECOVERY_COPY.github}
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => onRecover('url')}
          data-testid="chat-add-workspace-recover-url"
        >
          {ADD_WORKSPACE_RECOVERY_COPY.url}
        </Button>
      </div>
    );
  } else if (failure.recovery === 'start-again' && onStartAgain) {
    recovery = (
      <div className="flex">
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={onStartAgain}
          data-testid="chat-add-workspace-start-again"
        >
          {CLOUD_REPOSITORY_SETUP_COPY.startAgain}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <Notice
        errorSource="chat-add-workspace-error-source-tabs"
        intent="destructive"
        data-testid="chat-add-workspace-error"
        data-error-code={failure.code ?? undefined}
      >
        {failure.message}
      </Notice>
      {recovery}
    </div>
  );
}
