'use client';

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from 'react';
import { cloudWorkspaceLocalId } from '@/lib/cloud-client/cloud-snapshot';
import {
  CLOUD_BACKEND_LABEL,
  REMOTE_CONTROL_LABEL,
  type CuratedBlueprintCatalogItem,
  type WorkspaceTemplateShareSummary,
} from '@canopy/protocol';
import {
  normalizeRepositoryCloneUrl,
  remoteControlRepositoryCloneErrorMessage,
} from '@canopy/protocol/remote-control/shell';
import {
  RepositoryCloneError,
  Button,
  FormField,
  AddProjectDialog,
  Disclosure,
  ProjectNameInput,
  saveProjectAppearance,
  type ProjectAppearance,
  ProjectRepositoryInput,
  ProjectSources,
  type ProjectSource,
  LoadingSpinner,
  TextInput,
  ErrorBanner,
  StartingPointChip,
} from '@canopy/ui-shared/components';
import { CloudBackendIcon, DeviceBackendIcon } from '@canopy/ui-shared/icons';
import {
  OrgRepositoryOwnerNotice,
  orgRepositoryOwnerNoticeCopy,
  orgRepositoryOwnerSwitchFailure,
} from '@canopy/ui-app';
import {
  OrgProjectChooser,
  type OrgProjectSelection,
  useOrgProjectCatalogWithheld,
} from '@canopy/ui-app/org-project-catalog';
import type {
  OrgRepositoryOwnerLookup,
  OrgRepositoryOwnerMatch,
} from '@canopy/protocol/org-projects';
import type { WorkspaceContextOrganizationRole } from '@canopy/protocol/workspace-context';
import { GITHUB_REPOSITORY_URL_MAX_LENGTH } from '@/lib/github/repository-url';
import { GitHubCloudConnectionScope } from '@/components/github-cloud/GitHubCloudConnectionScope';
import type { GitHubCloudConnectionController } from '@/components/github-cloud/use-github-cloud-connection';
import { CONNECT_DEVICE_LABEL } from './connect-device-label';
import {
  useAddWorkspaceCloudGit,
  type AddWorkspaceCloudSource,
} from './AddWorkspaceCloudGitSource';
import {
  AddWorkspaceRepositoryOutcome,
  useAddWorkspaceRepositoryCreate,
} from './AddWorkspaceRepositoryOutcome';
import {
  AddWorkspaceRepositoryFailure,
  AddWorkspaceSourceTabs,
  addWorkspaceSubmitGate,
  addWorkspaceSubmitLabel,
} from './AddWorkspaceSourceTabs';
import {
  addProjectReturnTo,
  type AddProjectCloudGit,
} from './add-project-param';
import { clearRepositoryCreateDraft } from './cloud-repository-create-draft';
import {
  cloudWorkspaceCreateOutcomeMessage,
  type CloudRepositoryCreateHost,
  type CloudWorkspaceCreateOutcome,
} from './cloud-workspace-create-payload';
import type { CloudRepositorySourceInput } from '@/lib/cloud/cloud-repository-contracts';

export type AddWorkspaceDestinationId = 'cloud' | 'device';

const CHECKING_LABEL = 'Checking connection…';

const VISIBLE_BLUEPRINT_LIMIT = 6;

const OWNER_LOOKUP_LABEL = 'Checking…';

const PERSONAL_SCOPE_NAME = 'Personal';

export interface AddWorkspaceBlueprintSelection {
  readonly blueprintExternalId: string;
  readonly blueprintContentHash: string;
  readonly seed?: 'curated' | 'shared';
}

export type AddWorkspaceCreateResult =
  | string
  | null
  | CloudWorkspaceCreateOutcome;

export function addWorkspaceCreateFailureMessage(
  result: AddWorkspaceCreateResult,
): string | null {
  return result === null || typeof result === 'string'
    ? result
    : cloudWorkspaceCreateOutcomeMessage(result);
}

export interface AddWorkspaceDestinationConfig {
  readonly onCreate?: (
    value: string,
    blueprint?: AddWorkspaceBlueprintSelection,
    repository?: CloudRepositorySourceInput,
  ) => Promise<AddWorkspaceCreateResult>;
  readonly unavailableReason?: string;
  readonly filesOnlyReason?: string;
  readonly checking?: boolean;
}

