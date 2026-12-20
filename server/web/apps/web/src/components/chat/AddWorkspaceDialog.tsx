'use client';

// Cloud creates a project from a name or GitHub. A paired device can
// clone a URL. Never submit the field from one destination to the other.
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

/**
 * Shown while a destination's availability is still being resolved, in the same
 * line the outcome will occupy.
 *
 * Not new vocabulary: `Checking connection` is the label the connection-status
 * table in `docs/ux-writing.md` already assigns to "no status reported yet",
 * which is exactly this state. The ellipsis is the in-progress form that
 * document's Progress section asks for.
 */
const CHECKING_LABEL = 'Checking connection…';

/**
 * How many Blueprints render before the rest fold behind a reveal link
 * (CAN-2964 §7.1).
 *
 * Six is the size of the curated set, so today it shows in full and no reveal
 * link renders. The link is not dead code — the curated set is server-side
 * editable, so a seventh Blueprint brings it straight back.
 */
const VISIBLE_BLUEPRINT_LIMIT = 6;

/** The submit label while the paired device is asked who holds a repository. */
const OWNER_LOOKUP_LABEL = 'Checking…';

/** The scope the nudge applies in, as the notice names it. */
const PERSONAL_SCOPE_NAME = 'Personal';

export interface AddWorkspaceBlueprintSelection {
  readonly blueprintExternalId: string;
  readonly blueprintContentHash: string;
  readonly seed?: 'curated' | 'shared';
}

/**
 * What a create resolves with: a failure message or `null` on success (the
 * Remote Control destination), or the cloud destination's explicit outcome
 * (REG-3021): `ready`, `pending`, `failed-with-workspace` or
 * `failed-before-workspace`.
 */
export type AddWorkspaceCreateResult =
  | string
  | null
  | CloudWorkspaceCreateOutcome;

/** The message to keep the dialog open on, or `null` to close it. */
export function addWorkspaceCreateFailureMessage(
  result: AddWorkspaceCreateResult,
): string | null {
  return result === null || typeof result === 'string'
    ? result
    : cloudWorkspaceCreateOutcomeMessage(result);
}

export interface AddWorkspaceDestinationConfig {
  /**
   * Runs the creation. Resolves with a message when it failed (the dialog stays
   * open and shows it), `null` on success, or the cloud destination's explicit
   * outcome. `repository` is the selected repository source (REG-3021), passed
   * only when one was chosen. Omitted ⇒ the destination renders disabled,
   * explained by {@link unavailableReason}.
   */
  readonly onCreate?: (
    value: string,
    blueprint?: AddWorkspaceBlueprintSelection,
    repository?: CloudRepositorySourceInput,
  ) => Promise<AddWorkspaceCreateResult>;
  readonly unavailableReason?: string;
  /**
   * The host does not KNOW yet whether this destination can be used — the
   * check that decides it is still in flight.
   *
   * Distinct from an omitted `onCreate` on its own, which means the answer is
   * in and it is no. Collapsing the two states let the dialog open on a
   * verdict it had not reached: the device row stated "not connected" from
   * the first frame and then, seconds later, grew a Connect button (or went
   * live) when the session fetch landed. A user who read the first frame was
   * told something that was not yet true.
   */
  readonly checking?: boolean;
}

/**
 * The create-time nudge of the hybrid organization-project model (CAN-3591),
 * as desktop's Add project has it: before a Personal Remote Control clone, ask
 * which organization holds the repository and offer to add it there.
 *
 * The lookup is advisory. No match, a failure or a rejection runs the clone
 * that was submitted. Choosing the organization never falls back to a clone.
 */
export interface AddWorkspaceOrgOwnerNudge {
  /**
   * What a held submission belongs to: the account, the paired session and
   * the scope. A change drops a pending lookup or choice. Compared by value,
   * so the host may rebuild this object on every render.
   */
  readonly identity: string;
  /** Resolves `none` when nothing matched; a rejection reads the same. */
  readonly find: (remoteUrl: string) => Promise<OrgRepositoryOwnerLookup>;
  /**
   * Switches to the organization and hands its catalog the project to add.
   * A string is the refusal to show with the notice. `null` means the host
   * took the handoff, not that the desktop finished setting the project up.
   */
  readonly addToOrganization: (
    owner: OrgRepositoryOwnerMatch,
  ) => Promise<string | null>;
}

