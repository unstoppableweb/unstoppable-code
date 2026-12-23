'use client';

import { reportWebAppError } from '@/lib/web-app-error';
import { remoteControlRepositoryCloneErrorMessage } from '@canopy/protocol/remote-control/shell';
import { RemoteControlClientProvider } from '@/components/remote-control/remote-control-client-provider';
import {
  DEFAULT_CHAT_DETAIL,
  type ChatDetail,
} from '@canopy/protocol/chat-detail';

// ---------------------------------------------------------------------------
// The unified Chat tab (`/chat`).
//
// One shell, two hosts: cloud workspaces served by agentic-core through the
// `/api/cloud` routes, and the paired desktop over remote control. They are
// composed three ways:
//
//  1. `createWorkspacesCanopyClient` merges them behind one `CanopyClient`
//     for everything the shared store drives (chat history, live messages);
//  2. `mergeChatShellStates` concatenates the two shell projections for the
//     sidebar / activity surfaces `RemoteControlShell` renders from its `state` prop,
//     labelling the desktop half with its backend as it goes;
//  3. `resolveChatCommandRoute` routes the shell's legacy command bus by id
//     namespace, which is what makes New Task in a cloud workspace create a
//     core chat instead of hitting the cloud child's reject.
//
// Both backends render in ONE workspace list, each row wearing a backend pip
// (REG-2817). What used to be per-section chrome is now list-level: the sidebar
// header opens the organization picker or the Personal project form covering both destinations
// (REG-2818), and "Connect a device" sits beneath the list.
//
// The desktop's rows are rendered only while its link is `active`. A cached row
// on a dead link opens a read-only transcript — a dead end the tree gave no
// warning about — so the leg is withheld from the merged state entirely and
// the direct computer notice takes its place beneath the list.
//
// Pairing is never forced: an unpaired user still gets the full shell, and the
// connect affordance stays reachable in every state — from the rail's Remote
// Control row and from inside the add-workspace modal whenever its device
// destination is down.
// It is withheld from browser guests, who have no entitlement to complete it.
// ---------------------------------------------------------------------------

import { useWebCoreConnection } from './use-web-core-connection';
import {
  useWebCoreCloudChats,
  WebCoreCloudChatsContext,
} from './web-core-cloud-chat-thread';
import dynamic from 'next/dynamic';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import type { CloudCapabilityPruneNotice } from '@/lib/cloud-client/capability-unavailability';
import { CapabilityPruneNotice } from '@canopy/ui-app/capability';
import {
  CLOUD_PROJECTS_OFFLINE_LABEL,
  SidebarOfflineRow,
} from '@canopy/ui-app/sidebar';
import {
  ChatAppNameProvider,
  ChatDetailProvider,
} from '@canopy/ui-shared/components/chat-look';
import type { CloudChatDebugInfo } from './cloud-chat-debug-info';
import {
  type ComponentProps,
  type JSX,
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  RemoteControlConnectionStatus,
  SubmitBrowserRemoteControlCommandResponse,
} from '@canopy/protocol/remote-control/shell';
import {
  CLOUD_BACKEND_LABEL,
  REMOTE_CONTROL_LABEL,
  type CuratedBlueprintCatalogItem,
  type WorkspaceTemplateShareSummary,
} from '@canopy/protocol';
import type { CanopyClient } from '@canopy/app-core';
import {
  CanopyClientProvider,
  configureChatRepairRequester,
  removeChatRepairRequester,
  useChatStoreApi,
  type ChatRepairRequester,
  type ChatStoreState,
  type ClientStore,
  useOptionalCanopyClient,
} from '@canopy/app-state';
import {
  cloudChatLocalId,
  cloudWorkspaceLocalId,
  cloudWorktreeLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  cloudWorktreeCombineOptions,
  type CloudWorktreeCombineProject,
} from '@/lib/cloud-client/cloud-worktree-combine';
import type { RemoteControlWorktreeLanding } from '@/components/remote-control/remote-control-types';
import type { CloudAddRepositoryLanding } from './CloudAddRepositoryDialog';
import { RemoteControlShell } from '@/components/remote-control/remote-control-shell';
import { RemoteControlToastProvider } from '@/components/remote-control/notifications/remote-control-toast-context';
import { createToastStore } from '@/components/remote-control/notifications/toast-store';
import type { PinnedToast } from '@/components/remote-control/notifications/ToastHost';
import {
  RemoteControlScriptActionsReviewHost,
  repositoryNameFromRemoteUrl,
  scriptActionsOperationIdOf,
  usePendingCloneScriptActions,
  useRemoteControlScriptActionsController,
} from '@/components/remote-control/remote-control-script-actions';
import {
  FirstScreenShellStateContext,
  type FirstScreenShellState,
} from '@/components/remote-control/new-task-first-screen-controls';
import { conversationHistoryNotice } from './conversation-history-notice';
import {
  cloudModelCatalogOwnerOf,
  isSameCloudModelCatalogOwner,
  type CloudModelCatalogOwner,
} from '@/lib/cloud-client/cloud-model-catalog-owner';
import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';
import type { ChatRouteSharedChat } from '@/lib/chat-route';
import { RemoteControlNavigationBoundary } from '@/components/remote-control/remote-control-navigation-boundary';
import {
  createWorkspacesCanopyClient,
  isCloudLocalId,
  type AuthoritySource,
  type WorkspacesCanopyClient,
} from '@/lib/canopy-client/workspaces-canopy-client';
import { UNAVAILABLE_REMOTE_CONTROL_SESSION } from './remote-control-session';
import {
  DirectComposerProvider,
  type DirectSecretRequestSupport,
} from '@/components/remote-control/chat/direct-composer-client';
import { useDirectRemoteSession } from './use-direct-remote-control';
import {
  INACTIVE_DIRECT_REMOTE_CONTROL,
  useSelectedDirectComputerClient,
} from './direct-remote-control-provider';
import {
  DIRECT_CONNECTING_NOTICE_DELAY_MS,
  DirectRemoteControlNotice,
} from './direct-remote-control-notice';
import { useFirstRunRunChoice } from './first-run-run-choice';
import { useBillingSetupGate } from './billing-setup-gate';
import {
  useWebBillingGate,
  useWebBillingReadiness,
} from './use-web-billing-readiness';
import type { WebBillingTarget } from '@/lib/cloud-client/billing-readiness';
import {
  isProviderKeySettingsMessage,
  MODEL_PROVIDERS_SETTINGS_PATH,
  OPEN_MODEL_PROVIDERS_LABEL,
} from '@/lib/cloud/provider-key-errors';
import { useConnectProvidersCard } from './connect-providers-card';
import { requestNewTaskModel } from './new-task-model-request-store';
import type { OwnSourceModel } from './provider-choice/web-own-sources';
import { buildRemoteControlChatSetModelCommand } from '@/lib/remote-control/state-mutation-service';
import { clearSendFundingMemo } from '@/lib/cloud-client/send-funding';
import { peekPendingGuestSend } from '@/lib/guest-draft-store';
import type { ConnectProvidersOnboarding } from '@/lib/account/connect-providers-onboarding-types';
import type { PaidSendOwnSource } from '@/lib/paid-send-telemetry';
import type { DirectPairingPort } from './direct-connect-dialog';
import {
  resolveDirectSidebarNotice,
  resolveRemoteControlMode,
  type RemoteControlRoutes,
} from '@/lib/remote-control-direct/remote-control-mode';
import {
  directComputerPicker,
  stopControllingLabel,
} from '@/lib/remote-control-direct/computer-picker';
import { RemoteControlComputerPicker } from '@canopy/ui-app/remote-control';
import { RemoteControlTranscriptReadsProvider } from '@/components/remote-control/remote-control-transcript-reads-context';
import {
  cloudForkFailureMessage,
  hidesCloudSidebarLeg,
  offersCloudFork,
  INSUFFICIENT_CREDITS_MESSAGE,
  useCloudWorkspaces,
  type CloudForkTarget,
  type CloudModelLibraryRefusal,
  type CloudModelRoutingNotice,
} from './use-cloud-workspaces';
import { ModelLibraryHostProvider } from './model-library-host';
import {
  modelUnlockOwnerOf,
  useModelLibraryRecovery,
} from './use-model-library-recovery';
import {
  CloudComposerWalletContext,
  type CloudComposerWallet,
} from './use-cloud-composer-ai-credits-balance';
import { useSidebarAiCreditsBalance } from './use-sidebar-ai-credits-balance';
import { useSidebarAccountUsage } from './use-sidebar-account-usage';
import { useSendFundingHold } from './send-funding-hold-store';
import { SendFundingNotice } from './SendFundingNotice';
import {
  admitRemoteControlLeg,
  mergeChatShellStates,
  type RemoteControlLeg,
} from './chat-shell-state';
import {
  idLessChatCommandFallback,
  resolveChatCommandRoute,
} from './chat-command-route';
import { createChatTabCommandSequencer } from './chat-tab-command-sequencer';
import { CHAT_SHELL_SESSION_ID } from './chat-session-key';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import type {
  RemoteControlWorkspaceEntity,
  RemoteControlWorkspaceLanding,
} from '@/components/remote-control/remote-control-types';
import { DEFAULT_WORKSPACE_NAME } from './default-workspace-name';
import { shareInviteFailure } from './share-invite-failure';
import {
  HEADING_HANDOFF_PARAM,
  SEND_HANDOFF_PARAM,
  SUGGESTED_PROMPTS_HANDOFF_PARAM,
} from './heading-handoff-param';
import {
  consumeRemoteControlOpenIntent,
  type RemoteControlOpenIntent,
} from '@/components/remote-control/remote-control-open-intent';
import { cloudGitUserKey as resolveCloudGitUserKey } from './add-project-param';
import { useAddWorkspaceEntry } from './use-add-workspace-entry';
import { useRepositorySettingsEntry } from './use-repository-settings-entry';
import { useOrganizationHandoffEntry } from './use-organization-handoff-entry';
import {
  CLOUD_WORKSPACE_REPOSITORY_SETTINGS_TAB,
  cloudWorkspaceCreateMessageFailure,
  cloudWorkspaceCreateRefusal,
  type CloudRepositoryCreateHost,
  type CloudWorkspaceCreateOutcome,
} from './cloud-workspace-create-payload';
import {
  CLOUD_WORKSPACE_EXECUTION_UNAVAILABLE_MESSAGE,
  CLOUD_WORKTREE_CREATION_UNAVAILABLE_MESSAGE,
  CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE,
} from './cloud-workspace-execution';
import type { CloudRepositorySourceInput } from '@/lib/cloud/cloud-repository-contracts';
import { fetchRemoteControlSharedProjectTemplates } from '@/components/remote-control/plugins/remote-control-shared-catalogs';
import type {
  RemoteControlOrgProjectAddHandoff,
  RemoteControlOrgProjectCatalogComputer,
  RemoteControlOrgProjectCloudAdd,
} from '@/components/remote-control/remote-control-org-project-catalog';
import type { AddWorkspaceOrgOwnerNudge } from './AddWorkspaceDialog';
import { orgProjectCloudSource } from '@/lib/remote-control/org-project-cloud-source';
import {
  CloudArchivedNavLink,
  closeCloudArchived,
} from './archived/cloud-archived-nav-link';
import { useWorkspaceStarterPromptsResolver } from './workspace-starter-prompts';
import {
  useFirstScreen,
  useHydrating,
} from '@/components/first-screen/first-screen';
import { firstScreenSelectionTarget } from '@/lib/first-screen/first-screen-selection';
import {
  chatFirstScreenProject,
  chatRouteSelection,
  listedCloudWorkspaces,
} from '@/lib/first-screen/chat-first-screen-target';
import {
  CLOUD_WORKSPACES_PATH,
  modelCatalogPath,
} from '@/lib/first-screen/first-screen-paths';
import { mirrorChatSelectionSoon } from '@/lib/first-screen/first-screen-cookie-mirror';
import {
  cloudCapabilityCatalogWorkspaceId,
  setCloudCapabilityCatalogWebCore,
} from '@/lib/cloud-client/cloud-capability-catalog';
import { readPersistedRemoteControlTarget } from '@/components/remote-control/remote-control-selection-persistence';
import { useTerminalActivityStore } from '@canopy/app-state/terminal';
import { applyCloudTerminalStatus } from '@/lib/canopy-client/sidebar-projection';
import { dispatchRemoteShellCommand } from '@/lib/canopy-client/remote-shell-commands';
import { useBrandOptional } from '@/components/brand-provider';
import type { BillingChrome } from '@/lib/billing/billing-chrome';
import { type AccountMenuUser } from '@/components/account-menu-items';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import { SidebarAccountMenu } from '@/components/chat/SidebarAccountMenu';
import { WebSidebarContextSwitcher } from '@/components/remote-control/sidebar/WebSidebarContextSwitcher';
import type { ComputerProjectSource } from '@/components/team/browser-upgrade-port';
import { useAttachedRemoteClient } from './use-attached-remote-client';
import {
  Button,
  ComposerNoticeOverlayBoundary,
  ComposerNoticeRank,
  ForkChatButton,
  LayoutTierProvider,
  Notice,
  StandardPresentationProvider,
  NoticeButton,
  Badge,
  type WorktreeMenuItem,
  ErrorBanner,
  Surface,
} from '@canopy/ui-shared/components';
import { SLOW_LOAD_NOTE_DELAY_MS, useDelayedFlag } from '@canopy/ui-shared/lib';
import { ShareIcon } from '@canopy/ui-shared/icons/AppIcons';
import { WebTerminalRuntime } from '@/components/remote-control/terminal/web-terminal-runtime';
import {
  sidebarContextSwitcherAvailable,
  type ContextActivitySource,
  type WorktreeRowSlotContext,
  orgRepositoryOwnerSwitchFailure,
} from '@canopy/ui-app';
import { HostMermaidExportProvider } from '@canopy/ui-app/mermaid-image-clipboard';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type {
  CreateSharedContainerGrantResponse,
  ListSharedContainerRecipientsResponse,
  SearchSharedContainerMembersResponse,
  SharedContainerCapability,
} from '@canopy/protocol/shared-containers';
import type { LayoutTier } from '@canopy/ui-shared/lib/layout-tier';
import type { SuggestedPrompt } from '@/components/remote-control/suggestedPrompts';
import { CloudCreditRecoveryNotice } from './CloudCreditRecoveryNotice';
import { CloudWakeParkedNotice } from './cloud-wake-parked-notice';
import { CloudInteractionsDock } from './cloud-interactions-dock';
import { useTryItSignInContinuation } from './use-try-it-sign-in-continuation';
import type { CloudTryItSetupPort } from './use-cloud-try-it-setup';
import { useGuestGate } from '@/components/guest-gate';
import {
  CloudHeldFirstMessageCreditNotice,
  CloudHeldFirstMessageKeyNotice,
  CloudProjectArchivePendingNotice,
  CloudWorktreeAttentionNotice,
} from './cloud-worktree-notices';
import { worktreeLocalIdOfProvisionalChatId } from '@/components/remote-control/provisional-chat-id';
import { SharedChatAuthorProvider } from './shared-chat-author-context';
import { preloadRemoteControlSlateEditor } from '@/components/remote-control/chat/remote-control-slate-editor-preload';

// Opened on demand, never on the first screen: loading them with the page put
// their code (and the shared catalog and sharing UI behind them) on /chat's
// first-load critical path.
const CloudChatDebugDialog = dynamic(
  () =>
    import('./CloudChatDebugDialog').then(
      (module) => module.CloudChatDebugDialog,
    ),
  { ssr: false },
);
const DirectConnectDialog = dynamic(
  () =>
    import('./direct-connect-dialog').then(
      (module) => module.DirectConnectDialog,
    ),
  { ssr: false },
);
const AddWorkspaceDialog = dynamic(
  () =>
    import('./AddWorkspaceDialog').then((module) => module.AddWorkspaceDialog),
  { ssr: false },
);
// Wraps the dialog, so it fetches the dialog's chunk alongside its own instead
// of after it.
const AddWorkspaceOrgCatalogSession = dynamic(
  () =>
    Promise.all([
      import('./add-workspace-org-catalog-session'),
      import('./AddWorkspaceDialog'),
    ]).then(([module]) => module.AddWorkspaceOrgCatalogSession),
  { ssr: false },
);
const RemoteControlOrgProjectCatalog = dynamic(
  () =>
    import('@/components/remote-control/remote-control-org-project-catalog').then(
      (module) => module.RemoteControlOrgProjectCatalog,
    ),
  { ssr: false },
);
const CloudAddRepositoryDialog = dynamic(
  () =>
    import('./CloudAddRepositoryDialog').then(
      (module) => module.CloudAddRepositoryDialog,
    ),
  { ssr: false },
);
const CloudWorkspaceSettingsDialog = dynamic(
  () =>
    import('./CloudWorkspaceSettingsDialog').then(
      (module) => module.CloudWorkspaceSettingsDialog,
    ),
  { ssr: false },
);
const InviteTeammateDialog = dynamic(
  () =>
    import('@canopy/ui-app/sharing').then(
      (module) => module.InviteTeammateDialog,
    ),
  { ssr: false },
);
// Shown only on a guest Try it chat whose capability needs an account.
const CloudTryItSignInNotice = dynamic(
  () =>
    import('./CloudTryItSignInNotice').then(
      (module) => module.CloudTryItSignInNotice,
    ),
  { ssr: false },
);
// Server-rendered when the page opens on `?view=archived`.
const CloudArchivedPage = dynamic(() =>
  import('./archived/cloud-archived-page').then(
    (module) => module.CloudArchivedPage,
  ),
);

// Backends share one list, but not one ordering: cloud order lives in Core and
// remote-control order on the desktop, so a drag from one into the other has
// nowhere to persist. The pip on each row is what makes the refusal legible.
const CROSS_BACKEND_REORDER = `Projects cannot be moved between ${CLOUD_BACKEND_LABEL} and ${REMOTE_CONTROL_LABEL}.`;

/**
 * How long the add-project device tile may say it is still checking before it
 * commits to a verdict instead.
 *
 * Long enough that a normal session lookup plus first `/state` lands well
 * inside it, short enough that a user is not left watching a spinner that has
 * no deadline of its own. See `remoteChecking`.
 */
const REMOTE_CHECK_DEADLINE_MS = 10_000;
async function requireJson<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  const data: T = await response.json();
  return data;
}

export async function fetchAllShareRecipients(
  organizationId: string,
  containerId: string,
): Promise<ListSharedContainerRecipientsResponse['recipients']> {
  const recipients: Array<
    ListSharedContainerRecipientsResponse['recipients'][number]
  > = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ organizationId });
    if (cursor) params.set('cursor', cursor);
    const result = await requireJson<ListSharedContainerRecipientsResponse>(
      await fetchBackendUrl(
        `/account/shared-containers/${encodeURIComponent(containerId)}/recipients?${params.toString()}`,
        { cache: 'no-store' },
      ),
    );
    recipients.push(...result.recipients);
    cursor = result.nextCursor ?? null;
  } while (cursor);
  return recipients;
}

/** Storage the page only reads once hydrated; nothing to subscribe to. */
function subscribeToNothing(): () => void {
  return () => {};
}

export function canShareCloudChat(input: {
  readonly flagEnabled: boolean;
  readonly organizationCount: number;
  readonly protocolVersion: 1 | 2 | undefined;
}): boolean {
  // PoC contract: expose sharing for flag + v2 + membership. The server owns
  // role and Teams eligibility and its 403 is rendered in the dialog; do not
  // duplicate that policy client-side without a server-authoritative field.
  return (
    input.flagEnabled &&
    input.organizationCount > 0 &&
    input.protocolVersion === 2
  );
}

/** Local outcome of the background provision, before it is bundled for the shell. */
interface AutoWorkspaceProvisionState {
  readonly status: 'pending' | 'error' | 'declined';
}