export interface AddWorkspaceOrgOwnerNudge {
  readonly identity: string;
  readonly find: (remoteUrl: string) => Promise<OrgRepositoryOwnerLookup>;
  readonly addToOrganization: (
    owner: OrgRepositoryOwnerMatch,
  ) => Promise<string | null>;
}

interface HeldSubmission {
  readonly destinationId: AddWorkspaceDestinationId;
  readonly draftValue: string;
  readonly executionValue: string;
  readonly create: NonNullable<AddWorkspaceDestinationConfig['onCreate']>;
  readonly blueprint: AddWorkspaceBlueprintSelection | undefined;
}

type OrgOwnerNudgeState =
  | { readonly phase: 'idle' }
  | {
      readonly phase: 'lookup';
      readonly key: string;
      readonly token: number;
    }
  | {
      readonly phase: 'choice' | 'action';
      readonly key: string;
      readonly token: number;
      readonly owner: OrgRepositoryOwnerMatch;
      readonly held: HeldSubmission;
      readonly error: string | null;
    };

const IDLE_ORG_OWNER_NUDGE: OrgOwnerNudgeState = { phase: 'idle' };

export interface AddWorkspaceOrgCatalogPolicy {
  readonly role: WorkspaceContextOrganizationRole | undefined;
  readonly knownEmpty: boolean;
  readonly sessionKey: string;
}

export interface AddWorkspaceDialogProps {
  readonly sidebarAnchor?: HTMLButtonElement | undefined;
  readonly onClose: () => void;
  readonly submissionIdentity?: string;
  readonly orgOwnerNudge?: AddWorkspaceOrgOwnerNudge;
  readonly cloud?: AddWorkspaceDestinationConfig;
  readonly device?: AddWorkspaceDestinationConfig;
  readonly cloudGit?: AddProjectCloudGit;
  readonly cloudRepository?: CloudRepositoryCreateHost;
  readonly onConnectDevice?: () => void;
  readonly blueprints?: readonly CuratedBlueprintCatalogItem[];
  readonly sharedTemplates?: readonly WorkspaceTemplateShareSummary[];
  readonly organization?: {
    readonly name: string;
    readonly catalog: (selection: OrgProjectSelection) => ReactNode;
    readonly catalogHandoff?: { readonly projectId: string } | null;
    readonly catalogPolicy?: AddWorkspaceOrgCatalogPolicy;
    readonly githubInstallationId: string | null;
  };
}

interface Destination {
  readonly id: AddWorkspaceDestinationId;
  readonly label: string;
  readonly maxLength: number;
  readonly pendingLabel: string;
  readonly config: AddWorkspaceDestinationConfig;
}

export function AddWorkspaceDialog(
  props: AddWorkspaceDialogProps,
): JSX.Element {
  const { cloudGit } = props;
  const [returnTo, setReturnTo] = useState(cloudGit?.returnTo);
  if (cloudGit === undefined) {
    return (
      <AddWorkspaceDialogBody
        {...props}
        controller={null}
        onSourceChange={ignoreSourceChange}
      />
    );
  }
  return (
    <GitHubCloudConnectionScope
      key={cloudGit.userId}
      userId={cloudGit.userId}
      returnTo={returnTo ?? cloudGit.returnTo}
    >
      {(controller) => (
        <AddWorkspaceDialogBody
          {...props}
          controller={controller}
          onSourceChange={(source) =>
            setReturnTo(addProjectReturnTo(source, window.location))
          }
        />
      )}
    </GitHubCloudConnectionScope>
  );
}

function ignoreSourceChange(): void {}

interface AddWorkspaceDialogBodyProps extends AddWorkspaceDialogProps {
  readonly controller: GitHubCloudConnectionController | null;
  readonly onSourceChange: (source: AddWorkspaceCloudSource) => void;
}

