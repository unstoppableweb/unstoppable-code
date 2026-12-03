'use client';

import type { JSX } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import {
  useSharedArtifact,
  useSharedArtifactList,
} from '@canopy/app-state/shared-artifacts';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES,
  SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
} from '@canopy/protocol/shared-artifacts';
import {
  Button,
  ChoiceField,
  ChoiceList,
  ErrorBanner,
  Notice,
  NoticeButton,
  Stack,
} from '@canopy/ui-shared/components';
import { Badge, CenteredLoadingSpinner } from '@canopy/ui-shared/primitives';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_KIND_LABELS,
} from './shared-artifact-copy';
import { isSharedArtifactEffectivelyPublic } from './shared-artifact-view-model';
import { useSharedArtifactsHost } from './shared-artifacts-host';

/** The option's value: off, on with nothing chosen yet, or on with an artifact. */
export type SharedArtifactAutoUpdateValue =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly artifactId: string | null };

/** Why the last save's grant call failed, as main reported it. */
export interface SharedArtifactAutoUpdateSaveFailure {
  readonly kind: string;
  readonly code?: string;
}

export interface SharedArtifactAutoUpdateFieldProps {
  readonly value: SharedArtifactAutoUpdateValue;
  readonly onChange: (value: SharedArtifactAutoUpdateValue) => void;
  /** The title main stored with the binding, shown when a read fails. */
  readonly storedTitle?: string;
  /** The server last refused this automation's grant. */
  readonly refused?: boolean;
  /** Replacement was interrupted and the previous grant may still work. */
  readonly reselectionRequired?: boolean;
  /** The binding belongs to an account other than the signed-in one. */
  readonly otherAccount?: boolean;
  /**
   * Why the host form can't offer the option for this automation (a cloud
   * schedule, an Orchestrator automation). Renders it disabled with this.
   */
  readonly unavailableReason?: string;
  readonly disabled?: boolean;
}

/** An artifact the picker offers: one the person can edit, not taken down. */
function isPickable(artifact: SharedArtifact): boolean {
  return artifact.permissions.canEdit && artifact.takedown === null;
}

/**
 * The sentence a host form shows when an automation saved but its grant call
 * failed (CAN-8019). Never server text.
 */
export function sharedArtifactAutoUpdateSaveFailureCopy(
  failure: SharedArtifactAutoUpdateSaveFailure,
  reselectionRequired = false,
): string {
  if (failure.code === SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED)
    return SHARED_ARTIFACT_COPY.autoUpdateChoiceSuperseded;
  if (
    failure.code ===
    SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES.workflowAgentWritten
  )
    return SHARED_ARTIFACT_COPY.autoUpdateWorkflowAgentWritten;
  if (
    failure.code ===
    SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES.workflowAuthorshipUnreadable
  )
    return reselectionRequired
      ? SHARED_ARTIFACT_COPY.autoUpdateWorkflowAuthorshipReselect
      : SHARED_ARTIFACT_COPY.autoUpdateWorkflowAuthorshipUnreadable;
  if (failure.code === 'core.sharedArtifact.publicationDisabled')
    return SHARED_ARTIFACT_COPY.publicationDisabled;
  if (failure.kind === 'capability_unavailable')
    return SHARED_ARTIFACT_COPY.autoUpdateSignedOut;
  if (reselectionRequired)
    return SHARED_ARTIFACT_COPY.autoUpdateReselectAfterFailure;
  return SHARED_ARTIFACT_COPY.autoUpdateSaveFailed;
}

/**
 * "Keep an artifact updated" on an automation (CAN-8019,
 * docs/shared-artifacts.md#scheduled-republish-can-8019): the person picks
 * one artifact they can edit, and saving gives the automation a standing
 * grant to republish it. It reads the host port's capability, never the
 * host's identity: no port or no `view` hides it, `view` without `create`
 * (or a host form's reason) shows it disabled. Artifact titles are masked in
 * session replay.
 */
