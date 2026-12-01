'use client';

import {
  ControlButton,
  ProjectChoiceCard,
  ProjectDestinationCard,
} from '@canopy/ui-shared/components';

// ---------------------------------------------------------------------------
// One modal behind the sidebar's single "+" (REG-2818).
//
// Unifying the workspaces list (REG-2817) left two creation affordances sitting
// side by side in one header: the former Cloud section's "New workspace" action
// and the remote-clone "+". The list no longer says which one a row came from,
// so neither does the entry point — the destination choice moves inside.
//
// An unavailable destination is DISABLED rather than hidden, so the set of
// places a workspace can live reads the same in every state. The exception is a
// destination the deployment does not have at all (the cloud flag off), which is
// a kill switch rather than a runtime condition: advertising it would be
// offering something no retry can reach.
//
// A destination has THREE states here, not two: available, unavailable, and
// not-yet-known. The third one is why `checking` exists. The host resolves the
// remote link asynchronously, so a dialog that renders unavailability the
// moment it mounts publishes a verdict it has not reached — the device tile
// read "not connected" on open and then grew a Connect button once the session
// fetch landed. A spinner in the line the verdict will occupy says the true
// thing for that window, and the tile resolves in place rather than reflowing.
//
// The device destination carries the pairing action in its unavailable state —
// "no device is connected" is the one unavailability the user can fix without
// leaving the dialog. The remedy sits INSIDE that destination's card, directly
// beneath the status line that states the problem: a Connect button floating
// between the grid and the Name field belonged to neither, and told the one
// fixable state twice. (The sidebar's own card, REG-2814, is the other half of
// this same concept and is unaffected.)
//
// That nesting is why a destination is a wrapper `<div>` around its control
// rather than one button: a `<button>` cannot contain a `<button>`.
//
// It is also why the grid is a `role="group"` of `aria-pressed` toggles instead
// of a `radiogroup` of radios. A radiogroup's only permitted owned children are
// radios, so a Connect button inside a card would make the group an
// `aria-required-children` violation — and a `role="radio"` is a leaf role that
// may not own a focusable child either, so there is no arrangement that keeps
// radio semantics with the button in the card.
//
// Name the cost rather than implying this is a strict win: a toggle group does
// not announce set size and position ("1 of 2"), and does not carry the
// mutual-exclusivity contract a radiogroup does. What makes it the better trade
// here is that this grid never honoured that contract anyway — there is no
// roving tabindex and no arrow-key handling, so every tile has always been
// separately tabbable. `radiogroup` was promising keyboard behaviour the markup
// does not implement.
//
// The card wears the chrome; the toggle owns the selection, the tile's padding
// and hover fill (so paint and hit area are one rectangle), its own
// `focus-ring`, and the `chat-add-workspace-destination-{id}` testid that
// `chat-page.test.tsx` and `portal-add-workspace.spec.mjs` both select on.
// ---------------------------------------------------------------------------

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
  DialogModal,
  LoadingSpinner,
  TextInput,
  ErrorBanner,
  StartingPointChip,
} from '@canopy/ui-shared/components';
import {
  BuildingIcon,
  CloudBackendIcon,
  DeviceBackendIcon,
} from '@canopy/ui-shared/icons';
import {
  OrgRepositoryOwnerNotice,
  orgRepositoryOwnerNoticeCopy,
  orgRepositoryOwnerSwitchFailure,
} from '@canopy/ui-app';
import {
  orgProjectCatalogOption,
  useOrgProjectCatalogWithheld,
} from '@canopy/ui-app/org-project-catalog';
import type {
  OrgRepositoryOwnerLookup,
  OrgRepositoryOwnerMatch,
} from '@canopy/protocol/org-projects';
import type { WorkspaceContextOrganizationRole } from '@canopy/protocol/workspace-context';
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
   * verdict it had not reached: the device tile stated "not connected" from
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

