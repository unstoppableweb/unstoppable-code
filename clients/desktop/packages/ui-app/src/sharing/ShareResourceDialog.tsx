'use client';

import {
  type JSX,
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  ShareAudience,
  ShareOrganizationAccess,
} from '@canopy/protocol/sharing';
import type { PipelinePackageAnalysisSummary } from '@canopy/protocol/pipelines';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { PersonalOrganizationUpgradePort } from '@canopy/app-state/personal-organization-upgrade';
import {
  Button,
  Disclosure,
  ErrorBanner,
  Notice,
  NoticeButton,
  type ErrorBannerProps,
  type ShareTarget,
} from '@canopy/ui-shared/components';
import { UnshareIcon } from '@canopy/ui-shared/icons/AppIcons';
import { formatMonthDay } from '@canopy/ui-shared/lib/billing-format';
import { useResourceContext } from '../capability/ResourceContext';
import {
  CapabilityPackageDependencies,
  type CapabilityPackagePipelineAdd,
} from './capability-package/CapabilityPackageDependencies';
import {
  buildCapabilityPackageRepairPrompt,
  buildCapabilityPackageRepairRequest,
  type CapabilityPackageRepairBinding,
} from './capability-package/capability-package-repair';
import {
  PUBLIC_SHARE_RETRY_LABEL,
  publicShareDegradedLabel,
  shareLandingDescription,
  type ShareLanding,
} from './capability-package/share-copy';
import {
  type CapabilityPackageSelection,
  type CapabilityPackageSharePort,
  useCapabilityPackageShare,
} from './capability-package/useCapabilityPackageShare';
import type { SharedLinkKind } from './marketplaceShareLink';
import { RemovePublicLinkConfirmDialog } from './RemovePublicLinkConfirmDialog';
import {
  formatPublicationTime,
  SharePublicationCard,
  SHARE_PUBLICATION_COPY,
  type SharePublicationStatus,
} from './SharePublicationCard';
import {
  PUBLIC_LINK_REMOVED_TOAST,
  type ShareDialogLink,
  type ShareNotify,
} from './ShareDialogFrame';
import {
  existingShareOwnerAudience,
  publicAudienceLocked,
  SHARED_ORGANIZATION_FALLBACK_NAME,
  SHARED_TEAM_FALLBACK_NAME,
} from './deriveExistingShare';
import { resourceContextRefusalMessage } from './share-refusal-copy';
import {
  classifyShareFailure,
  shareFailureCopy,
  shareFailureRecovery,
} from './share-errors';
import {
  NOT_SHARED,
  sameShareAccess,
  SHARE_PANEL_COPY,
  widensShareAccess,
  type ShareAccess,
  type ShareAccessChoice,
  type ShareAccessKind,
  type ShareAccessUnavailable,
} from './share-panel/share-access';
import {
  SharePanel,
  type SharePanelGateCopy,
  type SharePanelMenuItem,
  type SharePanelStopSharing,
} from './share-panel/SharePanel';
import {
  useShareAccessOptions,
  type ShareAccessGate,
} from './share-panel/useShareAccessOptions';
import { useReviewBoundMessage } from './useReviewBoundMessage';

// Create a team opens from inside the panel, never on first paint: keep the
// shared upgrade dialog and its store out of every route that can share.
const InviteToOrganizationDialog = lazy(() =>
  import('./InviteToOrganizationDialog').then((module) => ({
    default: module.InviteToOrganizationDialog,
  })),
);

/**
 * The one share UI for every resource that shares through `share()`:
 * desktop Agents, Automations, Collections, Pipelines, Plugins, Skills and
 * project templates, and the web's team and workspace template shares. Since
 * CAN-8228 it renders only share panel v2 ({@link SharePanel}): the
 * resource's current access is a state, and picking an audience in General
 * access shares it at once through the host's `share()`, with no submit
 * button and no form.
 *
 * It owns what is identical across resources: account gating, the resource
 * preflight, the Includes section (the capability-package review plus the
 * host's own package controls), Changes not published with Publish update,
 * the degraded public link and its retry, Remove public link and Stop
 * sharing. Callers inject copy, the offered audiences, `share()` and
 * genuinely resource-specific sections. Nothing here touches `window.*`, so
 * it is safe in both hosts; the desktop binds its ports once in
 * `DesktopShareResourceDialog`.
 */
export type ShareResourceScope = ShareAudience;

/** A team or organization the resource can be shared with. */
export type ShareTargetSummary = ShareTarget;

/** Cloud account state the panel gates on. */
export interface ShareResourceAccount {
  /** Policy and exception identity of the account that performs the share. */
  readonly organizationOwnershipPolicy?: {
    readonly enabled: boolean;
    readonly personalOrganizationId: string | null;
  };
  readonly personalOrganizationId?: string;
  readonly connected: boolean;
  readonly capabilities: readonly string[];
  /**
   * Stable account identity. When it changes, a share in flight no longer
   * applies and the audiences reload.
   */
  readonly id?: string;
  /** A device-scoped guest: the panel renders the connect gate instead. */
  readonly kind?: 'guest';
  /**
   * `false` when the account belongs to no organization: Team and
   * Organization are greyed out and the panel offers organization setup.
   * `undefined` (a host that does not report membership) means available.
   */
  readonly hasOrganization?: boolean;
  /** `false` when the account belongs to no team. `undefined` means available. */
  readonly hasTeam?: boolean;
  /**
   * Advisory sharing access per organization, sent by the host for shipped
   * builds. Every organization may share, so the panel does not read it.
   */
  readonly organizationAccess?: readonly ShareOrganizationAccess[];
}

/** What a completed share produced. */
export interface ShareResourceOutcome {
  /** Absolute (or server-relative) share link, when the audience mints one. */
  readonly shareUrl?: string;
  readonly acceptedShare?: ShareResourceExistingShare;
  /** Overrides the default sentence for a pending or partial share. */
  readonly message?: string;
  /**
   * The cloud copy landed but its public link did not. The panel shows the
   * degraded result and, with `retryPublicLink`, a retry.
   */
  readonly publicLinkFailed?: boolean;
  /**
   * `pending` when the host accepted the share but can't confirm it landed.
   * The panel closes with a warning toast, skips `onCompleted` and copies no
   * link. Absent means confirmed.
   */
  readonly delivery?: 'confirmed' | 'pending';
}

/** Everything `share()` needs to perform the share the author chose. */
export interface ShareResourceShareInput {
  readonly scope: ShareResourceScope;
  readonly teamId?: string;
  readonly organizationId?: string;
  /** Display name for the selected team or organization, when applicable. */
  readonly targetName?: string;
  /**
   * Present only when the panel has a capability-package port. The reviewed
   * selection to commit, or `null` when there is nothing to package.
   */
  readonly packageSelection?: CapabilityPackageSelection | null;
  /** Recheck the current policy immediately before a host mutates after awaiting preparation. */
  readonly assertAllowed?: () => void;
  /** Keep a locked owner's legacy link until the author explicitly removes it. */
  readonly preservePublicLink?: boolean;
  /**
   * Publish update of the existing share (rule U′: an update never
   * creates). The host updates only the share it last reviewed and refuses
   * when it has none, so a share stopped elsewhere is never shared again
   * without the panel's own confirmation.
   */
  readonly update?: true;
  /**
   * An audience change on the reviewed existing share that keeps its
   * published version (CAN-8296): the host changes who has access to that
   * version and publishes nothing. Set only when the host's `audienceChange`
   * said so; never on a first share or Publish update. Carries no
   * `packageSelection`.
   */
  readonly keepPublishedVersion?: true;
}

/**
 * What an audience change on an existing share does to its content
 * (CAN-8296). `keeps-published-version`: only who has access changes; local
 * edits stay unpublished. `publishes-changes`: the move goes through the
 * share path, so it also publishes the resource as it is now.
 */
export type ShareAudienceChange =
  | 'keeps-published-version'
  | 'publishes-changes';

/**
 * Thrown by a host's `share()` when an update lost a conditional write: the
 * cloud copy changed since the author last shared it. The panel shows the
 * standard conflict copy instead of the raw reason.
 */
export class ShareConflictError extends Error {
  constructor(message = 'The shared copy changed since it was last shared.') {
    super(message);
    this.name = 'ShareConflictError';
  }
}

/**
 * Thrown by a host's `retryPublicLink()` when the cloud refused the public
 * link for good, so another retry can't help. The panel keeps the refusal
 * with the partial result and drops Retry; the share itself stays, with
 * Stop sharing.
 */
export class SharePublicLinkRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SharePublicLinkRefusedError';
  }
}

/**
 * Thrown by a host completion hook after it successfully compensates for a
 * local persistence failure by revoking the remote share. The panel then
 * reads the share as not landed.
 */
export class ShareCompletionRolledBackError extends Error {
  readonly shareCompletionRolledBack = true;

  constructor(message: string) {
    super(message);
    this.name = 'ShareCompletionRolledBackError';
  }
}

function isShareCompletionRolledBackError(
  error: unknown,
): error is { readonly shareCompletionRolledBack: true } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'shareCompletionRolledBack' in error &&
    error.shareCompletionRolledBack === true
  );
}

/** The resource's current share, when re-sharing updates it in place. */
export interface ShareResourceExistingShare {
  /**
   * `private`: a copy saved in the cloud that nobody else sees. The dialog
   * shows it as not shared (no Publish update) but keeps the host's Stop
   * sharing.
   */
  readonly audience: ShareAudience;
  readonly target?: ShareTarget;
  /**
   * Which audience `target` belongs to. Defaults to `audience`; set it when
   * they differ, i.e. a team or organization share that also has a public
   * link reads as Public while its team or organization stays the target.
   */
  readonly targetAudience?: 'team' | 'organization';
  /** The public link no longer reflects the shared copy. */
  readonly publicLinkStale?: boolean;
  /** Last snapshot update time from authoritative share facts. */
  readonly publicLinkPinnedAt?: string;
  /** When the shared copy was last published, for its version line. */
  readonly publishedAt?: string;
  /**
   * The resource changed since it was last published: `true` shows Changes
   * not published. `undefined` means the host can't tell, so Publish update
   * stays offered; `false` hides it.
   */
  readonly unpublishedChanges?: boolean;
  /** The share's current link, shown as Copy link. */
  readonly link?: ShareDialogLink;
}