export interface ChatPageProps {
  /**
   * The first-visit "Connect your subscriptions" card's server data, or `null`
   * when it doesn't show (CAN-7502).
   */
  readonly connectProviders?: ConnectProvidersOnboarding | null;
  /** The server-only provider-keys flag, for the `providerApiKeys` capability. */
  readonly providerKeysEnabled?: boolean;
  readonly debugClientInfo?: {
    readonly environment: string | null;
    readonly build: string | null;
  };
  /** Whether this deployment serves cloud agents. Off ⇒ a remote-control-only tab. */
  readonly cloudAgentsEnabled?: boolean;
  /**
   * Cloud Git for this browser user (REG-3021), resolved on the server
   * (`isCloudGitEnabled`) only for a signed-in, non-guest cloud user. Default
   * false: off means no `addProject` handling, no repository sources, and no
   * connection requests from the Add project dialog.
   */
  readonly cloudGitEnabled?: boolean;
  /**
   * The browser's web core connection (CAN-6091): on for a signed-in user
   * with the realtime push stream, resolved on the server. Default false: no
   * web core connection opens.
   */
  readonly webCoreClientEnabled?: boolean;
  /**
   * Cloud terminals through that connection (CAN-6094): on with the web core
   * client, resolved on the server. Default false: terminals use the sandbox
   * PTY socket.
   */
  readonly cloudDurableTerminalsEnabled?: boolean;
  /**
   * The account's chat detail from Appearance, resolved on the server for a
   * signed-in, non-guest user. Default: `DEFAULT_CHAT_DETAIL`.
   */
  readonly chatDetail?: ChatDetail;
  /**
   * The server's deployment readiness for NEW repository worktrees (REG-3022),
   * resolved from `CLOUD_WORKTREE_CREATION_ENABLED` on the server only (the
   * browser never reads the variable) for a signed-in, non-guest cloud user.
   * Default false. Creating a worktree needs both this
   * and `cloudGitEnabled`, and existing worktrees never consult either.
   */
  readonly worktreeCreationAvailable?: boolean;
  /**
   * The deployment starts new Add repository combines (Task 6), resolved
   * from `CLOUD_WORKTREE_COMBINE_ENABLED` on the server only. Default false.
   * A saved combine stays readable, resumable and cancellable without it.
   */
  readonly worktreeCombineAvailable?: boolean;
  /** Server-resolved billing chrome for the sidebar account menu's plan pill. */
  readonly billing?: BillingChrome | null;
  /**
   * The signed-in principal, for the sidebar account menu. `/chat` renders no
   * `TopNav`, so the account control is pinned bottom-left in the sidebar the
   * way the desktop app's is. Omitted ⇒ no account row renders.
   */
  readonly account?: AccountMenuUser;
  /** Account-service identity used to suppress attribution for the viewer. */
  readonly viewerUserId?: string;
  /**
   * Bot triggers (`canopy-desktop-bot-triggers`, CAN-10466), resolved on the
   * server: a Bot's read-only Triggers tab in Remote Control. Default off.
   */
  readonly botTriggersEnabled?: boolean;
  /**
   * Whether this account reaches a paired computer, resolved on the server
   * (CAN-5985): direct Remote Control over the device relay, the only route
   * since Portal retired (CAN-5986). Omitted: no Remote Control.
   */
  readonly remoteControlRoutes?: RemoteControlRoutes;
  /**
   * Responsive tier seeded from the request User Agent by the route, used as
   * the first-paint snapshot for `useLayoutTier()` so a phone does not render
   * the desktop shell and then snap once `matchMedia` resolves. A seed, not a
   * source of truth: the client subscription takes over and wins. Absent
   * falls back to the client subscription alone, i.e. today's behavior.
   */
  readonly layoutTier?: LayoutTier;
  /**
   * Suggested-prompt rows for the phone entry screen, picked once per page
   * load by the server route for the same reason `newTaskHeading` is. Picking
   * in the browser instead would either mismatch hydration or visibly swap the
   * rows after first paint. See `portal/suggestedPrompts`.
   */
  readonly suggestedPrompts?: readonly SuggestedPrompt[];
  /** Server-resolved curated list, with no second client cache. */
  readonly curatedBlueprints?: readonly CuratedBlueprintCatalogItem[];
  /**
   * Rotating New Task composer heading. Picked once per page load by the
   * server route and passed down, for the same reason the flags above are:
   * the browser must not decide it. See `portal/newTaskHeadings.ts`.
   */
  readonly newTaskHeading?: string;
  /**
   * A send is crossing the pre-session handoff. Seeds only the New Task
   * outstanding-send latch.
   */
  readonly newTaskHandoffSend?: boolean;
  /**
   * The cloud chat a `/chat/<chatId>` load opens (REG-3030), already resolved
   * by the server as one this account may open. Absent on `/chat`.
   */
  readonly routeChatId?: string;
  /**
   * When `routeChatId` is a chat shared with this account, the share as the
   * server resolved it, so the chat is listed even when shared-chat discovery
   * comes back incomplete.
   */
  readonly routeSharedChat?: ChatRouteSharedChat;
}

const NO_OFFLINE_AUTHORITIES: readonly never[] = [];

function Banner({
  testId,
  tone,
  children,
  onDismiss,
}: {
  testId: string;
  tone: 'warning' | 'error';
  children: ReactNode;
  onDismiss?: () => void;
}): JSX.Element {
  return (
    <Notice
      errorSource="chat-model-routing"
      intent={tone === 'error' ? 'destructive' : 'attention'}
      role="status"
      data-testid={testId}
      className="w-full"
      onDismiss={onDismiss}
    >
      {children}
    </Notice>
  );
}

export function ChatModelRoutingNotice({
  notice,
  chatId,
  onDismiss,
}: {
  readonly notice: CloudModelRoutingNotice | null;
  readonly chatId: string;
  readonly onDismiss: () => void;
}): JSX.Element | null {
  if (notice?.chatId !== chatId) return null;
  return (
    <Banner
      testId="chat-model-routing-notice"
      tone="warning"
      onDismiss={onDismiss}
    >
      {notice.message}
    </Banner>
  );
}

/**
 * The one-time notice for capabilities a save or a turn removed from the chat
 * because they are gone for good (REG-3042). It belongs to the response that
 * pruned: dismissing it, or sending the next turn, clears it.
 */
export function ChatCapabilityPruneNotice({
  notice,
  chatId,
  onDismiss,
}: {
  readonly notice: CloudCapabilityPruneNotice | null;
  readonly chatId: string;
  readonly onDismiss: () => void;
}): JSX.Element | null {
  if (notice?.chatId !== chatId) return null;
  return <CapabilityPruneNotice pruned={notice.pruned} onDismiss={onDismiss} />;
}

interface CloudForkChatActionProps {
  readonly chatId: string;
  readonly disabled: boolean;
  readonly forkChat: (chatId: string) => Promise<CloudForkTarget>;
  readonly selectTarget: (target: CloudForkTarget) => void;
}

const CloudForkChatAction = memo(function CloudForkChatAction({
  chatId,
  disabled,
  forkChat,
  selectTarget,
}: CloudForkChatActionProps): JSX.Element {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (): void => {
    if (disabled || pending) return;
    setPending(true);
    setError(null);
    void forkChat(chatId)
      .then(selectTarget)
      .catch((failure: unknown) => {
        setError(cloudForkFailureMessage(failure));
      })
      .finally(() => setPending(false));
  };
  return (
    <div className="flex min-w-0 items-center justify-end gap-2">
      {error ? (
        <ErrorBanner
          errorSource="cloud-latest-turn-fork-error"
          className="min-w-0"
          error={error}
          testId="cloud-latest-turn-fork-error"
        />
      ) : null}
      <ForkChatButton
        ariaLabel="Fork chat"
        title="Fork chat"
        dataTestId="cloud-latest-turn-fork"
        disabled={disabled || pending}
        onClick={run}
        coarsePointerTarget
      />
    </div>
  );
});

/**
 * `?pair=1`: the desktop pairing modal's deep link (CAN-2357), and since the
 * rail's Remote Control row, the baseline rail's hand-off from every other
 * signed-in route. Consumed once at mount, then scrubbed with the other
 * handoff parameters.
 */
const PAIRING_HANDOFF_PARAM = 'pair';

/** How a device clone the Add project dialog started ended up. */
type DeviceCloneOutcome =
  | { readonly kind: 'pending'; readonly commandId: string }
  | { readonly kind: 'completed'; readonly workspaceId: string }
  | { readonly kind: 'failed'; readonly message: string }
  /** Accepted by a server that returns no command ID; cannot be tracked. */
  | { readonly kind: 'untracked' };

/** No server answer means no paired computer. */
const NO_REMOTE_CONTROL_ROUTES: RemoteControlRoutes = { direct: false };

function RemoteControlEmptyState({
  onConnect,
  connectIsPrimary,
}: {
  onConnect: () => void;
  /**
   * False while the sidebar's Connect a device card is also on screen: that
   * card's Connect is the view's one primary, so this one steps down.
   */
  connectIsPrimary: boolean;
}): JSX.Element {
  return (
    <Surface
      as="section"
      variant="workspace-panel"
      className="relative flex min-w-0 flex-1 overflow-hidden"
    >
      <div className="relative flex h-full w-full items-center justify-center p-6">
        <Surface variant="subtle" padding="compact">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              variant={connectIsPrimary ? 'primary' : 'secondary'}
              onClick={onConnect}
              data-testid="chat-empty-state-connect-desktop"
            >
              Connect desktop app to {REMOTE_CONTROL_LABEL}
            </Button>
            <Button
              href="/download"
              data-testid="chat-empty-state-download-desktop"
              data-dd-action-name="Download desktop app"
            >
              Download desktop app
            </Button>
          </div>
        </Surface>
      </div>
    </Surface>
  );
}

interface RemoteRepairBridgeProps {
  readonly client: CanopyClient;
  readonly registerChatStore: (store: ClientStore<ChatStoreState>) => void;
  readonly unregisterChatStore: (store: ClientStore<ChatStoreState>) => void;
  readonly requestSemanticRepair: ChatRepairRequester;
}

function RemoteRepairBridge({
  client,
  registerChatStore,
  unregisterChatStore,
  requestSemanticRepair,
}: RemoteRepairBridgeProps): JSX.Element {
  const store = useChatStoreApi();
  useEffect(() => {
    registerChatStore(store);
    return (): void => unregisterChatStore(store);
  }, [registerChatStore, store, unregisterChatStore]);
  useEffect(() => {
    configureChatRepairRequester(client, (request) => {
      const routeId = request.workspaceLocalId ?? request.chatId;
      if (isCloudLocalId(routeId)) return false;
      requestSemanticRepair(request);
      return true;
    });
    return (): void => removeChatRepairRequester(client);
  }, [client, requestSemanticRepair]);
  return <></>;
}

/** The account's transcript choices, for every chat under the shell. */
function TranscriptPresentationProviders({
  chatDetail,
  children,
}: {
  readonly chatDetail: ChatDetail;
  readonly children: ReactNode;
}): JSX.Element {
  const appName = useBrandOptional()?.displayName;
  return (
    <ChatDetailProvider value={chatDetail}>
      <ChatAppNameProvider value={appName}>
        <StandardPresentationProvider>{children}</StandardPresentationProvider>
      </ChatAppNameProvider>
    </ChatDetailProvider>
  );
}

