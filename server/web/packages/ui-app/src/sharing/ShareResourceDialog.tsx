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
  shareAccessDescription,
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

const InviteToOrganizationDialog = lazy(() =>
  import('./InviteToOrganizationDialog').then((module) => ({
    default: module.InviteToOrganizationDialog,
  })),
);

export type ShareResourceScope = ShareAudience;

export type ShareTargetSummary = ShareTarget;

export interface ShareResourceAccount {
  readonly organizationOwnershipPolicy?: {
    readonly enabled: boolean;
    readonly personalOrganizationId: string | null;
  };
  readonly personalOrganizationId?: string;
  readonly connected: boolean;
  readonly capabilities: readonly string[];
  readonly id?: string;
  readonly kind?: 'guest';
  readonly hasOrganization?: boolean;
  readonly hasTeam?: boolean;
  readonly organizationAccess?: readonly ShareOrganizationAccess[];
}

export interface ShareResourceOutcome {
  readonly shareUrl?: string;
  readonly acceptedShare?: ShareResourceExistingShare;
  readonly message?: string;
  readonly publicLinkFailed?: boolean;
  readonly delivery?: 'confirmed' | 'pending';
}

export interface ShareResourceShareInput {
  readonly scope: ShareResourceScope;
  readonly teamId?: string;
  readonly organizationId?: string;
  readonly targetName?: string;
  readonly packageSelection?: CapabilityPackageSelection | null;
  readonly assertAllowed?: () => void;
  readonly preservePublicLink?: boolean;
  readonly update?: true;
  readonly keepPublishedVersion?: true;
}

export type ShareAudienceChange =
  | 'keeps-published-version'
  | 'publishes-changes';

export class ShareConflictError extends Error {
  constructor(message = 'The shared copy changed since it was last shared.') {
    super(message);
    this.name = 'ShareConflictError';
  }
}

export class SharePublicLinkRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SharePublicLinkRefusedError';
  }
}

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

export interface ShareResourceExistingShare {
  readonly audience: ShareAudience;
  readonly target?: ShareTarget;
  readonly targetAudience?: 'team' | 'organization';
  readonly publicLinkStale?: boolean;
  readonly publicLinkPinnedAt?: string;
  readonly publishedAt?: string;
  readonly unpublishedChanges?: boolean;
  readonly link?: ShareDialogLink;
}

export interface ShareResourceDialogState {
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
      readonly message: string;
      readonly tone?: 'error' | 'info';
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
  readonly publicLockedHint: string;
}