/** Compact host-observable state for integrations outside the shared UI. */
export interface ShareResourceDialogState {
  /** The current audience, or `null` while the resource isn't shared. */
  readonly audience: ShareResourceScope | null;
  readonly teamId?: string;
  readonly organizationId?: string;
  readonly available: boolean;
  readonly busy: boolean;
  readonly status: 'idle' | 'sharing' | 'success' | 'error';
  readonly copied: boolean;
}

export type ShareResourcePreflightResult =
  | { readonly status: 'ready' }
  | {
      readonly status: 'blocked';
      /** What stops sharing, and what to do about it. */
      readonly message: string;
      /**
       * `error` (the default): a check or load failed. `info`: a known
       * state that isn't a failure, e.g. another account's share or a share
       * the cloud couldn't confirm. Every blocked state renders the same
       * way under General access, in this tone.
       */
      readonly tone?: 'error' | 'info';
      /** Records a destructive notice under this source (`error` only). */
      readonly errorSource?: string;
      readonly action?:
        | {
            readonly label: string;
            readonly onClick: () => void;
            readonly retry?: never;
          }
        | {
            readonly label: string;
            readonly retry: true;
            readonly onClick?: never;
          };
    };

/** Standard fail-closed result when an existing share cannot be inspected. */
export function existingShareLoadFailure(
  resourceNoun: string,
  error?: unknown,
): ShareResourcePreflightResult {
  const refusal = resourceContextRefusalMessage(error);
  return {
    status: 'blocked',
    errorSource: 'existing-share-load-failure',
    message:
      refusal === null
        ? `The existing ${resourceNoun} share could not be loaded.`
        : shareFailureMessage(resourceNoun, refusal),
    action: { label: 'Try again', retry: true },
  };
}

/**
 * The resource-dependent copy: every sentence that names the thing being
 * shared. `shareResourceCopy` derives the standard set from the noun; hosts
 * override only where their resource genuinely differs.
 */
export interface ShareResourceCopy {
  readonly emptyState: string;
  readonly emptyAction: string;
  readonly guestState: string;
  readonly guestAction: string;
  readonly missingCapability: string;
  readonly conflict: string;
  readonly preflightLoading: string;
  readonly organizationSetupAction: string;
  readonly organizationSetupFailed: string;
  readonly removePublicLink: string;
  readonly removePublicLinkFailed: string;
  /** Why Public can't be picked when the share's owner rules it out. */
  readonly publicLockedHint: string;
}

function capitalize(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

/** Default copy for a resource, derived from its noun. */
export function shareResourceCopy(noun: string): ShareResourceCopy {
  return {
    emptyState: `Connect a cloud account to share this ${noun}.`,
    emptyAction: 'Open account settings',
    guestState: `Create an account to share this ${noun}.`,
    // There is no trial to start: signing in is the whole step.
    guestAction: 'Log in',
    missingCapability: `This account does not support shared ${noun}s.`,
    conflict: `This ${noun} changed in the cloud since you last shared it. Close and reopen to review the latest version.`,
    preflightLoading: `Checking whether this ${noun} can be shared…`,
    organizationSetupAction: 'Set up an organization',
    organizationSetupFailed: 'Could not open that page. Try again.',
    removePublicLink: 'Remove public link',
    removePublicLinkFailed: 'Could not remove the public link.',
    publicLockedHint: `A ${noun} shared with a team or organization can't be made public. Stop sharing it first.`,
  };
}

/** Standard failure sentence: `Failed to share <noun>.` plus the reason. */
export function shareFailureMessage(noun: string, reason: string): string {
  return `Failed to share ${noun}. ${reason}`.trim();
}

const PACKAGE_RECHECK_MESSAGE =
  'Review the updated contents, then pick the audience again.';
const CONTEXT_CHANGED_MESSAGE = 'The sharing context changed. Try again.';

function sharePendingMessage(noun: string): string {
  return `Your ${noun} is still being shared. Check its sharing status in a moment.`;
}

/** The Includes and Changes not published copy (CAN-8228). */
export const SHARE_RESOURCE_COPY = {
  includes: 'Includes',
  includesOnly: (noun: string): string => `Only this ${noun}`,
  includesMore: (noun: string, count: number): string =>
    `This ${noun} and ${String(count)} more`,
  checkingContents: (noun: string): string =>
    `Checking what's included with this ${noun}…`,
  // Points to Includes, which shows the failure and its Try again, rather
  // than repeating the error under General access.
  contentsFailed: (noun: string): string =>
    `To share this ${noun}, select Try again under Includes.`,
  contentsBlocked: (noun: string): string =>
    `Fix what's listed under Includes to share this ${noun}.`,
  notReady: (noun: string): string => `Getting this ${noun} ready to share…`,
  changesNotPublished: 'Changes not published',
  publishUpdate: 'Publish update',
  publishing: 'Publishing…',
  published: 'Update published',
  versionFrom: (date: string): string => `Shared version from ${date}`,
  versionUnknown: 'Shared version',
  publicLinkVersion: (date: string): string =>
    `Public link shows the version from ${date}`,
  uncertain: (noun: string): string =>
    `We couldn't confirm the last share of this ${noun}. Check its sharing status before trying again.`,
  completionFailed: (noun: string): string =>
    `Your ${noun} was shared, but this window couldn't finish updating.`,
  signIn: 'Log in',
  createTeam: 'Create a team',
  appliesRightAway: 'Applies right away.',
  appliesRightAwayExceptPublic:
    'Applies right away. Anyone with the link asks you to confirm first.',
  // CAN-10035: with staged access a pick waits for Share.
  appliesOnShare: 'Nothing changes until you press Share.',
  appliesOnShareExceptPublic:
    'Nothing changes until you press Share. Anyone with the link asks you to confirm first.',
  keepsEdits: "Changing access won't publish your edits.",
  keepsEditsScoped:
    "Changing team or organization access won't publish your edits.",
  publicPublishesChanges:
    'Making it public also publishes your unpublished changes.',
  publicPublishesCurrent: (noun: string): string =>
    `Making it public publishes this ${noun} as it is now.`,
  confirmPublishesChanges: 'This also publishes your unpublished changes.',
  confirmPublishesCurrent: (noun: string): string =>
    `This publishes the ${noun} as it is now.`,
  stopSharingToast: 'Sharing stopped',
} as const;

/** The dependency review, when the host can analyze locally. */
export interface ShareResourceCapabilityPackage {
  /** Reference reviews disclose setup only; they never copy package files. */
  readonly mode?: 'package' | 'reference';
  /** Null while the host cannot analyze yet (e.g. the source is loading). */
  readonly port: CapabilityPackageSharePort | null;
  /** Formats a binding location; pipelines use `job.step`, others omit. */
  readonly bindingLabelFor?: (binding: {
    jobId: string;
    stepId: string;
  }) => string | null;
  /** Offers Fix it with AI beside blocking problems. */
  readonly repair?: CapabilityPackageRepairBinding;
  /**
   * `host` hands the review to `extraOptions` as `packageReview`, so the
   * host places it among its own Includes rows. A review that fails, finds
   * blockers or holds dismissals stays first in Includes. Defaults to
   * `inline`.
   */
  readonly placement?: 'inline' | 'host';
  /** Offers an "Add pipeline" control in the review's Pipelines group. */
  readonly pipelineAdd?: CapabilityPackagePipelineAdd;
  /**
   * The analysis depends on whether the share is public (an automation's
   * pipeline files are kept to teams and organizations). Picking Anyone with
   * the link then checks a public analysis before sharing.
   */
  readonly audienceSensitive?: boolean;
}

/** What a render-function `extraOptions` receives. */
export interface ShareResourceExtraOptionsContext {
  /** The current audience, or `null` while the resource isn't shared. */
  readonly scope: ShareResourceScope | null;
  readonly targetName?: string;
  readonly busy: boolean;
  /**
   * The dependency review, when `capabilityPackage.placement` is `host`,
   * nothing in it blocks sharing, and it has something to show. `null`
   * otherwise.
   */
  readonly packageReview: ReactNode;
}

/** Host copy and operation for Stop sharing, in the ⚙ menu. */
export type ShareStopSharing = SharePanelStopSharing;

export interface ShareResourceDialogProps {
  readonly personalOrganizationUpgradePort?: PersonalOrganizationUpgradePort;
  /** Lower-case noun ("skill", "pipeline"). Drives the copy. */
  readonly resourceNoun: string;
  /** Test-id prefix; the panel is `${prefix}-panel`. */
  readonly testIdPrefix: string;
  /** Document that owns the modal portal/focus trap. */
  readonly ownerDocument?: Document;
  /** The Share button the panel anchors to; without it, a small dialog. */
  readonly anchorRef?: RefObject<HTMLElement | null>;
  /**
   * Cloud capability the resource's own CRUD requires, e.g. `skills-crud-v1`.
   * Omit it for a resource with no account capability gate.
   */
  readonly requiredCapability?: string;
  /** Overrides over {@link shareResourceCopy}'s noun-derived defaults. */
  readonly copy?: Partial<ShareResourceCopy>;
  /** Audiences this resource offers in General access. */
  readonly scopes: readonly ShareResourceScope[];
  /** Navigation context filters and explains, never authorizes. */
  readonly context?: WorkspaceContext;
  /** The resource's name, the panel's title. */
  readonly subtitle?: string;
  /** The resource's icon, before its name. */
  readonly titleIcon?: ReactNode;
  /** One muted line under the name, e.g. the resource's description. */
  readonly titleDescription?: string;
  /** Resource-specific notes at the top of the panel. */
  readonly notes?: ReactNode;
  /**
   * Host-owned availability beyond the account's team and organization
   * capabilities, e.g. Public unavailable in this host.
   */
  readonly audienceAvailability?: Partial<Record<ShareAudience, boolean>>;
  /**
   * Where a share shows up for the people it is shared with. `marketplace`
   * describes each audience as finding it in Customize, and public shares
   * as appearing in public discovery and search.
   */
  readonly landing?: ShareLanding;
  /**
   * The share is a copy the author publishes updates to, without a
   * Customize landing: an edited resource shows Changes not published and
   * Publish update. `landing` and `marketplace` already imply it.
   */
  readonly publishesUpdates?: boolean;
  /**
   * CAN-10655, with `publishesUpdates`: what changed since the published
   * version, shown only once the person presses Publish update, beside how
   * people get the update. The version shows as one status row.
   */
  readonly publishChanges?: ReactNode;
  /**
   * Identifies the content a share or Publish update would send now, e.g.
   * its content hash. A share or update this panel made counts only while
   * this stays the same: a newer preview shows the host's own answer again
   * (Changes not published, Publish update). Absent: never changes.
   */
  readonly contentRevision?: string;
  /**
   * What the person reviews before sharing: the preview and the shared
   * copy's revision. A public confirmation counts only for the review it
   * opened on; when this changes it closes, and the person confirms again
   * after the refreshed review. Absent: never changes.
   */
  readonly reviewRevision?: string;
  /**
   * The account the host's review is under (its `id`, or null when none is
   * signed in). The audience options are tied to the account they loaded
   * under: while that is another account, nothing is shared and the
   * options load again for this one. Absent: the options' own account.
   */
  readonly accountId?: string | null;
  /** Blocks every access change while a host precondition is unmet. */
  readonly shareDisabled?: boolean;
  /** Why `shareDisabled`, and how to fix it, shown under General access. */
  readonly shareDisabledReason?: ReactNode;
  /** The host's own Includes rows, under the dependency review. */
  readonly extraOptions?:
    | ReactNode
    | ((context: ShareResourceExtraOptionsContext) => ReactNode);
  /** Overrides the collapsed Includes summary. */
  readonly includesSummary?: string;
  /**
   * The host's Includes rows hold something the person should see before
   * sharing or publishing an update, such as a screening warning: Includes
   * stays open, as for a dependency problem, even on an existing share.
   */
  readonly includesNeedAttention?: boolean;
  /**
   * `inline` puts the host's rows straight under General access, with no
   * Includes disclosure: for a host whose rows are already a compact summary
   * (a Bot: its instructions, problems and counts). Default `disclosure`.
   */
  readonly includesPlacement?: 'disclosure' | 'inline';
  /**
   * CAN-10035: a General access pick only stages; the footer's one primary
   * button applies it (Share) or stops the share (Stop sharing). Default
   * off: a pick applies at once.
   */
  readonly stagedAccess?: boolean;
  /** The dependency review. Absent on hosts that cannot analyze locally. */
  readonly capabilityPackage?: ShareResourceCapabilityPackage;
  /**
   * Renders the dependency review's failure banner in place of the shared
   * `ErrorBanner`. Desktop passes its own, which offers Restart app when the
   * background service the analysis needs must be relaunched. Optional; a
   * host that sets nothing gets the shared banner.
   */
  readonly ErrorBanner?: (props: ErrorBannerProps) => JSX.Element | null;
  /** The resource's current share, when it has one. */
  readonly existingShare?: ShareResourceExistingShare;
  /**
   * Declares what moving the existing share to `nextScope` does to its
   * content. Absent: the host doesn't say, and the panel promises nothing
   * about content. Asked only for an existing share, never for a first share
   * or Publish update.
   */
  readonly audienceChange?: (
    nextScope: ShareResourceScope,
  ) => ShareAudienceChange;
  /**
   * Shown after a change that removes people's access succeeds, e.g. what
   * happens to copies they already installed.
   */
  readonly narrowedAccessNote?: string;
  /**
   * The share's audience can't change once shared: General access shows it
   * locked with `hint` as the reason.
   */
  readonly audienceLocked?: { readonly hint: string };
  /** Stop sharing in the ⚙ menu, behind its confirmation. */
  readonly stopSharing?: ShareStopSharing;
  /**
   * The host's share operation keeps a team or organization share inside its
   * organization while workspace context policy applies, so it can't move to
   * the personal owner Public needs. Public is then greyed out with
   * `publicLockedHint`. The account's Personal organization is exempt.
   */
  readonly keepsOrganizationOwnership?: boolean;
  /** Explicit binding keeps Marketplace policy and copy out of other shares. */
  readonly marketplace?: {
    readonly kind: SharedLinkKind;
    /** Stable local source identity, independent of publication results. */
    readonly resourceKey?: string;
  };
  /** Resource eligibility checked before General access is offered. */
  readonly preflight?: (
    assertCurrent?: () => void,
  ) => Promise<ShareResourcePreflightResult>;
  readonly loadAccount: () => Promise<ShareResourceAccount | null>;
  /** Optional account-change subscription; returns its unsubscribe. */
  readonly subscribeAccountChanged?: (listener: () => void) => () => void;
  readonly listTeams: (query: string) => Promise<readonly ShareTargetSummary[]>;
  readonly listOrganizations: (
    query: string,
  ) => Promise<readonly ShareTargetSummary[]>;
  readonly share: (
    input: ShareResourceShareInput,
  ) => Promise<ShareResourceOutcome>;
  /** Retries the public link after a `publicLinkFailed` outcome. */
  readonly retryPublicLink?: (
    assertCurrent?: () => void,
  ) => Promise<ShareResourceOutcome>;
  /**
   * Unpublishes an existing public link. A link with a team or organization
   * under it is removed from the ⚙ menu; a link with no other audience is
   * Stop sharing when the host has no other way to stop.
   */
  readonly revokePublicLink?: (assertCurrent?: () => void) => Promise<void>;
  /**
   * Opens organization setup for an account with no organization. Resolves
   * `false` (or rejects) when the page could not be opened.
   */
  readonly onSetUpOrganization?: () => Promise<boolean>;
  readonly copyText: (text: string) => Promise<boolean>;
  /** Opens the link outside the app; without it there is no Open. */
  readonly openLink?: (url: string) => void;
  /** Posts a toast for an outcome that closes the panel. */
  readonly notify: ShareNotify;
  /** Maps a thrown value to a user-facing sentence. */
  readonly resolveErrorMessage?: (error: unknown) => string;
  readonly onClose: () => void;
  /** Opens account settings from the not-connected gate. */
  readonly onOpenAccountSettings?: () => void;
  /** Opens the connect gate for a guest account. */
  readonly onConnect?: () => void;
  /** Informational: fires the moment a share succeeds, before `onCompleted`. */
  readonly onShareSucceeded?: (result: {
    scope: ShareResourceScope;
    outcome: ShareResourceOutcome;
  }) => void;
  /**
   * Runs after a successful share. If it throws, the panel says the share
   * landed but couldn't finish, with a retry. Hosts must not unmount the
   * panel from here.
   */
  readonly onCompleted?: () => void | Promise<void>;
  /** Reports sanitized state for host integrations such as App Advisor. */
  readonly onStateChange?: (state: ShareResourceDialogState) => void;
}

type PreflightState =
  | { status: 'checking' }
  | Exclude<ShareResourcePreflightResult, { status: 'ready' }>
  | { status: 'ready' };

function defaultErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : 'Something went wrong.';
}

