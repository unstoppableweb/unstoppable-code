'use client';

import { TextLink } from '@canopy/ui-shared/components';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import {
  Disclosure,
  LoadingSpinner,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { GitHubCloudConnectStep } from '@/components/github-cloud/GitHubCloudConnectStep';
import { GitHubCloudConnectionScope } from '@/components/github-cloud/GitHubCloudConnectionScope';
import { isGitHubCloudReady } from '@/components/github-cloud/github-cloud-readiness';
import { ActionButton } from '@/components/github-cloud/github-cloud-view-parts';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import type { GitHubCloudConnectionController } from '@/components/github-cloud/use-github-cloud-connection';
import type {
  CloudRepositoryWarningDto,
  CloudWorkspaceChildRepositoryDto,
  CloudWorkspaceRepositoryDto,
} from '@/lib/cloud/cloud-repository-contracts';
import { cloudRepositoryFailureCopy } from '@/lib/cloud/cloud-repository-errors';
import {
  CloudRepositorySetupButtons,
  setupOffersCheck,
} from './CloudRepositorySetupButtons';
import { CLOUD_REPOSITORY_SETUP_COPY } from './cloud-workspace-create-payload';
import {
  CLOUD_WORKSPACE_REPOSITORY_COPY as COPY,
  repositoryRecoveryFor,
  repositorySetupLabel,
  repositoryTemplateLabel,
  repositoryVisibilityLabel,
  repositoryWarningMessage,
  type RepositoryRecovery,
} from './cloud-workspace-repository-presentation';
import { repositorySettingsReturnTo } from './repository-settings-param';
import {
  CLOUD_REPOSITORY_SETUP_CHECK_FAILED_MESSAGE,
  useCloudRepositorySetup,
  type CloudRepositorySetupController,
} from './use-cloud-repository-setup';
import { usePageVisible } from './use-page-visible';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import {
  ValueRow,
  ValueRows,
} from '@canopy/ui-shared/components/settings/ValueRows';

export interface CloudWorkspaceSettingsCloudGit {
  readonly userId: string;
  readonly webCore?: WebCoreConnection | null;
}

export interface CloudWorkspaceRepositoryTabProps {
  readonly workspaceId: string;
  readonly repository: CloudWorkspaceRepositoryDto | null;
  readonly cloudGit: CloudWorkspaceSettingsCloudGit | undefined;
  readonly unsavedChanges: boolean;
  readonly onRepositoryChange: (
    repository: CloudWorkspaceRepositoryDto,
  ) => void;
  readonly onRetried: () => void;
  readonly composition?: {
    readonly temporary: boolean;
    readonly repositoryNames: readonly string[];
  } | null;
}

const TEST_ID = 'cloud-workspace-repository';

function CombinedRepositories({
  composition,
}: {
  readonly composition: NonNullable<
    CloudWorkspaceRepositoryTabProps['composition']
  >;
}): JSX.Element {
  return (
    <div
      data-testid={`${TEST_ID}-tab`}
      data-composition={composition.temporary ? 'temporary' : 'permanent'}
      className="flex flex-col gap-4"
    >
      <p className="text-s fg-secondary">
        {composition.temporary
          ? COPY.combinedTemporary
          : COPY.combinedPermanent}
      </p>
      <section className="flex flex-col gap-2">
        <Heading level={3} variant="title">
          {COPY.combinedTitle}
        </Heading>
        <ul
          className="flex flex-col gap-1 text-s fg-primary"
          data-testid={`${TEST_ID}-combined-list`}
        >
          {composition.repositoryNames.map((name, index) => (
            <li key={`${index}:${name}`} className="font-mono">
              {name}
            </li>
          ))}
        </ul>
      </section>
      <p className="text-xs fg-secondary">{COPY.combinedSettingsUnavailable}</p>
    </div>
  );
}

interface RowProps {
  readonly label: string;
  readonly testId: string;
  readonly children: ReactNode;
  readonly title?: string;
  readonly mono?: boolean;
}

function Row({
  label,
  testId,
  children,
  title,
  mono = false,
}: RowProps): JSX.Element {
  return (
    <ValueRow
      label={label}
      value={children}
      valueTestId={testId}
      title={title}
      numeric={false}
      mono={mono}
    />
  );
}

function RepositoryRows({
  repository,
}: {
  readonly repository: CloudWorkspaceRepositoryDto;
}): JSX.Element {
  return (
    <ValueRows dataTestId={`${TEST_ID}-identity`}>
      <Row
        label={COPY.repository}
        testId={`${TEST_ID}-name`}
        title={repository.fullName}
      >
        <TextLink
          data-testid={`${TEST_ID}-link`}
          href={repository.htmlUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {repository.fullName}
        </TextLink>
      </Row>
      <Row
        label={COPY.defaultBranch}
        testId={`${TEST_ID}-default-branch`}
        title={repository.defaultBranch}
      >
        {repository.defaultBranch}
      </Row>
      <Row label={COPY.visibility} testId={`${TEST_ID}-visibility`}>
        {repositoryVisibilityLabel(repository.visibility)}
      </Row>
      <Row
        label={COPY.account}
        testId={`${TEST_ID}-account`}
        title={repository.ownerLogin}
      >
        {repository.ownerLogin}
      </Row>
      <Row label={COPY.setup} testId={`${TEST_ID}-setup`}>
        {repositorySetupLabel(repository.provisioning.state)}
      </Row>
    </ValueRows>
  );
}

interface RepositoryWarningsProps {
  readonly warnings: readonly CloudRepositoryWarningDto[];
  readonly title: string;
  readonly testId: string;
  readonly nested?: boolean;
}

function RepositoryWarnings({
  warnings,
  title,
  testId,
  nested = false,
}: RepositoryWarningsProps): JSX.Element | null {
  if (warnings.length === 0) return null;
  return (
    <section
      data-testid={testId}
      aria-label={nested ? undefined : title}
      className="flex flex-col gap-1.5"
    >
      <Heading level={nested ? 4 : 3} variant="title">
        {title}
      </Heading>
      <ul className="flex flex-col gap-1">
        {warnings.map((warning) => (
          <li
            key={`${warning.code}:${warning.scriptName}`}
            className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-s"
          >
            <span className="max-w-full truncate font-mono text-xs fg-primary">
              {warning.scriptName}
            </span>
            <span className="fg-tertiary">
              {repositoryWarningMessage(warning)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ChildRepository({
  child,
  warnings,
}: {
  readonly child: CloudWorkspaceChildRepositoryDto;
  readonly warnings: readonly CloudRepositoryWarningDto[];
}): JSX.Element {
  const folder = `repos/${child.id}`;
  return (
    <li
      data-testid={`${TEST_ID}-child`}
      data-repo-id={child.id}
      className="flex flex-col gap-1.5 pb-2.5"
    >
      <ValueRows>
        <Row
          label={COPY.repository}
          testId={`${TEST_ID}-child-name`}
          title={child.fullName}
        >
          <TextLink
            data-testid={`${TEST_ID}-child-link`}
            href={child.htmlUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {child.fullName}
          </TextLink>
        </Row>
        <Row
          label={COPY.defaultBranch}
          testId={`${TEST_ID}-child-default-branch`}
          title={child.defaultBranch}
        >
          {child.defaultBranch}
        </Row>
        <Row
          label={COPY.folder}
          testId={`${TEST_ID}-child-folder`}
          title={folder}
          mono
        >
          {folder}
        </Row>
      </ValueRows>
      <RepositoryWarnings
        warnings={warnings}
        title={COPY.skippedScripts}
        testId={`${TEST_ID}-child-warnings`}
        nested
      />
    </li>
  );
}

function RepositoryManifest({
  repository,
}: {
  readonly repository: CloudWorkspaceRepositoryDto;
}): JSX.Element {
  const children = repository.children ?? [];
  const childIds = new Set(children.map((child) => child.id));
  const own = repository.warnings.filter(
    (warning) => warning.repoId === undefined || !childIds.has(warning.repoId),
  );
  return (
    <>
      <RepositoryWarnings
        warnings={own.filter(
          (warning) => warning.code !== 'root-gitignore-missing-repos',
        )}
        title={COPY.skippedScripts}
        testId={`${TEST_ID}-warnings`}
      />
      <RepositoryWarnings
        warnings={own.filter(
          (warning) => warning.code === 'root-gitignore-missing-repos',
        )}
        title={COPY.filesToUpdate}
        testId={`${TEST_ID}-file-warnings`}
      />
      {children.length === 0 ? null : (
        <section
          data-testid={`${TEST_ID}-children`}
          aria-label={COPY.linkedRepositories}
          className="flex flex-col gap-1.5"
        >
          <Heading level={3} variant="title">
            {COPY.linkedRepositories}
          </Heading>
          <ul className="flex flex-col divide-y">
            {children.map((child) => (
              <ChildRepository
                key={child.id}
                child={child}
                warnings={repository.warnings.filter(
                  (warning) => warning.repoId === child.id,
                )}
              />
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function RepositoryDiagnostics({
  repository,
}: {
  readonly repository: CloudWorkspaceRepositoryDto;
}): JSX.Element {
  const { manifest, provisioning, templateRevision } = repository;
  return (
    <Disclosure label={COPY.setupDetails} dataTestId={`${TEST_ID}-details`}>
      <ValueRows>
        <Row label={COPY.configurationFile} testId={`${TEST_ID}-configuration`}>
          {manifest.present
            ? COPY.configurationFound
            : COPY.configurationAbsent}
        </Row>
        <Row label={COPY.commit} testId={`${TEST_ID}-commit`} mono>
          {manifest.commitSha.slice(0, 7)}
        </Row>
        <Row label={COPY.template} testId={`${TEST_ID}-template`}>
          {repositoryTemplateLabel(provisioning.state, templateRevision)}
        </Row>
        <Row label={COPY.lastChecked} testId={`${TEST_ID}-checked`}>
          {new Date(repository.verifiedAt).toLocaleString()}
        </Row>
      </ValueRows>
    </Disclosure>
  );
}

function RepositoryDetails({
  repository,
}: {
  readonly repository: CloudWorkspaceRepositoryDto;
}): JSX.Element {
  return (
    <>
      <RepositoryRows repository={repository} />
      <RepositoryManifest repository={repository} />
      <RepositoryDiagnostics repository={repository} />
    </>
  );
}

function StoredRepository({
  repository,
}: {
  readonly repository: CloudWorkspaceRepositoryDto | null;
}): JSX.Element {
  const provisioning = repository?.provisioning ?? null;
  const errorCode =
    provisioning?.state === 'FAILED' ? provisioning.errorCode : null;
  const recovery = repositoryRecoveryFor(errorCode);
  const offersRetry =
    provisioning?.state === 'FAILED' && provisioning.retryable;
  return (
    <div
      data-testid={`${TEST_ID}-tab`}
      data-rollout="off"
      className="flex flex-col gap-4"
    >
      <Notice
        intent="attention"
        data-testid={`${TEST_ID}-unavailable`}
        title={
          errorCode === null ? undefined : cloudRepositoryFailureCopy(errorCode)
        }
        actions={
          offersRetry || recovery !== null ? (
            <>
              {recovery === null ? null : (
                <NoticeButton
                  variant="secondary"
                  aria-disabled
                  data-testid={`${TEST_ID}-recovery-action`}
                >
                  {recovery.label}
                </NoticeButton>
              )}
              {offersRetry ? (
                <NoticeButton
                  variant="primary"
                  aria-disabled
                  data-testid={`${TEST_ID}-retry-setup`}
                >
                  {CLOUD_REPOSITORY_SETUP_COPY.retrySetup}
                </NoticeButton>
              ) : null}
            </>
          ) : undefined
        }
        actionsPlacement="below"
      >
        {COPY.unavailable}
      </Notice>
      {repository === null ? (
        <p
          data-testid={`${TEST_ID}-unreadable`}
          className="text-s fg-secondary"
        >
          {COPY.unreadable}
        </p>
      ) : (
        <>
          {provisioning?.state === 'READY' ? (
            <p className="text-s fg-secondary">
              {CLOUD_REPOSITORY_SETUP_COPY.readyMessage}
            </p>
          ) : null}
          <RepositoryDetails repository={repository} />
        </>
      )}
    </div>
  );
}

interface SetupStatusProps {
  readonly setup: CloudRepositorySetupController;
}

function SetupStatus({ setup }: SetupStatusProps): JSX.Element {
  const offerCheck = setupOffersCheck(setup.phase);
  const actions =
    offerCheck || setup.canRetry ? (
      <CloudRepositorySetupButtons
        setup={setup}
        offerCheck={offerCheck}
        testIdPrefix={TEST_ID}
      />
    ) : undefined;
  const message = setup.failure?.message;
  switch (setup.phase) {
    case 'loading':
      return (
        <Notice
          role="status"
          icon={<LoadingSpinner decorative quiet />}
          data-testid={`${TEST_ID}-status`}
        >
          {COPY.checkingSetup}
        </Notice>
      );
    case 'pending':
      return (
        <Notice
          role="status"
          icon={<LoadingSpinner decorative quiet />}
          title={CLOUD_REPOSITORY_SETUP_COPY.pendingTitle}
          data-testid={`${TEST_ID}-status`}
        >
          {CLOUD_REPOSITORY_SETUP_COPY.pendingMessage}
        </Notice>
      );
    case 'stalled':
      return (
        <Notice
          role="status"
          intent="attention"
          title={CLOUD_REPOSITORY_SETUP_COPY.pendingTitle}
          detail={message}
          actions={actions}
          actionsPlacement="below"
          data-testid={`${TEST_ID}-status`}
        >
          {CLOUD_REPOSITORY_SETUP_COPY.stalledMessage}
        </Notice>
      );
    case 'ready':
      return (
        <Notice role="status" data-testid={`${TEST_ID}-status`}>
          {CLOUD_REPOSITORY_SETUP_COPY.readyMessage}
        </Notice>
      );
    case 'failed':
    case 'unavailable':
      return (
        <Notice
          errorSource="setup-status"
          intent={setup.phase === 'failed' ? 'destructive' : 'attention'}
          data-testid={`${TEST_ID}-error`}
          data-error-code={setup.failure?.code ?? undefined}
          actions={actions}
          actionsPlacement="below"
        >
          {message ?? CLOUD_REPOSITORY_SETUP_CHECK_FAILED_MESSAGE}
        </Notice>
      );
  }
}

interface RecoveryProps {
  readonly userId: string;
  readonly workspaceId: string;
  readonly installationId: string;
  readonly recovery: RepositoryRecovery;
  readonly unsavedChanges: boolean;
}

function noop(): void {}

function RepositoryRecoveryView({
  userId,
  workspaceId,
  installationId,
  recovery,
  unsavedChanges,
}: RecoveryProps): JSX.Element {
  const [returnTo] = useState(() =>
    repositorySettingsReturnTo(workspaceId, window.location),
  );
  return (
    <GitHubCloudConnectionScope userId={userId} returnTo={returnTo}>
      {(controller) => (
        <section
          data-testid={`${TEST_ID}-recovery`}
          aria-label={COPY.recovery}
          className="flex flex-col gap-3"
        >
          {unsavedChanges ? (
            <p
              data-testid={`${TEST_ID}-unsaved`}
              className="text-s fg-secondary"
            >
              {COPY.unsavedChanges}
            </p>
          ) : null}
          <fieldset
            disabled={unsavedChanges}
            className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0"
          >
            <GitHubCloudConnectStep
              controller={controller}
              selectedInstallationId={installationId}
              onReady={noop}
            />
            {recovery.kind === 'access' ? (
              <ManageAccessAction
                controller={controller}
                installationId={installationId}
                label={recovery.label}
              />
            ) : null}
          </fieldset>
        </section>
      )}
    </GitHubCloudConnectionScope>
  );
}

function ManageAccessAction({
  controller,
  installationId,
  label,
}: {
  readonly controller: GitHubCloudConnectionController;
  readonly installationId: string;
  readonly label: string;
}): JSX.Element {
  const connecting =
    controller.busy === 'install' || controller.busy === 'connect';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ActionButton
        testId={`${TEST_ID}-manage-access`}
        label={label}
        busyLabel="Connecting…"
        primary={isGitHubCloudReady(controller, {
          selectedInstallationId: installationId,
        })}
        busy={connecting}
        blocked={controller.busy !== null || controller.checking}
        onPress={() => void controller.connect({ intent: 'install' })}
      />
    </div>
  );
}

function useKeepFocus(
  busy: CloudRepositorySetupController['busy'],
  rootRef: { readonly current: HTMLElement | null },
): void {
  const pressed = useRef(false);
  useEffect(() => {
    if (busy !== null) {
      pressed.current = true;
      return;
    }
    if (!pressed.current) return;
    pressed.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) rootRef.current?.focus();
  }, [busy, rootRef]);
}

function useAfterRetry(
  busy: CloudRepositorySetupController['busy'],
  onRetried: () => void,
): void {
  const retrying = useRef(false);
  useEffect(() => {
    if (busy === 'retrying') {
      retrying.current = true;
      return;
    }
    if (busy !== null || !retrying.current) return;
    retrying.current = false;
    onRetried();
  }, [busy, onRetried]);
}

interface LiveRepositoryProps {
  readonly workspaceId: string;
  readonly repository: CloudWorkspaceRepositoryDto | null;
  readonly userId: string;
  readonly webCore: WebCoreConnection | null;
  readonly unsavedChanges: boolean;
  readonly onRepositoryChange: (
    repository: CloudWorkspaceRepositoryDto,
  ) => void;
  readonly onRetried: () => void;
}

function LiveRepository({
  workspaceId,
  repository,
  userId,
  webCore,
  unsavedChanges,
  onRepositoryChange,
  onRetried,
}: LiveRepositoryProps): JSX.Element {
  const visible = usePageVisible();
  const setup = useCloudRepositorySetup({
    webCore,
    userKey: userId,
    workspaceId,
    initial: repository,
    active: visible,
  });
  const current = setup.repository;
  useEffect(() => {
    if (current !== null) onRepositoryChange(current);
  }, [current, onRepositoryChange]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  useKeepFocus(setup.busy, rootRef);
  useAfterRetry(setup.busy, onRetried);

  const recovery = repositoryRecoveryFor(setup.failure?.code ?? null);
  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-testid={`${TEST_ID}-tab`}
      data-setup-phase={setup.phase}
      className="flex flex-col gap-4 outline-none"
    >
      <SetupStatus setup={setup} />
      {current === null ? null : (
        <>
          {recovery === null ? null : (
            <RepositoryRecoveryView
              userId={userId}
              workspaceId={workspaceId}
              installationId={current.installationId}
              recovery={recovery}
              unsavedChanges={unsavedChanges}
            />
          )}
          <RepositoryDetails repository={current} />
        </>
      )}
    </div>
  );
}

export function CloudWorkspaceRepositoryTab({
  workspaceId,
  repository,
  cloudGit,
  unsavedChanges,
  onRepositoryChange,
  onRetried,
  composition,
}: CloudWorkspaceRepositoryTabProps): JSX.Element {
  if (repository === null && composition)
    return <CombinedRepositories composition={composition} />;
  if (cloudGit === undefined)
    return <StoredRepository repository={repository} />;
  return (
    <LiveRepository
      workspaceId={workspaceId}
      repository={repository}
      userId={cloudGit.userId}
      webCore={cloudGit.webCore ?? null}
      unsavedChanges={unsavedChanges}
      onRepositoryChange={onRepositoryChange}
      onRetried={onRetried}
    />
  );
}