export function SharedArtifactAutoUpdateField({
  value,
  onChange,
  storedTitle,
  refused = false,
  reselectionRequired = false,
  otherAccount = false,
  unavailableReason,
  disabled = false,
}: SharedArtifactAutoUpdateFieldProps): JSX.Element | null {
  const host = useSharedArtifactsHost();
  if (host === null || !host.capabilities.view) return null;
  const reason =
    unavailableReason ??
    (host.capabilities.create
      ? undefined
      : SHARED_ARTIFACT_COPY.autoUpdateUnavailable);
  if (reason !== undefined)
    return (
      <ChoiceField
        checked={false}
        disabled
        label={SHARED_ARTIFACT_COPY.autoUpdateLabel}
        description={reason}
        data-testid="shared-artifact-auto-update-toggle"
        onChange={(): void => undefined}
      />
    );
  return (
    <Stack gap="item" data-testid="shared-artifact-auto-update">
      <ChoiceField
        checked={value.enabled}
        disabled={disabled}
        label={SHARED_ARTIFACT_COPY.autoUpdateLabel}
        description={SHARED_ARTIFACT_COPY.autoUpdateDescription}
        data-testid="shared-artifact-auto-update-toggle"
        onChange={(event): void =>
          onChange(
            event.currentTarget.checked
              ? { enabled: true, artifactId: null }
              : { enabled: false },
          )
        }
      />
      {value.enabled && value.artifactId === null && (
        <SharedArtifactAutoUpdatePicker
          client={host.client}
          disabled={disabled}
          onPick={(artifactId): void => onChange({ enabled: true, artifactId })}
        />
      )}
      {value.enabled && value.artifactId !== null && (
        <SharedArtifactAutoUpdateChosen
          client={host.client}
          artifactId={value.artifactId}
          storedTitle={storedTitle}
          refused={refused}
          reselectionRequired={reselectionRequired}
          otherAccount={otherAccount}
          disabled={disabled}
          onOpen={host.openArtifact}
          onChooseAnother={(): void =>
            onChange({ enabled: true, artifactId: null })
          }
          onTurnOff={(): void => onChange({ enabled: false })}
        />
      )}
    </Stack>
  );
}

/** The person's own editable artifacts, one to choose, paged. */
function SharedArtifactAutoUpdatePicker({
  client,
  disabled,
  onPick,
}: {
  readonly client: SharedArtifactsClient | null;
  readonly disabled: boolean;
  readonly onPick: (artifactId: string) => void;
}): JSX.Element | null {
  const { state, loadMore, retry } = useSharedArtifactList(client, {
    view: 'mine',
  });
  if (state.status === 'unavailable') return null;
  if (state.status === 'loading')
    return (
      <div
        className="flex min-h-16"
        data-testid="shared-artifact-auto-update-loading"
      >
        <CenteredLoadingSpinner spacing="section" />
      </div>
    );
  if (state.status === 'failed')
    return (
      <ErrorBanner
        className=""
        errorSource="shared-artifact-auto-update-list"
        blockMessageFromReplay={false}
        error={SHARED_ARTIFACT_COPY.listFailed}
        onRetry={retry}
        testId="shared-artifact-auto-update-list-error"
      />
    );
  const pickable = state.artifacts.filter(isPickable);
  if (pickable.length === 0 && state.nextCursor === null)
    return (
      <p
        className="text-s fg-secondary"
        data-testid="shared-artifact-auto-update-empty"
      >
        {SHARED_ARTIFACT_COPY.autoUpdatePickerEmpty}
      </p>
    );
  return (
    <Stack gap="item">
      <ChoiceList
        kind="radio"
        height="bounded"
        aria-label={SHARED_ARTIFACT_COPY.autoUpdatePickerLabel}
        data-testid="shared-artifact-auto-update-picker"
      >
        {pickable.map((artifact) => (
          <ChoiceField
            key={artifact.id}
            kind="radio"
            layout="row"
            checked={false}
            disabled={disabled}
            label={<span className={REPLAY_MASK_CLASS}>{artifact.title}</span>}
            end={
              <span className="text-2xs fg-tertiary">
                {SHARED_ARTIFACT_KIND_LABELS[artifact.kind]}
              </span>
            }
            data-testid={`shared-artifact-auto-update-option-${artifact.id}`}
            onChange={(): void => onPick(artifact.id)}
          />
        ))}
      </ChoiceList>
      {state.loadMoreFailure !== null && (
        <ErrorBanner
          className=""
          errorSource="shared-artifact-auto-update-more"
          blockMessageFromReplay={false}
          error={SHARED_ARTIFACT_COPY.listLoadMoreFailed}
          onRetry={loadMore}
        />
      )}
      {state.nextCursor !== null && (
        <div>
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={state.loadingMore}
            onClick={loadMore}
          >
            {SHARED_ARTIFACT_COPY.listLoadMore}
          </Button>
        </div>
      )}
    </Stack>
  );
}

/**
 * The chosen artifact, read again on open: its title, kind and a link to
 * open it, the public-link notice when its link is on, and the stopped and
 * other-account states with their two ways out.
 */