/** A team or organization target, with the shared fallback name. */
function namedTarget(
  target: ShareTarget | undefined,
  kind: 'team' | 'organization',
): ShareTarget {
  const fallback =
    kind === 'team'
      ? SHARED_TEAM_FALLBACK_NAME
      : SHARED_ORGANIZATION_FALLBACK_NAME;
  if (target === undefined) return { id: '', name: fallback };
  return target.name.trim() === '' ? { ...target, name: fallback } : target;
}

/**
 * The General access a resource's existing share reads as. A public link
 * whose owner can no longer keep it (a team or organization share under
 * workspace policy) reads as that owner, since only that audience is
 * offered; the ⚙ menu still removes the link.
 */
function existingShareAccess(
  existing: ShareResourceExistingShare | undefined,
  publicOwnerLocked: boolean,
): ShareAccess {
  if (existing === undefined) return NOT_SHARED;
  const ownerAudience = existingShareOwnerAudience(existing);
  if (existing.audience === 'public') {
    if (publicOwnerLocked && ownerAudience !== undefined)
      return {
        kind: ownerAudience,
        target: namedTarget(existing.target, ownerAudience),
      };
    return { kind: 'public' };
  }
  if (existing.audience === 'team' || existing.audience === 'organization')
    return {
      kind: existing.audience,
      target: namedTarget(existing.target, existing.audience),
    };
  return NOT_SHARED;
}

function accessScope(access: ShareAccess): ShareResourceScope | null {
  return access.kind === 'none' ? null : access.kind;
}

function shareInputFor(access: ShareAccessChoice): ShareResourceShareInput {
  if (access.kind === 'public') return { scope: 'public' };
  return {
    scope: access.kind,
    ...(access.kind === 'team'
      ? { teamId: access.target.id }
      : { organizationId: access.target.id }),
    ...(access.target.name ? { targetName: access.target.name } : {}),
  };
}

/** One failure the panel keeps beside General access after a pick. */
interface ShareErrorState {
  readonly signIn: boolean;
}

