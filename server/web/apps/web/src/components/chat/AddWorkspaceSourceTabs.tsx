'use client';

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
  readonly repositorySource: AddWorkspaceRepositorySource | null;
  readonly canSubmit: boolean;
}

export function addWorkspaceSubmitGate({
  sourcesShown,
  state,
  failure,
  ready,
  nameEntered,
}: {
  readonly sourcesShown: boolean;
  readonly state: AddWorkspaceCloudGit;
  readonly failure: CloudWorkspaceCreateFailure | null;
  readonly ready: boolean;
  readonly nameEntered: boolean;
}): AddWorkspaceSubmitGate {
  const repositorySource = sourcesShown ? state.repositorySource : null;
  if (repositorySource === null) {
    return { repositorySource, canSubmit: ready && nameEntered };
  }
  const awaitsSourceChoice =
    repositorySource === 'create-new' && failure?.recovery === 'choose-source';
  return {
    repositorySource,
    canSubmit: ready && state.submission !== null && !awaitsSourceChoice,
  };
}

export function addWorkspaceSubmitLabel(
  repositorySource: AddWorkspaceRepositorySource | null,
  submitting: boolean,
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
  readonly onEdit: () => void;
}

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
  readonly onRecover: (source: 'github' | 'url') => void;
  readonly onStartAgain: (() => void) | undefined;
}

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