function AddWorkspaceDialogBody({
  sidebarAnchor,
  onClose,
  cloud,
  device,
  onConnectDevice,
  blueprints,
  sharedTemplates = [],
  organization,
  cloudGit,
  cloudRepository,
  controller,
  onSourceChange,
  orgOwnerNudge,
  submissionIdentity,
}: AddWorkspaceDialogBodyProps): JSX.Element {
  const [catalogSelected, setCatalogSelected] = useState(
    Boolean(sidebarAnchor && organization),
  );
  const [gitUrl, setGitUrl] = useState('');
  const valueFieldId = useId();
  const formId = useId();
  const destinations = useMemo<readonly Destination[]>(() => {
    const entries: Destination[] = [];
    if (cloud) {
      entries.push({
        id: 'cloud',
        label: CLOUD_BACKEND_LABEL,
        maxLength: 256,
        pendingLabel: 'Creating…',
        config: cloud,
      });
    }
    if (device && organization === undefined) {
      entries.push({
        id: 'device',
        label: REMOTE_CONTROL_LABEL,
        maxLength: 512,
        pendingLabel: 'Cloning…',
        config: device,
      });
    }
    return entries;
  }, [cloud, device, organization]);

  const firstAvailable = destinations.find(
    (entry) => entry.config.onCreate !== undefined,
  );
  const cloudGitState = useAddWorkspaceCloudGit({
    cloudGit,
    controller,
    organization,
    onSourceChange,
  });

  const [draft, setDraft] = useState<{
    readonly id: AddWorkspaceDestinationId | null;
    readonly cloud: string;
    readonly device: string;
    readonly error: string | null;
  }>({
    id: firstAvailable?.id ?? null,
    cloud: cloudGitState.inputs.projectName,
    device: '',
    error: null,
  });
  const updateDraft = (
    id: AddWorkspaceDestinationId,
    value: string,
    error: string | null = null,
  ): void => {
    setDraft((current) => ({ ...current, id, [id]: value, error }));
  };
  const submissionKey = JSON.stringify([
    submissionIdentity ?? orgOwnerNudge?.identity,
    draft.id,
    draft.id === 'cloud' ? draft.cloud.trim() : draft.device,
  ]);
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const submitting = submittingKey === submissionKey;
  const setSubmitting = (next: boolean): void => {
    setSubmittingKey(next ? submissionKey : null);
  };
  const repositoryCreate = useAddWorkspaceRepositoryCreate({
    cloudGit,
    controller,
    onClose,
    setSubmitting,
    onMessage: (error) =>
      setDraft((current) => ({
        ...current,
        id: 'cloud',
        cloud: current.cloud.trim(),
        error,
      })),
  });
  const repositoryOutcome = repositoryCreate.outcome;
  const repositoryFailure = repositoryCreate.failure;
  const [blueprintId, setBlueprintId] = useState<string | null>(null);
  const [blueprintsExpanded, setBlueprintsExpanded] = useState(false);
  const drafted = destinations.find((entry) => entry.id === draft.id);
  const selected =
    drafted && (submitting || drafted.config.onCreate !== undefined)
      ? drafted
      : firstAvailable;
  const [appearance, setAppearance] = useState<ProjectAppearance>({});
  const onCreate = selected?.config.onCreate;
  const create: AddWorkspaceDestinationConfig['onCreate'] =
    selected?.id === 'cloud' &&
    onCreate &&
    (appearance.glyph || appearance.color)
      ? async (...args) => {
          const result = await onCreate(...args);
          if (
            result &&
            typeof result === 'object' &&
            'workspaceId' in result &&
            result.workspaceId
          ) {
            saveProjectAppearance(
              cloudWorkspaceLocalId(result.workspaceId),
              appearance,
            );
          }
          return result;
        }
      : onCreate;
  const owned = selected !== undefined && draft.id === selected.id;
  const value = owned ? draft[selected.id] : '';
  const trimmed = value.trim();
  const sourcesShown = selected?.id === 'cloud' && cloudGitState.offered;

  const nudgeKey =
    orgOwnerNudge !== undefined && selected?.id === 'device'
      ? JSON.stringify([orgOwnerNudge.identity, value])
      : null;
  const [nudgeState, setNudgeState] =
    useState<OrgOwnerNudgeState>(IDLE_ORG_OWNER_NUDGE);
  if (nudgeState.phase !== 'idle' && nudgeState.key !== nudgeKey) {
    setNudgeState(IDLE_ORG_OWNER_NUDGE);
  }
  const nudge =
    nudgeState.phase !== 'idle' && nudgeState.key === nudgeKey
      ? nudgeState
      : IDLE_ORG_OWNER_NUDGE;
  const nudgeOperation = useRef(0);
  const nudgeInFlight = useRef<number | null>(null);
  const createOperation = useRef(0);
  const createInFlight = useRef(false);
  useEffect(
    () => (): void => {
      createOperation.current += 1;
      createInFlight.current = false;
    },
    [submissionKey],
  );
  useEffect(
    () => (): void => {
      nudgeOperation.current += 1;
    },
    [nudgeKey],
  );
  const nudgeBusy = (): boolean =>
    nudgeInFlight.current === nudgeOperation.current;
  const claimNudge = (): number => {
    nudgeOperation.current += 1;
    nudgeInFlight.current = nudgeOperation.current;
    return nudgeOperation.current;
  };
  const releaseNudge = (token: number): void => {
    if (nudgeInFlight.current === token) nudgeInFlight.current = null;
  };
  const nudgeActing = nudge.phase === 'action';
  const nudgeNoticeRef = useRef<HTMLDivElement | null>(null);
  const nudgeChoiceToken = nudge.phase === 'choice' ? nudge.token : null;
  useEffect((): void => {
    if (nudgeChoiceToken !== null) nudgeNoticeRef.current?.focus();
  }, [nudgeChoiceToken]);

  const { repositorySource, canSubmit } = addWorkspaceSubmitGate({
    sourcesShown,
    state: cloudGitState,
    failure: repositoryFailure,
    ready: create !== undefined && !submitting && nudge.phase === 'idle',
    nameEntered: trimmed.length > 0,
  });
  const blueprintChoices =
    selected?.id === 'cloud' && repositorySource === null
      ? (blueprints ?? [])
      : [];
  const hiddenBlueprints = Math.max(
    0,
    blueprintChoices.length - VISIBLE_BLUEPRINT_LIMIT,
  );
  const visibleBlueprints =
    blueprintsExpanded || hiddenBlueprints === 0
      ? blueprintChoices
      : blueprintChoices.slice(0, VISIBLE_BLUEPRINT_LIMIT);
  const selectedBlueprint =
    blueprintId === null
      ? null
      : (blueprintChoices.find((entry) => entry.externalId === blueprintId) ??
        null);
  const selectedSharedTemplate =
    selected?.id !== 'cloud' ||
    repositorySource !== null ||
    blueprintId === null
      ? null
      : (sharedTemplates.find(
          (entry) => `shared:${entry.externalId}` === blueprintId,
        ) ?? null);

  const isChecking = (entry: Destination): boolean =>
    entry.config.onCreate === undefined && entry.config.checking === true;
  const anyChecking = destinations.some(isChecking);
  const statesNoDestination = !anyChecking;

  const select = (id: AddWorkspaceDestinationId): void => {
    if (submitting || nudgeActing || id === draft.id) return;
    setDraft({ ...draft, id, error: null });
    repositoryCreate.clearFailure();
  };

  const frozen = submitting || repositoryOutcome !== null || nudgeActing;

  const clearFailure = (): void => {
    repositoryCreate.clearFailure();
    if (draft.error !== null) setDraft({ ...draft, error: null });
  };

  const selectSource = (next: AddWorkspaceCloudSource): void => {
    if (submitting || next === cloudGitState.source) return;
    clearFailure();
    cloudGitState.selectSource(next);
  };

  const recoverCreatedRepository = (next: 'github' | 'url'): void => {
    clearFailure();
    cloudGitState.recoverCreatedRepository(next);
  };

  const catalogWithheld = useOrgProjectCatalogWithheld({
    sessionKey: organization?.catalogPolicy?.sessionKey ?? null,
    knownEmpty: organization?.catalogPolicy?.knownEmpty ?? false,
    role: organization?.catalogPolicy?.role,
    otherOptionsAvailable: firstAvailable !== undefined,
  });
  if (catalogWithheld && catalogSelected) setCatalogSelected(false);
  const catalogOffered =
    organization !== undefined &&
    (organization.catalogHandoff || !catalogWithheld);
  const catalogOpen =
    catalogOffered &&
    (organization?.catalogHandoff ||
      catalogSelected ||
      (firstAvailable === undefined && !submitting));
  const reviewUrl = (): void => {
    if (frozen) return;
    clearFailure();
    cloudGitState.selectSource('url', gitUrl.trim());
    setGitUrl('');
  };
  const reviewingUrl =
    sourcesShown && repositorySource === null && Boolean(gitUrl.trim());

  const handleSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (reviewingUrl) {
      reviewUrl();
      return;
    }
    if (repositorySource !== null) {
      const submission = cloudGitState.submission;
      if (canSubmit && create && submission !== null) {
        await repositoryCreate.submit(create, {
          ...submission,
          name: trimmed || submission.name,
        });
      }
      return;
    }
    if (!canSubmit || !create || !selected) return;
    if (nudge.phase !== 'idle' || nudgeBusy() || createInFlight.current) return;
    const held: HeldSubmission = {
      destinationId: selected.id,
      draftValue: value,
      executionValue:
        selected.id === 'device' ? normalizeRepositoryCloneUrl(value) : trimmed,
      create,
      blueprint: selectedSharedTemplate
        ? {
            blueprintExternalId: selectedSharedTemplate.externalId,
            blueprintContentHash: selectedSharedTemplate.pinnedContentHash,
            seed: 'shared',
          }
        : selectedBlueprint
          ? {
              blueprintExternalId: selectedBlueprint.externalId,
              blueprintContentHash: selectedBlueprint.contentHash,
            }
          : undefined,
    };
    if (orgOwnerNudge === undefined || nudgeKey === null) {
      await runCreate(held);
      return;
    }
    const token = claimNudge();
    setNudgeState({ phase: 'lookup', key: nudgeKey, token });
    let lookup: OrgRepositoryOwnerLookup;
    try {
      lookup = await orgOwnerNudge.find(held.executionValue);
    } catch {
      lookup = { kind: 'none' };
    }
    if (nudgeOperation.current !== token) return;
    releaseNudge(token);
    if (lookup.kind === 'none') {
      setNudgeState(IDLE_ORG_OWNER_NUDGE);
      await runCreate(held);
      return;
    }
    setNudgeState({
      phase: 'choice',
      key: nudgeKey,
      token,
      owner: lookup,
      held,
      error: null,
    });
  };

  const runCreate = async (held: HeldSubmission): Promise<void> => {
    if (createInFlight.current) return;
    createInFlight.current = true;
    const token = ++createOperation.current;
    const failWith = (message: string): void => {
      if (createOperation.current !== token) return;
      updateDraft(held.destinationId, held.draftValue, message);
    };
    setSubmitting(true);
    updateDraft(held.destinationId, held.draftValue);
    try {
      const result = await held.create(held.executionValue, held.blueprint);
      if (createOperation.current !== token) return;
      const failure = addWorkspaceCreateFailureMessage(result);
      if (failure) {
        failWith(
          held.destinationId === 'device'
            ? remoteControlRepositoryCloneErrorMessage(failure)
            : failure,
        );
        return;
      }
      onClose();
    } catch (cause) {
      failWith(
        held.destinationId === 'device'
          ? remoteControlRepositoryCloneErrorMessage(cause)
          : cause instanceof Error && cause.message.trim()
            ? cause.message
            : 'Unable to create the project.',
      );
    } finally {
      if (createOperation.current === token) {
        createInFlight.current = false;
        setSubmitting(false);
      }
    }
  };

  const continueHeldSubmission = async (): Promise<void> => {
    if (nudge.phase !== 'choice' || nudgeBusy()) return;
    const token = claimNudge();
    setNudgeState({ ...nudge, phase: 'action', token, error: null });
    await runCreate(nudge.held);
    releaseNudge(token);
    setNudgeState((current) =>
      current.phase !== 'idle' && current.token === token
        ? IDLE_ORG_OWNER_NUDGE
        : current,
    );
  };

  const addHeldToOrganization = async (): Promise<void> => {
    if (nudge.phase !== 'choice' || orgOwnerNudge === undefined || nudgeBusy())
      return;
    const choice = nudge;
    const token = claimNudge();
    setNudgeState({ ...choice, phase: 'action', token, error: null });
    let refusal: string | null;
    try {
      refusal = await orgOwnerNudge.addToOrganization(choice.owner);
    } catch {
      refusal = orgRepositoryOwnerSwitchFailure(choice.owner.organizationName);
    }
    releaseNudge(token);
    if (refusal === null) {
      setCatalogSelected(true);
      setNudgeState((current) =>
        current.phase !== 'idle' && current.token === token
          ? IDLE_ORG_OWNER_NUDGE
          : current,
      );
      return;
    }
    if (nudgeOperation.current !== token) return;
    setNudgeState({ ...choice, phase: 'choice', token, error: refusal });
  };

  const deviceStep = selected?.id === 'device';
  const gitStep = repositorySource !== null;
  const canReturnToCloud = deviceStep && cloud?.onCreate !== undefined;
  const hasChoices =
    selected?.id === 'cloud' &&
    (sourcesShown || destinations.length > 1 || catalogOffered);
  const choosing = !catalogOpen && hasChoices && !gitStep && !repositoryOutcome;
  const showSubmit =
    !catalogOpen &&
    repositoryOutcome === null &&
    selected !== undefined &&
    (create !== undefined || submitting) &&
    nudge.phase !== 'choice' &&
    nudge.phase !== 'action';
  const sources: ProjectSource[] = [];
  if (choosing || (!catalogOpen && !selected && !repositoryOutcome)) {
    for (const entry of destinations) {
      if (entry.id === selected?.id) continue;
      const checking = isChecking(entry);
      const available = entry.config.onCreate !== undefined;
      const connect =
        entry.id === 'device' && !available && !checking
          ? onConnectDevice
          : undefined;
      sources.push({
        testId: `chat-add-workspace-destination-${entry.id}`,
        label:
          entry.id === 'device'
            ? 'Clone on a connected device'
            : `Create in ${entry.label}`,
        icon: entry.id === 'device' ? DeviceBackendIcon : CloudBackendIcon,
        disabled: !available || frozen,
        description: !available ? (
          <span aria-live="polite" className="fg-secondary">
            {checking ? (
              <span data-testid={`chat-add-workspace-checking-${entry.id}`}>
                <LoadingSpinner decorative /> {CHECKING_LABEL}
              </span>
            ) : (
              <span data-testid={`chat-add-workspace-unavailable-${entry.id}`}>
                {entry.config.filesOnlyReason ??
                  (connect
                    ? 'Connect a computer to clone a repository there.'
                    : entry.config.unavailableReason)}
              </span>
            )}
          </span>
        ) : (
          'Paste a Git URL to clone on your computer.'
        ),
        action: connect ? (
          <Button
            size="compact"
            disabled={frozen}
            onClick={() => {
              onClose();
              connect();
            }}
            data-testid="chat-add-workspace-connect-device"
          >
            {CONNECT_DEVICE_LABEL}
          </Button>
        ) : undefined,
        onSelect: () => select(entry.id),
      });
    }
  }

  const projectFields =
    selected?.id === 'device' ? (
      <FormField
        label="Git repository URL"
        id={valueFieldId}
        description="Your device makes its own copy and names the project after it."
        dataTestId="chat-add-workspace-value-field"
      >
        <TextInput
          id={valueFieldId}
          value={value}
          autoFocus
          data-dialog-initial-focus=""
          maxLength={selected.maxLength}
          disabled={submitting || nudgeActing}
          placeholder="https://github.com/org/repo.git"
          onChange={(event) => updateDraft('device', event.target.value)}
          data-testid="chat-add-workspace-value"
        />
      </FormField>
    ) : selected ? (
      <>
        <ProjectNameInput
          id={valueFieldId}
          appearance={appearance}
          onAppearanceChange={setAppearance}
          value={value}
          maxLength={selected.maxLength}
          disabled={submitting}
          onChange={(name) => {
            updateDraft('cloud', name);
            cloudGitState.setProjectName(name);
          }}
          testId="chat-add-workspace-value"
        />
        {sourcesShown && controller && !blueprintId && (
          <ProjectRepositoryInput
            id="chat-project-repository"
            value={gitUrl}
            maxLength={GITHUB_REPOSITORY_URL_MAX_LENGTH}
            onChange={setGitUrl}
            onAdd={reviewUrl}
            addLabel="Continue"
            placeholder="Paste a GitHub URL"
            onBrowse={() => selectSource(cloudGitState.lastRepositorySource)}
            disabled={frozen}
            browseTestId="chat-add-workspace-project-github"
          />
        )}
        {!reviewingUrl &&
        (blueprintChoices.length > 0 || sharedTemplates.length > 0) ? (
          <Disclosure
            label="Use a template"
            dataTestId="chat-add-workspace-blueprints"
            hint={selectedSharedTemplate?.name ?? selectedBlueprint?.name}
            defaultOpen={blueprintId !== null}
          >
            <div
              role="group"
              aria-label="Starting point"
              className="flex flex-wrap gap-1.5"
            >
              {visibleBlueprints.map((entry) => {
                const active = blueprintId === entry.externalId;
                return (
                  <StartingPointChip
                    key={entry.externalId}
                    name={entry.name}
                    description={entry.description}
                    selected={active}
                    disabled={submitting}
                    onToggle={() =>
                      setBlueprintId(active ? null : entry.externalId)
                    }
                    data-testid={`chat-add-workspace-blueprint-${entry.externalId}`}
                  />
                );
              })}
            </div>
            {sharedTemplates.length > 0 ? (
              <div
                className="pt-2 flex flex-col gap-1.5"
                data-testid="chat-add-workspace-shared-templates"
              >
                <span className="text-xs font-medium fg-secondary">
                  Shared with you
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {sharedTemplates.map((entry) => {
                    const selectionId = `shared:${entry.externalId}`;
                    const active = blueprintId === selectionId;
                    return (
                      <StartingPointChip
                        key={entry.externalId}
                        name={entry.name}
                        description={entry.description}
                        selected={active}
                        disabled={submitting}
                        onToggle={() =>
                          setBlueprintId(active ? null : selectionId)
                        }
                        data-testid={`chat-add-workspace-shared-template-${entry.externalId}`}
                      />
                    );
                  })}
                </div>
              </div>
            ) : null}
            {hiddenBlueprints > 0 && !blueprintsExpanded ? (
              <div className="text-xs">
                <Button
                  variant="link"
                  onClick={() => setBlueprintsExpanded(true)}
                  data-testid="chat-add-workspace-blueprints-see-more"
                >
                  Show {hiddenBlueprints} more
                </Button>
              </div>
            ) : null}
            <span className="text-xs fg-secondary">
              {selectedSharedTemplate
                ? selectedSharedTemplate.description
                : selectedBlueprint
                  ? selectedBlueprint.description
                  : 'Sets up instructions and suggestions. You can change any of this later.'}
            </span>
          </Disclosure>
        ) : null}
      </>
    ) : null;

  const submitLabel =
    nudge.phase === 'lookup'
      ? OWNER_LOOKUP_LABEL
      : addWorkspaceSubmitLabel(repositorySource, submitting, selected);
  const repositoryFields =
    repositorySource !== null && controller !== null ? (
      <AddWorkspaceSourceTabs
        state={cloudGitState}
        controller={controller}
        repositorySource={repositorySource}
        busy={submitting}
        onSelect={selectSource}
        onEdit={clearFailure}
      />
    ) : null;
  const startAgain = cloudRepository
    ? (): void => {
        cloudRepository.abandon();
        clearFailure();
      }
    : undefined;

  const createForm =
    repositoryOutcome !== null && cloudGit !== undefined ? (
      <AddWorkspaceRepositoryOutcome
        userKey={cloudGit.userId}
        outcome={repositoryOutcome}
        host={cloudRepository}
        onReady={(workspaceId) => {
          clearRepositoryCreateDraft(cloudGit.userId);
          onClose();
          cloudRepository?.onSetupReady(workspaceId);
        }}
        onClose={onClose}
      />
    ) : (
      <>
        {draft.error ? (
          draft.id === 'device' ? (
            <RepositoryCloneError
              testId="chat-add-workspace-error"
              message={draft.error}
              prefix={owned || !drafted ? undefined : drafted.label}
            />
          ) : (
            <ErrorBanner
              errorSource="chat-add-workspace-error"
              className=""
              testId="chat-add-workspace-error"
              error={
                owned || !drafted
                  ? draft.error
                  : `${drafted.label}: ${draft.error}`
              }
            />
          )
        ) : null}
        {repositoryFailure ? (
          <AddWorkspaceRepositoryFailure
            failure={repositoryFailure}
            busy={submitting}
            onRecover={recoverCreatedRepository}
            onStartAgain={startAgain}
          />
        ) : null}
        {selected && (create || submitting) ? (
          <form
            id={formId}
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              void handleSubmit(event);
            }}
          >
            {repositoryFields ?? projectFields}
            {nudge.phase === 'choice' || nudge.phase === 'action' ? (
              <div
                ref={nudgeNoticeRef}
                tabIndex={-1}
                role="group"
                aria-label={
                  orgRepositoryOwnerNoticeCopy({
                    repositoryName: nudge.owner.repositoryName,
                    organizationName: nudge.owner.organizationName,
                    currentScopeName: PERSONAL_SCOPE_NAME,
                  }).title
                }
                data-testid="chat-add-workspace-org-owner"
                className="focus-ring flex flex-col gap-2"
              >
                <ErrorBanner
                  errorSource="chat-add-workspace-org-owner-error"
                  className=""
                  error={nudge.error}
                  testId="chat-add-workspace-org-owner-error"
                />
                <OrgRepositoryOwnerNotice
                  repositoryName={nudge.owner.repositoryName}
                  organizationName={nudge.owner.organizationName}
                  currentScopeName={PERSONAL_SCOPE_NAME}
                  pending={nudge.phase === 'action'}
                  onContinue={() => {
                    void continueHeldSubmission();
                  }}
                  onAddToOrganization={() => {
                    void addHeldToOrganization();
                  }}
                />
              </div>
            ) : null}
          </form>
        ) : statesNoDestination ? (
          <p
            role="status"
            data-testid="chat-add-workspace-none-available"
            className="text-s fg-secondary"
          >
            No project destination is available right now.
          </p>
        ) : null}
      </>
    );

  if (catalogOpen && organization) {
    return (
      <OrgProjectChooser
        key={JSON.stringify([
          organization.catalogPolicy?.sessionKey ?? organization.name,
          organization.catalogHandoff?.projectId,
        ])}
        initialProjectId={organization.catalogHandoff?.projectId}
        anchor={organization.catalogHandoff ? undefined : sidebarAnchor}
        organizationName={organization.name}
        dataTestId="chat-add-workspace-dialog"
        onClose={onClose}
        onCreate={
          firstAvailable && !organization.catalogHandoff
            ? () => setCatalogSelected(false)
            : undefined
        }
      >
        {organization.catalog}
      </OrgProjectChooser>
    );
  }
  return (
    <AddProjectDialog
      projectForm={
        (!gitStep || repositorySource === 'github') && !repositoryOutcome
      }
      onClose={onClose}
      busy={submitting}
      scopeName={
        organization?.name ??
        (!choosing && selected?.id === 'cloud'
          ? CLOUD_BACKEND_LABEL
          : undefined)
      }
      stepTitle={
        repositoryOutcome
          ? 'Repository setup'
          : gitStep
            ? 'Use GitHub'
            : deviceStep
              ? 'Clone on a connected device'
              : selected?.id === 'cloud' && !catalogOpen
                ? organization
                  ? `New project in ${organization.name}`
                  : 'New project'
                : undefined
      }
      back={
        (gitStep || canReturnToCloud) && !repositoryOutcome && !nudgeActing
          ? {
              testId: 'chat-add-workspace-back',
              onSelect: () => {
                if (gitStep) {
                  setCatalogSelected(false);
                  selectSource('cowork');
                } else if (deviceStep) select('cloud');
                else clearFailure();
              },
            }
          : undefined
      }
      dataTestId="chat-add-workspace-dialog"
      footer={
        showSubmit ? (
          <>
            <Button
              type="button"
              size="compact"
              disabled={submitting}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form={formId}
              formNoValidate={reviewingUrl}
              variant="primary"
              size="compact"
              disabled={reviewingUrl ? frozen : !canSubmit}
              data-testid="chat-add-workspace-submit"
            >
              {reviewingUrl ? 'Continue' : submitLabel}
            </Button>
          </>
        ) : undefined
      }
    >
      {createForm}
      <ProjectSources sources={sources} autoFocus={!selected} />
    </AddProjectDialog>
  );
}