export function ShareResourceDialog({
  resourceNoun,
  testIdPrefix: p,
  ownerDocument,
  anchorRef,
  requiredCapability,
  copy: copyOverrides,
  scopes,
  context,
  subtitle,
  titleIcon,
  titleDescription,
  notes,
  audienceAvailability,
  landing,
  publishesUpdates = false,
  publishChanges,
  contentRevision,
  reviewRevision,
  accountId,
  shareDisabled = false,
  shareDisabledReason,
  extraOptions,
  includesSummary,
  includesNeedAttention = false,
  includesPlacement = 'disclosure',
  stagedAccess = false,
  capabilityPackage,
  ErrorBanner: HostErrorBanner,
  existingShare: rawExistingShare,
  audienceChange,
  narrowedAccessNote,
  audienceLocked,
  stopSharing,
  marketplace,
  keepsOrganizationOwnership = false,
  preflight,
  loadAccount,
  subscribeAccountChanged,
  listTeams,
  listOrganizations,
  share,
  retryPublicLink,
  revokePublicLink,
  onSetUpOrganization,
  personalOrganizationUpgradePort,
  copyText,
  openLink,
  resolveErrorMessage = defaultErrorMessage,
  onClose,
  onOpenAccountSettings,
  onConnect,
  notify,
  onShareSucceeded,
  onCompleted,
  onStateChange,
}: ShareResourceDialogProps): JSX.Element {
  const copy: ShareResourceCopy = {
    ...shareResourceCopy(resourceNoun),
    ...copyOverrides,
  };
  const describeError = useCallback(
    (error: unknown): string =>
      resourceContextRefusalMessage(error) ?? resolveErrorMessage(error),
    [resolveErrorMessage],
  );
  const offered = useMemo(
    (): readonly ShareAccessKind[] =>
      scopes.filter(
        (scope): scope is ShareAccessKind =>
          scope === 'team' || scope === 'organization' || scope === 'public',
      ),
    [scopes],
  );

  // The latest committed access and link, until the host reports its own,
  // for the content revision it was made from.
  const [committedState, setCommitted] = useState<{
    readonly access: ShareAccess;
    readonly link: string | null;
    readonly revision: string | undefined;
    /**
     * Only the audience changed (CAN-8296): the published version, and so
     * Changes not published, stay the host's answer.
     */
    readonly keptPublishedVersion?: true;
  } | null>(null);
  const contentRevisionRef = useRef(contentRevision);
  contentRevisionRef.current = contentRevision;
  // A newer preview than the one shared or published: the host's answer
  // (Changes not published, Publish update) applies again.
  const committed =
    committedState !== null && committedState.revision === contentRevision
      ? committedState
      : null;
  const [partial, setPartial] = useState<{
    readonly message: string;
    readonly retryError: string | null;
    /**
     * The content revision the share sent, which its public link pins: a
     * link-only Retry is recorded against it, not a newer preview.
     */
    readonly revision: string | undefined;
    readonly keptPublishedVersion?: true;
    /** The cloud refused the link for good: no Retry. */
    readonly final?: true;
  } | null>(null);
  const [retryingPublic, setRetryingPublic] = useState(false);
  // What happens to people who lost access, after a change that removed it.
  const [narrowed, setNarrowed] = useState(false);
  const [lastError, setLastError] = useState<ShareErrorState | null>(null);
  const [completionError, setCompletionError] = useState<string | null>(null);
  const [retryingCompletion, setRetryingCompletion] = useState(false);
  const [publishing, setPublishing] = useState(false);
  // CAN-9777 rule 2: a refused Publish update shows beside the review it
  // applies to and goes once a newer review replaces it.
  const { message: publishError, set: setPublishError } =
    useReviewBoundMessage(reviewRevision);
  // The revision this panel last published, while it is still current.
  const [publishedState, setPublished] = useState<{
    readonly revision: string | undefined;
  } | null>(null);
  const published =
    publishedState !== null && publishedState.revision === contentRevision;
  const [confirmingRemovePublic, setConfirmingRemovePublic] = useState(false);
  const [removingPublic, setRemovingPublic] = useState(false);
  const [removePublicError, setRemovePublicError] = useState<string | null>(
    null,
  );
  const [sharing, setSharing] = useState(false);
  const shareInFlight = useRef(false);
  const [uncertain, setUncertain] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [preflightState, setPreflightState] = useState<PreflightState>(
    preflight ? { status: 'checking' } : { status: 'ready' },
  );
  const [preflightAttempt, setPreflightAttempt] = useState(0);
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [openingSetup, setOpeningSetup] = useState(false);
  const [setupFailed, setSetupFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const {
    context: policyContext,
    personalOrganizationId: contextPersonalOrganizationId,
    ready: policyReady,
  } = useResourceContext();
  const [account, setAccount] = useState<ShareResourceAccount | null>(null);
  const accountPolicy = account?.organizationOwnershipPolicy;
  const personalOrganizationId = accountPolicy
    ? accountPolicy.personalOrganizationId
    : contextPersonalOrganizationId;
  // Context policy applies once the host reports a context. Until the host
  // knows whether it applies, keep an organization share off Public rather
  // than offer a change the desktop may refuse.
  const policyMayApply = accountPolicy
    ? accountPolicy.enabled
    : policyContext !== undefined || policyReady === false;
  const publicOwnerLocked =
    (keepsOrganizationOwnership || marketplace !== undefined) &&
    policyMayApply &&
    publicAudienceLocked(rawExistingShare, personalOrganizationId);
  const publicOwnerLockedRef = useRef(publicOwnerLocked);
  publicOwnerLockedRef.current = publicOwnerLocked;

  const existingAccess = useMemo(
    () => existingShareAccess(rawExistingShare, publicOwnerLocked),
    [publicOwnerLocked, rawExistingShare],
  );
  // A host that reports its share again (or another one) wins over what this
  // panel last committed.
  const existingKey = JSON.stringify([
    rawExistingShare?.audience,
    rawExistingShare?.target?.id,
    rawExistingShare?.link?.url,
  ]);
  useEffect(() => {
    setCommitted(null);
  }, [existingKey]);
  const access = committed?.access ?? existingAccess;
  const link =
    access.kind === 'none'
      ? null
      : committed !== null
        ? committed.link
        : (rawExistingShare?.link?.url ?? null);
  const shared = access.kind !== 'none';

  const unavailable = useMemo((): ShareAccessUnavailable => {
    const reasons: {
      team?: string;
      organization?: string;
      public?: string;
    } = {};
    if (audienceAvailability?.team === false)
      reasons.team = SHARE_PANEL_COPY.teamsUnavailable;
    if (audienceAvailability?.organization === false)
      reasons.organization = SHARE_PANEL_COPY.organizationsUnavailable;
    if (audienceAvailability?.public === false)
      reasons.public = `Public links aren't available for this ${resourceNoun} here.`;
    if (publicOwnerLocked) reasons.public = copy.publicLockedHint;
    return reasons;
  }, [
    audienceAvailability,
    copy.publicLockedHint,
    publicOwnerLocked,
    resourceNoun,
  ]);

  const describeAccess = useMemo(
    () =>
      landing === undefined
        ? undefined
        : (choice: ShareAccessChoice): string =>
            shareLandingDescription(
              resourceNoun,
              choice.kind === 'public'
                ? { kind: 'public' }
                : { kind: choice.kind, name: choice.target.name },
            ),
    [landing, resourceNoun],
  );

  const locked =
    audienceLocked !== undefined && shared
      ? { reason: audienceLocked.hint }
      : undefined;
  const options = useShareAccessOptions({
    enabled: locked === undefined,
    offered,
    current: access,
    unavailable,
    ...(context === undefined ? {} : { context }),
    ...(requiredCapability === undefined ? {} : { requiredCapability }),
    ...(describeAccess === undefined ? {} : { describe: describeAccess }),
    reloadKey,
    loadAccount,
    ...(subscribeAccountChanged === undefined
      ? {}
      : { subscribeAccountChanged }),
    listTeams,
    listOrganizations,
  });
  const loadedAccount =
    options.status === 'ready' || options.status === 'gate'
      ? options.account
      : null;
  useEffect(() => {
    setAccount(loadedAccount);
  }, [loadedAccount]);
  const accountReady = options.status === 'ready' || locked !== undefined;
  const optionsFailed = options.status === 'failed';
  const accountKey = loadedAccount?.id ?? null;
  // Rule N (c′): options loaded under another account than the host's
  // review are never shared from. They load again for the host's account,
  // and every access change waits until they have.
  const optionsAccountStale =
    accountId !== undefined &&
    options.status === 'ready' &&
    accountKey !== accountId;
  useEffect(() => {
    if (optionsAccountStale) setReloadKey((key) => key + 1);
  }, [accountId, optionsAccountStale]);

  // A share bound to one account never applies to the next one.
  const epoch = useRef(0);
  const accountIdentity = JSON.stringify([
    loadedAccount?.id,
    loadedAccount?.connected,
    loadedAccount?.capabilities,
    loadedAccount?.organizationOwnershipPolicy,
    marketplace?.resourceKey,
  ]);
  useEffect(() => {
    epoch.current += 1;
  }, [accountIdentity]);
  const captureEpoch = useCallback((): (() => boolean) => {
    const at = epoch.current;
    return (): boolean => mounted.current && epoch.current === at;
  }, []);

  useEffect(() => {
    // The host also reads its share when the account's teams and
    // organizations can't load (e.g. offline), so a known link still shows;
    // its blocked state shows only once the account is ready.
    if (!preflight || !(accountReady || optionsFailed)) return undefined;
    let cancelled = false;
    setPreflightState({ status: 'checking' });
    const isCurrent = captureEpoch();
    preflight((): void => {
      if (cancelled || !isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
    })
      .then((result) => {
        if (!cancelled) setPreflightState(result);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPreflightState({
          status: 'blocked',
          errorSource: 'share-resource-dialog',
          message: shareFailureMessage(resourceNoun, describeError(error)),
        });
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    accountKey,
    accountReady,
    captureEpoch,
    describeError,
    optionsFailed,
    preflight,
    preflightAttempt,
    resourceNoun,
  ]);
  const preflightReady = preflightState.status === 'ready';

  const pkg = useCapabilityPackageShare({
    port: capabilityPackage?.port ?? null,
    enabled: accountReady && preflightReady,
  });
  const packageActive = pkg.active;
  const retryPackageAnalysis = pkg.retry;
  const packageAnalyzingRef = useRef(pkg.analyzing);
  packageAnalyzingRef.current = pkg.analyzing;
  const blockedAnalysis =
    pkg.active && pkg.analysis !== null && pkg.analysis.blockers.length > 0
      ? pkg.analysis
      : null;
  // Problems get fixed outside the panel (installing a skill, editing a
  // file), so a blocked review checks again when the window regains focus
  // and when its analysis expires.
  const packageBlocked = blockedAnalysis !== null;
  useEffect(() => {
    if (!packageBlocked) return undefined;
    const view = (ownerDocument ?? document).defaultView;
    if (!view) return undefined;
    const recheck = (): void => {
      if (!packageAnalyzingRef.current) retryPackageAnalysis();
    };
    view.addEventListener('focus', recheck);
    return (): void => view.removeEventListener('focus', recheck);
  }, [ownerDocument, packageBlocked, retryPackageAnalysis]);
  const blockedExpiresAt = blockedAnalysis?.expiresAt;
  useEffect(() => {
    if (blockedExpiresAt === undefined) return undefined;
    const remaining = Date.parse(blockedExpiresAt) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return undefined;
    const timer = setTimeout(
      (): void => {
        if (!packageAnalyzingRef.current) retryPackageAnalysis();
      },
      Math.min(remaining, 2_147_483_647),
    );
    return (): void => clearTimeout(timer);
  }, [blockedExpiresAt, retryPackageAnalysis]);

  // Fix it with AI: one launch at a time; a launch that finishes after the
  // review moved on leaves the panel open.
  const repair = capabilityPackage?.repair;
  const [repairPending, setRepairPending] = useState(false);
  const [repairFailed, setRepairFailed] = useState(false);
  const repairAnalysis = pkg.analysis;
  useEffect(() => {
    setRepairFailed(false);
  }, [repairAnalysis]);
  const repairKey = JSON.stringify([
    repair ? JSON.stringify(repair.subject) : null,
    repairAnalysis?.analysisId ?? null,
  ]);
  const repairKeyRef = useRef(repairKey);
  repairKeyRef.current = repairKey;
  const repairOffered =
    repair !== undefined &&
    pkg.active &&
    repairAnalysis !== null &&
    repairAnalysis.blockers.length > 0;
  const canRepair =
    repairOffered &&
    !pkg.analyzing &&
    !pkg.failed &&
    Date.parse(repairAnalysis.expiresAt) > Date.now();
  const startRepair = useCallback((): void => {
    if (!repair || !canRepair || !repairAnalysis || repairPending) return;
    const launchKey = repairKeyRef.current;
    let launch: Parameters<CapabilityPackageRepairBinding['open']>[0];
    try {
      const request = buildCapabilityPackageRepairRequest({
        binding: repair,
        audience: {
          scope: accessScope(access),
          selected:
            access.kind === 'team' || access.kind === 'organization'
              ? { id: access.target.id, name: access.target.name }
              : null,
        },
        analysis: repairAnalysis,
        dismissedInvocations: repairAnalysis.dismissedInvocations ?? [],
      });
      launch = { request, prompt: buildCapabilityPackageRepairPrompt(request) };
    } catch {
      setRepairFailed(true);
      return;
    }
    setRepairPending(true);
    setRepairFailed(false);
    void Promise.resolve()
      .then(() => repair.open(launch))
      .then(
        () => {
          if (!mounted.current) return;
          setRepairPending(false);
          if (repairKeyRef.current === launchKey) onClose();
        },
        () => {
          if (!mounted.current) return;
          setRepairPending(false);
          if (repairKeyRef.current === launchKey) setRepairFailed(true);
        },
      );
  }, [access, canRepair, onClose, repair, repairAnalysis, repairPending]);

  // General access applies only once the contents are valid.
  const contentsReason = ((): ReactNode => {
    if (!accountReady || !preflightReady) return null;
    if (optionsAccountStale) return SHARE_RESOURCE_COPY.notReady(resourceNoun);
    if (shareDisabled)
      return shareDisabledReason ?? SHARE_RESOURCE_COPY.notReady(resourceNoun);
    if (!pkg.active) return null;
    // A share used the last analysis; the fresh one is on its way.
    if (pkg.consumed) return SHARE_RESOURCE_COPY.checkingContents(resourceNoun);
    // An outage's banner may offer Restart app instead of Try again, so its
    // reason names no button.
    if (pkg.failed && pkg.failureError === null)
      return SHARE_RESOURCE_COPY.contentsFailed(resourceNoun);
    if (pkg.failed || pkg.blocked || packageBlocked)
      return SHARE_RESOURCE_COPY.contentsBlocked(resourceNoun);
    if (!pkg.ready) return SHARE_RESOURCE_COPY.checkingContents(resourceNoun);
    return null;
  })();

  const busy = sharing || publishing || retryingPublic || removingPublic;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  useEffect(() => {
    onStateChangeRef.current?.({
      audience: accessScope(access),
      ...(access.kind === 'team' ? { teamId: access.target.id } : {}),
      ...(access.kind === 'organization'
        ? { organizationId: access.target.id }
        : {}),
      available: accountReady,
      busy,
      status: busy
        ? 'sharing'
        : lastError !== null || completionError !== null
          ? 'error'
          : committed !== null
            ? 'success'
            : 'idle',
      copied: false,
    });
  }, [access, accountReady, busy, committed, completionError, lastError]);

  /** Runs the host's completion hook; a failure keeps a retry in the panel. */
  const complete = useCallback(async (): Promise<boolean> => {
    try {
      await onCompleted?.();
      if (mounted.current) setCompletionError(null);
      return true;
    } catch (error: unknown) {
      if (isShareCompletionRolledBackError(error)) throw error;
      if (mounted.current)
        setCompletionError(
          `${SHARE_RESOURCE_COPY.completionFailed(resourceNoun)} ${describeError(error)}`.trim(),
        );
      return true;
    }
  }, [describeError, onCompleted, resourceNoun]);

  /**
   * Shares at one audience through the host. Resolves the link to copy (or
   * null) once it landed, and rejects with the sentence to show otherwise.
   */
  const performShare = useCallback(
    async (
      next: ShareAccessChoice,
      { publish = false }: { readonly publish?: boolean } = {},
    ): Promise<{
      readonly link: string | null;
      readonly access?: ShareAccess;
    }> => {
      // Rule U′: Publish update only after a successful check of the share
      // it updates (`contentsReason` is null while that check isn't ready).
      if (publish && !(accountReady && preflightReady))
        throw new Error(SHARE_RESOURCE_COPY.notReady(resourceNoun));
      if (contentsReason !== null)
        throw new Error(
          typeof contentsReason === 'string'
            ? contentsReason
            : SHARE_RESOURCE_COPY.contentsBlocked(resourceNoun),
        );
      const isCurrent = captureEpoch();
      if (next.kind === 'public' && publicOwnerLockedRef.current)
        throw new Error(copy.publicLockedHint);
      // CAN-8296: an audience change on the existing share keeps its
      // published version when the host says so. A first share and Publish
      // update always send the resource as it is now.
      const keepPublishedVersion =
        !publish &&
        rawExistingShare !== undefined &&
        audienceChange?.(next.kind) === 'keeps-published-version';
      const before = access;
      if (!publish && sameShareAccess(before, next)) return { link: null };
      setNarrowed(false);
      const binding = JSON.stringify([
        accountKey,
        next.kind,
        'target' in next ? next.target.id : null,
      ]);
      if (uncertain.has(binding))
        throw new Error(SHARE_RESOURCE_COPY.uncertain(resourceNoun));
      // A ready analysis can expire while the panel stays open.
      if (
        !keepPublishedVersion &&
        packageActive &&
        pkg.analysis &&
        Date.parse(pkg.analysis.expiresAt) <= Date.now()
      ) {
        pkg.retry();
        throw new Error(PACKAGE_RECHECK_MESSAGE);
      }
      // A kept move sends no package: the shared copy keeps its own.
      let selection =
        packageActive && !keepPublishedVersion ? pkg.selection() : undefined;
      setLastError(null);
      setPartial(null);
      if (!keepPublishedVersion) setPublished(null);
      setRemovePublicError(null);
      const revision = contentRevisionRef.current;
      pkg.resetProgress();
      if (publish) setPublishing(true);
      else setSharing(true);
      // An audience-sensitive package was analyzed for the current audience;
      // a move across public and not public checks the other analysis
      // first, in either direction, and shares that one. That analysis is
      // this share's alone: when the share doesn't go ahead, it's released.
      let crossAudience: {
        readonly analysisId: string;
        readonly cancel: ((analysisId: string) => Promise<void>) | undefined;
      } | null = null;
      const releaseCrossAudience = (): void => {
        if (crossAudience === null) return;
        const { analysisId, cancel } = crossAudience;
        crossAudience = null;
        void cancel?.(analysisId).catch(() => undefined);
      };
      if (
        capabilityPackage?.audienceSensitive === true &&
        capabilityPackage.port !== null &&
        selection !== undefined &&
        selection !== null &&
        (next.kind === 'public') !== (access.kind === 'public')
      ) {
        const port = capabilityPackage.port;
        let analysis: PipelinePackageAnalysisSummary;
        try {
          analysis = await port.analyze({
            dismissedInvocations: pkg.dismissedInvocations,
            dismissedReferences: pkg.dismissedReferences,
            pipelineSelections: pkg.selectedPipelineKeys,
            audience: next.kind === 'public' ? 'public' : 'scoped',
          });
        } catch (error: unknown) {
          if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
          throw new Error(
            shareFailureMessage(resourceNoun, describeError(error)),
          );
        }
        crossAudience = {
          analysisId: analysis.analysisId,
          cancel: port.cancel,
        };
        // The panel may have moved on (another account, resource or
        // audience) while this analysis ran.
        if (!isCurrent()) {
          releaseCrossAudience();
          throw new Error(CONTEXT_CHANGED_MESSAGE);
        }
        if (analysis.blockers.length > 0) {
          releaseCrossAudience();
          throw new Error(
            analysis.blockers.map((blocker) => blocker.message).join(' '),
          );
        }
        selection = { ...selection, analysisId: analysis.analysisId, analysis };
      }
      const sentAnalysisId = selection?.analysisId ?? null;
      let outcome: ShareResourceOutcome;
      try {
        outcome = await share({
          ...shareInputFor(next),
          ...(publish ? { update: true } : {}),
          ...(keepPublishedVersion ? { keepPublishedVersion: true } : {}),
          ...(publicOwnerLockedRef.current &&
          rawExistingShare?.audience === 'public'
            ? { preservePublicLink: true }
            : {}),
          ...(marketplace ||
          audienceChange ||
          (keepsOrganizationOwnership && next.kind === 'public')
            ? {
                assertAllowed: (): void => {
                  if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
                  if (next.kind === 'public' && publicOwnerLockedRef.current)
                    throw new Error(copy.publicLockedHint);
                },
              }
            : {}),
          ...(selection !== undefined ? { packageSelection: selection } : {}),
        });
      } catch (error: unknown) {
        const failure =
          error instanceof ShareConflictError
            ? null
            : classifyShareFailure(error);
        // Only a refusal known to precede the write leaves the analysis
        // unused (CAN-10122).
        if (
          sentAnalysisId !== null &&
          !(error instanceof ShareConflictError) &&
          failure?.commitState !== 'not-committed'
        )
          pkg.consume(sentAnalysisId);
        // A share that may have landed consumed its analysis; any other
        // failure leaves the cross-audience one unused.
        if (
          failure?.commitState !== 'unknown' &&
          failure?.commitState !== 'committed'
        )
          releaseCrossAudience();
        if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
        if (
          failure?.commitState === 'unknown' ||
          failure?.commitState === 'committed'
        )
          // Repeating an uncertain or landed share could duplicate it.
          setUncertain((current) => new Set([...current, binding]));
        setLastError({
          signIn:
            failure !== null && shareFailureRecovery(failure) === 'sign-in',
        });
        // A connection, sign-in, plan or permission failure leaves the
        // reviewed files valid; anything else re-reviews.
        const keepsReview =
          failure !== null &&
          failure.kind !== 'dependency-review' &&
          failure.kind !== 'unknown';
        if (
          packageActive &&
          !(error instanceof ShareConflictError) &&
          !keepsReview
        )
          pkg.retry();
        throw new Error(
          error instanceof ShareConflictError
            ? copy.conflict
            : failure !== null
              ? (resourceContextRefusalMessage(error) ??
                shareFailureCopy(resourceNoun, failure))
              : shareFailureMessage(resourceNoun, describeError(error)),
        );
      }
      // The share used its analysis; a single-use one is never sent again.
      if (sentAnalysisId !== null) pkg.consume(sentAnalysisId);
      if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
      if (outcome.delivery === 'pending') {
        // Accepted but unconfirmed: close without completion or a link,
        // and never resubmit. The host's close path refreshes its lists.
        onClose();
        notify({
          tone: 'warning',
          message: outcome.message ?? sharePendingMessage(resourceNoun),
        });
        return { link: null };
      }
      const accepted =
        outcome.acceptedShare === undefined
          ? next
          : existingShareAccess(
              outcome.acceptedShare,
              publicOwnerLockedRef.current,
            );
      if (outcome.publicLinkFailed === true) {
        if (outcome.acceptedShare !== undefined) {
          setCommitted({
            access: accepted,
            link: null,
            revision,
            ...(keepPublishedVersion ? { keptPublishedVersion: true } : {}),
          });
        }
        setPartial({
          message: outcome.message ?? publicShareDegradedLabel(resourceNoun),
          retryError: null,
          revision,
          ...(keepPublishedVersion ? { keptPublishedVersion: true } : {}),
        });
        return { link: null };
      }
      try {
        await complete();
      } catch (error: unknown) {
        // The host compensated by revoking the share: nothing landed.
        throw new Error(
          shareFailureMessage(resourceNoun, describeError(error)),
        );
      }
      if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
      const landed =
        accepted.kind === 'none' ? null : (outcome.shareUrl ?? null);
      if (accepted.kind !== 'none')
        onShareSucceeded?.({ scope: accepted.kind, outcome });
      if (isCurrent()) {
        if (
          outcome.message !== undefined &&
          outcome.acceptedShare !== undefined
        )
          notify({ tone: 'warning', message: outcome.message });
        setCommitted({
          access: accepted,
          link: landed,
          revision,
          ...(keepPublishedVersion ? { keptPublishedVersion: true } : {}),
        });
        if (publish || (!keepPublishedVersion && audienceChange !== undefined))
          setPublished({ revision });
        // A narrower audience, or another team or organization, removed
        // someone's access.
        if (
          !publish &&
          before.kind !== 'none' &&
          outcome.message === undefined &&
          (!widensShareAccess(before, accepted) ||
            (before.kind === 'team' &&
              accepted.kind === 'organization' &&
              before.target.organizationId !== undefined &&
              before.target.organizationId !== accepted.target.id)) &&
          !sameShareAccess(before, accepted)
        )
          setNarrowed(true);
      }
      return { link: landed, access: accepted };
    },
    [
      access,
      accountKey,
      accountReady,
      audienceChange,
      capabilityPackage,
      captureEpoch,
      complete,
      contentsReason,
      copy.conflict,
      copy.publicLockedHint,
      describeError,
      keepsOrganizationOwnership,
      marketplace,
      notify,
      onClose,
      onShareSucceeded,
      packageActive,
      pkg,
      preflightReady,
      rawExistingShare,
      resourceNoun,
      share,
      uncertain,
    ],
  );

  const shareAt = useCallback(
    async (
      next: ShareAccessChoice,
      options?: { readonly publish?: boolean },
    ): Promise<{
      readonly link: string | null;
      readonly access?: ShareAccess;
    }> => {
      if (shareInFlight.current) return { link: null };
      shareInFlight.current = true;
      try {
        return await performShare(next, options);
      } finally {
        shareInFlight.current = false;
        if (mounted.current) {
          setSharing(false);
          setPublishing(false);
        }
      }
    },
    [performShare],
  );

  const onChangeAccess = useCallback(
    (
      next: ShareAccessChoice,
    ): Promise<{
      readonly link: string | null;
      readonly access?: ShareAccess;
    }> => shareAt(next),
    [shareAt],
  );

  const handleRetryPublic = useCallback((): void => {
    if (!retryPublicLink || shareInFlight.current) return;
    if (publicOwnerLockedRef.current) {
      setPartial((current) =>
        current === null
          ? current
          : { ...current, retryError: copy.publicLockedHint },
      );
      return;
    }
    const isCurrent = captureEpoch();
    // The link pins the version the share sent, not a newer preview.
    const pinned = partial?.revision;
    const keptPublishedVersion = partial?.keptPublishedVersion;
    shareInFlight.current = true;
    setRetryingPublic(true);
    retryPublicLink((): void => {
      if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
      if (publicOwnerLockedRef.current) throw new Error(copy.publicLockedHint);
    })
      .then(async (outcome) => {
        if (!isCurrent()) return;
        if (outcome.publicLinkFailed === true) {
          if (outcome.acceptedShare !== undefined)
            setCommitted({
              access: existingShareAccess(
                outcome.acceptedShare,
                publicOwnerLockedRef.current,
              ),
              link: null,
              revision: pinned,
              ...(keptPublishedVersion ? { keptPublishedVersion: true } : {}),
            });
          setPartial({
            message: outcome.message ?? publicShareDegradedLabel(resourceNoun),
            retryError: null,
            revision: pinned,
            ...(keptPublishedVersion ? { keptPublishedVersion: true } : {}),
          });
          return;
        }
        await complete();
        if (!isCurrent()) return;
        setPartial(null);
        setCommitted({
          access:
            outcome.acceptedShare === undefined
              ? { kind: 'public' }
              : existingShareAccess(
                  outcome.acceptedShare,
                  publicOwnerLockedRef.current,
                ),
          link: outcome.shareUrl ?? null,
          revision: pinned,
          ...(keptPublishedVersion ? { keptPublishedVersion: true } : {}),
        });
        if (outcome.shareUrl !== undefined) void copyText(outcome.shareUrl);
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        setPartial((current) =>
          current === null
            ? current
            : {
                ...current,
                retryError: describeError(error),
                ...(error instanceof SharePublicLinkRefusedError
                  ? { final: true as const }
                  : {}),
              },
        );
      })
      .finally(() => {
        shareInFlight.current = false;
        if (mounted.current) setRetryingPublic(false);
      });
  }, [
    captureEpoch,
    complete,
    copy.publicLockedHint,
    copyText,
    describeError,
    partial?.revision,
    partial?.keptPublishedVersion,
    resourceNoun,
    retryPublicLink,
  ]);

  const removePublicLink = useCallback(async (): Promise<void> => {
    if (!revokePublicLink) return;
    const isCurrent = captureEpoch();
    await revokePublicLink((): void => {
      if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
    });
  }, [captureEpoch, revokePublicLink]);

  const removingPublicRef = useRef(false);
  const handleRemovePublicLink = useCallback((): void => {
    if (removingPublicRef.current) return;
    removingPublicRef.current = true;
    setRemovingPublic(true);
    setRemovePublicError(null);
    removePublicLink()
      .then(() => {
        if (!mounted.current) return;
        setConfirmingRemovePublic(false);
        setCommitted(null);
        notify({ tone: 'success', message: PUBLIC_LINK_REMOVED_TOAST });
      })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        setRemovePublicError(
          `${copy.removePublicLinkFailed} ${describeError(error)}`.trim(),
        );
      })
      .finally(() => {
        removingPublicRef.current = false;
        if (mounted.current) setRemovingPublic(false);
      });
  }, [copy.removePublicLinkFailed, describeError, notify, removePublicLink]);

  const handlePublishUpdate = useCallback((): void => {
    if (access.kind === 'none' || publishing) return;
    setPublishError(null);
    shareAt(access, { publish: true }).catch((error: unknown) => {
      if (mounted.current) setPublishError(describeError(error));
    });
  }, [access, describeError, publishing, setPublishError, shareAt]);

  // A public link with nothing under it ends with the link; one with a team
  // or organization under it keeps that audience when the link goes.
  const existingPublicLink = rawExistingShare?.audience === 'public';
  const publicLinkHasOwner =
    existingPublicLink &&
    existingShareOwnerAudience(rawExistingShare) !== undefined;
  // A copy saved in the cloud that nobody else sees (a public link removed
  // elsewhere) isn't shared, but the host's Stop sharing still removes it.
  const savedPrivateCopy = rawExistingShare?.audience === 'private';
  const panelStopSharing = useMemo((): SharePanelStopSharing | undefined => {
    if (!shared && !(savedPrivateCopy && stopSharing !== undefined))
      return undefined;
    if (stopSharing !== undefined) return stopSharing;
    if (
      revokePublicLink !== undefined &&
      existingPublicLink &&
      !publicLinkHasOwner &&
      access.kind === 'public'
    )
      return {
        body: SHARE_PANEL_COPY.stopSharingBody(resourceNoun),
        onStop: removePublicLink,
        toast: SHARE_RESOURCE_COPY.stopSharingToast,
      };
    return undefined;
  }, [
    access.kind,
    existingPublicLink,
    publicLinkHasOwner,
    removePublicLink,
    resourceNoun,
    revokePublicLink,
    savedPrivateCopy,
    shared,
    stopSharing,
  ]);
  const menuItems = useMemo((): readonly SharePanelMenuItem[] => {
    if (
      revokePublicLink === undefined ||
      !existingPublicLink ||
      panelStopSharing?.onStop === removePublicLink
    )
      return [];
    return [
      {
        key: 'remove-public-link',
        label: copy.removePublicLink,
        icon: <UnshareIcon />,
        disabled: busy,
        testId: `${p}-remove-public-link`,
        onSelect: (): void => {
          setRemovePublicError(null);
          setConfirmingRemovePublic(true);
        },
      },
    ];
  }, [
    busy,
    copy.removePublicLink,
    existingPublicLink,
    p,
    panelStopSharing,
    removePublicLink,
    revokePublicLink,
  ]);

  // Organization setup: an account that can't share with a team or
  // organization yet is offered the step that fixes it.
  const upgradePersonalId =
    loadedAccount?.personalOrganizationId ?? personalOrganizationId;
  const canCreateTeam =
    personalOrganizationUpgradePort?.canPromote === true &&
    upgradePersonalId !== null &&
    accountKey !== null &&
    loadedAccount?.kind !== 'guest';
  const offersScoped =
    offered.includes('team') || offered.includes('organization');
  const needsSetup =
    offersScoped &&
    options.status === 'ready' &&
    (context?.kind === 'personal' || loadedAccount?.hasOrganization === false);
  const handleSetUpOrganization = useCallback((): void => {
    if (canCreateTeam) {
      setCreatingTeam(true);
      return;
    }
    if (!onSetUpOrganization || openingSetup) return;
    setSetupFailed(false);
    setOpeningSetup(true);
    onSetUpOrganization()
      .then((opened) => setSetupFailed(!opened))
      .catch(() => setSetupFailed(true))
      .finally(() => setOpeningSetup(false));
  }, [canCreateTeam, onSetUpOrganization, openingSetup]);

  const gateCopy = useMemo(
    (): Partial<Record<ShareAccessGate, SharePanelGateCopy>> => ({
      guest: {
        message: copy.guestState,
        ...(onConnect
          ? { action: { label: copy.guestAction, onClick: onConnect } }
          : {}),
      },
      disconnected: {
        message: copy.emptyState,
        ...(onOpenAccountSettings
          ? {
              action: {
                label: copy.emptyAction,
                onClick: onOpenAccountSettings,
              },
            }
          : {}),
      },
      unsupported: { message: copy.missingCapability },
    }),
    [
      copy.emptyAction,
      copy.emptyState,
      copy.guestAction,
      copy.guestState,
      copy.missingCapability,
      onConnect,
      onOpenAccountSettings,
    ],
  );

  const blocked = ((): ReactNode => {
    if (!accountReady || locked !== undefined) return undefined;
    if (preflightState.status === 'checking')
      return (
        <p className="text-s fg-secondary" data-testid={`${p}-preflight`}>
          {copy.preflightLoading}
        </p>
      );
    if (preflightState.status === 'blocked') {
      // One rendering for every blocked state: a full-width notice under
      // General access, its action in the notice's own actions slot.
      const { action, message, tone = 'error' } = preflightState;
      const actionButton =
        action === undefined ? undefined : (
          <NoticeButton
            data-testid={`${p}-unavailable-action`}
            onClick={(): void => {
              if (action.retry === true) {
                setPreflightAttempt((attempt) => attempt + 1);
                return;
              }
              action.onClick();
            }}
          >
            {action.label}
          </NoticeButton>
        );
      return tone === 'info' ? (
        <Notice
          intent="neutral"
          className="w-full"
          data-testid={`${p}-blocked-notice`}
          {...(actionButton === undefined ? {} : { actions: actionButton })}
        >
          {message}
        </Notice>
      ) : (
        <ErrorBanner
          className="w-full"
          testId={`${p}-blocked-notice`}
          errorSource={preflightState.errorSource ?? 'share-resource-dialog'}
          error={message}
          {...(actionButton === undefined
            ? {}
            : { primaryAction: actionButton })}
        />
      );
    }
    return undefined;
  })();

  // The review, unless the host places it among its own rows. One that
  // blocks, failed or holds dismissals stays first.
  const packageNeedsAttention =
    pkg.failed ||
    packageBlocked ||
    pkg.dismissedInvocations.length > 0 ||
    pkg.dismissedReferences.length > 0;
  const packageReview = pkg.relevant ? (
    <CapabilityPackageDependencies
      analysis={pkg.analysis}
      loading={pkg.analyzing}
      errored={pkg.failed}
      errorReason={pkg.failureReason}
      errorAppError={pkg.failureError}
      {...(HostErrorBanner ? { ErrorBanner: HostErrorBanner } : {})}
      selectedOptionalResourceIds={pkg.selectedOptionalResourceIds}
      onToggleOptionalResource={(resourceId): void =>
        pkg.toggleOptionalResource(resourceId)
      }
      onRetry={(): void => pkg.retry()}
      dismissedInvocations={pkg.dismissedInvocations}
      onDismissInvocation={(dismissal): void =>
        pkg.dismissInvocation(dismissal)
      }
      onRestoreInvocation={(dismissal): void =>
        pkg.restoreInvocation(dismissal)
      }
      dismissedReferences={pkg.dismissedReferences}
      onDismissReference={(dismissal): void => pkg.dismissReference(dismissal)}
      onRestoreReference={(dismissal): void => pkg.restoreReference(dismissal)}
      selectedPipelineKeys={pkg.selectedPipelineKeys}
      onTogglePipeline={(key): void => pkg.togglePipeline(key)}
      {...(capabilityPackage?.pipelineAdd
        ? { pipelineAdd: capabilityPackage.pipelineAdd }
        : {})}
      {...(capabilityPackage?.bindingLabelFor
        ? { bindingLabelFor: capabilityPackage.bindingLabelFor }
        : {})}
      subjectLabel={resourceNoun}
      mode={capabilityPackage?.mode ?? 'package'}
      testIdPrefix={p}
      disabled={busy}
      {...(repairOffered ? { onFixWithAI: startRepair } : {})}
      fixWithAIDisabled={!canRepair}
      fixWithAIPending={repairPending}
      fixWithAIFailed={repairFailed}
    />
  ) : null;
  const hostPlacesReview =
    capabilityPackage?.placement === 'host' && !packageNeedsAttention;
  const manifest = pkg.analysis?.manifest;
  const reviewEmpty =
    !pkg.analyzing &&
    manifest?.resources.length === 0 &&
    (pkg.analysis?.packagedPipelines?.length ?? 0) === 0 &&
    (pkg.analysis?.withheldFiles?.length ?? 0) === 0 &&
    (capabilityPackage?.pipelineAdd?.options.length ?? 0) === 0 &&
    manifest.environmentRequirements.length === 0 &&
    (pkg.analysis?.unpackageableSelectionLabels?.length ?? 0) === 0;
  const hostRows =
    typeof extraOptions === 'function'
      ? extraOptions({
          scope: accessScope(access),
          ...(access.kind === 'team' || access.kind === 'organization'
            ? { targetName: access.target.name }
            : {}),
          busy,
          packageReview:
            hostPlacesReview && !reviewEmpty ? packageReview : null,
        })
      : extraOptions;
  const includesBody =
    hostPlacesReview || packageReview === null ? (
      hostRows
    ) : (
      <>
        {packageReview}
        {hostRows}
      </>
    );
  const hasIncludes =
    capabilityPackage !== undefined || extraOptions !== undefined;
  // Open on the first share, a one-line summary after; a problem that
  // blocks sharing, or a warning the host flags, always shows.
  // Hosts usually learn about an existing share in preflight, after mount,
  // so the default follows the share until the person toggles it.
  const [includesToggled, setIncludesToggled] = useState<boolean | null>(null);
  const includesOpen = includesToggled ?? !shared;
  const includesForcedOpen = packageNeedsAttention || includesNeedAttention;
  const resourceCount =
    (manifest?.resources.length ?? 0) +
    (pkg.analysis?.packagedPipelines?.length ?? 0);
  const summary =
    includesSummary ??
    (pkg.analyzing || (pkg.active && pkg.analysis === null)
      ? SHARE_RESOURCE_COPY.checkingContents(resourceNoun)
      : resourceCount === 0
        ? SHARE_RESOURCE_COPY.includesOnly(resourceNoun)
        : SHARE_RESOURCE_COPY.includesMore(resourceNoun, resourceCount));
  const includes = !hasIncludes ? null : includesPlacement === 'inline' ? (
    <div className="flex flex-col gap-2" data-testid={`${p}-includes`}>
      {includesBody}
    </div>
  ) : (
    <Disclosure
      variant="box"
      label={SHARE_RESOURCE_COPY.includes}
      {...(includesOpen || includesForcedOpen ? {} : { meta: summary })}
      open={includesOpen || includesForcedOpen}
      onOpenChange={(open): void => {
        if (!includesForcedOpen) setIncludesToggled(open);
      }}
      dataTestId={`${p}-includes`}
    >
      {includesBody}
    </Disclosure>
  );

  // Copies: an edited resource shows Changes not published and Publish
  // update, with the version the audience has.
  const copiesShare =
    publishesUpdates || landing !== undefined || marketplace !== undefined;
  const publicStale =
    access.kind === 'public' && rawExistingShare?.publicLinkStale === true;
  // Once this panel published, the host's earlier answer is out of date. An
  // audience-only change publishes nothing, so the host's answer stands.
  const contentCommitted =
    committed !== null && committed.keptPublishedVersion !== true;
  const unpublished =
    !published &&
    !contentCommitted &&
    (rawExistingShare?.unpublishedChanges === true ||
      publicStale ||
      (audienceChange !== undefined && publishedState !== null));
  const versionDate =
    access.kind === 'public' && rawExistingShare?.publicLinkPinnedAt
      ? rawExistingShare.publicLinkPinnedAt
      : rawExistingShare?.publishedAt;
  const versionLine =
    versionDate === undefined
      ? SHARE_RESOURCE_COPY.versionUnknown
      : access.kind === 'public'
        ? SHARE_RESOURCE_COPY.publicLinkVersion(formatMonthDay(versionDate))
        : SHARE_RESOURCE_COPY.versionFrom(formatMonthDay(versionDate));
  const offerPublish =
    copiesShare &&
    shared &&
    !contentCommitted &&
    rawExistingShare !== undefined &&
    rawExistingShare.unpublishedChanges !== false &&
    !(access.kind === 'public' && publicOwnerLocked);
  // CAN-10655: a host that publishes updates (the Bot) shows one status
  // row; Publish update opens what changed before it sends anything.
  const versionTime =
    versionDate === undefined ? null : formatPublicationTime(versionDate);
  const publicationStatus: SharePublicationStatus = published
    ? 'published'
    : publishError !== null
      ? 'failed'
      : unpublished
        ? 'unpublished'
        : offerPublish
          ? 'unknown'
          : 'up-to-date';
  const publicationCard =
    publishesUpdates &&
    shared &&
    rawExistingShare !== undefined &&
    blocked === undefined ? (
      <SharePublicationCard
        testIdPrefix={p}
        resourceNoun={resourceNoun}
        status={publicationStatus}
        versionLine={
          versionDate === undefined
            ? SHARE_RESOURCE_COPY.versionUnknown
            : access.kind === 'public' && rawExistingShare.publicLinkPinnedAt
              ? SHARE_RESOURCE_COPY.publicLinkVersion(
                  formatMonthDay(versionDate),
                )
              : versionTime === null
                ? SHARE_RESOURCE_COPY.versionUnknown
                : SHARE_PUBLICATION_COPY.lastUpdated(versionTime)
        }
        {...(publishError === null ? {} : { error: publishError })}
        publishable={unpublished || offerPublish}
        publishing={publishing}
        publishDisabled={
          busy || !accountReady || !preflightReady || contentsReason !== null
        }
        onPublish={handlePublishUpdate}
        {...(publishChanges === undefined ? {} : { changes: publishChanges })}
        reviewKey={
          reviewRevision === undefined
            ? undefined
            : JSON.stringify([reviewRevision, contentRevision ?? null])
        }
      />
    ) : null;
  // A blocked state says why nothing can change: no Changes not published
  // or Publish update beside it.
  const publication =
    publicationCard !== null || publishesUpdates ? (
      publicationCard
    ) : copiesShare &&
      shared &&
      rawExistingShare !== undefined &&
      blocked === undefined ? (
      <div
        className="flex items-center gap-3"
        data-testid={`${p}-publication`}
        data-unpublished={unpublished ? 'true' : undefined}
      >
        <div className="flex min-w-0 flex-1 flex-col">
          {unpublished && (
            <span
              className="text-s font-medium fg-primary"
              data-testid={`${p}-changes-not-published`}
            >
              {SHARE_RESOURCE_COPY.changesNotPublished}
            </span>
          )}
          <span className="text-xs text-pretty fg-tertiary">
            {published ? SHARE_RESOURCE_COPY.published : versionLine}
          </span>
        </div>
        {(offerPublish || unpublished) && !published && (
          <Button
            type="button"
            variant={unpublished ? 'secondary' : 'ghost'}
            size="compact"
            loading={publishing}
            loadingLabel={SHARE_RESOURCE_COPY.publishing}
            // Rule U′: only after a successful check of the share.
            disabled={
              busy ||
              !accountReady ||
              !preflightReady ||
              contentsReason !== null
            }
            data-testid={`${p}-publish-update`}
            onClick={handlePublishUpdate}
          >
            {SHARE_RESOURCE_COPY.publishUpdate}
          </Button>
        )}
      </div>
    ) : null;

  const panelNotice = (
    <>
      {narrowed && narrowedAccessNote !== undefined && (
        <Notice intent="neutral" data-testid={`${p}-narrowed-access`}>
          {narrowedAccessNote}
        </Notice>
      )}
      {partial !== null && (
        <Notice
          intent="attention"
          data-testid={`${p}-public-link-failed`}
          {...(retryPublicLink && partial.final !== true
            ? {
                actions: (
                  <Button
                    type="button"
                    variant="secondary"
                    size="compact"
                    loading={retryingPublic}
                    loadingLabel={PUBLIC_SHARE_RETRY_LABEL}
                    data-testid={`${p}-retry-public`}
                    onClick={handleRetryPublic}
                  >
                    {PUBLIC_SHARE_RETRY_LABEL}
                  </Button>
                ),
              }
            : {})}
        >
          {partial.retryError === null
            ? partial.message
            : `${partial.message} ${partial.retryError}`}
        </Notice>
      )}
      {completionError !== null && (
        <Notice
          intent="attention"
          data-testid={`${p}-completion-failed`}
          actions={
            <Button
              type="button"
              variant="secondary"
              size="compact"
              loading={retryingCompletion}
              loadingLabel={SHARE_PANEL_COPY.tryAgain}
              onClick={(): void => {
                setRetryingCompletion(true);
                void complete()
                  .catch((error: unknown) => {
                    if (mounted.current)
                      setCompletionError(describeError(error));
                  })
                  .finally(() => {
                    if (mounted.current) setRetryingCompletion(false);
                  });
              }}
            >
              {SHARE_PANEL_COPY.tryAgain}
            </Button>
          }
        >
          {completionError}
        </Notice>
      )}
      {publishError !== null && publicationCard === null && (
        <Notice
          intent="destructive"
          errorSource="share-resource-publish"
          data-testid={`${p}-publish-error`}
        >
          {publishError}
        </Notice>
      )}
      {lastError?.signIn === true && onOpenAccountSettings !== undefined && (
        <div className="flex">
          <Button
            type="button"
            variant="secondary"
            size="compact"
            data-testid={`${p}-sign-in`}
            onClick={onOpenAccountSettings}
          >
            {SHARE_RESOURCE_COPY.signIn}
          </Button>
        </div>
      )}
      {needsSetup && (canCreateTeam || onSetUpOrganization !== undefined) && (
        <div
          className="flex flex-col items-start gap-2"
          data-testid={`${p}-organization-setup`}
        >
          <Button
            type="button"
            variant="secondary"
            size="compact"
            data-testid={`${p}-set-up-organization`}
            disabled={openingSetup}
            onClick={handleSetUpOrganization}
          >
            {canCreateTeam
              ? SHARE_RESOURCE_COPY.createTeam
              : copy.organizationSetupAction}
          </Button>
          {setupFailed && (
            <ErrorBanner
              errorSource="share-resource-dialog-organization-setup-failed"
              className=""
              error={copy.organizationSetupFailed}
              testId={`${p}-set-up-organization-error`}
            />
          )}
        </div>
      )}
      {confirmingRemovePublic && (
        <RemovePublicLinkConfirmDialog
          busy={removingPublic}
          testIdPrefix={p}
          errorMessage={removePublicError}
          {...(ownerDocument === undefined ? {} : { ownerDocument })}
          {...(rawExistingShare?.target
            ? { remainingAudience: { name: rawExistingShare.target.name } }
            : {})}
          onCancel={(): void => {
            if (removingPublic) return;
            setConfirmingRemovePublic(false);
          }}
          onConfirm={handleRemovePublicLink}
        />
      )}
    </>
  );

  // CAN-8296: what a pick does, said before it is made. A host that doesn't
  // declare its audience changes gets only the timing.
  const publicPick = offered.includes('public') && access.kind !== 'public';
  const declared =
    rawExistingShare !== undefined && audienceChange !== undefined;
  const publicPublishes =
    declared && publicPick && audienceChange('public') === 'publishes-changes';
  const scopedKeeps =
    declared &&
    (['team', 'organization'] as const).some(
      (kind) =>
        offered.includes(kind) &&
        audienceChange(kind) === 'keeps-published-version',
    );
  // Whether there are edits to publish is the host's answer, not this
  // panel's: unknown never reads as nothing to publish.
  const accessMenuNote = ((): string => {
    const notes: string[] = [
      stagedAccess
        ? publicPick
          ? SHARE_RESOURCE_COPY.appliesOnShareExceptPublic
          : SHARE_RESOURCE_COPY.appliesOnShare
        : publicPick
          ? SHARE_RESOURCE_COPY.appliesRightAwayExceptPublic
          : SHARE_RESOURCE_COPY.appliesRightAway,
    ];
    if (unpublished && scopedKeeps)
      notes.push(
        publicPublishes
          ? SHARE_RESOURCE_COPY.keepsEditsScoped
          : SHARE_RESOURCE_COPY.keepsEdits,
      );
    if (publicPublishes && unpublished)
      notes.push(SHARE_RESOURCE_COPY.publicPublishesChanges);
    else if (publicPublishes)
      notes.push(SHARE_RESOURCE_COPY.publicPublishesCurrent(resourceNoun));
    return notes.join(' ');
  })();
  const publicConfirmNote = !publicPublishes
    ? undefined
    : unpublished
      ? SHARE_RESOURCE_COPY.confirmPublishesChanges
      : SHARE_RESOURCE_COPY.confirmPublishesCurrent(resourceNoun);

  if (
    creatingTeam &&
    canCreateTeam &&
    personalOrganizationUpgradePort &&
    upgradePersonalId &&
    accountKey
  ) {
    return (
      <Suspense fallback={null}>
        <InviteToOrganizationDialog
          key={`${accountKey}:${upgradePersonalId}`}
          target={{
            kind: 'personal',
            personalOrganizationId: upgradePersonalId,
          }}
          accountKey={accountKey}
          contextOrganizationId={
            context?.kind === 'organization'
              ? context.organizationId
              : undefined
          }
          port={personalOrganizationUpgradePort}
          ownerDocument={ownerDocument}
          onPromoted={(): Promise<void> => {
            // The new team shows once the account reloads.
            setReloadKey((key) => key + 1);
            return Promise.resolve();
          }}
          onClose={(): void => setCreatingTeam(false)}
        />
      </Suspense>
    );
  }

  // Changes not published sits with the share it updates, above Includes.
  const shareDetails =
    publication === null && includes === null ? null : (
      <>
        {publication}
        {includes}
      </>
    );

  return (
    <SharePanel
      resourceNoun={resourceNoun}
      testIdPrefix={p}
      title={subtitle ?? capitalize(resourceNoun)}
      {...(titleIcon === undefined ? {} : { titleIcon })}
      {...(titleDescription === undefined ? {} : { titleDescription })}
      {...(anchorRef === undefined ? {} : { anchorRef })}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
      access={access}
      link={link}
      owner={{ name: null, isYou: true }}
      options={options}
      gateCopy={gateCopy}
      {...(locked === undefined ? {} : { locked })}
      {...(blocked === undefined ? {} : { blocked })}
      {...(contentsReason === null || blocked !== undefined
        ? {}
        : { accessDisabled: { reason: contentsReason } })}
      {...(describeAccess === undefined ? {} : { describeAccess })}
      accessMenuNote={accessMenuNote}
      accessPending={busy}
      {...(publicConfirmNote === undefined ? {} : { publicConfirmNote })}
      {...(shareDetails === null ? {} : { includes: shareDetails })}
      maxWidth={hasIncludes ? 'lg' : 'md'}
      {...(notes === undefined ? {} : { notes })}
      notice={panelNotice}
      {...(narrowedAccessNote === undefined
        ? {}
        : { onAccessPick: () => setNarrowed(false) })}
      onChangeAccess={onChangeAccess}
      {...(stagedAccess ? { stagedAccess: true } : {})}
      {...(panelStopSharing === undefined
        ? {}
        : { stopSharing: panelStopSharing })}
      menuItems={menuItems}
      copyText={copyText}
      {...(openLink === undefined ? {} : { openLink })}
      notify={notify}
      resolveErrorMessage={describeError}
      {...(reviewRevision === undefined ? {} : { reviewRevision })}
      onClose={onClose}
    />
  );
}