export function ChatPage({
  cloudAgentsEnabled = false,
  cloudGitEnabled = false,
  webCoreClientEnabled = false,
  cloudDurableTerminalsEnabled = false,
  chatDetail = DEFAULT_CHAT_DETAIL,
  worktreeCreationAvailable = false,
  worktreeCombineAvailable = false,
  billing = null,
  account,
  viewerUserId,
  botTriggersEnabled = false,
  layoutTier,
  suggestedPrompts,
  curatedBlueprints = [],
  newTaskHeading,
  newTaskHandoffSend = false,
  routeChatId,
  routeSharedChat,
  debugClientInfo,
  remoteControlRoutes,
  connectProviders = null,
  providerKeysEnabled = false,
}: ChatPageProps = {}): JSX.Element {
  // The page's one notification stack: the shell shows it, and the workspace
  // settings dialog (rendered outside the shell) posts into it, so its toasts
  // and the standing-condition card share one stack (CAN-6361).
  const [pageToastStore] = useState(createToastStore);
  const {
    enabled: canopyOrgProjectsEnabled,
    switcherEnabled: contextSwitcherEnabled,
    organizations,
    workspaceContext,
    setWorkspaceContext,
    selectOrganizationWhenListed,
  } = useWorkspaceContextOrganizations();
  // The invite accept route lands here with the joined organization as a
  // one-shot `organization` parameter (CAN-8240): select it when listed.
  useOrganizationHandoffEntry({
    enabled: canopyOrgProjectsEnabled,
    selectOrganizationWhenListed,
  });
  // The owner a new cloud project is created under (CAN-3458): the selected
  // organization context, or Personal (null) when contexts are off. This
  // includes the first-run auto-provision, deliberately: it only runs for an
  // account with no workspaces at all, and filing the default project under
  // the context the user is looking at is what keeps it visible there.
  const createOwnerOrganizationId =
    canopyOrgProjectsEnabled && workspaceContext.kind === 'organization'
      ? workspaceContext.organizationId
      : null;
  const organizationIds = useMemo(
    () => organizations.map((organization) => organization.id),
    [organizations],
  );
  const brand = useBrandOptional();
  // The composer renders once the cloud bootstrap lands; fetch its editor now
  // so it is ready then instead of standing in with its island.
  useEffect(() => preloadRemoteControlSlateEditor(), []);
  // How the selected computer is reached (CAN-5985): direct over the device
  // relay, or a state explaining why it cannot be.
  const routes: RemoteControlRoutes =
    remoteControlRoutes ?? NO_REMOTE_CONTROL_ROUTES;
  // The app-wide attach (CAN-5986): `SidebarDataProvider` owns it, so this
  // page never attaches a second client. The page holds it while open, so
  // the connect dialog lists the account's computers before one is selected.
  const appDirect = useSelectedDirectComputerClient();
  const direct = routes.direct ? appDirect : INACTIVE_DIRECT_REMOTE_CONTROL;
  const holdDirect = direct.hold;
  useEffect(() => holdDirect(), [holdDirect]);
  // Connected and registered (CAN-6091); serves cloud chat transcripts and
  // live replies (CAN-6092), cloud terminals (CAN-6094) and the cloud
  // projects' actions it can (CAN-6093).
  const webCore = useWebCoreConnection({
    // Without cloud agents the connection route 404s, which never ends the
    // connection: it would retry its open forever.
    enabled: webCoreClientEnabled && cloudAgentsEnabled,
    // The sign-out lifecycle's key (the session user id), not viewerUserId.
    accountKey: account?.accountKey,
    authGeneration: account?.authGeneration,
  });
  useEffect(() => {
    setCloudCapabilityCatalogWebCore(webCore);
    return () => setCloudCapabilityCatalogWebCore(null);
  }, [webCore]);
  const billingOn = billing !== null;
  const remoteControlMode = useMemo(
    () =>
      resolveRemoteControlMode({
        routes,
        browser: direct.browser,
        state: direct.state,
        selection: direct.selection,
        hostUnsupported: direct.hostUnsupported,
        connectFailure: direct.connectFailure,
        billingOn,
      }),
    [
      routes,
      direct.browser,
      direct.state,
      direct.selection,
      direct.hostUnsupported,
      direct.connectFailure,
      billingOn,
    ],
  );
  // The direct owner detaches in an effect. Do not reuse the previous
  // account's selection during that render, or drop it on a mere reconnect.
  const coworkSelectionOwner = JSON.stringify([
    account?.accountKey,
    account?.authGeneration,
    direct.selection?.deviceId,
  ]);
  const [coworkSelection, setCoworkSelection] = useState<{
    readonly owner: string;
    readonly chatId: string;
  } | null>(null);
  const directRemote = useDirectRemoteSession({
    direct,
    computer:
      remoteControlMode.kind === 'direct' ? remoteControlMode.computer : null,
    selectedCoworkChatId:
      coworkSelection?.owner === coworkSelectionOwner
        ? coworkSelection.chatId
        : undefined,
    pairable:
      remoteControlMode.kind === 'pairing' ||
      (remoteControlMode.kind === 'notice' &&
        remoteControlMode.notice.kind === 'pair_again'),
  });
  // Without direct Remote Control (no device relay) there is no
  // Remote Control on web (CAN-5986).
  const remote = routes.direct
    ? directRemote
    : UNAVAILABLE_REMOTE_CONTROL_SESSION;
  const recoveryScopeKey = remote.authorityId
    ? JSON.stringify([
        account?.accountKey ?? viewerUserId,
        account?.authGeneration,
        'direct',
        remote.authorityId,
      ])
    : null;
  // The composer reads its menus, catalog and attachments through a direct
  // computer's own client.
  const directComposerClient = routes.direct ? directRemote.client : null;
  // U7: whether this tab can send secret answers to the computer.
  const directSecretRequestSupport: DirectSecretRequestSupport =
    !routes.direct || remoteControlMode.kind !== 'direct'
      ? 'unknown'
      : direct.client !== null && !direct.client.sendsSecretsPrivately()
        ? 'other-tab'
        : (remoteControlMode.computer.secretRequests ?? 'unknown');
  // Archive and Delete are available to every signed-in cloud user.
  const cloudTrashEnabled = cloudAgentsEnabled;
  // The target the surface opens on. Hydration restores what the server
  // painted (the selection cookie's target, or the default it resolved);
  // a client-side mount restores the browser's own, as before. `undefined`
  // without first-screen data: the shell restores the browser's own.
  const firstScreen = useFirstScreen();
  const hydrating = useHydrating();
  const [restoredTarget] = useState(
    (): RemoteControlSidebarTarget | null | undefined => {
      const selection = firstScreen?.selection;
      if (selection === undefined) return undefined;
      const route =
        routeChatId === undefined
          ? null
          : chatRouteSelection(
              listedCloudWorkspaces(firstScreen?.peek(CLOUD_WORKSPACES_PATH)),
              routeChatId,
            );
      if (route !== null) return firstScreenSelectionTarget(route);
      if (hydrating) return firstScreenSelectionTarget(selection);
      return (
        readPersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID) ??
        firstScreenSelectionTarget(selection)
      );
    },
  );
  // The model catalog's owner starts as the project the surface opens on,
  // when the first screen read that project's catalog or its reads are still
  // on their way (the server scopes that read to the same project); otherwise
  // it is resolved as before, once the surface has mounted.
  const [shellCloudModelOwner, setShellCloudModelOwner] =
    useState<CloudModelCatalogOwner>(() => {
      if (restoredTarget === undefined) return {};
      const workspaceLocalId =
        restoredTarget?.kind === 'workspace' ||
        restoredTarget?.kind === 'worktree'
          ? restoredTarget.workspaceLocalId
          : null;
      const workspaceId =
        workspaceLocalId !== null
          ? cloudCapabilityCatalogWorkspaceId(workspaceLocalId) === undefined
            ? undefined
            : cloudExternalIdOf(workspaceLocalId)
          : chatFirstScreenProject(
              listedCloudWorkspaces(firstScreen?.peek(CLOUD_WORKSPACES_PATH)),
              null,
            );
      return workspaceId !== undefined &&
        (firstScreen?.pending === true ||
          firstScreen?.peek(modelCatalogPath({ workspaceId })) !== undefined)
        ? { workspaceId }
        : {};
    });
  // The cloud hook reports a refused model selection before the recovery
  // below, which reads the hook's own access, exists; a ref joins the two.
  const modelLibraryRefusalRef = useRef<
    ((refusal: CloudModelLibraryRefusal) => void) | null
  >(null);
  const handleModelLibraryRefusal = useCallback(
    (refusal: CloudModelLibraryRefusal): void =>
      modelLibraryRefusalRef.current?.(refusal),
    [],
  );
  const [newTaskModelOwner, setNewTaskModelOwner] =
    useState<CloudModelCatalogOwner | null>(null);
  const activeCloudModelOwner = newTaskModelOwner ?? shellCloudModelOwner;
  const cloud = useCloudWorkspaces({
    enabled: cloudAgentsEnabled,
    trashEnabled: cloudTrashEnabled,
    accountKey: account?.accountKey,
    authGeneration: account?.authGeneration,
    organizationIds,
    activeWorkspaceId: activeCloudModelOwner.workspaceId,
    activeOrganizationId: activeCloudModelOwner.organizationId,
    ...(routeSharedChat === undefined ? {} : { routeSharedChat }),
    ...(routeChatId === undefined ? {} : { routeChatId }),
    // Server-projected: together they gate only NEW repository worktrees.
    cloudGitEnabled,
    worktreeCreationAvailable,
    onModelLibraryRefusal: handleModelLibraryRefusal,
    durableTerminals: cloudDurableTerminalsEnabled ? webCore : false,
    webCore,
    webCoreEnabled: webCoreClientEnabled,
    providerApiKeys: providerKeysEnabled,
  });
  const webCoreCloudChats = useWebCoreCloudChats(
    webCore,
    cloud.shellState,
    cloud.v2ChatIds,
    cloud.sharedChatScopes,
  );
  // The chat whose history error was closed; it shows again once history
  // loads and then fails anew.
  const [historyErrorDismissedFor, setHistoryErrorDismissedFor] = useState<
    string | null
  >(null);
  if (
    historyErrorDismissedFor !== null &&
    cloud.snapshotMessagesAuthoritativeByChat[historyErrorDismissedFor] !==
      false &&
    cloud.conversationLoadErrorByChat[historyErrorDismissedFor] === undefined &&
    cloud.olderPageErrorByChat[historyErrorDismissedFor] === undefined
  )
    setHistoryErrorDismissedFor(null);
  // Model-library recovery follows the WORK OWNER of the catalog on screen:
  // its access locks the rows, and its wallet is the one a checkout charges.
  const modelUnlockWorkspaces = cloud.shellState?.workspaces;
  const modelUnlockOwner = useMemo(
    () =>
      modelUnlockOwnerOf(
        cloud.modelCatalogOwner,
        modelUnlockWorkspaces ?? [],
        organizations,
      ),
    [cloud.modelCatalogOwner, modelUnlockWorkspaces, organizations],
  );
  const modelLibraryRecovery = useModelLibraryRecovery({
    billingAccountKey: account?.accountKey,
    accountKey:
      account?.accountKey === undefined
        ? undefined
        : `${account.accountKey}|${account.authGeneration ?? ''}`,
    access: cloud.modelLibrary,
    owner: modelUnlockOwner,
    refreshAccess: cloud.refreshModelLibrary,
  });
  // The cloud composers' wallet: the viewer's own, read only for a cloud
  // workspace whose row says it is Personal.
  const composerWalletIdentity =
    account?.accountKey === undefined
      ? null
      : `${account.accountKey}|${account.authGeneration ?? ''}`;
  const cloudComposerWallet = useMemo<CloudComposerWallet | null>(
    () =>
      composerWalletIdentity === null
        ? null
        : {
            identityKey: composerWalletIdentity,
            isPersonalWorkspace: (workspaceLocalId: string): boolean => {
              const workspace = modelUnlockWorkspaces?.find(
                (candidate) => candidate.localId === workspaceLocalId,
              );
              return (
                workspace !== undefined &&
                (workspace.owner === undefined ||
                  workspace.owner.type === 'personal')
              );
            },
            ...(cloud.modelGatewayNotice === undefined
              ? {}
              : { modelGatewayNotice: cloud.modelGatewayNotice }),
          },
    [composerWalletIdentity, modelUnlockWorkspaces, cloud.modelGatewayNotice],
  );
  const reportModelLibraryRefusal = modelLibraryRecovery.onRefusal;
  useEffect(() => {
    modelLibraryRefusalRef.current = reportModelLibraryRefusal;
  }, [reportModelLibraryRefusal]);
  // The archive view (`?view=archived`) is hosted inside this route's own
  // shell, so `SidebarDataProvider` — and with it `useCloudSidebarState`, the
  // `cloud:retained-changed` listener every other route relies on — never
  // mounts here. Restore, Delete permanently and Empty trash announce
  // themselves through that event, so this host answers it itself: refetch
  // the bootstrap so a restored item returns to the sidebar beside the list
  // and the per-workspace `Archived and deleted` counts follow, without a
  // page reload.
  const reloadCloud = cloud.reload;
  useEffect(() => {
    if (!cloudTrashEnabled) return undefined;
    const refresh = (): void => reloadCloud();
    window.addEventListener('cloud:retained-changed', refresh);
    return () => window.removeEventListener('cloud:retained-changed', refresh);
  }, [cloudTrashEnabled, reloadCloud]);
  const searchParams = useSearchParams();
  const [debugInfo, setDebugInfo] = useState<CloudChatDebugInfo | null>(null);
  const [shareChatId, setShareChatId] = useState<string | null>(null);
  // The organization owning the shared chat's project (CAN-3458). An
  // org-owned chat may be shared only into that organization, so the picker
  // defaults to it and offers nothing else; a Personal chat keeps every
  // organization.
  const shareChatOwnerOrganizationId = useMemo((): string | null => {
    if (shareChatId === null) return null;
    const shell = cloud.shellState;
    if (!shell) return null;
    const summary = shell.chatSummaries.find(
      (candidate) => candidate.chatId === shareChatId,
    );
    const workspaceLocalId =
      summary?.workspaceLocalId ??
      shell.worktrees.find(
        (worktree) => worktree.localId === summary?.worktreeLocalId,
      )?.workspaceLocalId;
    const owner = shell.workspaces.find(
      (workspace) => workspace.localId === workspaceLocalId,
    )?.owner;
    return owner?.type === 'cloud-organization' ? owner.organizationId : null;
  }, [cloud.shellState, shareChatId]);
  const shareOrganizations = useMemo(
    () =>
      shareChatOwnerOrganizationId === null
        ? organizations
        : organizations.filter(
            (organization) => organization.id === shareChatOwnerOrganizationId,
          ),
    [organizations, shareChatOwnerOrganizationId],
  );
  // `?pair=1` is the desktop pairing modal's deep link (CAN-2357): the user is
  // mid-pairing with a code on screen, so land with the code-entry dialog
  // already open instead of making them find Connect-a-device.
  const [pairingOpen, setPairingOpen] = useState(
    () => searchParams?.get(PAIRING_HANDOFF_PARAM) === '1',
  );
  // The pre-session composer carries three markers across its send
  // navigation: the server-picked heading index (`?h=`), so the largest text on
  // the screen does not change at the exact moment the surface is meant to read
  // as continuous; the server-picked suggested-prompt ids (`?hp=`), so the rows
  // under a phone composer, and with them the composer, stay put; and the send
  // marker (`?hs=1`), so the arriving composer paints in progress rather than
  // idling for a frame. A host with its own heading and no rows (the /work
  // marketing hero) sends only the last.
  //
  // These and the pairing deep link above are handoffs, not addressable state,
  // so all are scrubbed once the server render has consumed them — otherwise a
  // guest who copies the URL out of the bar shares a link that pins one heading
  // (or one set of rows) forever, or one that claims a send is outstanding
  // when nothing was sent, and a user who paired and then reloads
  // `/chat?pair=1` is shown the code form again over a desktop that is already
  // live (`pairingOpen` above is seeded once, from the mount-time params, so
  // removing the flag here changes nothing else).
  // `replaceState` rather than a router navigation: rewriting the entry in
  // place adds no history step for the back button to land on and re-renders
  // nothing.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const hadHandoffParam =
      url.searchParams.has(HEADING_HANDOFF_PARAM) ||
      url.searchParams.has(SUGGESTED_PROMPTS_HANDOFF_PARAM) ||
      url.searchParams.has(SEND_HANDOFF_PARAM) ||
      url.searchParams.has(PAIRING_HANDOFF_PARAM);
    if (!hadHandoffParam) return;
    url.searchParams.delete(HEADING_HANDOFF_PARAM);
    url.searchParams.delete(SUGGESTED_PROMPTS_HANDOFF_PARAM);
    url.searchParams.delete(SEND_HANDOFF_PARAM);
    url.searchParams.delete(PAIRING_HANDOFF_PARAM);
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, []);
  // The Add project dialog: opened by the sidebar "+" or, with Cloud Git
  // on, by `?addProject=<source>` (REG-3021).
  const addWorkspace = useAddWorkspaceEntry({
    accountKey: account?.accountKey,
    cloudAgentsEnabled,
    cloudGitEnabled,
  });
  const addWorkspaceOpen = addWorkspace.open;
  const [sharedProjectTemplates, setSharedProjectTemplates] = useState<
    readonly WorkspaceTemplateShareSummary[]
  >([]);
  useEffect(() => {
    if (!addWorkspaceOpen || !cloudAgentsEnabled) return undefined;
    const controller = new AbortController();
    void fetchRemoteControlSharedProjectTemplates(null, controller.signal).then(
      (page) => {
        if (!page || controller.signal.aborted) return;
        setSharedProjectTemplates(
          page.items.filter((item) => item.createdBy.id !== viewerUserId),
        );
      },
    );
    return (): void => controller.abort();
  }, [addWorkspaceOpen, cloudAgentsEnabled, viewerUserId]);
  // The organization whose catalog the Add project dialog opens on (CAN-3537).
  const addWorkspaceOrganizationEntry =
    workspaceContext.kind === 'organization'
      ? organizations.find(
          (organization) => organization.id === workspaceContext.organizationId,
        )
      : undefined;
  const addWorkspaceOrganizationName =
    canopyOrgProjectsEnabled && workspaceContext.kind === 'organization'
      ? (addWorkspaceOrganizationEntry?.name ?? 'your organization')
      : undefined;
  // The only GitHub installation its repository projects come from (REG-3091).
  const addWorkspaceGitHubInstallationId =
    addWorkspaceOrganizationEntry?.githubInstallationId ?? null;
  const [workspaceSettingsId, setWorkspaceSettingsId] = useState<string | null>(
    null,
  );
  // Which tab the settings dialog opens on. The sidebar's `Share template`
  // routes straight to `share`; everything else lands on Details.
  const [workspaceSettingsTab, setWorkspaceSettingsTab] = useState<
    string | undefined
  >(undefined);
  const [suggestedPromptsRevision, setSuggestedPromptsRevision] = useState(0);
  // Add repository (Task 6): the worktree whose dialog is open, and the
  // moved worktree to open once the listing shows it in its new project.
  const [addRepositoryTarget, setAddRepositoryTarget] = useState<{
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  } | null>(null);
  const [worktreeLanding, setWorktreeLanding] =
    useState<RemoteControlWorktreeLanding | null>(null);
  // The project to land on, handed to the shell (CAN-2964): one the user just
  // created, or one "From my org" opens (REG-3091). Held until a newer request
  // replaces it: the shell applies each request exactly once, so a stale one
  // cannot re-steal a selection, while opening the same project again lands
  // again.
  const [workspaceLanding, setWorkspaceLanding] =
    useState<RemoteControlWorkspaceLanding | null>(null);
  const landOnWorkspace = useCallback((localId: string): void => {
    setWorkspaceLanding((current) => ({
      localId,
      requestId: (current?.requestId ?? 0) + 1,
    }));
  }, []);
  // Authorities whose last snapshot read failed, per composite; each stays
  // listed until it answers again, and a rebuilt composite starts with none.
  const [offlineAuthorityState, setOfflineAuthorityState] = useState<{
    readonly client: WorkspacesCanopyClient | null;
    readonly sources: readonly AuthoritySource[];
  }>({ client: null, sources: [] });
  // Remote link status as reported by the composite (the shared
  // `connection.status` channel carries cloud health only, so this callback is
  // the unambiguous feed for the remote-control banner).
  const [remoteLinkStatus, setRemoteLinkStatus] =
    useState<RemoteControlConnectionStatus | null>(null);

  // Whether the composite will ADMIT a remote command right now. Deliberately
  // stricter than `remote.commandsDisabled`, which stays false while
  // reconnecting and through the visible-status debounce: anything the user can
  // start from the add-workspace modal is dispatched immediately, so offering it
  // on the looser flag would hand them a form whose submit is already doomed.
  // One predicate, two consumers — the composite's gate below and that modal —
  // so the two cannot drift apart.
  const remoteCommandEligible =
    remote.status === 'active' && remote.client !== null;

  // Latest link status for the composite's eligibility gate. The gate must see
  // the CURRENT status when a command is dispatched, while the composite itself
  // must not rebuild — and therefore drop live cloud streams — every time that
  // status flaps, so the value rides a ref instead of a dependency.
  const remoteEligibleRef = useRef(false);
  useEffect(() => {
    remoteEligibleRef.current = remoteCommandEligible;
  }, [remoteCommandEligible]);

  const cloudClient = cloud.client;
  // The app shell's client: External agents is account-wide, so the /chat
  // composite passes it through rather than dropping the menu row's count.
  // Guest chat has no app-shell provider, and no External agents.
  const shellCanopyClient = useOptionalCanopyClient();
  const externalAgentsClient = shellCanopyClient?.externalAgents;
  const accountFeedbackClient = shellCanopyClient?.feedback;
  const workspacesClient = useMemo((): WorkspacesCanopyClient => {
    // The eligibility closure is invoked only when a command is dispatched —
    // never during render — so the ref is not read while rendering.
    // eslint-disable-next-line react-hooks/refs
    const client = createWorkspacesCanopyClient({
      cloud: cloudClient,
      // Attached by the effect below as pairing comes and goes; passing it
      // here would rebuild the composite (and drop live cloud streams) on
      // every re-pair.
      remote: null,
      isRemoteCommandEligible: () => remoteEligibleRef.current,
      onAuthorityAvailability: (source: AuthoritySource, error: unknown) => {
        const offline = error !== null;
        setOfflineAuthorityState((current) => {
          const sources = current.client === client ? current.sources : [];
          return sources.includes(source) === offline
            ? current
            : {
                client,
                sources: offline
                  ? [...sources, source]
                  : sources.filter((listed) => listed !== source),
              };
        });
      },
      onRemoteStatusChange: setRemoteLinkStatus,
      // The composer explains a voice mode failure; this records it.
      onVoiceModeError: (error: unknown) => {
        reportWebAppError(error);
      },
      externalAgents: externalAgentsClient,
      ...(accountFeedbackClient ? { feedback: accountFeedbackClient } : {}),
    });
    return client;
  }, [accountFeedbackClient, cloudClient, externalAgentsClient]);
  // Script review and post-add notices run through the composite, which serves
  // them from the computer's remote leg. Notice dedupe resets with the
  // directly controlled computer.
  const remoteControlScriptActions = useRemoteControlScriptActionsController(
    workspacesClient,
    remote.authorityId ?? '',
  );
  const offlineAuthorities =
    offlineAuthorityState.client === workspacesClient
      ? offlineAuthorityState.sources
      : NO_OFFLINE_AUTHORITIES;
  // Failures with no in-tree representation: cards in the shell's one toast
  // stack. A closed card stays closed while its failure lasts and shows again
  // once it recurs; closing the credits error clears it.
  const cloudError = cloud.error;
  const router = useRouter();
  const sendError = cloud.sendError;
  const clearSendError = cloud.clearSendError;
  // A key refusal (CAN-7502) may mean the key was marked rejected or is
  // gone: re-read the catalog and forget remembered funding answers, so the
  // picker and the next send see the key as it is now.
  const refreshModelLibraryOnKeyRefusal = cloud.refreshModelLibrary;
  const keyRefusal =
    sendError !== null && isProviderKeySettingsMessage(sendError)
      ? sendError
      : null;
  useEffect(() => {
    if (keyRefusal === null) return;
    clearSendFundingMemo();
    void refreshModelLibraryOnKeyRefusal().catch(() => {
      // The picker keeps its catalog; the next load lists the change.
    });
  }, [keyRefusal, refreshModelLibraryOnKeyRefusal]);
  const pinnedToasts = useMemo((): readonly PinnedToast[] => {
    const toasts: PinnedToast[] = [];
    if (cloudError) {
      toasts.push({
        id: `chat-cloud-error:${cloudError}`,
        type: 'error',
        message: `Cloud projects failed to load: ${cloudError}`,
        testId: 'chat-cloud-error',
        // Nothing else retries a failed first load while the connection is up.
        action: { label: 'Try again', run: reloadCloud },
      });
    }
    for (const source of offlineAuthorities) {
      toasts.push({
        id: `chat-authority-offline:${source}`,
        type: 'warning',
        message: `${source === 'cloud' ? CLOUD_BACKEND_LABEL : REMOTE_CONTROL_LABEL} isn't responding. Its projects may be out of date until it reconnects.`,
        testId: `chat-authority-offline-${source}`,
      });
    }
    if (sendError) {
      toasts.push({
        id: `chat-credits-error:${sendError}`,
        type: 'error',
        message: sendError,
        testId: 'chat-credits-error',
        onDismiss: clearSendError,
        // An own-key refusal (CAN-7502) is fixed in Model providers settings,
        // never by buying credits.
        ...(isProviderKeySettingsMessage(sendError)
          ? {
              action: {
                label: OPEN_MODEL_PROVIDERS_LABEL,
                run: (): void => {
                  clearSendError();
                  router.push(MODEL_PROVIDERS_SETTINGS_PATH);
                },
              },
            }
          : {}),
      });
    }
    return toasts;
  }, [
    cloudError,
    offlineAuthorities,
    sendError,
    clearSendError,
    router,
    reloadCloud,
  ]);

  const attachedRemote = useAttachedRemoteClient(
    workspacesClient,
    remote.client,
    remote.authorityId,
  );

  // Registered under its handshake authority; the hook owns and closes it.
  useEffect(() => {
    workspacesClient.setWebCore(webCore);
    return () => workspacesClient.setWebCore(null);
  }, [workspacesClient, webCore]);

  // The remote leg's link, and whether pairing can be offered.
  //
  // `remote.pairable` is exactly "no direct computer is selected or reachable
  // yet". Direct Remote Control carries no Portal session record
  // (`remote.sessionId` is always null since CAN-5986), so there is no
  // "degraded paired session" state to rescue with pairing: a selected
  // computer that is offline, too old or turned away is explained by the
  // direct notice instead (CAN-7433).
  //
  // Hoisted above the shell-state merge because the same `linkStatus` now
  // decides whether the desktop's rows are rendered at all.
  const linkStatus =
    remote.client !== null ? (remoteLinkStatus ?? 'pending') : remote.status;
  const remoteTransportPending =
    remote.client !== null && linkStatus === 'pending';
  // "Connect a device" is an action a signed-in user cannot complete when
  // their session route answers 401/403/404 —
  // the portal flag off, or a plan without Remote Control. The hook reports
  // that as `available: false` (it is otherwise indistinguishable from
  // "not paired yet"), and the connect route enforces the same gate with a
  // 404, so offering the code form to that user is a dead end.
  //
  // This is the ENTITLEMENT gate. It covers the rail's Remote Control row,
  // the chat empty state and the sidebar footer's connect action.
  const canOfferPairing = remote.available && remote.pairable;
  // Whether the add-workspace modal may offer pairing. Deliberately NOT
  // `canOfferPairing`: the modal's device tile has already said this
  // destination cannot be used right now, in the line directly above the
  // button, and re-pairing is the remedy for that whatever `remote.pairable`
  // says. Only the entitlement gate survives, because a turned-away account
  // cannot complete the pairing at all.
  const canPairFromAddWorkspace = remote.available;

  // Rows a user cannot act on are worse than no rows: clicking one opened a
  // cached transcript with a read-only composer, a dead end the tree never
  // admitted to. So the desktop leg is withheld from the merged shell state
  // whenever its link is not live, and the direct notice below explains the
  // absence.
  //
  // The withholding itself now lives in `admitRemoteControlLeg`, inside the
  // projection BOTH hosts share, rather than here in one of them — that split
  // is what let the other host render dead rows on every non-`/chat` route.
  // This file just hands over the evidence.
  const remoteLeg = useMemo(
    (): RemoteControlLeg => ({
      linkStatus,
      shellState: remote.shellState,
    }),
    [linkStatus, remote.shellState],
  );

  // Cloud tasks take their sidebar terminal badge from the shared terminal
  // activity store the cloud terminal runtime feeds (running, then an unseen
  // failure, then an unseen completion). Only the three worktree sets are read:
  // each keeps its identity until its membership changes, so a command in a
  // task that is already running re-renders nothing here. The popover rows,
  // which do change then, subscribe on their own (see `RemoteControlShell`).
  const runningTerminalKeys = useTerminalActivityStore(
    (state) => state.runningWorktreeKeys,
  );
  const unseenFailureTerminalKeys = useTerminalActivityStore(
    (state) => state.unseenFailureWorktreeKeys,
  );
  const unseenTerminalKeys = useTerminalActivityStore(
    (state) => state.unseenWorktreeKeys,
  );
  const cloudShellState = useMemo(
    () =>
      cloud.shellState === null
        ? null
        : applyCloudTerminalStatus(cloud.shellState, {
            running: runningTerminalKeys,
            unseenFailure: unseenFailureTerminalKeys,
            unseen: unseenTerminalKeys,
          }),
    [
      cloud.shellState,
      runningTerminalKeys,
      unseenFailureTerminalKeys,
      unseenTerminalKeys,
    ],
  );

  const shellState = useMemo(
    // A withheld or absent desktop leg returns the cloud leg unchanged — the
    // same path the hook already takes once a session has `ended`.
    () => mergeChatShellStates(cloudShellState, remoteLeg),
    [cloudShellState, remoteLeg],
  );
  // The rail lists no cloud project only while the web core has confirmed
  // none on this page (CAN-6093); after that it keeps the last rows under
  // the offline row. The page keeps its rows either way, so the open target,
  // routes and saved selections are not reconciled against nothing.
  const cloudUnconfirmed = hidesCloudSidebarLeg({
    offline: cloud.webCoreOffline,
    reading: cloud.webCoreReading,
    listed: cloud.webCoreListed,
  });
  const sidebarShellState = useMemo(
    () =>
      cloudUnconfirmed ? mergeChatShellStates(null, remoteLeg) : undefined,
    [cloudUnconfirmed, remoteLeg],
  );

  const cloudSendCommand = cloud.sendCommand;
  const remoteSessionSendCommand = remote.sendCommand;
  const remoteClient = remote.client;
  // A paired computer's shell commands are its CanopyClient operations,
  // whichever transport serves it; anything else stays on the session.
  const remoteSendCommand = useCallback(
    (request: {
      type: string;
      target?: Record<string, string | undefined>;
      payload: unknown;
    }): Promise<SubmitBrowserRemoteControlCommandResponse> =>
      (remoteClient === null
        ? null
        : dispatchRemoteShellCommand(remoteClient, request)) ??
      remoteSessionSendCommand(request),
    [remoteClient, remoteSessionSendCommand],
  );
  // Derived from the GATED leg: an id-less command must route to cloud when the
  // desktop half is not on screen.
  const remoteShellPresent = admitRemoteControlLeg(remoteLeg) !== null;
  const idLessFallback = idLessChatCommandFallback({
    cloudAgentsEnabled,
    remoteShellPresent,
    remoteRowsRead: remote.rowsRead,
  });
  // Legs the merged rail snapshot fully represents, for the footer's
  // other-context updates (CAN-3522): a withheld or notices-only desktop
  // leg, or a failed cloud read, cannot say that work vanished.
  const sidebarActivitySources =
    useMemo((): readonly ContextActivitySource[] => {
      const sources: ContextActivitySource[] = [];
      if (cloudShellState !== null && cloud.error === null)
        sources.push('cloud');
      if (remoteShellPresent && remote.rowsRead) sources.push('remote-control');
      return sources;
    }, [cloudShellState, cloud.error, remoteShellPresent, remote.rowsRead]);
  // A tab's close must not overtake its own create on the way to the server.
  const [chatTabCommandSequencer] = useState(createChatTabCommandSequencer);
  const sendCommand = useCallback(
    (request: {
      type: string;
      target?: Record<string, string | undefined>;
      payload: unknown;
    }): Promise<SubmitBrowserRemoteControlCommandResponse> => {
      // An id-less command (the post-create overview refresh) has nothing to
      // route on. Send it to cloud when cloud is the only leg that could serve
      // it — otherwise a cloud task's reconciliation goes to a desktop that may
      // not even be paired, and the retry repeats the same mistake.
      const route = resolveChatCommandRoute(request, { idLessFallback });
      if (route === 'cross-section') {
        // Answered locally: the shell reverts its optimistic drag on `error`.
        return Promise.resolve({
          commandId: crypto.randomUUID(),
          queuedWhileReconnecting: false,
          error: CROSS_BACKEND_REORDER,
        });
      }
      return chatTabCommandSequencer.submit(request, (next) =>
        route === 'cloud' ? cloudSendCommand(next) : remoteSendCommand(next),
      );
    },
    [
      chatTabCommandSequencer,
      cloudSendCommand,
      remoteSendCommand,
      idLessFallback,
    ],
  );

  const sendCreateWorkspace = useCallback(
    async (
      name: string,
      options?: {
        readonly firstWorkspaceOnly?: boolean;
        readonly blueprintExternalId?: string;
        readonly blueprintContentHash?: string;
        readonly seed?: 'curated' | 'shared';
      },
    ): Promise<{
      readonly error: string | null;
      readonly declined: boolean;
      readonly workspaceExternalId: string | null;
    }> => {
      const result = await sendCommand({
        type: 'portal.workspace.create',
        payload: {
          name,
          ...(options?.firstWorkspaceOnly === true
            ? { firstWorkspaceOnly: true }
            : {}),
          // Both or neither: the service rejects a half-specified seed, and a
          // Blueprint without its pinned hash cannot be verified.
          ...(options?.blueprintExternalId !== undefined &&
          options?.blueprintContentHash !== undefined
            ? {
                blueprintExternalId: options.blueprintExternalId,
                blueprintContentHash: options.blueprintContentHash,
                ...(options.seed ? { blueprintSeed: options.seed } : {}),
              }
            : {}),
          ...(createOwnerOrganizationId === null
            ? {}
            : { ownerOrganizationId: createOwnerOrganizationId }),
        },
      });
      const workspaceId = result.result?.workspaceId;
      return {
        error: result.error ?? null,
        // The account already had its first workspace and archived it, so the
        // service refused to create a replacement. Neither a success the
        // composer can stop waiting on nor a failure worth retrying — see
        // `RemoteControlWorkspaceProvisioning.status`.
        declined: result.result?.declined === true,
        workspaceExternalId:
          typeof workspaceId === 'string' ? workspaceId : null,
      };
    },
    [sendCommand, createOwnerOrganizationId],
  );

  // The Add project dialog's cloud create, with an explicit outcome
  // (REG-3021): `ready`, `pending`, `failed-with-workspace` or
  // `failed-before-workspace`. A user-initiated create carries no
  // `firstWorkspaceOnly`, so it can never be declined. A repository source
  // goes to the repository create, which validates it (no Blueprint), claims
  // it and sends it once under the selected owner; without one this is the
  // Cowork create it always was.
  const createRepositoryWorkspace = cloud.createRepositoryWorkspace;
  const createCloudWorkspace = useCallback(
    async (
      name: string,
      blueprint?: {
        readonly blueprintExternalId: string;
        readonly blueprintContentHash: string;
        readonly seed?: 'curated' | 'shared';
      },
      repository?: CloudRepositorySourceInput,
    ): Promise<CloudWorkspaceCreateOutcome> => {
      if (repository !== undefined) {
        const outcome = await createRepositoryWorkspace({
          name,
          repository,
          // Refused on the client, before any request: a repository project
          // has no Blueprint seed.
          ...(blueprint === undefined
            ? {}
            : {
                blueprintExternalId: blueprint.blueprintExternalId,
                blueprintContentHash: blueprint.blueprintContentHash,
              }),
          ...(createOwnerOrganizationId === null
            ? {}
            : { ownerOrganizationId: createOwnerOrganizationId }),
        });
        // Land only on a project that is set up; a pending or failed one
        // keeps the dialog open on its outcome.
        if (outcome.kind === 'ready' && outcome.workspaceId !== null) {
          landOnWorkspace(cloudWorkspaceLocalId(outcome.workspaceId));
        }
        return outcome;
      }
      let created: Awaited<ReturnType<typeof sendCreateWorkspace>>;
      try {
        created = await sendCreateWorkspace(name, blueprint);
      } catch (cause) {
        return {
          kind: 'failed-before-workspace',
          failure: cloudWorkspaceCreateMessageFailure(
            cause instanceof Error && cause.message.trim()
              ? cause.message
              : 'Unable to create the project.',
          ),
        };
      }
      const { error, workspaceExternalId } = created;
      if (error !== null) {
        return {
          kind: 'failed-before-workspace',
          failure: cloudWorkspaceCreateMessageFailure(error),
        };
      }
      // Hand the shell somewhere to land. Only on success: a failed create
      // leaves the dialog open on its error, and retargeting the composer
      // underneath it would be answering a question the user has not finished
      // asking.
      if (workspaceExternalId !== null) {
        landOnWorkspace(cloudWorkspaceLocalId(workspaceExternalId));
      }
      return {
        kind: 'ready',
        workspaceId: workspaceExternalId,
        repository: null,
      };
    },
    [
      createOwnerOrganizationId,
      createRepositoryWorkspace,
      landOnWorkspace,
      sendCreateWorkspace,
    ],
  );
  const resolveSuggestedPromptsForWorkspace =
    useWorkspaceStarterPromptsResolver(brand?.web.apiNamespace, webCore);

  // -------------------------------------------------------------------------
  // Background first-workspace provisioning.
  //
  // A brand-new user's route to a text box used to be: create a workspace
  // (modal, destination, name), create a chat, then type. The workspace is the
  // slow half — its create eagerly mints the sandbox — so it is started the
  // moment we know the user has none, and paid for while they type instead of
  // while they stare at an empty screen. Only the workspace is pre-created: a
  // pre-created CHAT opens a billable Core agent session and write-applies the
  // credit ledger, so an unused one is a live cost, not a junk row.
  //
  // Fires for guests and signed-in users alike, since the sandbox-mint window
  // cap is per user (a full window is a non-throwing skip, not an error).
  // -------------------------------------------------------------------------
  // Hoisted above the provisioning block: the trigger below must not act on a
  // half-hydrated snapshot, and the same signal drives the render-time
  // hydration gates further down.
  const remotePending =
    remote.loading ||
    remoteTransportPending ||
    (remote.shellState !== null && !remote.hydrated);

  // `remotePending` has no bound of its own. Its third term stays true until
  // the session's first `/state` lands, and that hydrate retries on a 5s timer
  // with no attempt cap — so a shell-eligible session whose `/state` keeps
  // failing is pending forever. That is fine for the shell's hydration
  // spinner, which is a progress indicator over a surface the user is waiting
  // on, but not for a VERDICT: unbounded, the add-project device tile would
  // show "Checking connection…" indefinitely while withholding the pairing
  // remedy, and with the cloud flag off the dialog would be one disabled
  // spinner and nothing else. An honest-but-terminal "not connected" plus a
  // remedy beats a check that never returns, so the claim of checking expires
  // even though the check itself keeps going.
  const [remoteCheckTimedOut, setRemoteCheckTimedOut] = useState(false);
  // Reset during RENDER rather than from the effect. Clearing it in the effect
  // body is a synchronous setState inside an effect, which is the cascading-
  // render shape the lint rule rejects; adjusting state while rendering in
  // response to a changed input is the pattern React documents for exactly
  // this, and it re-renders before committing rather than after painting.
  const [remoteCheckPendingSeen, setRemoteCheckPendingSeen] =
    useState(remotePending);
  if (remoteCheckPendingSeen !== remotePending) {
    setRemoteCheckPendingSeen(remotePending);
    setRemoteCheckTimedOut(false);
  }
  useEffect(() => {
    if (!remotePending) return undefined;
    const timer = setTimeout(
      () => setRemoteCheckTimedOut(true),
      REMOTE_CHECK_DEADLINE_MS,
    );
    return (): void => clearTimeout(timer);
  }, [remotePending]);
  const remoteChecking = remotePending && !remoteCheckTimedOut;

  // The MERGED count, not the cloud one. A paired desktop full of workspaces
  // with zero cloud workspaces is not a first-run user, and provisioning for
  // them would create a row and eagerly mint a sandbox they never asked for.
  // `null` until BOTH legs have settled — acting on a half-hydrated snapshot is
  // the same mistake as acting on no snapshot at all.
  const provisionWorkspaceCount =
    cloud.shellState === null || remotePending
      ? null
      : shellState.workspaces.filter(
          (workspace) => workspace.sharedFrom !== true,
        ).length;
  // A first run already settled at mount, as with the server's first-screen
  // reads: the create below starts as the page mounts, so it renders under way
  // from the first paint instead of as "add a project first".
  const [provisionState, setProvisionState] =
    useState<AutoWorkspaceProvisionState | null>(() =>
      cloudAgentsEnabled &&
      provisionWorkspaceCount === 0 &&
      !cloud.hasRetainedItems
        ? { status: 'pending' }
        : null,
    );
  // Once-only guard on the AUTOMATIC path. A StrictMode double-effect or any
  // re-render that reruns the effect must not issue a second create. The retry
  // below deliberately leaves it latched and calls the create directly, so an
  // explicit retry never re-arms the effect as a second, racing trigger.
  const autoProvisionStartedRef = useRef(false);
  // In-flight guard covering BOTH triggers. `provisionState` is React state, so
  // two "Try again" clicks landing in the same render both read the pre-update
  // value and both fire; a ref updates immediately.
  const provisionInFlightRef = useRef(false);

  // The create can hold for the full provisioning backoff (up to ~60s worst
  // case), which easily outlives a user who navigates away mid-wait. Nothing
  // downstream of an unmounted host wants that state, so the write is skipped
  // rather than applied to a dead tree.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runAutoProvision = useCallback(async (): Promise<void> => {
    if (!mountedRef.current || provisionInFlightRef.current) return;
    provisionInFlightRef.current = true;
    setProvisionState({ status: 'pending' });
    // The create is claim-keyed by name upstream, so a retry collapses onto the
    // same row rather than producing a second workspace. It REJECTS on a
    // transport/HTTP failure rather than returning an error string, and this
    // one has no dialog to surface a rejection — dropping it would leave the
    // composer waiting forever on a workspace that is never coming.
    try {
      // `firstWorkspaceOnly` routes to the service entry that is idempotent per
      // ACCOUNT rather than per claim: the refs above are per-mount, so two tabs
      // opened before the first POST commits would otherwise mint two uuids and
      // both succeed. That path derives its id from the account, so the loser
      // collides on the unique index — one workspace, one minted sandbox. It
      // also declines rather than re-creating when the account archived its
      // first workspace, which is what makes the guard survive a reload.
      const { error, declined } = await sendCreateWorkspace(
        DEFAULT_WORKSPACE_NAME,
        { firstWorkspaceOnly: true },
      );
      if (!mountedRef.current) return;
      // `declined` is checked FIRST and deliberately does not clear the state.
      // Clearing it drops `workspaceProvisioning` to `undefined`, which sends
      // the New Task view down its "add a project first" early return — a
      // branch that renders neither a composer nor the queued-draft flusher, so
      // a message the user already sent during the wait would vanish without a
      // trace.
      setProvisionState(
        declined
          ? { status: 'declined' }
          : error === null
            ? null
            : { status: 'error' },
      );
    } catch {
      if (!mountedRef.current) return;
      setProvisionState({ status: 'error' });
    } finally {
      provisionInFlightRef.current = false;
    }
  }, [sendCreateWorkspace]);

  const retryAutoProvision = useCallback((): void => {
    if (provisionInFlightRef.current) return;
    void runAutoProvision();
  }, [runAutoProvision]);

  // Decided once, on the FIRST settled snapshot whatever it contains, not on
  // the first snapshot that happens to be empty. Latching only on the empty
  // case would leave the guard open for a user who loaded WITH workspaces and
  // later archived their last one: `archiveCloudWorkspace` calls
  // `requestReload()`, the count falls 1 -> 0, and the trigger would silently
  // re-create "My project" — minting a sandbox the user just paid to be rid
  // of. Auto-provisioning is a first-run affordance, so it may only ever
  // consider the state the session started in. (Across RELOADS the durable
  // guard is server-side: the provision is keyed on an account-derived id, so
  // an archived first workspace is a permanent marker rather than an empty
  // account to re-provision.)
  //
  // Decided during RENDER, and a provision reads as pending from that same
  // render, rather than from the effect's microtask that starts the create.
  // In between, the settled empty snapshot and a `null` provision state read
  // as "no project is coming", which is New Task's composer-less Add a project
  // screen: it hands a send queued during the wait back to the composer instead
  // of sending it, so a guest's first message, carried across the sign-in
  // navigation, would never be sent. Adjusting state while rendering
  // re-renders before committing, so no committed frame shows that gap.
  const [autoProvisionDecision, setAutoProvisionDecision] = useState<
    'provision' | 'skip' | null
  >(null);
  if (
    autoProvisionDecision === null &&
    cloudAgentsEnabled &&
    provisionWorkspaceCount !== null
  ) {
    // A paired desktop is not a first-run user even when its snapshot is empty
    // or never arrived — its workspaces are simply not visible right now.
    const provision = provisionWorkspaceCount === 0 && !cloud.hasRetainedItems;
    setAutoProvisionDecision(provision ? 'provision' : 'skip');
    if (provision) setProvisionState({ status: 'pending' });
  }
  useEffect(() => {
    if (autoProvisionDecision !== 'provision') return;
    // Once-only across StrictMode's double effect: the retry below calls the
    // create directly and never re-arms this trigger.
    if (autoProvisionStartedRef.current) return;
    autoProvisionStartedRef.current = true;
    // Deferred out of the effect body: the create's first act is to set the
    // provision state, and a setState made synchronously here cascades an
    // extra render for a screen that is about to repaint anyway.
    queueMicrotask(() => {
      void runAutoProvision();
    });
  }, [autoProvisionDecision, runAutoProvision]);

  const workspaceProvisioning = useMemo(
    () =>
      provisionState === null
        ? undefined
        : { status: provisionState.status, onRetry: retryAutoProvision },
    [provisionState, retryAutoProvision],
  );

  // A clone slower than the create route's handoff answers pending; its
  // script-action operation ID arrives with the completed command.
  const watchPendingCloneScripts = usePendingCloneScriptActions(
    remoteControlScriptActions.track,
    remote.shellState,
  );

  // The device destination clones a git remote on the paired desktop. It does
  // NOT travel on the legacy command bus above — `portal.workspace.create` is
  // routed cloud-only there — so it goes through the composite client, which
  // sends `workspace.create` to the remote leg.
  //
  // The structured outcome serves both callers: the dialog (which only needs
  // "close" or a message) and the pending row's Retry (which must tell a new
  // pending command from an immediate completion from a failure).
  const submitDeviceClone = useCallback(
    async (remoteUrl: string): Promise<DeviceCloneOutcome> => {
      try {
        const result = await workspacesClient.command('workspace.create', {
          kind: 'remote-clone',
          remoteUrl,
        });
        if (result.status === 'completed') {
          const operationId = scriptActionsOperationIdOf(result);
          if (operationId !== null)
            remoteControlScriptActions.track({
              projectId: result.workspaceId,
              operationId,
              targetName: repositoryNameFromRemoteUrl(remoteUrl),
            });
          return { kind: 'completed', workspaceId: result.workspaceId };
        }
        // An older server acknowledges without an ID; that clone cannot be
        // tracked or restored, and the dialog closes as it always did.
        if (!result.commandId) return { kind: 'untracked' };
        watchPendingCloneScripts(
          result.commandId,
          repositoryNameFromRemoteUrl(remoteUrl),
        );
        return { kind: 'pending', commandId: result.commandId };
      } catch (cause) {
        return {
          kind: 'failed',
          message: remoteControlRepositoryCloneErrorMessage(cause),
        };
      }
    },
    [remoteControlScriptActions, watchPendingCloneScripts, workspacesClient],
  );
  // The dialog only needs "close" or a message.
  const createDeviceWorkspace = useCallback(
    async (remoteUrl: string): Promise<string | null> => {
      const outcome = await submitDeviceClone(remoteUrl);
      return outcome.kind === 'failed' ? outcome.message : null;
    },
    [submitDeviceClone],
  );

  const openPairing = useCallback((): void => setPairingOpen(true), []);
  // The connect dialog pairs directly whenever direct Remote Control serves
  // this page.
  const stashAccountId = account?.accountKey;
  const directPairingWanted =
    routes.direct &&
    direct.browser !== 'unsupported' &&
    remoteControlMode.kind !== 'none' &&
    stashAccountId !== undefined;
  const directPairing = useMemo(
    (): DirectPairingPort | null =>
      directPairingWanted && stashAccountId !== undefined
        ? {
            stashAccountId,
            client: direct.client,
            state: direct.state,
            onSelect: direct.select,
            onHostUnsupported: direct.markHostUnsupported,
          }
        : null,
    [
      directPairingWanted,
      stashAccountId,
      direct.client,
      direct.state,
      direct.select,
      direct.markHostUnsupported,
    ],
  );

  const chatIdForWorktree = useCallback(
    (worktreeLocalId: string): string | null =>
      cloud.shellState?.chatSummaries.find(
        (summary) => summary.worktreeLocalId === worktreeLocalId,
      )?.chatId ?? null,
    [cloud.shellState?.chatSummaries],
  );
  const searchShareMembers = useCallback(
    async (organizationId: string, query: string) => {
      const result = await requireJson<SearchSharedContainerMembersResponse>(
        await fetchBackendUrl(
          `/account/shared-containers/members?organizationId=${encodeURIComponent(organizationId)}&q=${encodeURIComponent(query)}`,
          { cache: 'no-store' },
        ),
      );
      return result.members;
    },
    [],
  );
  const inviteShareMember = useCallback(
    async (input: {
      organizationId: string;
      cloudChatId: string;
      recipientUserId: string;
      capabilities: readonly SharedContainerCapability[];
    }) => {
      const response = await fetchBackendUrl('/account/shared-containers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!response.ok) throw await shareInviteFailure(response);
      const result: CreateSharedContainerGrantResponse = await response.json();
      return { containerId: result.container.id, grant: result.grant };
    },
    [],
  );
  const loadShareRecipients = useCallback(
    async (organizationId: string, cloudChatId: string) => {
      const projectedChatId = cloudChatLocalId(cloudChatId);
      const share = cloud.ownerSharedChatsById[projectedChatId];
      if (!share) return { containerId: null, recipients: [] };
      const recipients = await fetchAllShareRecipients(
        organizationId,
        share.containerId,
      );
      return { containerId: share.containerId, recipients };
    },
    [cloud.ownerSharedChatsById],
  );
  const revokeShareMember = useCallback(
    async ({
      organizationId,
      containerId,
      recipientUserId,
    }: {
      organizationId: string;
      containerId: string;
      recipientUserId: string;
    }): Promise<void> => {
      const response = await fetchBackendUrl(
        `/account/shared-containers/${encodeURIComponent(containerId)}/recipients/${encodeURIComponent(recipientUserId)}?organizationId=${encodeURIComponent(organizationId)}`,
        { method: 'DELETE' },
      );
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
    },
    [],
  );

  // Per-workspace command gate. The tab-wide `commandsDisabled` below stays
  // `false` while cloud is on (the cloud surface is always command-eligible),
  // so without this the desktop's own rows would keep offering archive /
  // delete / create / reorder against a link that cannot deliver them — the
  // exact affordances the old `/portal` disabled while inactive or ended.
  const remoteCommandsDisabled = remote.commandsDisabled;
  const sharedWorkspaceIds = useMemo(
    () => new Set(cloud.sharedWorkspaceIds),
    [cloud.sharedWorkspaceIds],
  );
  const accountKey = account?.accountKey;
  const cloudRowsPending = cloud.shellState === null;
  const cloudWorkspaceRows = cloud.shellState?.workspaces;
  // A project's row when it is shared into the account, `null` when the
  // account owns it: what decides its model catalog's owner.
  const sharedCloudRowOf = useCallback(
    (
      workspaceLocalId: string | undefined,
    ): Pick<RemoteControlWorkspaceEntity, 'owner'> | null =>
      workspaceLocalId !== undefined && sharedWorkspaceIds.has(workspaceLocalId)
        ? (cloudWorkspaceRows?.find(
            (workspace) => workspace.localId === workspaceLocalId,
          ) ?? {})
        : null,
    [cloudWorkspaceRows, sharedWorkspaceIds],
  );
  // The project the shell targets, so the New Task composer can explain why
  // a repository project accepts no work (REG-3021).
  const [targetWorkspaceLocalId, setTargetWorkspaceLocalId] = useState<
    string | undefined
  >(undefined);
  const handleRemoteControlTargetChange = useCallback(
    (target: RemoteControlSidebarTarget): void => {
      mirrorChatSelectionSoon(accountKey, target);
      const coworkChatId =
        target.kind === 'standalone-chat' &&
        !isCloudLocalId(target.standaloneChatId)
          ? target.standaloneChatId
          : undefined;
      setCoworkSelection((current) =>
        coworkChatId === undefined
          ? null
          : current?.owner === coworkSelectionOwner &&
              current.chatId === coworkChatId
            ? current
            : { owner: coworkSelectionOwner, chatId: coworkChatId },
      );
      const workspaceLocalId =
        target.kind === 'workspace' || target.kind === 'worktree'
          ? target.workspaceLocalId
          : undefined;
      setTargetWorkspaceLocalId(workspaceLocalId);
      // Until the rows land the shell has no project to target, so a target
      // without one says nothing about the catalog's owner: keep the one the
      // surface opened on rather than fetch the catalog again for none.
      if (workspaceLocalId === undefined && cloudRowsPending) return;
      const next = cloudModelCatalogOwnerOf(
        workspaceLocalId,
        sharedCloudRowOf(workspaceLocalId),
      );
      setShellCloudModelOwner((current) =>
        isSameCloudModelCatalogOwner(current, next) ? current : next,
      );
    },
    [accountKey, cloudRowsPending, coworkSelectionOwner, sharedCloudRowOf],
  );
  // New Task's first-screen data region (CAN-3751): the reads' stage one,
  // and whether this surface's own catalog for a project has landed, by the
  // owner rule the selection above follows.
  const firstScreenModelCatalogOwner = cloud.modelCatalogOwner;
  const firstScreenShellState = useMemo(
    (): FirstScreenShellState => ({
      served: cloud.firstScreenShellState,
      setNewTaskModelOwner,
      catalogLanded: (workspaceLocalId) =>
        firstScreenModelCatalogOwner !== null &&
        isSameCloudModelCatalogOwner(
          firstScreenModelCatalogOwner,
          cloudModelCatalogOwnerOf(
            workspaceLocalId,
            sharedCloudRowOf(workspaceLocalId),
          ),
        ),
    }),
    [
      cloud.firstScreenShellState,
      firstScreenModelCatalogOwner,
      sharedCloudRowOf,
    ],
  );
  const hiddenSharedWorktreeIds = useMemo(() => {
    const lostChatIds = new Set(cloud.lostSharedChatIds);
    return new Set(
      cloud.shellState?.chatSummaries
        .filter((summary) => lostChatIds.has(summary.chatId))
        .flatMap((summary) =>
          summary.worktreeLocalId ? [summary.worktreeLocalId] : [],
        ) ?? [],
    );
  }, [cloud.lostSharedChatIds, cloud.shellState?.chatSummaries]);
  // Rows whose execution kind could not be read accept no work: New task,
  // send, terminal and file-write are withheld here, from the explicit
  // execution kind, never from the sidebar's structural `type`. A repository
  // project executes in its worktrees (REG-3022), so it is not withheld: only
  // a NEW worktree waits for Cloud Git, the deployment's readiness and a
  // READY setup, which New task explains below and the hook refuses before
  // any request. Settings stay reachable for the repository's details and
  // Retry setup.
  const executionUnavailableWorkspaceIds = useMemo(
    () => new Set(cloud.executionUnavailableWorkspaceIds),
    [cloud.executionUnavailableWorkspaceIds],
  );
  const worktreeCreationUnavailableWorkspaceIds = useMemo(
    () => new Set(cloud.worktreeCreationUnavailableWorkspaceIds),
    [cloud.worktreeCreationUnavailableWorkspaceIds],
  );
  const isWorkspaceCommandDisabled = useCallback(
    (workspaceLocalId: string): boolean =>
      sharedWorkspaceIds.has(workspaceLocalId) ||
      executionUnavailableWorkspaceIds.has(workspaceLocalId) ||
      (!isCloudLocalId(workspaceLocalId) && remoteCommandsDisabled),
    [
      executionUnavailableWorkspaceIds,
      remoteCommandsDisabled,
      sharedWorkspaceIds,
    ],
  );
  // What New task meets in the targeted repository project when it cannot
  // make a worktree there: Cloud Git or the deployment's readiness is off,
  // else the project's setup is not READY. The same copy the hook refuses
  // with, so the notice already says what a submit would.
  const newTaskWorktreeRefusal =
    targetWorkspaceLocalId === undefined ||
    !worktreeCreationUnavailableWorkspaceIds.has(targetWorkspaceLocalId)
      ? null
      : cloudGitEnabled && worktreeCreationAvailable
        ? CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE
        : CLOUD_WORKTREE_CREATION_UNAVAILABLE_MESSAGE;
  // Above the New Task composer: why a project accepts no work, or why a
  // repository project takes no new worktree (its draft kept, never sent to
  // another project), else a drained wallet's recovery.
  const creditRecovery = cloud.creditRecovery;
  const dismissCreditRecovery = cloud.dismissCreditRecovery;
  const recheckCreditRecovery = cloud.recheckCreditRecovery;
  // A project archive waiting on its worktrees (REG-3022 C7), above New
  // task while that project is the target, and above its worktrees' chats.
  const projectArchiveBlock = cloud.projectArchiveBlock;
  const worktreeLifecycle = cloud.worktreeLifecycle;
  const retryHeldFirstMessage = cloud.retryHeldFirstMessage;
  const modelGatewayNotice = cloud.modelGatewayNotice;
  const renderProjectArchiveBlock = useCallback(
    (workspaceLocalId: string | undefined): ReactNode =>
      projectArchiveBlock !== null &&
      projectArchiveBlock.workspaceLocalId === workspaceLocalId ? (
        // Its rank in a chat's one-notice slot, where a composer has one.
        <ComposerNoticeRank kind="project-archive-pending">
          <CloudProjectArchivePendingNotice
            block={projectArchiveBlock}
            onArchiveWorktree={(worktreeLocalId): void => {
              void worktreeLifecycle.archiveProjectWorktree(worktreeLocalId);
            }}
            onRetry={(): void => {
              void worktreeLifecycle.retryProjectArchive();
            }}
            onDismiss={worktreeLifecycle.dismissProjectArchiveBlock}
          />
        </ComposerNoticeRank>
      ) : null,
    [projectArchiveBlock, worktreeLifecycle],
  );
  // A repository worktree's archive, recovery or setup notice (REG-3022
  // C7), on each of its chats and on its empty composer when it has none,
  // then its project's archive notice.
  const projectedShellState = cloud.shellState;
  const worktreeAttention = cloud.worktreeAttention;
  const refreshCatalogOnKeyChange = cloud.refreshModelLibrary;
  const refreshCatalogAfterKeyChange = useCallback((): void => {
    void refreshCatalogOnKeyChange().catch(() => {
      // The picker keeps its catalog; the next load lists the change.
    });
  }, [refreshCatalogOnKeyChange]);
  /**
   * Moves a cloud chat onto an own key's or gateway's model (CAN-7502), as
   * its model picker does. Resolves true once the chat's model changed.
   */
  const moveCloudChatToModel = useCallback(
    async (
      chat: {
        readonly chatId: string;
        readonly workspaceLocalId: string;
        readonly worktreeLocalId: string;
      },
      model: OwnSourceModel,
    ): Promise<boolean> => {
      const answer = await sendCommand(
        buildRemoteControlChatSetModelCommand({
          ...chat,
          model: model.id,
          ...(model.harness !== undefined
            ? { executionHarness: model.harness }
            : {}),
        }),
      ).catch(() => null);
      return answer !== null && answer.error === undefined;
    },
    [sendCommand],
  );
  /** A chat's model label and harness from its summary, when known. */
  const heldFirstMessageModel = useCallback(
    (
      chatId: string,
    ): {
      readonly modelLabel?: string;
      readonly chatModel?: { readonly harness?: string };
    } => {
      const summary = projectedShellState?.chatSummaries.find(
        (row) => row.chatId === chatId,
      );
      return {
        ...(summary?.modelLabel !== undefined
          ? { modelLabel: summary.modelLabel }
          : {}),
        ...(summary?.executionHarness !== undefined
          ? { chatModel: { harness: summary.executionHarness } }
          : {}),
      };
    },
    [projectedShellState],
  );
  const renderWorktreeNotices = useCallback(
    (chatId: string): ReactNode => {
      const worktreeLocalId =
        worktreeLocalIdOfProvisionalChatId(chatId) ??
        projectedShellState?.chatSummaries.find(
          (summary) => summary.chatId === chatId,
        )?.worktreeLocalId ??
        projectedShellState?.worktrees.find(
          (row) => `cloud:${row.cloudFirstMessage?.chatId}` === chatId,
        )?.localId;
      if (worktreeLocalId === undefined) return null;
      const attention = worktreeAttention[worktreeLocalId];
      const workspaceLocalId = projectedShellState?.worktrees.find(
        (row) => row.localId === worktreeLocalId,
      )?.workspaceLocalId;
      const heldFirstMessage = projectedShellState?.worktrees.find(
        (row) =>
          row.localId === worktreeLocalId &&
          row.cloudFirstMessage?.status === 'held' &&
          (row.cloudFirstMessage.error?.code === 'INSUFFICIENT_CREDITS' ||
            row.cloudFirstMessage.error?.code === 'model-key-missing') &&
          (worktreeLocalIdOfProvisionalChatId(chatId) === worktreeLocalId ||
            chatId === `cloud:${row.cloudFirstMessage.chatId}`),
      )?.cloudFirstMessage;
      const catalogReady =
        workspaceLocalId !== undefined &&
        firstScreenShellState.catalogLanded(workspaceLocalId);
      const gateway = catalogReady ? modelGatewayNotice : undefined;
      const href = gateway ? gateway.href : MODEL_PROVIDERS_SETTINGS_PATH;
      return (
        <>
          {attention === undefined ? null : (
            <ComposerNoticeRank kind="worktree-attention">
              <CloudWorktreeAttentionNotice
                attention={attention}
                actions={worktreeLifecycle}
              />
            </ComposerNoticeRank>
          )}
          {heldFirstMessage?.error?.code === 'model-key-missing' ? (
            <ComposerNoticeRank kind="credits-held">
              <CloudHeldFirstMessageKeyNotice
                key={heldFirstMessage.chatId}
                message={gateway?.message ?? heldFirstMessage.error.message}
                settings={
                  catalogReady && href
                    ? {
                        label: gateway?.linkLabel ?? OPEN_MODEL_PROVIDERS_LABEL,
                        open: () => router.push(href),
                      }
                    : undefined
                }
                retry={() =>
                  retryHeldFirstMessage(
                    worktreeLocalId,
                    heldFirstMessage.chatId,
                  )
                }
              />
            </ComposerNoticeRank>
          ) : heldFirstMessage !== undefined ? (
            // The held first message's credits notice: the web twin of the
            // queue's held-message notice.
            <ComposerNoticeRank key={worktreeLocalId} kind="credits-held">
              <CloudHeldFirstMessageCreditNotice
                key={worktreeLocalId}
                worktreeLocalId={worktreeLocalId}
                workspaceLocalId={workspaceLocalId}
                actions={worktreeLifecycle}
                busy={attention?.busy === true}
                {...(workspaceLocalId === undefined
                  ? {}
                  : {
                      ownSources: {
                        catalog: projectedShellState?.availableModels,
                        // The held chat's model, so a key's twin keeps it.
                        ...heldFirstMessageModel(
                          `cloud:${heldFirstMessage.chatId}`,
                        ),
                        onKeyConnected: refreshCatalogAfterKeyChange,
                        // The held message runs on its chat's model.
                        moveToModel: (model: OwnSourceModel) =>
                          moveCloudChatToModel(
                            {
                              chatId: `cloud:${heldFirstMessage.chatId}`,
                              workspaceLocalId,
                              worktreeLocalId,
                            },
                            model,
                          ),
                      },
                    })}
              />
            </ComposerNoticeRank>
          ) : null}
          {renderProjectArchiveBlock(workspaceLocalId)}
        </>
      );
    },
    [
      firstScreenShellState,
      heldFirstMessageModel,
      modelGatewayNotice,
      moveCloudChatToModel,
      projectedShellState,
      refreshCatalogAfterKeyChange,
      renderProjectArchiveBlock,
      retryHeldFirstMessage,
      router,
      worktreeAttention,
      worktreeLifecycle,
    ],
  );
  // The balance read is the personal wallet's, so the choice shows only
  // for work that wallet pays: a Personal cloud project, or none chosen yet
  // while a new project would be Personal. An organization's project runs on
  // its pool, and a paired desktop's project runs there. A project not read
  // yet stays hidden rather than guessed.
  const firstRunTargetIsPersonal =
    targetWorkspaceLocalId === undefined
      ? createOwnerOrganizationId === null
      : isCloudLocalId(targetWorkspaceLocalId) &&
        cloudComposerWallet?.isPersonalWorkspace(targetWorkspaceLocalId) ===
          true;
  // In place of the suggested prompts, for an empty or overdrawn personal
  // wallet (CAN-7493), whose sends would only be held for credits. A wallet
  // with credits has a way to run, granted credits included, so the choice
  // stays away even while the model library still needs a purchase: a model
  // that needs it offers the purchase through the model library's recovery.
  // Read through the composers' shared entry (same key), so it adds no second
  // request, and from the last settled figure, so a refresh never hides and
  // re-shows it. Until the first read answers it stays away, so it never
  // flashes in for a funded account; a read that fails keeps it away too,
  // and a send then explains itself through the funding gate.
  const firstRunWallet = useSidebarAiCreditsBalance(
    cloudAgentsEnabled && composerWalletIdentity !== null
      ? { kind: 'personal' }
      : null,
    composerWalletIdentity ?? '',
    { eager: true },
  );
  const firstRunWalletEmpty =
    firstRunWallet.rawCredits !== null && firstRunWallet.rawCredits <= 0;
  // A send the funding gate holds explains itself in this slot, in place of
  // a 402 recovery notice for the same composer: one notice, never both.
  const newTaskFundingHold = useSendFundingHold('new-task');
  // CAN-7502: a key or gateway connected from the first-visit card moves an
  // unfunded draft onto that source's first model, once the refetched
  // catalog lists it (decision 8). A funded draft keeps its model.
  const pendingOwnModelRef = useRef<PaidSendOwnSource | null>(null);
  const refreshModelLibrary = cloud.refreshModelLibrary;
  const handleOwnSourceConnected = useCallback(
    (source: PaidSendOwnSource): void => {
      pendingOwnModelRef.current = source;
      void refreshModelLibrary().catch(() => {
        // The picker keeps its catalog; the next load lists the new rows.
      });
    },
    [refreshModelLibrary],
  );
  const availableModels = cloud.shellState?.availableModels;
  useEffect(() => {
    const source = pendingOwnModelRef.current;
    if (source === null) return;
    if (!firstRunWalletEmpty) {
      pendingOwnModelRef.current = null;
      return;
    }
    const row = availableModels?.find((model) =>
      source === 'gateway'
        ? model.funding === 'org-gateway'
        : model.funding === 'provider-key' &&
          model.harness === (source === 'anthropic' ? 'claude' : 'codex'),
    );
    if (row === undefined) return;
    pendingOwnModelRef.current = null;
    requestNewTaskModel({ modelId: row.id, harness: row.harness });
  }, [availableModels, firstRunWalletEmpty]);
  /**
   * A chat's out-of-credits notice offers the person's own keys: choosing
   * one moves the chat onto its model. A composer draft then sends as
   * usual; a queued row's hold lifts and it sends on its Retry.
   */
  const chatRecoveryOwnSources = (
    chatId: string,
  ): {
    readonly ownSources?: NonNullable<
      ComponentProps<typeof CloudCreditRecoveryNotice>['ownSources']
    >;
  } => {
    const shell = cloud.shellState;
    const summary = shell?.chatSummaries.find((row) => row.chatId === chatId);
    const worktreeLocalId = summary?.worktreeLocalId;
    const workspaceLocalId =
      summary?.workspaceLocalId ??
      shell?.worktrees.find((row) => row.localId === worktreeLocalId)
        ?.workspaceLocalId;
    if (worktreeLocalId === undefined || workspaceLocalId === undefined)
      return {};
    return {
      ownSources: {
        catalog: availableModels,
        ...(summary?.modelLabel !== undefined
          ? { modelLabel: summary.modelLabel }
          : {}),
        chatModel:
          summary?.executionHarness !== undefined
            ? { harness: summary.executionHarness }
            : {},
        // A refused move resolves false, and the notice says so.
        moveToModel: async (model) => {
          const moved = await moveCloudChatToModel(
            { chatId, workspaceLocalId, worktreeLocalId },
            model,
          );
          if (moved) {
            // The chat no longer needs credits: a queued row's hold lifts,
            // and it sends on its Retry; a composer draft sends as usual.
            cloud.releaseCreditHold(chatId, model.id);
            cloud.dismissCreditRecovery();
          }
          return moved;
        },
        onKeyConnected: refreshCatalogAfterKeyChange,
      },
    };
  };
  const firstRunCreditsBalance =
    firstRunWallet.rawCredits === null
      ? 'unknown'
      : firstRunWallet.rawCredits > 0
        ? 'spendable'
        : 'empty';
  // A send saved before sign-in waits in storage until the New Task view
  // checks its funding: the first-visit card would flash in and out while it
  // does (CAN-7502). Read after hydration, and only while the card could
  // show; `null` until then, so the card never renders before it is known.
  const [landingSendSeen, setLandingSendSeen] = useState(false);
  const pendingSignInSend = useSyncExternalStore(
    subscribeToNothing,
    () =>
      connectProviders !== null &&
      connectProviders !== undefined &&
      !landingSendSeen
        ? peekPendingGuestSend(CHAT_SHELL_SESSION_ID) !== null
        : false,
    () => null,
  );
  // Once this page held a send (or had one waiting from sign-in), the card
  // and the first-run choice stay away: that send's notice answers how it
  // runs, and neither returns in the moment between Continue and the chat.
  if (
    !landingSendSeen &&
    (newTaskFundingHold !== null || pendingSignInSend === true)
  )
    setLandingSendSeen(true);
  // The billing setup gate (2026-11-25): in place of the New Task composer
  // while no source can pay for the next cloud chat. Whose work it is
  // follows the same owner rules as the first-run choice: Personal bills the
  // wallet, an organization's project its pool, and a paired desktop's
  // project or a project shared into the account never gates here.
  const billingGateWorkspaceRow =
    targetWorkspaceLocalId === undefined
      ? undefined
      : cloudWorkspaceRows?.find(
          (workspace) => workspace.localId === targetWorkspaceLocalId,
        );
  const billingGateOwner = billingGateWorkspaceRow?.owner;
  const billingGateTarget: WebBillingTarget =
    composerWalletIdentity === null
      ? { kind: 'guest' }
      : !cloudAgentsEnabled
        ? { kind: 'unknown' }
        : targetWorkspaceLocalId !== undefined &&
            !isCloudLocalId(targetWorkspaceLocalId)
          ? { kind: 'remote-control' }
          : targetWorkspaceLocalId !== undefined &&
              sharedWorkspaceIds.has(targetWorkspaceLocalId)
            ? { kind: 'unknown' }
            : firstRunTargetIsPersonal
              ? { kind: 'personal' }
              : targetWorkspaceLocalId === undefined &&
                  createOwnerOrganizationId !== null
                ? {
                    kind: 'organization',
                    organizationId: createOwnerOrganizationId,
                    workspaceLocalId: null,
                  }
                : targetWorkspaceLocalId !== undefined &&
                    billingGateOwner?.type === 'organization'
                  ? {
                      kind: 'organization',
                      organizationId: billingGateOwner.organizationId,
                      workspaceLocalId: targetWorkspaceLocalId,
                    }
                  : { kind: 'unknown' };
  const billingReadiness = useWebBillingReadiness({
    target: billingGateTarget,
    accountKey: composerWalletIdentity,
    walletCredits: firstRunWallet.rawCredits,
  });
  const billingGateLatched = useWebBillingGate(
    billingReadiness.readiness,
    composerWalletIdentity,
    billingGateTarget,
  );
  // A send already held or waiting from sign-in answers how it runs; the
  // gate never covers it.
  const billingGateShown =
    billingGateLatched &&
    !landingSendSeen &&
    newTaskFundingHold === null &&
    pendingSignInSend !== true;
  const refreshFirstRunWallet = firstRunWallet.refresh;
  const refreshBillingReadiness = billingReadiness.refresh;
  const handleBillingFundingChanged = useCallback((): void => {
    refreshFirstRunWallet();
    refreshBillingReadiness();
  }, [refreshFirstRunWallet, refreshBillingReadiness]);
  const handleGateSourceConnected = useCallback(
    (source: PaidSendOwnSource): void => {
      handleOwnSourceConnected(source);
      refreshBillingReadiness();
    },
    [handleOwnSourceConnected, refreshBillingReadiness],
  );
  const billingSetupGate = useBillingSetupGate({
    show: billingGateShown,
    target: billingGateTarget,
    ownSourcesCanFund: billingReadiness.readiness.ownSourcesCanFund,
    contactAdmin: billingReadiness.readiness.contactAdmin,
    creditsBalance: firstRunCreditsBalance,
    onSourceConnected: handleGateSourceConnected,
    onSourceRemoved: refreshCatalogAfterKeyChange,
    onFundingChanged: handleBillingFundingChanged,
  });
  const connectProvidersCard = useConnectProvidersCard({
    onboarding: connectProviders,
    // Personal work only, and never beside a held send.
    eligible:
      cloudAgentsEnabled &&
      firstRunTargetIsPersonal &&
      pendingSignInSend === false &&
      !landingSendSeen &&
      newTaskFundingHold === null &&
      // One provider list on screen: the gate supersedes the card.
      !billingGateShown,
    creditsBalance: firstRunCreditsBalance,
    onSourceConnected: handleOwnSourceConnected,
    onSourceRemoved: refreshCatalogAfterKeyChange,
  });
  // The account's first chat finishes the card for good.
  const hasCloudChat = (cloud.shellState?.chatSummaries.length ?? 0) > 0;
  const finishConnectProviders = connectProvidersCard.finish;
  useEffect(() => {
    if (hasCloudChat) finishConnectProviders();
  }, [finishConnectProviders, hasCloudChat]);
  const firstRunRunChoice = useFirstRunRunChoice(
    cloudAgentsEnabled &&
      firstRunWalletEmpty &&
      firstRunTargetIsPersonal &&
      // A held send's notice already offers the same choice.
      !landingSendSeen &&
      newTaskFundingHold === null &&
      // The first-visit card wins over the run choice.
      connectProvidersCard.node === undefined &&
      // The billing setup gate supersedes both.
      !billingGateShown,
    {
      creditsBalance: firstRunCreditsBalance,
      onSourceConnected: handleOwnSourceConnected,
      onSourceRemoved: refreshCatalogAfterKeyChange,
    },
  );
  const newTaskSuggestionsReplacement =
    connectProvidersCard.node ?? firstRunRunChoice;
  const newTaskComposerNotice = useMemo((): ReactNode => {
    const projectNotice = renderProjectArchiveBlock(targetWorkspaceLocalId);
    if (projectNotice !== null) return projectNotice;
    // A project the page could not read says so; a repository project whose
    // setup is not READY says its setup is unfinished. Two reasons, one slot.
    const executionRefusal =
      targetWorkspaceLocalId !== undefined &&
      executionUnavailableWorkspaceIds.has(targetWorkspaceLocalId)
        ? CLOUD_WORKSPACE_EXECUTION_UNAVAILABLE_MESSAGE
        : newTaskWorktreeRefusal === CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE
          ? CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE
          : null;
    if (executionRefusal !== null) {
      return (
        <Notice icon={null} data-testid="cloud-workspace-execution-unavailable">
          {executionRefusal}
        </Notice>
      );
    }
    if (newTaskWorktreeRefusal !== null) {
      return (
        <Notice icon={null} data-testid="cloud-worktree-creation-unavailable">
          {newTaskWorktreeRefusal}
        </Notice>
      );
    }
    if (newTaskFundingHold !== null)
      return newTaskFundingHold.status === 'checkout' ? undefined : (
        <SendFundingNotice
          hold={newTaskFundingHold}
          availableModels={availableModels}
          onKeyConnected={refreshCatalogAfterKeyChange}
        />
      );
    return creditRecovery?.surface === 'new-task' ? (
      <CloudCreditRecoveryNotice
        recovery={creditRecovery}
        onDismiss={dismissCreditRecovery}
        onFundingChanged={recheckCreditRecovery}
        ownSources={{
          catalog: availableModels,
          // The draft is still in the composer: send it on the own model.
          moveToModel: (model) => {
            dismissCreditRecovery();
            requestNewTaskModel({
              modelId: model.id,
              harness: model.harness,
              send: true,
            });
            return Promise.resolve(true);
          },
          onKeyConnected: refreshCatalogAfterKeyChange,
        }}
      />
    ) : undefined;
  }, [
    newTaskFundingHold,
    availableModels,
    refreshCatalogAfterKeyChange,
    creditRecovery,
    dismissCreditRecovery,
    recheckCreditRecovery,
    executionUnavailableWorkspaceIds,
    newTaskWorktreeRefusal,
    renderProjectArchiveBlock,
    targetWorkspaceLocalId,
  ]);
  const transcriptPendingChatIds = cloud.transcriptPendingChatIds;
  const tryItGuestGate = useGuestGate();
  const tryItSharedChatIds = useMemo(
    () =>
      new Set(
        [...Object.keys(cloud.sharedChatsById), ...cloud.lostSharedChatIds].map(
          cloudExternalIdOf,
        ),
      ),
    [cloud.sharedChatsById, cloud.lostSharedChatIds],
  );
  const tryItSignIn = useTryItSignInContinuation({
    account: tryItGuestGate.accountId !== undefined ? 'signed-in' : 'loading',
    ...(tryItGuestGate.accountKey === undefined
      ? {}
      : { accountKey: tryItGuestGate.accountKey }),
    shell: cloud.shellState,
    sharedChatIds: tryItSharedChatIds,
    transcriptPendingChatIds: cloud.transcriptPendingChatIds,
    sendCommand: cloud.sendCommand,
    webCore,
  });
  const { setSetupPhase: setTryItSetupPhase, resumeAfterSetup } = tryItSignIn;
  const tryItSetupPort = useCallback(
    (chatId: string, requestId: string): CloudTryItSetupPort => ({
      setPhase: (phase): void => setTryItSetupPhase(requestId, phase),
      resume: (): boolean => resumeAfterSetup(chatId, requestId),
    }),
    [setTryItSetupPhase, resumeAfterSetup],
  );
  const isChatTranscriptPending = useCallback(
    (chatId: string | undefined): boolean =>
      chatId !== undefined && transcriptPendingChatIds.includes(chatId),
    [transcriptPendingChatIds],
  );
  const isChatCommandDisabled = useCallback(
    (chatId: string | undefined): boolean | undefined => {
      if (chatId === undefined) return undefined;
      if (
        transcriptPendingChatIds.includes(chatId) ||
        cloud.lostSharedChatIds.includes(chatId)
      ) {
        return true;
      }
      return isCloudLocalId(chatId) ? false : undefined;
    },
    [cloud.lostSharedChatIds, transcriptPendingChatIds],
  );
  const transformCloudChatMenuItems = useCallback(
    (
      context: WorktreeRowSlotContext,
      items: readonly WorktreeMenuItem[],
    ): readonly WorktreeMenuItem[] => {
      const chatId = chatIdForWorktree(context.worktree.localId);
      if (!chatId) return items;
      if (cloud.sharedChatsById[chatId]) return [];
      const canShare = canShareCloudChat({
        flagEnabled: cloud.cloudChatSharingEnabled,
        organizationCount: organizations.length,
        protocolVersion: cloud.v2ChatIds.includes(chatId) ? 2 : undefined,
      });
      if (!canShare) return items;
      return [
        ...items,
        {
          key: 'share-chat',
          label: 'Share chat',
          icon: <ShareIcon />,
          onSelect: (): void => setShareChatId(chatId),
          testId: `cloud-chat-share-${cloudExternalIdOf(chatId)}`,
        },
      ];
    },
    [
      chatIdForWorktree,
      cloud.cloudChatSharingEnabled,
      cloud.sharedChatsById,
      cloud.v2ChatIds,
      organizations.length,
    ],
  );
  const renderCloudChatStatus = useCallback(
    (context: WorktreeRowSlotContext): ReactNode => {
      const chatId = chatIdForWorktree(context.worktree.localId);
      if (!chatId || !cloud.ownerSharedChatsById[chatId]?.hasRecipients) {
        return null;
      }
      return (
        <Badge data-testid={`cloud-chat-shared-pill-${chatId}`}>Shared</Badge>
      );
    },
    [chatIdForWorktree, cloud.ownerSharedChatsById],
  );

  // The sidebar's single "+" is the ONE add-workspace entry point (REG-2818).
  // Taking the shared surface's override means the "+" renders regardless of
  // which destinations happen to be reachable — the modal reports that, so a
  // disconnected desktop no longer removes the button along with the one
  // destination it gates.
  const openAddProject = addWorkspace.openAddProject;
  const openAddWorkspace = useCallback(
    (sidebarAnchor?: HTMLButtonElement): boolean => {
      openAddProject('cowork', sidebarAnchor);
      return true;
    },
    [openAddProject],
  );

  const openWorkspaceSettings = useCallback(
    (workspaceLocalId: string, initialTab?: string): boolean => {
      if (!isCloudLocalId(workspaceLocalId)) return false;
      setWorkspaceSettingsTab(initialTab);
      setWorkspaceSettingsId(workspaceLocalId);
      return true;
    },
    [],
  );

  // Add repository rides Cloud Git. A row offers it while the deployment
  // starts new combines, or while it holds a saved one to resume or cancel.
  const readWorktreeDto = cloud.readWorktreeDto;
  const cloudShellWorkspaces = cloud.shellState?.workspaces;
  const repositoryProjects = cloud.repositoryWorkspaces;
  const combineProjects = useMemo(
    (): readonly CloudWorktreeCombineProject[] =>
      (cloudShellWorkspaces ?? []).flatMap((workspace) => {
        const repository = repositoryProjects.find(
          (candidate) => candidate.localId === workspace.localId,
        );
        if (repository === undefined) return [];
        return [
          {
            localId: workspace.localId,
            externalId: cloudExternalIdOf(workspace.localId),
            name: workspace.name,
            color: workspace.color ?? '',
            ownerOrganizationId: repository.ownerOrganizationId,
            ready: repository.ready,
            providerRepoId: repository.providerRepoId,
            repoCount: 1 + (workspace.repos?.length ?? 0),
            temporary: repository.composition?.temporary === true,
            sharedFrom: workspace.sharedFrom === true,
          },
        ];
      }),
    [cloudShellWorkspaces, repositoryProjects],
  );
  const sidebarCloudAddRepository = useMemo(
    () =>
      cloudGitEnabled
        ? {
            isAvailable: (
              workspaceLocalId: string,
              worktreeLocalId: string,
            ): boolean =>
              combineProjects.some(
                (project) => project.localId === workspaceLocalId,
              ) &&
              readWorktreeDto(worktreeLocalId) !== undefined &&
              (worktreeCombineAvailable ||
                readWorktreeDto(worktreeLocalId)?.activeCombine != null),
            open: (workspaceLocalId: string, worktreeLocalId: string): void =>
              setAddRepositoryTarget({ workspaceLocalId, worktreeLocalId }),
            // A saved combine pauses the worktree, which can read as active
            // work; its resume and cancel stay reachable.
            isResumable: (_workspaceLocalId: string, worktreeLocalId: string) =>
              readWorktreeDto(worktreeLocalId)?.activeCombine != null,
          }
        : undefined,
    [
      cloudGitEnabled,
      combineProjects,
      readWorktreeDto,
      worktreeCombineAvailable,
    ],
  );
  const ensureCloudWorkspaceListed = cloud.ensureWorkspaceListed;
  const landOnMovedWorktree = useCallback(
    async (
      destination: {
        readonly projectId: string;
        readonly worktreeId: string;
      },
      signal: AbortSignal,
    ): Promise<CloudAddRepositoryLanding> => {
      // Both projects changed: the source lost the worktree and the
      // destination gained it. The listing moves its browser state.
      reloadCloud();
      const workspaceLocalId = cloudWorkspaceLocalId(destination.projectId);
      if (!(await ensureCloudWorkspaceListed(workspaceLocalId)))
        return 'not-listed';
      // Its dialog was closed meanwhile: do not navigate away from the page.
      if (signal.aborted) return 'not-listed';
      setWorktreeLanding((current) => ({
        workspaceLocalId,
        worktreeLocalId: cloudWorktreeLocalId(destination.worktreeId),
        requestId: (current?.requestId ?? 0) + 1,
      }));
      return 'opened';
    },
    [ensureCloudWorkspaceListed, reloadCloud],
  );
  const addRepositoryWorktree =
    addRepositoryTarget === null
      ? undefined
      : readWorktreeDto(addRepositoryTarget.worktreeLocalId);
  const addRepositorySource =
    addRepositoryTarget === null
      ? undefined
      : combineProjects.find(
          (project) => project.localId === addRepositoryTarget.workspaceLocalId,
        );

  // The project settings' Repository tab gets Cloud Git the way Add project
  // does, and a GitHub round-trip started from it lands back on it (REG-3021).
  const repositoryCloudGitUserKey = resolveCloudGitUserKey({
    accountKey: account?.accountKey,
    cloudAgentsEnabled,
    cloudGitEnabled,
  });
  const settingsCloudGit = useMemo(
    () =>
      repositoryCloudGitUserKey === undefined
        ? undefined
        : { userId: repositoryCloudGitUserKey, webCore },
    [repositoryCloudGitUserKey, webCore],
  );
  const openRepositorySettings = useCallback(
    (workspaceId: string): void => {
      openWorkspaceSettings(
        cloudWorkspaceLocalId(workspaceId),
        CLOUD_WORKSPACE_REPOSITORY_SETTINGS_TAB,
      );
    },
    [openWorkspaceSettings],
  );
  useRepositorySettingsEntry({
    cloudGitUserKey: repositoryCloudGitUserKey,
    openRepositorySettings,
  });

  // What the Add project dialog does with a repository create's outcome
  // (REG-3021), handed over only with Cloud Git on, like `cloudGit`.
  // Closing for settings keeps the pending claim; only completion or Start
  // again releases it.
  const closeAddWorkspace = addWorkspace.close;
  const addWorkspaceCloudGit = addWorkspace.cloudGit;
  const abandonRepositoryCreate = cloud.abandonRepositoryCreate;
  const cloudRepositoryHost = useMemo(
    (): CloudRepositoryCreateHost | undefined =>
      addWorkspaceCloudGit === undefined
        ? undefined
        : {
            onSetupReady: (workspaceId) =>
              landOnWorkspace(cloudWorkspaceLocalId(workspaceId)),
            openSettings: (workspaceId) => {
              closeAddWorkspace();
              openWorkspaceSettings(
                cloudWorkspaceLocalId(workspaceId),
                CLOUD_WORKSPACE_REPOSITORY_SETTINGS_TAB,
              );
            },
            abandon: abandonRepositoryCreate,
            webCore,
          },
    [
      abandonRepositoryCreate,
      addWorkspaceCloudGit,
      closeAddWorkspace,
      landOnWorkspace,
      openWorkspaceSettings,
      webCore,
    ],
  );

  // `orgOwnerOrigin` is who opened the dialog: the account. The nudge and
  // its handoff also key on the direct computer (CAN-7433).
  const orgOwnerOrigin = JSON.stringify([
    account?.accountKey ?? null,
    account?.authGeneration ?? null,
  ]);
  const [orgOwnerDialogLifetime, setOrgOwnerDialogLifetime] = useState({
    open: addWorkspaceOpen,
    generation: 0,
  });
  if (orgOwnerDialogLifetime.open !== addWorkspaceOpen)
    setOrgOwnerDialogLifetime({
      open: addWorkspaceOpen,
      generation: orgOwnerDialogLifetime.generation + 1,
    });
  const orgOwnerDialogIdentity = JSON.stringify([
    orgOwnerOrigin,
    orgOwnerDialogLifetime.generation,
  ]);
  // The direct computer a nudge and its handoff belong to (CAN-7433): set
  // only while its leg is live and may take commands.
  const orgOwnerComputerId = remoteCommandEligible ? remote.authorityId : null;
  const orgCatalogComputer = useMemo(
    (): RemoteControlOrgProjectCatalogComputer => ({
      authorityId: orgOwnerComputerId,
      knownUnpaired: remote.pairable,
    }),
    [orgOwnerComputerId, remote.pairable],
  );
  const orgOwnerEligible =
    addWorkspaceOpen &&
    canopyOrgProjectsEnabled &&
    workspaceContext.kind === 'personal' &&
    orgOwnerComputerId !== null;
  // What `addToOrganization` checks when the member chooses, not when the
  // dialog rendered: a later dialog, computer or context refuses it.
  const orgOwnerCurrent = useRef({
    identity: orgOwnerDialogIdentity,
    computerId: orgOwnerComputerId,
    eligible: false,
    organizationIds,
  });
  useLayoutEffect(() => {
    orgOwnerCurrent.current = {
      identity: orgOwnerDialogIdentity,
      computerId: orgOwnerComputerId,
      eligible: orgOwnerEligible,
      organizationIds,
    };
    return (): void => {
      orgOwnerCurrent.current.eligible = false;
    };
  }, [
    orgOwnerComputerId,
    orgOwnerDialogIdentity,
    orgOwnerEligible,
    organizationIds,
  ]);
  const [orgAddHandoff, setOrgAddHandoff] = useState<
    (RemoteControlOrgProjectAddHandoff & { consumed?: boolean }) | null
  >(null);
  const orgAddHandoffSequence = useRef(0);
  const consumeOrgAddHandoff = useCallback((requestId: string): void => {
    // Claim the command once, but keep the catalog in its dialog until
    // close. Switching to the anchored picker would unmount the pending Add.
    setOrgAddHandoff((current) =>
      current?.requestId === requestId
        ? { ...current, consumed: true }
        : current,
    );
  }, []);
  // A handoff belongs to one open dialog under one account and computer.
  // Closing, reopening, or selecting another computer drops it: it is never
  // revived.
  useEffect(() => {
    if (!addWorkspaceOpen) return undefined;
    return (): void => setOrgAddHandoff(null);
  }, [addWorkspaceOpen, orgOwnerOrigin, remote.authorityId]);
  // The repository owner nudge (CAN-3591, CAN-7433): before a Personal clone
  // on a direct computer, ask that computer's cached organization catalog
  // which organization holds the repository. Any failure, including an older
  // desktop without the lookup, reads as no match and the clone runs as
  // submitted.
  const orgOwnerNudge = useMemo((): AddWorkspaceOrgOwnerNudge | undefined => {
    if (
      !canopyOrgProjectsEnabled ||
      workspaceContext.kind !== 'personal' ||
      orgOwnerComputerId === null
    )
      return undefined;
    const computerId = orgOwnerComputerId;
    return {
      identity: JSON.stringify([orgOwnerDialogIdentity, computerId]),
      find: (remoteUrl) =>
        workspacesClient
          .query('orgProjects.findRepositoryOwner', { remoteUrl })
          .catch((): { readonly kind: 'none' } => ({ kind: 'none' })),
      addToOrganization: (owner) => {
        // A match is advisory, not membership. `setWorkspaceContext` falls
        // back to Personal for an organization it does not know, silently, so
        // an unknown or removed one is refused here instead.
        const current = orgOwnerCurrent.current;
        if (
          !current.eligible ||
          current.identity !== orgOwnerDialogIdentity ||
          current.computerId !== computerId ||
          !current.organizationIds.includes(owner.organizationId)
        )
          return Promise.resolve(
            orgRepositoryOwnerSwitchFailure(owner.organizationName),
          );
        orgAddHandoffSequence.current += 1;
        setOrgAddHandoff({
          requestId: `org-owner-nudge-${orgAddHandoffSequence.current}`,
          organizationId: owner.organizationId,
          projectId: owner.projectId,
          authorityId: computerId,
          dialogIdentity: orgOwnerDialogIdentity,
        });
        setWorkspaceContext({
          kind: 'organization',
          organizationId: owner.organizationId,
        });
        return Promise.resolve(null);
      },
    };
  }, [
    canopyOrgProjectsEnabled,
    orgOwnerComputerId,
    orgOwnerDialogIdentity,
    setWorkspaceContext,
    workspaceContext.kind,
    workspacesClient,
  ]);
  // Handed to the catalog only while it is this dialog's: the catalog itself
  // runs it only once the rendered context is the target organization, on the
  // computer it was made for.
  const activeOrgAddHandoff =
    addWorkspaceOpen &&
    orgAddHandoff !== null &&
    workspaceContext.kind === 'organization' &&
    orgAddHandoff.organizationId === workspaceContext.organizationId &&
    orgAddHandoff.dialogIdentity === orgOwnerDialogIdentity
      ? orgAddHandoff
      : null;
  const contextOrganizationId =
    canopyOrgProjectsEnabled && workspaceContext.kind === 'organization'
      ? workspaceContext.organizationId
      : null;
  // A member skips an empty catalog, and an owner or admin is offered its
  // setup (CAN-3984). Both read the selected organization's own role and a
  // catalog read this open of the dialog made, whether or not the catalog
  // panel ever mounts. Anything unresolved keeps the catalog offered.
  const addWorkspaceRole =
    contextOrganizationId === null
      ? undefined
      : organizations.find(
          (organization) => organization.id === contextOrganizationId,
        )?.role;
  // "From my org" → Add to Cloud (REG-3091): a single-repository Code project
  // becomes a cloud repository project owned by the organization, from its
  // GitHub installation. Offered with the Cloud Git gate, like `cloudGit`.
  const repositoryWorkspaces = cloud.repositoryWorkspaces;
  const ensureWorkspaceListed = cloud.ensureWorkspaceListed;
  const orgCatalogCloudAdd = useMemo(():
    | RemoteControlOrgProjectCloudAdd
    | undefined => {
    if (addWorkspaceCloudGit === undefined || contextOrganizationId === null) {
      return undefined;
    }
    const organizationId = contextOrganizationId.toLowerCase();
    return {
      installationId: addWorkspaceGitHubInstallationId,
      copies: repositoryWorkspaces.filter(
        (workspace) =>
          workspace.ownerOrganizationId?.toLowerCase() === organizationId,
      ),
      create: async (project) => {
        if (
          project.repository === null ||
          addWorkspaceGitHubInstallationId === null
        ) {
          return {
            kind: 'failed-before-workspace',
            failure: cloudWorkspaceCreateRefusal(
              'cloud-repository-request-invalid',
            ),
          };
        }
        // No landing here: the catalog lands (`open`) only while its request
        // is still current, so a late result can't move the selection.
        return createRepositoryWorkspace({
          name: project.repository.name,
          repository: orgProjectCloudSource(
            project.repository,
            addWorkspaceGitHubInstallationId,
          ),
          ownerOrganizationId: contextOrganizationId,
        });
      },
      open: landOnWorkspace,
      // A copy another tab made is opened once this tab's list has it.
      ensureListed: ensureWorkspaceListed,
    };
  }, [
    addWorkspaceCloudGit,
    addWorkspaceGitHubInstallationId,
    contextOrganizationId,
    createRepositoryWorkspace,
    ensureWorkspaceListed,
    landOnWorkspace,
    repositoryWorkspaces,
  ]);
  const archiveCloudWorkspace = useCallback(
    (workspaceLocalId: string, mode: 'archive' | 'delete'): Promise<void> =>
      workspacesClient.command('workspace.delete', {
        workspaceId: workspaceLocalId,
        mode,
      }),
    [workspacesClient],
  );

  // Pinned below the connect-device callout, at the very bottom of the sidebar
  // — the desktop app's position for the same control, and the reference's.
  // A one-shot handoff written by another portal route (the plugins rail's
  // New Task / Advisor rows). Read after mount so the server-rendered frame
  // matches the client's; the shell applies it once.
  const [openIntent, setOpenIntent] = useState<RemoteControlOpenIntent | null>(
    null,
  );
  // Consumed once per mount and remembered in a ref: `next dev` (StrictMode)
  // mounts, unmounts, and remounts effects, and the first run already cleared
  // the key, so a second read would hand the shell `null` and drop the handoff.
  const consumedOpenIntent = useRef<RemoteControlOpenIntent | null | undefined>(
    undefined,
  );
  useEffect(() => {
    if (consumedOpenIntent.current === undefined) {
      consumedOpenIntent.current = consumeRemoteControlOpenIntent(
        CHAT_SHELL_SESSION_ID,
      );
    }
    setOpenIntent(consumedOpenIntent.current);
  }, []);
  // The computer this browser controls directly (CAN-5985): the shared
  // picker the desktop shows in a window for a paired computer, above the
  // account row. The direct notice above it explains every other state.
  const computerPicker = useMemo(
    () =>
      directComputerPicker({
        mode: remoteControlMode,
        state: direct.state,
        selection: direct.selection,
      }),
    [remoteControlMode, direct.state, direct.selection],
  );
  const selectDirect = direct.select;
  const retrySelected = direct.retry;
  // The paired computer's agent accounts under the account row (CAN-10864),
  // from the gated shell state, so they leave with the computer's leg.
  const sidebarAccountUsage = useSidebarAccountUsage({
    projection: shellState.providerUsage,
    client: remote.client,
    controls: remote.providerUsage,
    commandsDisabled: remote.commandsDisabled,
  });
  const sidebarAccountFooter = useMemo(() => {
    if (!account) return undefined;
    const accountMenu = (
      <SidebarAccountMenu
        user={account}
        billing={billing}
        ownKeysOffered={providerKeysEnabled}
        usage={sidebarAccountUsage}
      />
    );
    if (computerPicker === null) return accountMenu;
    const { current, computers } = computerPicker;
    return (
      <div className="flex w-full min-w-0 flex-col">
        <RemoteControlComputerPicker
          current={current}
          menu={{
            computers,
            checked: { deviceId: current.deviceId },
            onChoose: (deviceId) => {
              if (deviceId === null) return;
              // Choosing the computer already selected only matters to
              // reconnect it.
              if (deviceId === current.deviceId) {
                if (current.status.tone === 'failed') retrySelected();
                return;
              }
              const chosen = computers.find(
                (computer) => computer.deviceId === deviceId,
              );
              if (chosen) selectDirect({ deviceId, name: chosen.name });
            },
            onAdd: openPairing,
            stop: {
              label: stopControllingLabel(current.name),
              onSelect: () => selectDirect(null),
            },
          }}
        />
        {accountMenu}
      </div>
    );
  }, [
    account,
    billing,
    providerKeysEnabled,
    sidebarAccountUsage,
    computerPicker,
    selectDirect,
    retrySelected,
    openPairing,
  ]);
  // The directly controlled computer whose Personal projects the team flows
  // bring (CAN-7440). Both mounts render outside the composite's provider, so
  // it is passed by prop.
  const directAuthorityId = remote.authorityId;
  // Live only once this composite routes to this computer and its client.
  const directLive =
    !remote.commandsDisabled &&
    attachedRemote !== null &&
    attachedRemote.composite === workspacesClient &&
    attachedRemote.authorityId === directAuthorityId &&
    attachedRemote.client === remote.client;
  const computerProjects = useMemo(
    (): ComputerProjectSource | null =>
      directAuthorityId
        ? {
            client: workspacesClient,
            computerId: directAuthorityId,
            live: directLive,
          }
        : null,
    [workspacesClient, directAuthorityId, directLive],
  );
  // The rail's top switcher (CAN-4057). This live surface replaces the
  // baseline rail's, so it mounts its own; only one rail renders at a time.
  const sidebarContextRow = useMemo(
    () =>
      account &&
      sidebarContextSwitcherAvailable({
        orgProjectsEnabled: contextSwitcherEnabled,
      }) ? (
        <WebSidebarContextSwitcher
          organizations={organizations}
          creditsVisible={billing != null}
          accountKey={account.accountKey ?? account.email}
          computerProjects={computerProjects}
        />
      ) : undefined,
    [account, billing, contextSwitcherEnabled, organizations, computerProjects],
  );

  // The direct computer's state (D1–D5) is the explanation for that
  // computer's missing rows (CAN-5985). It replaced the Portal reconnect card,
  // removed in CAN-7433. Beyond those, the rail says when an online computer
  // waits to be paired with this browser, while the selected one connects,
  // and when its rows failed to read: never a silent empty Projects list.
  const sidebarNotice = useMemo(
    () =>
      resolveDirectSidebarNotice({
        mode: remoteControlMode,
        state: direct.state,
        selection: direct.selection,
        linkStatus,
        shellShown: remoteShellPresent,
        rowsFailed: remote.rowsFailed,
      }),
    [
      remoteControlMode,
      direct.state,
      direct.selection,
      linkStatus,
      remoteShellPresent,
      remote.rowsFailed,
    ],
  );
  // A computer that answers at once never flashes "Connecting…"; one that
  // takes longer than a slow load is offered Try again.
  const connecting = sidebarNotice?.kind === 'connecting';
  const connectingShown = useDelayedFlag(
    connecting,
    DIRECT_CONNECTING_NOTICE_DELAY_MS,
  );
  const connectingStalled = useDelayedFlag(connecting, SLOW_LOAD_NOTE_DELAY_MS);
  const directNotice = useMemo(() => {
    if (sidebarNotice?.kind !== 'connecting') return sidebarNotice;
    if (!connectingShown) return null;
    return connectingStalled
      ? { ...sidebarNotice, stalled: true }
      : sidebarNotice;
  }, [sidebarNotice, connectingShown, connectingStalled]);
  const retryDirect = direct.retry;
  const retryRows = remote.retryRows;
  const directNoticeActions = useMemo(
    () => ({
      onRetry: retryDirect,
      onPairAgain: openPairing,
      onReload: (): void => window.location.reload(),
      onRetryRows: retryRows,
      onReconnect: (): void => {
        retryDirect();
        retryRows();
      },
    }),
    [retryDirect, openPairing, retryRows],
  );
  // Pinned to the bottom of the nav rather than trailing the workspace list.
  // `SidebarSurface` renders `footerCallout` outside the scroller, so the one
  // thing that explains a withheld desktop's missing rows stays on screen
  // instead of scrolling away with the chat history it is describing.
  const sidebarFooterCallout = useMemo(
    () =>
      directNotice !== null ? (
        <DirectRemoteControlNotice
          notice={directNotice}
          actions={directNoticeActions}
        />
      ) : undefined,
    [directNotice, directNoticeActions],
  );
  // Under cloud agents the center is composer-first: a new user lands on the
  // one thing they came to do. Connect-a-device is absent from that empty
  // state (reachable from the rail's Remote Control row, the sidebar footer
  // and the add-workspace modal). An account that has never bought credits
  // sees the desktop app under the composer, as one way to run agents
  // (`FirstRunRunChoice`). With the flag off the tab is pure Remote Control
  // and keeps today's behavior exactly.
  const chatEmptyState = useMemo(
    () =>
      canOfferPairing && !cloudAgentsEnabled ? (
        <RemoteControlEmptyState
          onConnect={openPairing}
          connectIsPrimary={sidebarFooterCallout === undefined}
        />
      ) : undefined,
    [canOfferPairing, cloudAgentsEnabled, openPairing, sidebarFooterCallout],
  );

  // The cloud surface is always-on, so it — not the remote link — decides
  // whether the shell accepts commands. With the flag off the tab is pure
  // remote control and keeps the old `/portal` behavior exactly.
  const visibleStatus: RemoteControlConnectionStatus = cloudAgentsEnabled
    ? 'active'
    : remote.visibleStatus;
  const commandsDisabled = cloudAgentsEnabled ? false : remote.commandsDisabled;

  const cloudPending =
    cloudAgentsEnabled && cloud.shellState === null && cloud.error === null;
  // Each cloud chat has its own URL (REG-3030). Without cloud agents the tab is
  // Remote Control alone, whose chats keep living in the page.
  const pathname = usePathname();
  // A loaded shell settles a chat URL: owned chats come from the one listing
  // whose failure is fatal, and a shared chat the URL names is listed from
  // the server's answer (`routeSharedChat`), however much of the soft-failing
  // shared-chat discovery succeeded.
  const cloudShellLoaded = cloud.shellState !== null;
  const chatRoute = useMemo(
    () =>
      cloudAgentsEnabled
        ? {
            pathname,
            initialChatId: routeChatId ?? null,
            settled: cloudShellLoaded,
          }
        : undefined,
    [cloudAgentsEnabled, pathname, routeChatId, cloudShellLoaded],
  );
  return (
    // Seeds the responsive tier for the hydration pass only, so a phone does
    // not paint the desktop shell and then snap once `matchMedia` resolves.
    // Renders no DOM of its own: a wrapper element here would land inside the
    // `h-full`/`min-h-0` chain the composer hero centres against.
    <LayoutTierProvider tier={layoutTier}>
      <main className="flex h-full w-full flex-col">
        {/* Connection state is reported IN the sidebar now, by the presence or
          absence of the desktop's rows and the card that replaces them — not by
          a banner pinned to the far corner of the page, away from the thing it
          described. Cloud, authority-offline and credits failures, which have
          no in-tree representation, are cards in the shell's toast stack
          (`pinnedToasts`). */}
        {/* Lets E2E wait for the client's first cloud shell load, which may
            re-apply the New Task landing over an earlier row click. */}
        <div
          className="relative min-h-0 flex-1"
          data-cloud-shell-loaded={cloud.clientShellLoaded}
        >
          <RemoteControlNavigationBoundary>
            <RemoteControlClientProvider client={workspacesClient}>
              <HostMermaidExportProvider>
                <RemoteControlTranscriptReadsProvider
                  value={remote.transcriptReads}
                >
                  <WebTerminalRuntime
                    client={workspacesClient}
                    accountKey={account?.accountKey}
                    authGeneration={account?.authGeneration}
                  />
                  <RemoteRepairBridge
                    client={workspacesClient}
                    registerChatStore={remote.registerChatStore}
                    unregisterChatStore={remote.unregisterChatStore}
                    requestSemanticRepair={remote.requestSemanticRepair}
                  />
                  <SharedChatAuthorProvider
                    viewerId={viewerUserId}
                    sharedChatsById={cloud.sharedChatsById}
                    ownerSharedChatsById={cloud.ownerSharedChatsById}
                    isViewerAuthoredRequest={cloud.isViewerAuthoredRequest}
                    webCore={webCore}
                  >
                    <ModelLibraryHostProvider host={modelLibraryRecovery.host}>
                      <TranscriptPresentationProviders chatDetail={chatDetail}>
                        <FirstScreenShellStateContext.Provider
                          value={firstScreenShellState}
                        >
                          <CloudComposerWalletContext.Provider
                            value={cloudComposerWallet}
                          >
                            <DirectComposerProvider
                              client={directComposerClient}
                              secretRequestSupport={directSecretRequestSupport}
                            >
                              <WebCoreCloudChatsContext.Provider
                                value={webCoreCloudChats}
                              >
                                {/* Here, a binding no pane shows keeps its thread
                                  in the panes' chat store (CAN-7248). */}
                                {cloud.bindings}
                                <RemoteControlShell
                                  pinnedToasts={pinnedToasts}
                                  toastStore={pageToastStore}
                                  remoteControlClient={workspacesClient}
                                  sessionId={CHAT_SHELL_SESSION_ID}
                                  // The selected computer, connected or not, so
                                  // an offline one still shows its own synced
                                  // pipelines (CAN-7441).
                                  syncedInventoryRelayDeviceId={
                                    direct.selection?.deviceId ?? null
                                  }
                                  draftOwnerKey={JSON.stringify([
                                    account?.accountKey ?? 'guest',
                                    account?.authGeneration ?? 'guest',
                                  ])}
                                  recoveryScopeKey={recoveryScopeKey}
                                  remoteAuthorityId={remote.authorityId}
                                  {...(viewerUserId === undefined
                                    ? {}
                                    : { viewerUserId })}
                                  botTriggersEnabled={botTriggersEnabled}
                                  providerUsageHost={remote.providerUsage}
                                  newTaskHeading={newTaskHeading}
                                  suggestedPrompts={suggestedPrompts}
                                  resolveSuggestedPromptsForWorkspace={
                                    resolveSuggestedPromptsForWorkspace
                                  }
                                  suggestedPromptsRevision={
                                    suggestedPromptsRevision
                                  }
                                  workspaceLanding={workspaceLanding}
                                  visibleStatus={visibleStatus}
                                  remoteControlStatus={remote.visibleStatus}
                                  remoteControlCommandsDisabled={
                                    remote.commandsDisabled
                                  }
                                  commandsDisabled={commandsDisabled}
                                  state={shellState}
                                  sidebarReleaseSeed={cloud.shellState}
                                  {...(sidebarShellState === undefined
                                    ? {}
                                    : { sidebarState: sidebarShellState })}
                                  sidebarAdditionalRows={
                                    cloud.webCoreOffline ? (
                                      <SidebarOfflineRow
                                        label={CLOUD_PROJECTS_OFFLINE_LABEL}
                                        data-testid="sidebar-cloud-projects-offline"
                                      />
                                    ) : undefined
                                  }
                                  sidebarProjectsUnavailable={
                                    cloud.webCoreOffline
                                  }
                                  onTargetChange={
                                    handleRemoteControlTargetChange
                                  }
                                  subscribeChatAttention={
                                    cloud.subscribeChatAttention
                                  }
                                  {...(restoredTarget === undefined
                                    ? {}
                                    : { restoredTarget })}
                                  sidebarActivitySources={
                                    sidebarActivitySources
                                  }
                                  hydrating={cloudPending || remotePending}
                                  sessionCapabilities={
                                    remote.sessionCapabilities
                                  }
                                  scriptActions={remoteControlScriptActions}
                                  onSendCommand={sendCommand}
                                  cloudTrashEnabled={cloudTrashEnabled}
                                  // Evidence OR "we could not find out". A failing
                                  // `/api/cloud/retained` yields no evidence, and archived
                                  // WORKSPACES are reachable only from this card, so treating
                                  // the outage as an empty trash would strand them with nothing
                                  // on screen explaining why. Only a settled-empty trash hides
                                  // it (REG-2963).
                                  cloudArchivedHasItems={
                                    cloud.hasRetainedItems ||
                                    cloud.retainedEvidenceUnavailable
                                  }
                                  archivedContent={
                                    cloudTrashEnabled &&
                                    searchParams?.get('view') === 'archived' ? (
                                      <CloudArchivedPage
                                        onBack={closeCloudArchived}
                                        retainedCount={
                                          searchParams.get('workspace')
                                            ? cloud.retentionByWorkspace[
                                                cloudWorkspaceLocalId(
                                                  searchParams.get(
                                                    'workspace',
                                                  ) ?? '',
                                                )
                                              ]?.retainedChatCount
                                            : undefined
                                        }
                                        onTerminalHistoryDelete={
                                          cloud.purgeTerminalHistory
                                        }
                                        webCore={
                                          webCoreClientEnabled
                                            ? webCore
                                            : undefined
                                        }
                                      />
                                    ) : undefined
                                  }
                                  archivedScope={searchParams?.get('workspace')}
                                  onCloseArchived={closeCloudArchived}
                                  sidebarArchivedSection={
                                    cloudTrashEnabled
                                      ? (localId, { hiddenWorktreeCount }) =>
                                          localId.startsWith('cloud:ws:') ? (
                                            <CloudArchivedNavLink
                                              workspaceLocalId={localId}
                                              count={
                                                cloud.retentionByWorkspace[
                                                  localId
                                                ]?.retainedChatCount ?? 0
                                              }
                                              hiddenCount={hiddenWorktreeCount}
                                            />
                                          ) : null
                                      : undefined
                                  }
                                  // A cloud project's hidden rows wait on its
                                  // More page; the rest keep a Hidden row.
                                  sidebarHiddenWorktreesPlacement={
                                    cloudTrashEnabled
                                      ? (localId) =>
                                          localId.startsWith('cloud:ws:')
                                            ? 'more'
                                            : 'inline'
                                      : undefined
                                  }
                                  sidebarWorktreeRetentionDaysFor={(localId) =>
                                    localId.startsWith('cloud:')
                                      ? cloud.retentionByWorkspace[localId]
                                          ?.deletionRetentionDays
                                      : remote.shellState?.workspaces.find(
                                          (workspace) =>
                                            workspace.localId === localId,
                                        )?.archiveRetentionDays
                                  }
                                  sidebarShowDebugInfo={
                                    cloudAgentsEnabled
                                      ? (
                                          workspaceId,
                                          worktreeId,
                                          chatId,
                                        ): void => {
                                          setDebugInfo(
                                            cloud.captureDebugInfo(
                                              workspaceId,
                                              worktreeId,
                                              chatId,
                                              debugClientInfo,
                                            ),
                                          );
                                        }
                                      : undefined
                                  }
                                  sidebarCreateWorkspaceOverride={
                                    openAddWorkspace
                                  }
                                  // The rail's Remote Control row: the standing route to
                                  // pairing for a user whose desktop is not connected. Same
                                  // entitlement gate as the other pairing affordances here,
                                  // retired once the device is live.
                                  sidebarConnectDevice={
                                    canOfferPairing ? openPairing : undefined
                                  }
                                  sidebarWorkspaceSettingsOverride={
                                    cloudAgentsEnabled
                                      ? openWorkspaceSettings
                                      : undefined
                                  }
                                  sidebarCloudAddRepository={
                                    sidebarCloudAddRepository
                                  }
                                  worktreeLanding={worktreeLanding}
                                  sidebarTransformWorktreeMenuItems={
                                    transformCloudChatMenuItems
                                  }
                                  sidebarRenderWorktreeStatus={
                                    renderCloudChatStatus
                                  }
                                  sidebarSharedWorkspaceIds={sharedWorkspaceIds}
                                  sidebarHiddenWorktreeIds={
                                    hiddenSharedWorktreeIds
                                  }
                                  sidebarFooterCallout={sidebarFooterCallout}
                                  sidebarFooter={sidebarAccountFooter}
                                  sidebarContextRow={sidebarContextRow}
                                  // `/chat` has no site header: the sidebar owns brand, search
                                  // disclosure, Plugins, and the account from here on.
                                  sidebarOwnsChrome
                                  sidebarFrameAvailable
                                  chatEmptyState={chatEmptyState}
                                  composerFirstEmptyState={
                                    cloudAgentsEnabled &&
                                    !cloud.hasRetainedItems
                                  }
                                  handoffSendPending={newTaskHandoffSend}
                                  defaultToNewTask={cloudAgentsEnabled}
                                  chatRoute={chatRoute}
                                  // A chat URL already says what to open; a leftover handoff
                                  // from another route must not cover it with New Task.
                                  openIntent={
                                    routeChatId === undefined
                                      ? openIntent
                                      : null
                                  }
                                  workspaceProvisioning={workspaceProvisioning}
                                  newTaskComposerNotice={
                                    newTaskComposerNotice ||
                                    tryItSignIn.handoffGate ? (
                                      <>
                                        {newTaskComposerNotice}
                                        {tryItSignIn.handoffGate ? (
                                          <CloudTryItSignInNotice
                                            gate={tryItSignIn.handoffGate}
                                            onRetryContinuation={() =>
                                              tryItSignIn.retryHandoff()
                                            }
                                          />
                                        ) : null}
                                      </>
                                    ) : undefined
                                  }
                                  newTaskSuggestionsReplacement={
                                    newTaskSuggestionsReplacement
                                  }
                                  newTaskComposerReplacement={billingSetupGate}
                                  newTaskComposerNoticeHandledSubmitError={
                                    // The notice above already says why a submit is refused.
                                    cloudAgentsEnabled
                                      ? (newTaskWorktreeRefusal ??
                                        INSUFFICIENT_CREDITS_MESSAGE)
                                      : undefined
                                  }
                                  chatComposerNotice={({
                                    chatId,
                                  }): ReactNode => {
                                    // A v2 chat's typed read failure shows
                                    // here too, with its reason (CAN-6924).
                                    // An older page's shows only without it.
                                    const historyNotice =
                                      conversationHistoryNotice({
                                        loadError:
                                          cloud.conversationLoadErrorByChat[
                                            chatId
                                          ],
                                        olderError:
                                          cloud.olderPageErrorByChat[chatId],
                                        authoritative:
                                          cloud
                                            .snapshotMessagesAuthoritativeByChat[
                                            chatId
                                          ],
                                      });
                                    const historyFailed =
                                      historyNotice !== null &&
                                      !cloud.transcriptPendingChatIds.includes(
                                        chatId,
                                      ) &&
                                      historyErrorDismissedFor !== chatId;
                                    const recipientShare =
                                      cloud.sharedChatsById[chatId];
                                    const ownerShare =
                                      cloud.ownerSharedChatsById[chatId];
                                    const tryItGate =
                                      tryItSignIn.gateFor(chatId);
                                    return (
                                      <>
                                        {/* Each member takes its rank in the
                                          chat's one-notice slot here: the
                                          fragment is opaque to the panel. */}
                                        {renderWorktreeNotices(chatId)}
                                        <ComposerNoticeRank kind="wake-parked">
                                          <CloudWakeParkedNotice
                                            chatId={chatId}
                                          />
                                        </ComposerNoticeRank>
                                        {/* A v1 chat is read-only (CAN-7747). */}
                                        {cloud.v1ChatIds.some(
                                          (id) =>
                                            id === chatId ||
                                            cloudExternalIdOf(id) === chatId,
                                        ) ? null : (
                                          // Approvals aren't composer
                                          // notices: the dock and its notices
                                          // stay outside the slot, as desktop's
                                          // dock does, and show beside it.
                                          <ComposerNoticeOverlayBoundary>
                                            <CloudInteractionsDock
                                              chatId={chatId}
                                              onStopTurn={(): Promise<unknown> =>
                                                cloudSendCommand({
                                                  type: 'portal.chat.cancel',
                                                  payload: { chatId },
                                                })
                                              }
                                            />
                                          </ComposerNoticeOverlayBoundary>
                                        )}
                                        {recipientShare ? (
                                          <Notice
                                            icon={null}
                                            composerRank="chat-shared-context"
                                            data-testid={`cloud-chat-shared-context-${chatId}`}
                                          >
                                            Shared by{' '}
                                            {recipientShare.owner.name}
                                          </Notice>
                                        ) : ownerShare?.hasRecipients ? (
                                          <Notice
                                            icon={null}
                                            composerRank="chat-shared-context"
                                          >
                                            <Button
                                              type="button"
                                              variant="link"
                                              data-testid={`cloud-chat-shared-context-${chatId}`}
                                              onClick={(): void =>
                                                setShareChatId(chatId)
                                              }
                                            >
                                              Shared with{' '}
                                              {ownerShare.recipientCountExact
                                                ? ownerShare.recipientCount
                                                : `at least ${ownerShare.recipientCount}`}{' '}
                                              {ownerShare.recipientCount === 1
                                                ? 'teammate'
                                                : 'teammates'}
                                            </Button>
                                          </Notice>
                                        ) : null}
                                        {cloud.creditRecovery?.surface ===
                                          'chat' &&
                                        (cloud.creditRecovery.chatId ===
                                          chatId ||
                                          projectedShellState?.worktrees.some(
                                            (row) =>
                                              row.localId ===
                                                worktreeLocalIdOfProvisionalChatId(
                                                  chatId,
                                                ) &&
                                              `cloud:${row.cloudFirstMessage?.chatId}` ===
                                                cloud.creditRecovery?.chatId,
                                          )) ? (
                                          <ComposerNoticeRank kind="credit-recovery">
                                            <CloudCreditRecoveryNotice
                                              recovery={cloud.creditRecovery}
                                              onDismiss={
                                                cloud.dismissCreditRecovery
                                              }
                                              onFundingChanged={
                                                cloud.recheckCreditRecovery
                                              }
                                              {...chatRecoveryOwnSources(
                                                cloud.creditRecovery.chatId,
                                              )}
                                            />
                                          </ComposerNoticeRank>
                                        ) : null}
                                        {tryItGate ? (
                                          // A signed-in Try it launch's
                                          // continuation and setup notice.
                                          <ComposerNoticeRank kind="try-it-sign-in">
                                            <CloudTryItSignInNotice
                                              gate={tryItGate}
                                              onRetryContinuation={(): void =>
                                                tryItSignIn.retryContinuation(
                                                  chatId,
                                                )
                                              }
                                              {...(tryItGate.setup
                                                ? {
                                                    setup: tryItSetupPort(
                                                      chatId,
                                                      tryItGate.setup.requestId,
                                                    ),
                                                  }
                                                : {})}
                                            />
                                          </ComposerNoticeRank>
                                        ) : null}
                                        <ComposerNoticeRank kind="model-routing">
                                          <ChatModelRoutingNotice
                                            notice={cloud.modelRoutingNotice}
                                            chatId={chatId}
                                            onDismiss={
                                              cloud.clearModelRoutingNotice
                                            }
                                          />
                                        </ComposerNoticeRank>
                                        <ComposerNoticeRank kind="capabilities-pruned">
                                          <ChatCapabilityPruneNotice
                                            notice={cloud.capabilityPruneNotice}
                                            chatId={chatId}
                                            onDismiss={
                                              cloud.clearCapabilityPruneNotice
                                            }
                                          />
                                        </ComposerNoticeRank>
                                        {historyFailed &&
                                        historyNotice !== null ? (
                                          <Notice
                                            errorSource="cloud-chat-history-error"
                                            intent="destructive"
                                            composerRank="history-load-error"
                                            title="Couldn't load chat history"
                                            data-testid="cloud-chat-history-error"
                                            onDismiss={(): void => {
                                              setHistoryErrorDismissedFor(
                                                chatId,
                                              );
                                              cloud.dismissOlderPageError(
                                                chatId,
                                              );
                                            }}
                                            dismissTestId="cloud-chat-history-dismiss"
                                            actions={
                                              // A failure refused for good has
                                              // no Try again; a v2 read
                                              // retries that chat's read, an
                                              // older page that same page
                                              // (CAN-6924).
                                              historyNotice.retry ===
                                              null ? undefined : (
                                                <NoticeButton
                                                  data-testid="cloud-chat-history-retry"
                                                  onClick={
                                                    historyNotice.retry ===
                                                    'reload'
                                                      ? cloud.reload
                                                      : historyNotice.retry ===
                                                          'older'
                                                        ? (): void =>
                                                            cloud.retryOlderPage(
                                                              chatId,
                                                            )
                                                        : (): void =>
                                                            cloud.retryConversation(
                                                              chatId,
                                                            )
                                                  }
                                                >
                                                  Try again
                                                </NoticeButton>
                                              )
                                            }
                                          >
                                            {historyNotice.message}
                                          </Notice>
                                        ) : null}
                                      </>
                                    );
                                  }}
                                  onRetargetCreditRecovery={
                                    cloud.retargetCreditRecovery
                                  }
                                  chatTurnAction={({
                                    chatId,
                                    disabled,
                                    selectTarget,
                                  }): ReactNode =>
                                    offersCloudFork(cloud, chatId) ? (
                                      <CloudForkChatAction
                                        chatId={chatId}
                                        disabled={
                                          disabled ||
                                          cloud.forkPendingChatIds.some(
                                            (pendingChatId) =>
                                              cloudExternalIdOf(
                                                pendingChatId,
                                              ) === cloudExternalIdOf(chatId),
                                          )
                                        }
                                        forkChat={cloud.forkTerminalChat}
                                        selectTarget={selectTarget}
                                      />
                                    ) : null
                                  }
                                  chatTranscriptEpochById={
                                    cloud.transcriptEpochByChat
                                  }
                                  chatSnapshotMessagesAuthoritativeById={
                                    cloud.snapshotMessagesAuthoritativeByChat
                                  }
                                  isWorkspaceCommandDisabled={
                                    isWorkspaceCommandDisabled
                                  }
                                  isChatCommandDisabled={isChatCommandDisabled}
                                  isChatTranscriptPending={
                                    isChatTranscriptPending
                                  }
                                  sharedChatIds={Object.keys(
                                    cloud.sharedChatsById,
                                  ).flatMap((chatId) => [
                                    chatId,
                                    cloudExternalIdOf(chatId),
                                  ])}
                                  viewOnlySharedChatIds={Object.entries(
                                    cloud.sharedChatsById,
                                  ).flatMap(([chatId, shared]) =>
                                    shared.actor?.capabilities.includes(
                                      'PROMPT',
                                    ) !== true
                                      ? [chatId, cloudExternalIdOf(chatId)]
                                      : [],
                                  )}
                                  olderFormatChatIds={cloud.v1ChatIds.flatMap(
                                    (chatId) => [
                                      chatId,
                                      cloudExternalIdOf(chatId),
                                    ],
                                  )}
                                  accessLostSharedChatContainers={
                                    cloud.lostSharedChatContainers
                                  }
                                />
                              </WebCoreCloudChatsContext.Provider>
                            </DirectComposerProvider>
                          </CloudComposerWalletContext.Provider>
                          <RemoteControlScriptActionsReviewHost
                            controller={remoteControlScriptActions}
                          />
                        </FirstScreenShellStateContext.Provider>
                      </TranscriptPresentationProviders>
                    </ModelLibraryHostProvider>
                  </SharedChatAuthorProvider>
                </RemoteControlTranscriptReadsProvider>
              </HostMermaidExportProvider>
            </RemoteControlClientProvider>
          </RemoteControlNavigationBoundary>
        </div>
        {modelLibraryRecovery.dialog}
        {shareChatId && (
          <InviteTeammateDialog
            chatId={cloudExternalIdOf(shareChatId)}
            chatTitle={
              cloud.shellState?.chatSummaries.find(
                (summary) => summary.chatId === shareChatId,
              )?.title ?? 'Cloud chat'
            }
            organizations={shareOrganizations}
            context={canopyOrgProjectsEnabled ? workspaceContext : undefined}
            existingShareOrganizationId={
              cloud.ownerSharedChatsById[shareChatId]?.organizationId
            }
            {...(shareChatOwnerOrganizationId === null
              ? {}
              : { defaultOrganizationId: shareChatOwnerOrganizationId })}
            searchMembers={searchShareMembers}
            invite={inviteShareMember}
            loadRecipients={loadShareRecipients}
            revoke={revokeShareMember}
            onSharingChanged={cloud.reload}
            onClose={(): void => setShareChatId(null)}
          />
        )}
        {debugInfo && (
          <CloudChatDebugDialog
            key={debugInfo.capturedAt}
            info={debugInfo}
            onClose={() => setDebugInfo(null)}
          />
        )}
        {
          // Pairing is direct only (CAN-5986): the dialog opens once direct
          // Remote Control serves this page.
          pairingOpen && directPairing !== null && (
            <DirectConnectDialog
              direct={directPairing}
              onClose={() => setPairingOpen(false)}
            />
          )
        }
        {addWorkspaceOpen && (
          <AddWorkspaceOrgCatalogSession
            organizationId={contextOrganizationId}
            accountIdentity={
              account?.accountKey === undefined
                ? null
                : JSON.stringify([
                    account.accountKey,
                    account.authGeneration ?? null,
                  ])
            }
            dialogIdentity={orgOwnerDialogIdentity}
            role={addWorkspaceRole}
            onClose={addWorkspace.close}
          >
            {({
              orgCatalogKnownEmpty,
              orgCatalogOpenRevision,
              orgCatalogManagement,
              onNavigate,
            }) => (
              <AddWorkspaceDialog
                sidebarAnchor={addWorkspace.sidebarAnchor}
                onClose={addWorkspace.close}
                submissionIdentity={JSON.stringify([
                  orgOwnerDialogIdentity,
                  contextOrganizationId,
                ])}
                orgOwnerNudge={orgOwnerNudge}
                // Present only with Cloud Git on for this account; absent keeps
                // the dialog exactly as it was before Cloud Git.
                cloudGit={addWorkspace.cloudGit}
                cloudRepository={cloudRepositoryHost}
                // The flag is a kill switch, not a runtime condition: with cloud off
                // the tab is pure remote control and the destination is not offered.
                cloud={
                  cloudAgentsEnabled
                    ? { onCreate: createCloudWorkspace }
                    : undefined
                }
                blueprints={curatedBlueprints}
                sharedTemplates={sharedProjectTemplates}
                // Gated on the composite's own admission rule, not the looser
                // per-row command flag: a create dispatched while the link is merely
                // reconnecting is rejected outright, and "disabled, with the reason"
                // is the state this modal exists to show.
                device={
                  remoteCommandEligible
                    ? { onCreate: createDeviceWorkspace }
                    : // The link is not eligible YET and not ineligible either —
                      // the session fetch, the transport handshake, or this
                      // session's first `/state` is still outstanding. Reported as
                      // its own state rather than folded into "not connected",
                      // which is a verdict this render has not reached: the modal
                      // opened stating it and then, a second or two later, grew a
                      // Connect button (or went live) when the check landed.
                      //
                      // Same `remotePending` the shell's own hydration gate uses,
                      // so the tile cannot disagree with the sidebar behind it —
                      // but bounded by `REMOTE_CHECK_DEADLINE_MS`, because a
                      // verdict that never arrives is worse than a wrong one.
                      remoteChecking
                      ? { checking: true }
                      : {
                          // Pairing is the remedy offered below, so the
                          // sentence never says "reconnecting" above it.
                          unavailableReason: `${REMOTE_CONTROL_LABEL} is not connected.`,
                        }
                }
                // Not `canOfferPairing` — see `canPairFromAddWorkspace` above for
                // the state that gate hid the button in, and for why this modal is
                // the surface that departs from it while the sidebar does not.
                //
                // The dialog renders this only on an unavailable device tile, so
                // handing it over unconditionally here is not a broader offer: it
                // is the same offer, freed of a session predicate that was
                // answering a question the tile had already settled.
                //
                // Future shape: fold `onConnect` into
                // `AddWorkspaceDestinationConfig` so a reason and its remedy travel
                // together instead of being reassembled inside the dialog. Left
                // alone here because it rewrites the prop surface and every
                // `onConnectDevice=` in the dialog's suite for no behaviour gain.
                onConnectDevice={
                  canPairFromAddWorkspace ? openPairing : undefined
                }
                // A repository handoff needs the catalog mounted to finish the add.
                organization={
                  addWorkspaceOrganizationName === undefined
                    ? undefined
                    : {
                        name: addWorkspaceOrganizationName,
                        catalogHandoff: activeOrgAddHandoff,
                        catalogPolicy: {
                          role: addWorkspaceRole,
                          knownEmpty: orgCatalogKnownEmpty,
                          sessionKey: JSON.stringify([
                            orgOwnerDialogIdentity,
                            contextOrganizationId,
                          ]),
                        },
                        catalog: (selection) => (
                          <CanopyClientProvider client={workspacesClient}>
                            <RemoteControlOrgProjectCatalog
                              selection={selection}
                              organizationName={addWorkspaceOrganizationName}
                              refreshRevision={orgCatalogOpenRevision}
                              role={addWorkspaceRole}
                              catalogKnownEmpty={orgCatalogKnownEmpty}
                              management={orgCatalogManagement ?? null}
                              onNavigate={onNavigate}
                              onClose={addWorkspace.close}
                              onConnectDevice={
                                canPairFromAddWorkspace
                                  ? openPairing
                                  : undefined
                              }
                              computer={orgCatalogComputer}
                              handoff={
                                activeOrgAddHandoff?.consumed
                                  ? null
                                  : activeOrgAddHandoff
                              }
                              dialogIdentity={orgOwnerDialogIdentity}
                              onHandoffConsumed={consumeOrgAddHandoff}
                              {...(orgCatalogCloudAdd === undefined
                                ? {}
                                : { cloudAdd: orgCatalogCloudAdd })}
                            />
                          </CanopyClientProvider>
                        ),
                        githubInstallationId: addWorkspaceGitHubInstallationId,
                      }
                }
              />
            )}
          </AddWorkspaceOrgCatalogSession>
        )}
        {addRepositoryWorktree ? (
          <CloudAddRepositoryDialog
            key={addRepositoryWorktree.externalId}
            worktree={addRepositoryWorktree}
            options={
              addRepositorySource === undefined
                ? []
                : cloudWorktreeCombineOptions(
                    addRepositorySource,
                    combineProjects,
                  )
            }
            onCommitted={landOnMovedWorktree}
            onSettled={reloadCloud}
            onWorktreeRead={cloud.applyWorktreeDto}
            webCore={webCoreClientEnabled ? webCore : null}
            onClose={() =>
              // Only this dialog's own target: a newer one stays open.
              setAddRepositoryTarget((current) =>
                current === addRepositoryTarget ? null : current,
              )
            }
          />
        ) : null}
        {workspaceSettingsId && (
          <RemoteControlToastProvider store={pageToastStore}>
            <CloudWorkspaceSettingsDialog
              trashEnabled={cloudTrashEnabled}
              key={workspaceSettingsId}
              workspaceLocalId={workspaceSettingsId}
              initialTab={workspaceSettingsTab}
              cloudGit={settingsCloudGit}
              composition={
                repositoryProjects.find(
                  (project) => project.localId === workspaceSettingsId,
                )?.composition
              }
              webCore={webCore}
              computerProjects={computerProjects}
              onArchive={archiveCloudWorkspace}
              onSaved={() => {
                cloud.reload();
                setSuggestedPromptsRevision((current) => current + 1);
              }}
              onClose={() => {
                setWorkspaceSettingsId(null);
                setWorkspaceSettingsTab(undefined);
              }}
            />
          </RemoteControlToastProvider>
        )}
      </main>
    </LayoutTierProvider>
  );
}