/** A create exactly as it was submitted, held while the member decides. */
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
      /** `choice` waits for the member; `action` is running their choice. */
      readonly phase: 'choice' | 'action';
      readonly key: string;
      readonly token: number;
      readonly owner: OrgRepositoryOwnerMatch;
      readonly held: HeldSubmission;
      readonly error: string | null;
    };

const IDLE_ORG_OWNER_NUDGE: OrgOwnerNudgeState = { phase: 'idle' };

/** The selected organization's catalog, as the availability policy reads it. */
export interface AddWorkspaceOrgCatalogPolicy {
  /** The selected organization's role; `undefined` while unresolved. */
  readonly role: WorkspaceContextOrganizationRole | undefined;
  /** A current, authorized read of this organization's catalog is empty. */
  readonly knownEmpty: boolean;
  /** This open of the dialog, for this organization and account. */
  readonly sessionKey: string;
}

export interface AddWorkspaceDialogProps {
  readonly sidebarAnchor?: HTMLButtonElement | undefined;
  readonly onClose: () => void;
  /** Account/session/scope identity, independent of device availability. */
  readonly submissionIdentity?: string;
  /**
   * Present only where the nudge applies (CAN-3591): Personal scope with a
   * paired device that can take commands. Omitted keeps the device submit
   * exactly as it was. It never applies to the cloud destination.
   */
  readonly orgOwnerNudge?: AddWorkspaceOrgOwnerNudge;
  /** Omitted when this deployment does not offer cloud projects. */
  readonly cloud?: AddWorkspaceDestinationConfig;
  /** Omitted ⇒ not offered at all. */
  readonly device?: AddWorkspaceDestinationConfig;
  /**
   * The Cloud Git gate's entry for this dialog (REG-3021): the signed-in
   * user's stable key, the source to open on, and the same-origin path the
   * GitHub OAuth round-trip returns to. Present only when Cloud Git is on
   * for a signed-in, non-guest cloud user; omitted keeps the dialog exactly as
   * it was before Cloud Git (no repository sources, no connection requests).
   *
   * Present, the dialog mounts ONE GitHub for cloud controller for its whole
   * lifetime (keyed by `userId`), shared by every source, and the cloud
   * destination offers the name field and optional repository setup. In an
   * organization only the organization's GitHub installation is offered
   * (REG-3091).
   */
  readonly cloudGit?: AddProjectCloudGit;
  /**
   * The host's actions for a repository create's outcome (REG-3021): land on
   * a project whose setup finished, open its settings, abandon the request.
   * Present with `cloudGit`; the outcome states render from here.
   */
  readonly cloudRepository?: CloudRepositoryCreateHost;
  /**
   * Offered inside the device destination while it is unavailable. Selecting it
   * hands over to the host's pairing dialog, so this one closes first.
   */
  readonly onConnectDevice?: () => void;
  /**
   * Curated Blueprints offered for the CLOUD destination only (CAN-2964 §7.2).
   * An empty or omitted catalog renders no chips at all, which degrades to
   * today's exact create path: a project with no Blueprint behind it.
   *
   * Deliberately ungated: Work mode is the only mode this surface has, so
   * there is no `navigationMode` concept on web to branch on.
   */
  readonly blueprints?: readonly CuratedBlueprintCatalogItem[];
  /** Member-visible Team and Organization templates, grouped separately. */
  readonly sharedTemplates?: readonly WorkspaceTemplateShareSummary[];
  /**
   * Organization projects can only be created in the cloud.
   */
  readonly organization?: {
    readonly name: string;
    readonly catalog: (selection: OrgProjectSelection) => ReactNode;
    readonly catalogHandoff?: { readonly projectId: string } | null;
    /**
     * What decides whether a member skips an empty catalog (CAN-3984).
     * Absent, the catalog is always offered.
     */
    readonly catalogPolicy?: AddWorkspaceOrgCatalogPolicy;
    /**
     * The organization's active GitHub App installation id (REG-3091), the
     * only one its repository projects can come from; null without one.
     */
    readonly githubInstallationId: string | null;
  };
}