function capitalize(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

export function shareResourceCopy(noun: string): ShareResourceCopy {
  return {
    emptyState: `Connect a cloud account to share this ${noun}.`,
    emptyAction: 'Open account settings',
    guestState: `Create an account to share this ${noun}.`,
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

export function shareFailureMessage(noun: string, reason: string): string {
  return `Failed to share ${noun}. ${reason}`.trim();
}

const PACKAGE_RECHECK_MESSAGE =
  'Review the updated contents, then pick the audience again.';
const CONTEXT_CHANGED_MESSAGE = 'The sharing context changed. Try again.';

function sharePendingMessage(noun: string): string {
  return `Your ${noun} is still being shared. Check its sharing status in a moment.`;
}

export const SHARE_RESOURCE_COPY = {
  includes: 'Includes',
  includesOnly: (noun: string): string => `Only this ${noun}`,
  includesMore: (noun: string, count: number): string =>
    `This ${noun} and ${String(count)} more`,
  checkingContents: (noun: string): string =>
    `Checking what's included with this ${noun}…`,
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
  appliesOnShare: 'Nothing changes until you press Share.',
  appliesOnShareExceptPublic:
    'Press Share to apply. Public links require confirmation.',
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

export interface ShareResourceCapabilityPackage {
  readonly mode?: 'package' | 'reference';
  readonly port: CapabilityPackageSharePort | null;
  readonly bindingLabelFor?: (binding: {
    jobId: string;
    stepId: string;
  }) => string | null;
  readonly repair?: CapabilityPackageRepairBinding;
  readonly placement?: 'inline' | 'host';
  readonly pipelineAdd?: CapabilityPackagePipelineAdd;
  readonly audienceSensitive?: boolean;
}

export interface ShareResourceExtraOptionsContext {
  readonly scope: ShareResourceScope | null;
  readonly targetName?: string;
  readonly busy: boolean;
  readonly packageReview: ReactNode;
}

export type ShareStopSharing = SharePanelStopSharing;

export interface ShareResourceDialogProps {
  readonly personalOrganizationUpgradePort?: PersonalOrganizationUpgradePort;
  readonly resourceNoun: string;
  readonly testIdPrefix: string;
  readonly ownerDocument?: Document;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly requiredCapability?: string;
  readonly copy?: Partial<ShareResourceCopy>;
  readonly scopes: readonly ShareResourceScope[];
  readonly context?: WorkspaceContext;
  readonly subtitle?: string;
  readonly titleIcon?: ReactNode;
  readonly titleDescription?: string;
  readonly notes?: ReactNode;
  readonly audienceAvailability?: Partial<Record<ShareAudience, boolean>>;
  readonly landing?: ShareLanding;
  readonly publishesUpdates?: boolean;
  readonly publishChanges?: ReactNode;
  readonly contentRevision?: string;
  readonly reviewRevision?: string;
  readonly accountId?: string | null;
  readonly shareDisabled?: boolean;
  readonly shareDisabledReason?: ReactNode;
  readonly extraOptions?:
    | ReactNode
    | ((context: ShareResourceExtraOptionsContext) => ReactNode);
  readonly includesSummary?: string;
  readonly includesNeedAttention?: boolean;
  readonly includesPlacement?: 'disclosure' | 'inline';
  readonly stagedAccess?: boolean;
  readonly capabilityPackage?: ShareResourceCapabilityPackage;
  readonly ErrorBanner?: (props: ErrorBannerProps) => JSX.Element | null;
  readonly existingShare?: ShareResourceExistingShare;
  readonly audienceChange?: (
    nextScope: ShareResourceScope,
  ) => ShareAudienceChange;
  readonly narrowedAccessNote?: string;
  readonly audienceLocked?: { readonly hint: string };
  readonly stopSharing?: ShareStopSharing;
  readonly keepsOrganizationOwnership?: boolean;
  readonly marketplace?: {
    readonly kind: SharedLinkKind;
    readonly resourceKey?: string;
  };
  readonly preflight?: (
    assertCurrent?: () => void,
  ) => Promise<ShareResourcePreflightResult>;
  readonly loadAccount: () => Promise<ShareResourceAccount | null>;
  readonly subscribeAccountChanged?: (listener: () => void) => () => void;
  readonly listTeams: (query: string) => Promise<readonly ShareTargetSummary[]>;
  readonly listOrganizations: (
    query: string,
  ) => Promise<readonly ShareTargetSummary[]>;
  readonly share: (
    input: ShareResourceShareInput,
  ) => Promise<ShareResourceOutcome>;
  readonly retryPublicLink?: (
    assertCurrent?: () => void,
  ) => Promise<ShareResourceOutcome>;
  readonly revokePublicLink?: (assertCurrent?: () => void) => Promise<void>;
  readonly onSetUpOrganization?: () => Promise<boolean>;
  readonly copyText: (text: string) => Promise<boolean>;
  readonly openLink?: (url: string) => void;
  readonly notify: ShareNotify;
  readonly resolveErrorMessage?: (error: unknown) => string;
  readonly onClose: () => void;
  readonly onOpenAccountSettings?: () => void;
  readonly onConnect?: () => void;
  readonly onShareSucceeded?: (result: {
    scope: ShareResourceScope;
    outcome: ShareResourceOutcome;
  }) => void;
  readonly onCompleted?: () => void | Promise<void>;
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
  return access.kind === 'none' || access.kind === 'invited'
    ? null
    : access.kind;
}

function shareInputFor(
  access: Exclude<ShareAccessChoice, { readonly kind: 'invited' }>,
): ShareResourceShareInput {
  if (access.kind === 'public' || access.kind === 'private')
    return { scope: access.kind };
  return {
    scope: access.kind,
    ...(access.kind === 'team'
      ? { teamId: access.target.id }
      : { organizationId: access.target.id }),
    ...(access.target.name ? { targetName: access.target.name } : {}),
  };
}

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
        (scope): scope is Exclude<ShareAccessKind, 'invited'> =>
          scope === 'team' || scope === 'organization' || scope === 'public',
      ),
    [scopes],
  );

  const [committedState, setCommitted] = useState<{
    readonly access: ShareAccess;
    readonly link: string | null;
    readonly revision: string | undefined;
    readonly keptPublishedVersion?: true;
  } | null>(null);
  const contentRevisionRef = useRef(contentRevision);
  contentRevisionRef.current = contentRevision;
  const committed =
    committedState !== null && committedState.revision === contentRevision
      ? committedState
      : null;
  const [partial, setPartial] = useState<{
    readonly message: string;
    readonly retryError: string | null;
    readonly revision: string | undefined;
    readonly keptPublishedVersion?: true;
    readonly final?: true;
  } | null>(null);
  const [retryingPublic, setRetryingPublic] = useState(false);
  const [narrowed, setNarrowed] = useState(false);
  const [lastError, setLastError] = useState<ShareErrorState | null>(null);
  const [completionError, setCompletionError] = useState<string | null>(null);
  const [retryingCompletion, setRetryingCompletion] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const { message: publishError, set: setPublishError } =
    useReviewBoundMessage(reviewRevision);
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
            choice.kind === 'private' || choice.kind === 'invited'
              ? shareAccessDescription(choice)
              : shareLandingDescription(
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
  const optionsAccountStale =
    accountId !== undefined &&
    options.status === 'ready' &&
    accountKey !== accountId;
  useEffect(() => {
    if (optionsAccountStale) setReloadKey((key) => key + 1);
  }, [accountId, optionsAccountStale]);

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

  const contentsReason = ((): ReactNode => {
    if (!accountReady || !preflightReady) return null;
    if (optionsAccountStale) return SHARE_RESOURCE_COPY.notReady(resourceNoun);
    if (shareDisabled)
      return shareDisabledReason ?? SHARE_RESOURCE_COPY.notReady(resourceNoun);
    if (!pkg.active) return null;
    if (pkg.consumed) return SHARE_RESOURCE_COPY.checkingContents(resourceNoun);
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

  const performShare = useCallback(
    async (
      next: ShareAccessChoice,
      { publish = false }: { readonly publish?: boolean } = {},
    ): Promise<{
      readonly link: string | null;
      readonly access?: ShareAccess;
    }> => {
      if (publish && !(accountReady && preflightReady))
        throw new Error(SHARE_RESOURCE_COPY.notReady(resourceNoun));
      if (next.kind === 'invited')
        throw new Error(SHARE_PANEL_COPY.changeFailed);
      if (contentsReason !== null)
        throw new Error(
          typeof contentsReason === 'string'
            ? contentsReason
            : SHARE_RESOURCE_COPY.contentsBlocked(resourceNoun),
        );
      const isCurrent = captureEpoch();
      if (next.kind === 'public' && publicOwnerLockedRef.current)
        throw new Error(copy.publicLockedHint);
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
      if (
        !keepPublishedVersion &&
        packageActive &&
        pkg.analysis &&
        Date.parse(pkg.analysis.expiresAt) <= Date.now()
      ) {
        pkg.retry();
        throw new Error(PACKAGE_RECHECK_MESSAGE);
      }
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
        if (
          sentAnalysisId !== null &&
          !(error instanceof ShareConflictError) &&
          failure?.commitState !== 'not-committed'
        )
          pkg.consume(sentAnalysisId);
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
          setUncertain((current) => new Set([...current, binding]));
        setLastError({
          signIn:
            failure !== null && shareFailureRecovery(failure) === 'sign-in',
        });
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
      if (sentAnalysisId !== null) pkg.consume(sentAnalysisId);
      if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
      if (outcome.delivery === 'pending') {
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
        throw new Error(
          shareFailureMessage(resourceNoun, describeError(error)),
        );
      }
      if (!isCurrent()) throw new Error(CONTEXT_CHANGED_MESSAGE);
      const landed =
        accepted.kind === 'none' ? null : (outcome.shareUrl ?? null);
      if (accepted.kind !== 'none' && accepted.kind !== 'invited')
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

  const existingPublicLink = rawExistingShare?.audience === 'public';
  const publicLinkHasOwner =
    existingPublicLink &&
    existingShareOwnerAudience(rawExistingShare) !== undefined;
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

  const copiesShare =
    publishesUpdates || landing !== undefined || marketplace !== undefined;
  const publicStale =
    access.kind === 'public' && rawExistingShare?.publicLinkStale === true;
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
            setReloadKey((key) => key + 1);
            return Promise.resolve();
          }}
          onClose={(): void => setCreatingTeam(false)}
        />
      </Suspense>
    );
  }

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