function SharedArtifactAutoUpdateChosen({
  client,
  artifactId,
  storedTitle,
  refused,
  reselectionRequired,
  otherAccount,
  disabled,
  onOpen,
  onChooseAnother,
  onTurnOff,
}: {
  readonly client: SharedArtifactsClient | null;
  readonly artifactId: string;
  readonly storedTitle: string | undefined;
  readonly refused: boolean;
  readonly reselectionRequired: boolean;
  readonly otherAccount: boolean;
  readonly disabled: boolean;
  readonly onOpen: (artifactId: string) => void;
  readonly onChooseAnother: () => void;
  readonly onTurnOff: () => void;
}): JSX.Element {
  const { load } = useSharedArtifact(client, artifactId);
  const artifact = load.status === 'ready' ? load.result.artifact : null;
  // A read that fails for access means updates stopped; any other failure
  // (offline, for one) keeps the stored title and says it couldn't check.
  const lostAccess =
    load.status === 'failed' &&
    (load.failure.kind === 'not_found' ||
      load.failure.kind === 'permission_denied');
  const stopped =
    (refused && !reselectionRequired) ||
    lostAccess ||
    (artifact !== null &&
      (!artifact.permissions.canEdit || artifact.takedown !== null));
  const readFailed = load.status === 'failed' && !lostAccess;
  const title = artifact?.title ?? storedTitle ?? '';
  const ways = (
    <>
      <NoticeButton disabled={disabled} onClick={onTurnOff}>
        {SHARED_ARTIFACT_COPY.autoUpdateTurnOff}
      </NoticeButton>
      <NoticeButton
        variant="primary"
        disabled={disabled}
        onClick={onChooseAnother}
      >
        {SHARED_ARTIFACT_COPY.autoUpdateChooseArtifact}
      </NoticeButton>
    </>
  );
  return (
    <Stack gap="item" data-testid="shared-artifact-auto-update-chosen">
      <div className="flex min-w-0 items-center gap-2">
        {load.status === 'loading' && title === '' ? (
          <span className="text-s fg-secondary">
            {SHARED_ARTIFACT_COPY.loading}
          </span>
        ) : (
          <span
            className={`min-w-0 truncate text-s font-medium fg-primary ${REPLAY_MASK_CLASS}`}
            data-testid="shared-artifact-auto-update-title"
          >
            {title}
          </span>
        )}
        {artifact !== null && (
          <Badge size="compact">
            {SHARED_ARTIFACT_KIND_LABELS[artifact.kind]}
          </Badge>
        )}
        {artifact !== null && isSharedArtifactEffectivelyPublic(artifact) && (
          <Badge tone="info" size="compact">
            {SHARED_ARTIFACT_COPY.badgePublic}
          </Badge>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!stopped && !reselectionRequired && !otherAccount && (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={disabled}
            onClick={onChooseAnother}
          >
            {SHARED_ARTIFACT_COPY.autoUpdateChooseAnother}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="compact"
          onClick={(): void => onOpen(artifactId)}
        >
          {SHARED_ARTIFACT_COPY.autoUpdateOpen}
        </Button>
      </div>
      {otherAccount ? (
        <Notice
          intent="attention"
          title={SHARED_ARTIFACT_COPY.autoUpdateOtherAccountTitle}
          actions={ways}
          data-testid="shared-artifact-auto-update-other-account"
        >
          {SHARED_ARTIFACT_COPY.autoUpdateOtherAccountBody}
        </Notice>
      ) : stopped ? (
        <Notice
          intent="attention"
          title={SHARED_ARTIFACT_COPY.autoUpdateStoppedTitle}
          actions={ways}
          data-testid="shared-artifact-auto-update-stopped"
        >
          {SHARED_ARTIFACT_COPY.autoUpdateStoppedBody}
        </Notice>
      ) : reselectionRequired ? (
        <Notice
          intent="attention"
          title={SHARED_ARTIFACT_COPY.autoUpdateReselectionTitle}
          actions={ways}
          data-testid="shared-artifact-auto-update-reselection"
        >
          {SHARED_ARTIFACT_COPY.autoUpdateReselectionBody}
        </Notice>
      ) : (
        artifact !== null &&
        isSharedArtifactEffectivelyPublic(artifact) && (
          <Notice
            intent="attention"
            data-testid="shared-artifact-auto-update-public"
          >
            {SHARED_ARTIFACT_COPY.autoUpdatePublicNotice}
          </Notice>
        )
      )}
      {readFailed && (
        <p
          className="text-2xs fg-secondary"
          data-testid="shared-artifact-auto-update-read-failed"
        >
          {SHARED_ARTIFACT_COPY.autoUpdateReadFailed}
        </p>
      )}
    </Stack>
  );
}