interface Destination {
  readonly id: AddWorkspaceDestinationId;
  readonly label: string;
  /** Mirrors the destination's own server-side limit, so the field cannot
   * accept input that is guaranteed to fail the round trip. */
  readonly maxLength: number;
  readonly pendingLabel: string;
  readonly config: AddWorkspaceDestinationConfig;
}

export function AddWorkspaceDialog(
  props: AddWorkspaceDialogProps,
): JSX.Element {
  const { cloudGit } = props;
  // The GitHub round-trip returns to the source the user is on, so Connect
  // started from URL reopens URL. Derived when the source changes (an event),
  // never while rendering.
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
    // One controller for the dialog's lifetime, started over only for
    // another account; every source and the Connect step read it.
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
  // The catalog remains the fallback when no creation destination is available.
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
        // `MAX_NAME_LENGTH` in apps/web/src/app/api/cloud/workspaces/route.ts.
        maxLength: 256,
        pendingLabel: 'Creating…',
        config: cloud,
      });
    }
    // In an organization, a create makes only what lands in it, as desktop's
    // does (CAN-3537): the cloud create is filed under the organization
    // (CAN-3458), but a Remote Control clone is a Personal project the
    // organization sidebar hides, so it would seem to vanish.
    if (device && organization === undefined) {
      entries.push({
        id: 'device',
        label: REMOTE_CONTROL_LABEL,
        // No server-side cap on the remote URL; this is a sanity bound.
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
  // The repository sources (REG-3021), offered with Cloud Git on. In an
  // organization, only its own GitHub installation (REG-3091).
  const cloudGitState = useAddWorkspaceCloudGit({
    cloudGit,
    controller,
    organization,
    onSourceChange,
  });

  // Keep the project name and clone URL separate across Back and re-entry.
  // A device disconnect can also change the destination without a click.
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
  // A repository create's outcome (REG-3021): the project it made and is
  // still setting up, or why it made nothing.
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
  // Two states (CAN-2964 §9.2): `null` is nothing selected and NOTHING is
  // pre-checked, a string is a Blueprint. Not picking one IS the empty
  // project, so the picker offers no option that means the same thing as
  // leaving it alone.
  const [blueprintId, setBlueprintId] = useState<string | null>(null);
  const [blueprintsExpanded, setBlueprintsExpanded] = useState(false);
  // Availability is re-checked on every render, not just membership: a
  // destination can lose its `onCreate` WHILE selected (the remote link drops
  // under an open dialog on a routine session poll). Matching on id alone would
  // hold the selection on a destination that can no longer submit and collapse
  // the whole form even though another destination is still live.
  const drafted = destinations.find((entry) => entry.id === draft.id);
  const selected =
    // ...but NOT while its own create is in flight. Swapping the form out from
    // under a pending request would hide what the user is waiting on, and the
    // submit is already addressed — the availability fallback applies once it
    // has settled.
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
  // Owned by another destination ⇒ not this one's input. Untouched in state, so
  // a destination that comes back finds its draft where the user left it.
  const owned = selected !== undefined && draft.id === selected.id;
  const value = owned ? draft[selected.id] : '';
  const trimmed = value.trim();
  // The source tabs belong to the cloud destination; anything else is the
  // form it always was.
  const sourcesShown = selected?.id === 'cloud' && cloudGitState.offered;

  // The organization owner nudge (CAN-3591). A held lookup or choice belongs
  // to one submission: this destination, this URL, and the host's account,
  // session and scope. `nudgeKey` is that submission's identity; anything
  // held under another key is dropped, never acted on.
  const nudgeKey =
    orgOwnerNudge !== undefined && selected?.id === 'device'
      ? JSON.stringify([orgOwnerNudge.identity, value])
      : null;
  const [nudgeState, setNudgeState] =
    useState<OrgOwnerNudgeState>(IDLE_ORG_OWNER_NUDGE);
  // Withdrawn in the same render the submission changed in, so typing the
  // URL back cannot revive what was held for it.
  if (nudgeState.phase !== 'idle' && nudgeState.key !== nudgeKey) {
    setNudgeState(IDLE_ORG_OWNER_NUDGE);
  }
  const nudge =
    nudgeState.phase !== 'idle' && nudgeState.key === nudgeKey
      ? nudgeState
      : IDLE_ORG_OWNER_NUDGE;
  // Every lookup and choice takes a token; a changed submission or a closed
  // dialog moves the counter on, so whatever resolves late finds it is stale.
  // `nudgeInFlight` is the synchronous half of the disabled controls: a
  // second submit, Enter or click in the same tick sees the first one's claim.
  const nudgeOperation = useRef(0);
  const nudgeInFlight = useRef<number | null>(null);
  const createOperation = useRef(0);
  const createInFlight = useRef(false);
  // A late create belongs to the submitted draft and account/session only.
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
  // The notice replaces the submit control the member was on, so focus goes
  // to it instead of falling back to the page.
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
    // The destination is frozen for the duration of a submit: the create is
    // already addressed to one of them, so re-pointing mid-flight would label
    // the pending button with the wrong verb and file the outcome against a
    // destination that was never asked to do anything.
    if (submitting || nudgeActing || id === draft.id) return;
    setDraft({ ...draft, id, error: null });
    repositoryCreate.clearFailure();
  };

  // Once a repository project exists, the dialog is about that project: the
  // destinations stay where they are, frozen, like during a submit.
  const frozen = submitting || repositoryOutcome !== null || nudgeActing;

  /** A failure shown for the previous input no longer applies. */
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

  // A member whose organization has nothing to add yet goes straight to a
  // destination that can create (CAN-3984). With none usable the catalog
  // stays, so the dialog never dead-ends.
  const catalogWithheld = useOrgProjectCatalogWithheld({
    sessionKey: organization?.catalogPolicy?.sessionKey ?? null,
    knownEmpty: organization?.catalogPolicy?.knownEmpty ?? false,
    role: organization?.catalogPolicy?.role,
    otherOptionsAvailable: firstAvailable !== undefined,
  });
  // Leave a withheld catalog for the selected destination, so offering it
  // again later never pulls the member out of a form.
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
    // Bound to what was SUBMITTED: the destination, the value and the create
    // callback. Nothing is re-read after the lookup below has been awaited.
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
      // Advisory: a failed lookup is no match.
      lookup = { kind: 'none' };
    }
    // The submission changed or the dialog closed while this waited. Its
    // answer, `none` and failures included, belongs to nothing now.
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

  /** The create path, for a submission made now or one that was held. */
  const runCreate = async (held: HeldSubmission): Promise<void> => {
    if (createInFlight.current) return;
    createInFlight.current = true;
    const token = ++createOperation.current;
    // Bind the outcome to the destination that was SUBMITTED, not to whatever
    // is selected when the promise settles — availability can change under an
    // in-flight create even with navigation disabled.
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

  /** "Add to Personal": the held clone, once, with no second lookup. */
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

  /** "Add to <organization>": the host's handoff. It never clones. */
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
      // The host switched scope, which is what ends this submission; the
      // organization's dialog opens on its catalog, where the Add runs.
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
  // A device-only session can go straight to the URL field. A GitHub
  // return already has a source and must reopen on that step.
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
      // Keep the connection status live and its remedy independently operable,
      // including when the row itself cannot be selected.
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
                {connect
                  ? 'Connect a computer to clone a repository there.'
                  : entry.config.unavailableReason}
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
            {/*
              Toggle buttons rather than radios: the selection is optional
              and clicking the active chip clears it, which a radio group
              cannot express now that there is no "none" option to check.
            */}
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
          // Completion releases the request before the dialog closes, so
          // closing never keeps a finished claim (B1).
          clearRepositoryCreateDraft(cloudGit.userId);
          onClose();
          cloudRepository?.onSetupReady(workspaceId);
        }}
        onClose={onClose}
      />
    ) : (
      <>
        {/* Dialog-level, not inside the form: a failure must stay visible even
            when its destination stops being the selected one before the user
            has read it. */}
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
        {/* `submitting` keeps the form mounted even if the destination lost its
            handler mid-flight — the request is still running, and unmounting
            its form would hide what the user is waiting on. */}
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
              // In place of the submit row (CAN-3591): the clone is held until
              // the member picks. The dialog's own close still dismisses it.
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