/** The selected organization's catalog, as the tile policy reads it. */
export interface AddWorkspaceOrgCatalogPolicy {
  /** The selected organization's role; `undefined` while unresolved. */
  readonly role: WorkspaceContextOrganizationRole | undefined;
  /** A current, authorized read of this organization's catalog is empty. */
  readonly knownEmpty: boolean;
  /** This open of the dialog, for this organization and account. */
  readonly sessionKey: string;
}

export interface AddWorkspaceDialogProps {
  readonly onClose: () => void;
  /** Account/session/scope identity, independent of device availability. */
  readonly submissionIdentity?: string;
  /**
   * Present only where the nudge applies (CAN-3591): Personal scope with a
   * paired device that can take commands. Omitted keeps the device submit
   * exactly as it was. It never applies to the cloud destination.
   */
  readonly orgOwnerNudge?: AddWorkspaceOrgOwnerNudge;
  /** Omitted ⇒ not offered at all. See the kill-switch note above. */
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
   * destination offers Cowork, GitHub, URL and Create new. In an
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
   * The selected organization (CAN-3537). The dialog then opens on the
   * organization's catalog, which is the first tile of the row, as on
   * desktop. The organization-owned destinations (cloud only) are the tiles
   * beside it; with none, the catalog tile stands alone. The host renders the
   * catalog: the shared `OrgProjectCatalogList`.
   */
  readonly organization?: {
    readonly name: string;
    readonly catalog: ReactNode;
    /**
     * What decides whether a member skips an empty catalog (CAN-3984).
     * Absent, the catalog tile is always offered.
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
  readonly summary: string;
  readonly icon: JSX.Element;
  readonly fieldLabel: string;
  readonly placeholder: string;
  readonly hint: string;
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
  // An organization opens on its catalog; picking a destination tile leaves it.
  const [catalogSelected, setCatalogSelected] = useState(true);
  const valueFieldId = useId();
  const destinations = useMemo<readonly Destination[]>(() => {
    const entries: Destination[] = [];
    if (cloud) {
      entries.push({
        id: 'cloud',
        label: CLOUD_BACKEND_LABEL,
        summary: 'Runs on our servers. No device needed.',
        icon: <CloudBackendIcon size="sm" />,
        fieldLabel: 'Name',
        placeholder: '',
        hint: 'Chats in a project share one sandbox and its files.',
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
        // Describes the DESTINATION, not this form's one way of filling it.
        // "against a cloned repository" was both jargon and a narrower claim
        // than the destination makes: a project on a connected device does not
        // have to be code at all. The clone belongs to the field below, which
        // is where it is still stated.
        summary:
          'Runs on the device you connected, with your own files and tools.',
        icon: <DeviceBackendIcon size="sm" />,
        fieldLabel: 'Git repository URL',
        placeholder: 'https://github.com/org/repo.git',
        hint: 'Your device makes its own copy and names the project after it.',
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
  // The draft is SCOPED to the destination it was typed for. A "Git repository
  // URL" and a project "Name" are not interchangeable, and the effective
  // destination can change without the user touching anything (see `selected`),
  // so the value has to travel with its owner rather than live beside the
  // selection — otherwise a fallback re-labels the field and submits a repo URL
  // as a cloud workspace name.
  const [draft, setDraft] = useState<{
    readonly id: AddWorkspaceDestinationId | null;
    readonly value: string;
    readonly error: string | null;
  }>({ id: firstAvailable?.id ?? null, value: '', error: null });
  const submissionKey = JSON.stringify([
    submissionIdentity ?? orgOwnerNudge?.identity,
    draft.id,
    draft.id === 'cloud' ? draft.value.trim() : draft.value,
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
        id: 'cloud',
        value: current.id === 'cloud' ? current.value.trim() : '',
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
  // The repository sources (REG-3021), offered with Cloud Git on. In an
  // organization, only its own GitHub installation (REG-3091).
  const cloudGitState = useAddWorkspaceCloudGit({
    cloudGit,
    controller,
    organization,
    onSourceChange,
  });

  // Availability is re-checked on every render, not just membership: a
  // destination can lose its `onCreate` WHILE selected (the remote link drops
  // under an open dialog on a routine session poll). Matching on id alone would
  // hold the selection on a destination that can no longer submit and collapse
  // the whole form — including Cancel — even though another destination is
  // still live.
  const drafted = destinations.find((entry) => entry.id === draft.id);
  const selected =
    // ...but NOT while its own create is in flight. Swapping the form out from
    // under a pending request would hide what the user is waiting on, and the
    // submit is already addressed — the availability fallback applies once it
    // has settled.
    drafted && (submitting || drafted.config.onCreate !== undefined)
      ? drafted
      : firstAvailable;
  const create = selected?.config.onCreate;
  // Owned by another destination ⇒ not this one's input. Untouched in state, so
  // a destination that comes back finds its draft where the user left it.
  const owned = selected !== undefined && draft.id === selected.id;
  const value = owned ? draft.value : '';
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
    blueprintId === null
      ? null
      : (sharedTemplates.find(
          (entry) => `shared:${entry.externalId}` === blueprintId,
        ) ?? null);

  const deviceUnavailable =
    device !== undefined && device.onCreate === undefined;
  // A destination whose verdict has not landed yet. Only meaningful while it is
  // unavailable — a host that leaves `checking` set after handing over an
  // `onCreate` has already answered the question.
  const isChecking = (entry: Destination): boolean =>
    entry.config.onCreate === undefined && entry.config.checking === true;
  const anyChecking = destinations.some(isChecking);
  // "No destination is available" is a verdict too, so it waits for the checks
  // that produce it. Announcing a dead end the dialog has not established is
  // the same mistake the tiles above make when they state "not connected"
  // before asking — and it would contradict itself a second later.
  //
  // Silent in the meantime rather than a second spinner: every checking
  // destination already carries that sentence in its own card, and the one
  // state where this slot would show it (cloud off, so the device tile is the
  // whole grid) is exactly where the duplicate lands two lines under the
  // original.
  const statesNoDestination = !anyChecking;

  const select = (id: AddWorkspaceDestinationId): void => {
    // The destination is frozen for the duration of a submit: the create is
    // already addressed to one of them, so re-pointing mid-flight would label
    // the pending button with the wrong verb and file the outcome against a
    // destination that was never asked to do anything.
    if (submitting || id === draft.id) return;
    setDraft({ id, value: '', error: null });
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
  const catalogOffered = organization !== undefined && !catalogWithheld;
  const catalogOpen =
    catalogOffered &&
    (catalogSelected || (firstAvailable === undefined && !submitting));
  const catalogOption =
    organization === undefined || !catalogOffered
      ? undefined
      : orgProjectCatalogOption(organization.name);

  const handleSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (repositorySource !== null) {
      const submission = cloudGitState.submission;
      if (canSubmit && create && submission !== null) {
        await repositoryCreate.submit(create, submission);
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
    // in-flight create even with the tiles frozen.
    const failWith = (message: string): void => {
      if (createOperation.current !== token) return;
      setDraft({
        id: held.destinationId,
        value: held.draftValue,
        error: message,
      });
    };
    setSubmitting(true);
    setDraft({ id: held.destinationId, value: held.draftValue, error: null });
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

  const tiles = (
    <div
      // `group` + `aria-pressed`, not `radiogroup` + `radio`, and what that
      // trades away — see the header comment at the top of this file.
      role="group"
      aria-label={
        organization ? 'Add project in organization' : 'Project destination'
      }
      data-testid="chat-add-workspace-destinations"
      className="grid gap-2 sm:grid-cols-2"
    >
      {catalogOption ? (
        // The organization's catalog is the first tile (CAN-3537), in the
        // destinations' own chrome. A create in flight freezes it with the
        // rest of the row, so its form stays mounted.
        <ProjectChoiceCard
          layout="destination"
          cardTestId="chat-add-workspace-card-catalog"
          testId="chat-add-workspace-mode-catalog"
          selected={catalogOpen}
          disabled={frozen}
          onSelect={() => setCatalogSelected(true)}
          icon={<BuildingIcon size="sm" className="shrink-0" />}
          title={catalogOption.label}
          description={catalogOption.summary}
        />
      ) : null}
      {destinations.map((entry) => {
        const available = entry.config.onCreate !== undefined;
        const active = available && selected?.id === entry.id && !catalogOpen;
        const checking = isChecking(entry);
        // Withheld while the check is still running. Pairing is the remedy
        // for a stated problem, and there is no stated problem yet — the
        // button appearing beside a spinner and then disappearing again
        // when the device turns out to be live is the flicker this state
        // exists to remove.
        const offersConnect =
          entry.id === 'device' &&
          deviceUnavailable &&
          !checking &&
          onConnectDevice !== undefined;
        // Matches the toggle's own `disabled`, so the tile reads as
        // unreachable in both states — but see the note on the toggle for
        // why this rides the identity spans and not the toggle itself.
        const dimmed = !available || frozen;
        return (
          // The card is chrome only — no role, no handler, and no padding.
          // The toggle below owns the selection AND the whole hit area, so
          // the tile can hold the Connect button without nesting
          // interactives and without the card's edges becoming dead zones
          // that still light up on hover.
          //
          // Deliberately NOT `overflow-hidden`. The toggle rounds its own
          // corners instead, because clipping here would also clip the
          // toggle's `focus-ring` — `outline: 2px solid` at
          // `outline-offset: 2px` paints entirely OUTSIDE the border box,
          // and the toggle is now flush with this element's edges. That
          // erased the keyboard focus indicator on the one control this
          // component exists to make accessible.
          <ProjectDestinationCard
            key={entry.id}
            testId={`chat-add-workspace-card-${entry.id}`}
            active={active}
          >
            <ControlButton
              presentation={
                available
                  ? 'project-destination'
                  : 'project-destination-unavailable'
              }
              type="button"
              aria-pressed={active}
              disabled={!available || frozen}
              onClick={() => {
                if (frozen) return;
                setCatalogSelected(false);
                select(entry.id);
              }}
              data-testid={`chat-add-workspace-destination-${entry.id}`}
              // The dimming stays inside the toggle: the Connect button
              // under it is the one live thing in an unavailable card and
              // must not be greyed out alongside the state it fixes.
              //
              // It is on the identity spans rather than on the toggle,
              // because `opacity` on the toggle also dims the status line —
              // and that line is the one sentence the user has to read to
              // understand the tile. `fg-secondary` on `bg-base` is 6.66:1,
              // but at 60% it collapses to 2.71:1 in light mode (4.09:1
              // dark), below the 4.5:1 body-text threshold, with a live
              // action sitting directly beneath it. WCAG exempts inactive
              // controls, so this is not a violation — it is just the wrong
              // text to make hard to read.
              //
              // `focus-ring` stays HERE as well as on the card. The card's
              // `focus-within` ring also lights up for the Connect button
              // below, so it marks the tile, not the focused control — and
              // this tile is the one place in the dialog with two focus
              // stops in it. The toggle keeps the same 2px outline it wore
              // before the split.
              //
              // The tile's padding and hover fill live HERE rather than on
              // the card. When the card owned them, the padding ring and
              // the strip above Connect were dead click zones that hover
              // still advertised as selectable — the split's one real
              // regression. Paint and hit area are the same rectangle now.
              //
              // `flex-1` is part of that, not decoration. The grid stretches
              // both cards to the taller row height, so without it a
              // content-height toggle leaves a dead strip under the shorter
              // card — and that shorter card is the cloud one in exactly the
              // state this dialog exists for, where the device card is taller
              // by a status line plus a Connect button. `bg-subtle` paints
              // the whole selected card, so that strip would still look
              // selectable. It just moves the dead zone from the edges to
              // the bottom.
              //
              // Rounding its own corners is what lets the card skip
              // `overflow-hidden` and keep the focus outline paintable.
              // Unconditional, including the bottom pair: a tile that has a
              // Connect button is by definition unavailable, so it has no
              // hover fill and its card has no `bg-subtle` — there is no
              // background down there for a square corner to matter to. The
              // radius shapes the focus outline, which is drawn on every
              // tile.
            >
              <span
                className={`flex items-center gap-2 text-s font-medium fg-primary ${
                  dimmed ? 'opacity-60' : ''
                }`}
              >
                {entry.icon}
                {entry.label}
              </span>
              <span
                className={`text-xs fg-secondary ${dimmed ? 'opacity-60' : ''}`}
              >
                {entry.summary}
              </span>
              {/* One live region for the whole status slot, spanning both
                      branches below. The checking line and the verdict occupy
                      the same row by design, and the swap between them is the
                      one thing here a user has to be told about — but it
                      happens inside a DISABLED button, which is out of the tab
                      order, so an assistive-tech user would otherwise never
                      learn the check landed. `polite` because it interrupts
                      nothing; an empty region while the tile is available is
                      inert. */}
              <span aria-live="polite" className="contents">
                {checking ? (
                  // Occupies the SAME line the verdict will, so the status
                  // resolves in place rather than the sentence shifting
                  // under the user's pointer. Note this does not make the
                  // CARD static: an unavailable device still grows a
                  // Connect button when the check lands, which is a
                  // deliberate ~35px reflow, not an oversight.
                  //
                  // The spinner is `decorative` because it renders inside
                  // the toggle: a descendant `aria-label` is folded into the
                  // button's accessible name, so a labelled one would have
                  // it announce as "Loading Remote Control …". The text
                  // beside it already names what is happening.
                  <span
                    data-testid={`chat-add-workspace-checking-${entry.id}`}
                    className={`flex items-center gap-1.5 text-xs fg-secondary ${
                      submitting ? 'opacity-60' : ''
                    }`}
                  >
                    <LoadingSpinner decorative />
                    {CHECKING_LABEL}
                  </span>
                ) : !available && entry.config.unavailableReason ? (
                  // A condition, not a mistake the user made. The remedy
                  // directly below carries whatever urgency this needs.
                  //
                  // ...and when that remedy is present, it carries the
                  // CONDITION too. "Connect a device" under a disabled
                  // Remote Control tile says "no device is connected"
                  // already, so printing the sentence as well spends two
                  // lines and a reflow saying one thing twice. The sentence
                  // survives only where nothing else states it: a link that
                  // is reconnecting, or a viewer with no pairing
                  // entitlement — the states with no button under them.
                  //
                  // Kept in the accessibility tree rather than deleted,
                  // because this span is the live region's payload. Dropping
                  // it outright would leave that region empty at the exact
                  // moment the check lands, so an assistive-tech user would
                  // hear "Checking connection…" and then silence, with no
                  // announcement that a button they cannot see had appeared.
                  // Sighted users get the tile they asked for; everyone else
                  // still gets told what happened.
                  //
                  // Exempt from the dimming only for the reason it is
                  // exempt: an unavailable tile is one the user has to READ.
                  // While a create is in flight there is nothing to read and
                  // nothing to act on, so it dims with the rest of the tile
                  // rather than standing alone at full weight among two
                  // dimmed siblings and a disabled button.
                  <span
                    data-testid={`chat-add-workspace-unavailable-${entry.id}`}
                    className={
                      offersConnect
                        ? 'sr-only'
                        : `text-xs fg-secondary ${
                            submitting ? 'opacity-60' : ''
                          }`
                    }
                  >
                    {entry.config.unavailableReason}
                  </span>
                ) : null}
              </span>
            </ControlButton>
            {offersConnect ? (
              // Solid, like this dialog's own footer buttons. The dashed
              // outline it used to wear read as a placeholder rather than
              // an action.
              <div className="px-3 pb-2.5 empty:hidden">
                <Button
                  variant="secondary"
                  size="sm"
                  // Handing over to the pairing dialog unmounts this one,
                  // which would discard the outcome of a create the user is
                  // still waiting on.
                  disabled={frozen}
                  onClick={() => {
                    if (frozen) return;
                    onClose();
                    onConnectDevice();
                  }}
                  data-testid="chat-add-workspace-connect-device"
                >
                  {CONNECT_DEVICE_LABEL}
                </Button>
              </div>
            ) : null}
          </ProjectDestinationCard>
        );
      })}
    </div>
  );

  // The Name field and the Blueprints: the whole form without Cloud Git,
  // and the Cowork source with it.
  const coworkFields = selected ? (
    <>
      <FormField
        label={selected.fieldLabel}
        id={valueFieldId}
        description={selected.hint}
        dataTestId="chat-add-workspace-value-field"
      >
        <TextInput
          id={valueFieldId}
          value={value}
          autoFocus
          maxLength={selected.maxLength}
          disabled={submitting || nudgeActing}
          placeholder={selected.placeholder || undefined}
          onChange={(event) => {
            setDraft({
              id: selected.id,
              value: event.target.value,
              error: null,
            });
          }}
          data-testid="chat-add-workspace-value"
        />
      </FormField>
      {selected.id === 'cloud' ? (
        // Selected state uses `inset-ring-*`, not a `border-<color>`
        // utility: an unlayered `* { border-color: var(--line-base) }` in
        // `canopy-tokens.css` makes every border-color utility inert
        // (CAN-2734).
        <div
          className="flex flex-col gap-1.5"
          data-testid="chat-add-workspace-blueprints"
        >
          <span className="text-s font-medium fg-secondary">Start from</span>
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
        </div>
      ) : null}
    </>
  ) : null;

  const submitLabel =
    nudge.phase === 'lookup'
      ? OWNER_LOOKUP_LABEL
      : addWorkspaceSubmitLabel(repositorySource, submitting, selected);
  const sources =
    sourcesShown && controller !== null ? (
      <AddWorkspaceSourceTabs
        state={cloudGitState}
        controller={controller}
        repositorySource={repositorySource}
        coworkFields={coworkFields}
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
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              void handleSubmit(event);
            }}
          >
            {sources ?? coworkFields}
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
            ) : (
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={submitting}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={!canSubmit}
                  data-testid="chat-add-workspace-submit"
                >
                  {submitLabel}
                </Button>
              </div>
            )}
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

  return (
    <DialogModal
      inset="flush"
      onClose={submitting ? (): void => undefined : onClose}
      closeOnBackdrop={!submitting}
      closeOnEscape={!submitting}
      title="Add project"
      subtitle={catalogOpen ? undefined : 'Choose where the project runs.'}
      maxWidth={organization || cloudGitState.offered ? 'xl' : 'md'}
      maxHeight={organization ? '88vh' : undefined}
      dataTestId="chat-add-workspace-dialog"
    >
      {organization ? (
        // Desktop's Add project body (CAN-3453, CAN-3537): the option tiles,
        // then the catalog or the create form. Its padding is the catalog's
        // sticky search header's to cover.
        <div className="min-h-0 min-w-0 flex flex-col gap-4 p-6 pt-3 text-s">
          {tiles}
          {catalogOpen ? (
            organization.catalog
          ) : (
            <div className="flex flex-col gap-4">{createForm}</div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4 px-6 pb-6 pt-4">
          {tiles}
          {createForm}
        </div>
      )}
    </DialogModal>
  );
}
