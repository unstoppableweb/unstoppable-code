'use client';

import { reportWebAppError } from '@/lib/web-app-error';
import { remoteControlRepositoryCloneErrorMessage } from '@canopy/protocol/remote-control/shell';
import { RemoteControlClientProvider } from '@/components/remote-control/remote-control-client-provider';
import { FilesOnlyAccessBridge } from './files-only-access-bridge';
import { PairedProjectAccessBridge } from './paired-project-access-bridge';
import {
  DEFAULT_CHAT_DETAIL,
  type ChatDetail,
} from '@canopy/protocol/chat-detail';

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
import {
  firstFilesOnlyWorktree,
  useDirectRemoteSession,
} from './use-direct-remote-control';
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
import { filesOnlyCloneReason } from '@/lib/remote-control/files-only-computer';
import { PairedChatsContext } from './paired-chat-thread';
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
const CloudTryItSignInNotice = dynamic(
  () =>
    import('./CloudTryItSignInNotice').then(
      (module) => module.CloudTryItSignInNotice,
    ),
  { ssr: false },
);
const CloudArchivedPage = dynamic(() =>
  import('./archived/cloud-archived-page').then(
    (module) => module.CloudArchivedPage,
  ),
);

const CROSS_BACKEND_REORDER = `Projects cannot be moved between ${CLOUD_BACKEND_LABEL} and ${REMOTE_CONTROL_LABEL}.`;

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

function subscribeToNothing(): () => void {
  return () => {};
}

export function canShareCloudChat(input: {
  readonly flagEnabled: boolean;
  readonly organizationCount: number;
  readonly protocolVersion: 1 | 2 | undefined;
}): boolean {
  return (
    input.flagEnabled &&
    input.organizationCount > 0 &&
    input.protocolVersion === 2
  );
}

interface AutoWorkspaceProvisionState {
  readonly status: 'pending' | 'error' | 'declined';
}

export interface ChatPageProps {
  readonly connectProviders?: ConnectProvidersOnboarding | null;
  readonly providerKeysEnabled?: boolean;
  readonly debugClientInfo?: {
    readonly environment: string | null;
    readonly build: string | null;
  };
  readonly cloudAgentsEnabled?: boolean;
  readonly cloudGitEnabled?: boolean;
  readonly webCoreClientEnabled?: boolean;
  readonly cloudDurableTerminalsEnabled?: boolean;
  readonly chatDetail?: ChatDetail;
  readonly worktreeCreationAvailable?: boolean;
  readonly worktreeCombineAvailable?: boolean;
  readonly billing?: BillingChrome | null;
  readonly account?: AccountMenuUser;
  readonly viewerUserId?: string;
  readonly botTriggersEnabled?: boolean;
  readonly remoteControlRoutes?: RemoteControlRoutes;
  readonly layoutTier?: LayoutTier;
  readonly suggestedPrompts?: readonly SuggestedPrompt[];
  readonly curatedBlueprints?: readonly CuratedBlueprintCatalogItem[];
  readonly newTaskHeading?: string;
  readonly newTaskHandoffSend?: boolean;
  readonly routeChatId?: string;
  readonly routeSharedChat?: ChatRouteSharedChat;
}

const NO_OFFLINE_AUTHORITIES: readonly never[] = [];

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

const PAIRING_HANDOFF_PARAM = 'pair';

type DeviceCloneOutcome =
  | { readonly kind: 'pending'; readonly commandId: string }
  | { readonly kind: 'completed'; readonly workspaceId: string }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'untracked' };

const NO_REMOTE_CONTROL_ROUTES: RemoteControlRoutes = { direct: false };

function RemoteControlEmptyState({
  onConnect,
  connectIsPrimary,
}: {
  onConnect: () => void;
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
  const [pageToastStore] = useState(createToastStore);
  const {
    enabled: canopyOrgProjectsEnabled,
    switcherEnabled: contextSwitcherEnabled,
    organizations,
    workspaceContext,
    setWorkspaceContext,
    selectOrganizationWhenListed,
  } = useWorkspaceContextOrganizations();
  useOrganizationHandoffEntry({
    enabled: canopyOrgProjectsEnabled,
    selectOrganizationWhenListed,
  });
  const createOwnerOrganizationId =
    canopyOrgProjectsEnabled && workspaceContext.kind === 'organization'
      ? workspaceContext.organizationId
      : null;
  const organizationIds = useMemo(
    () => organizations.map((organization) => organization.id),
    [organizations],
  );
  const brand = useBrandOptional();
  useEffect(() => preloadRemoteControlSlateEditor(), []);
  const routes: RemoteControlRoutes =
    remoteControlRoutes ?? NO_REMOTE_CONTROL_ROUTES;
  const appDirect = useSelectedDirectComputerClient();
  const direct = routes.direct ? appDirect : INACTIVE_DIRECT_REMOTE_CONTROL;
  const holdDirect = direct.hold;
  useEffect(() => holdDirect(), [holdDirect]);
  const webCore = useWebCoreConnection({
    enabled: webCoreClientEnabled && cloudAgentsEnabled,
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
  const directSelectionOwner = JSON.stringify([
    account?.accountKey,
    account?.authGeneration,
    direct.selection?.deviceId,
  ]);
  const [directSelection, setDirectSelection] = useState<{
    readonly owner: string;
    readonly target: RemoteControlSidebarTarget;
  } | null>(null);
  const directTarget =
    directSelection?.owner === directSelectionOwner
      ? directSelection.target
      : undefined;
  const directRemote = useDirectRemoteSession({
    direct,
    computer:
      remoteControlMode.kind === 'direct' ? remoteControlMode.computer : null,
    selectedCoworkChatId:
      directTarget?.kind === 'standalone-chat' &&
      !isCloudLocalId(directTarget.standaloneChatId)
        ? directTarget.standaloneChatId
        : undefined,
    selectedWorktree:
      directTarget?.kind === 'worktree' &&
      !isCloudLocalId(directTarget.workspaceLocalId) &&
      !isCloudLocalId(directTarget.worktreeLocalId)
        ? directTarget
        : undefined,
    pairable:
      remoteControlMode.kind === 'pairing' ||
      (remoteControlMode.kind === 'notice' &&
        remoteControlMode.notice.kind === 'pair_again'),
  });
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
  const directComposerClient = routes.direct ? directRemote.client : null;
  const directSecretRequestSupport: DirectSecretRequestSupport =
    !routes.direct || remoteControlMode.kind !== 'direct'
      ? 'unknown'
      : direct.client !== null && !direct.client.sendsSecretsPrivately()
        ? 'other-tab'
        : (remoteControlMode.computer.secretRequests ?? 'unknown');
  const cloudTrashEnabled = cloudAgentsEnabled;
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
  const [pairingOpen, setPairingOpen] = useState(
    () => searchParams?.get(PAIRING_HANDOFF_PARAM) === '1',
  );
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
  const addWorkspaceGitHubInstallationId =
    addWorkspaceOrganizationEntry?.githubInstallationId ?? null;
  const [workspaceSettingsId, setWorkspaceSettingsId] = useState<string | null>(
    null,
  );
  const [workspaceSettingsTab, setWorkspaceSettingsTab] = useState<
    string | undefined
  >(undefined);
  const [suggestedPromptsRevision, setSuggestedPromptsRevision] = useState(0);
  const [addRepositoryTarget, setAddRepositoryTarget] = useState<{
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  } | null>(null);
  const [worktreeLanding, setWorktreeLanding] =
    useState<RemoteControlWorktreeLanding | null>(null);
  const [workspaceLanding, setWorkspaceLanding] =
    useState<RemoteControlWorkspaceLanding | null>(null);
  const landOnWorkspace = useCallback((localId: string): void => {
    setWorkspaceLanding((current) => ({
      localId,
      requestId: (current?.requestId ?? 0) + 1,
    }));
  }, []);
  const [offlineAuthorityState, setOfflineAuthorityState] = useState<{
    readonly client: WorkspacesCanopyClient | null;
    readonly sources: readonly AuthoritySource[];
  }>({ client: null, sources: [] });
  const [remoteLinkStatus, setRemoteLinkStatus] =
    useState<RemoteControlConnectionStatus | null>(null);

  const remoteCommandEligible =
    remote.status === 'active' && remote.client !== null;

  const remoteEligibleRef = useRef(false);
  useEffect(() => {
    remoteEligibleRef.current = remoteCommandEligible;
  }, [remoteCommandEligible]);

  const cloudClient = cloud.client;
  const shellCanopyClient = useOptionalCanopyClient();
  const externalAgentsClient = shellCanopyClient?.externalAgents;
  const accountFeedbackClient = shellCanopyClient?.feedback;
  const workspacesClient = useMemo((): WorkspacesCanopyClient => {
    // eslint-disable-next-line react-hooks/refs
    const client = createWorkspacesCanopyClient({
      cloud: cloudClient,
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
      onVoiceModeError: (error: unknown) => {
        reportWebAppError(error);
      },
      externalAgents: externalAgentsClient,
      ...(accountFeedbackClient ? { feedback: accountFeedbackClient } : {}),
    });
    return client;
  }, [accountFeedbackClient, cloudClient, externalAgentsClient]);
  const remoteControlScriptActions = useRemoteControlScriptActionsController(
    workspacesClient,
    remote.authorityId ?? '',
  );
  const offlineAuthorities =
    offlineAuthorityState.client === workspacesClient
      ? offlineAuthorityState.sources
      : NO_OFFLINE_AUTHORITIES;
  const cloudError = cloud.error;
  const router = useRouter();
  const sendError = cloud.sendError;
  const clearSendError = cloud.clearSendError;
  const refreshModelLibraryOnKeyRefusal = cloud.refreshModelLibrary;
  const keyRefusal =
    sendError !== null && isProviderKeySettingsMessage(sendError)
      ? sendError
      : null;
  useEffect(() => {
    if (keyRefusal === null) return;
    clearSendFundingMemo();
    void refreshModelLibraryOnKeyRefusal().catch(() => {});
  }, [keyRefusal, refreshModelLibraryOnKeyRefusal]);
  const pinnedToasts = useMemo((): readonly PinnedToast[] => {
    const toasts: PinnedToast[] = [];
    if (cloudError) {
      toasts.push({
        id: `chat-cloud-error:${cloudError}`,
        type: 'error',
        message: `Cloud projects failed to load: ${cloudError}`,
        testId: 'chat-cloud-error',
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

  useEffect(() => {
    workspacesClient.setWebCore(webCore);
    return () => workspacesClient.setWebCore(null);
  }, [workspacesClient, webCore]);

  const linkStatus =
    remote.client !== null ? (remoteLinkStatus ?? 'pending') : remote.status;
  const remoteTransportPending =
    remote.client !== null && linkStatus === 'pending';
  const canOfferPairing = remote.available && remote.pairable;
  const canPairFromAddWorkspace = remote.available;

  const remoteLeg = useMemo(
    (): RemoteControlLeg => ({
      linkStatus,
      shellState: remote.shellState,
    }),
    [linkStatus, remote.shellState],
  );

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
    () => mergeChatShellStates(cloudShellState, remoteLeg),
    [cloudShellState, remoteLeg],
  );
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
  const remoteShellPresent = admitRemoteControlLeg(remoteLeg) !== null;
  const idLessFallback = idLessChatCommandFallback({
    cloudAgentsEnabled,
    remoteShellPresent,
    remoteRowsRead: remote.rowsRead,
  });
  const sidebarActivitySources =
    useMemo((): readonly ContextActivitySource[] => {
      const sources: ContextActivitySource[] = [];
      if (cloudShellState !== null && cloud.error === null)
        sources.push('cloud');
      if (remoteShellPresent && remote.rowsRead) sources.push('remote-control');
      return sources;
    }, [cloudShellState, cloud.error, remoteShellPresent, remote.rowsRead]);
  const [chatTabCommandSequencer] = useState(createChatTabCommandSequencer);
  const sendCommand = useCallback(
    (request: {
      type: string;
      target?: Record<string, string | undefined>;
      payload: unknown;
    }): Promise<SubmitBrowserRemoteControlCommandResponse> => {
      const route = resolveChatCommandRoute(request, { idLessFallback });
      if (route === 'cross-section') {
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
        declined: result.result?.declined === true,
        workspaceExternalId:
          typeof workspaceId === 'string' ? workspaceId : null,
      };
    },
    [sendCommand, createOwnerOrganizationId],
  );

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

  const remotePending =
    remote.loading ||
    remoteTransportPending ||
    (remote.shellState !== null && !remote.hydrated);

  const [remoteCheckTimedOut, setRemoteCheckTimedOut] = useState(false);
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

  const provisionWorkspaceCount =
    cloud.shellState === null || remotePending
      ? null
      : shellState.workspaces.filter(
          (workspace) => workspace.sharedFrom !== true,
        ).length;
  const [provisionState, setProvisionState] =
    useState<AutoWorkspaceProvisionState | null>(() =>
      cloudAgentsEnabled &&
      provisionWorkspaceCount === 0 &&
      !cloud.hasRetainedItems
        ? { status: 'pending' }
        : null,
    );
  const autoProvisionStartedRef = useRef(false);
  const provisionInFlightRef = useRef(false);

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
    try {
      const { error, declined } = await sendCreateWorkspace(
        DEFAULT_WORKSPACE_NAME,
        { firstWorkspaceOnly: true },
      );
      if (!mountedRef.current) return;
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

  const [autoProvisionDecision, setAutoProvisionDecision] = useState<
    'provision' | 'skip' | null
  >(null);
  if (
    autoProvisionDecision === null &&
    cloudAgentsEnabled &&
    provisionWorkspaceCount !== null
  ) {
    const provision = provisionWorkspaceCount === 0 && !cloud.hasRetainedItems;
    setAutoProvisionDecision(provision ? 'provision' : 'skip');
    if (provision) setProvisionState({ status: 'pending' });
  }
  useEffect(() => {
    if (autoProvisionDecision !== 'provision') return;
    if (autoProvisionStartedRef.current) return;
    autoProvisionStartedRef.current = true;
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

  const watchPendingCloneScripts = usePendingCloneScriptActions(
    remoteControlScriptActions.track,
    remote.shellState,
  );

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
  const createDeviceWorkspace = useCallback(
    async (remoteUrl: string): Promise<string | null> => {
      const outcome = await submitDeviceClone(remoteUrl);
      return outcome.kind === 'failed' ? outcome.message : null;
    },
    [submitDeviceClone],
  );

  const openPairing = useCallback((): void => setPairingOpen(true), []);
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

  const remoteCommandsDisabled = remote.commandsDisabled;
  const sharedWorkspaceIds = useMemo(
    () => new Set(cloud.sharedWorkspaceIds),
    [cloud.sharedWorkspaceIds],
  );
  const accountKey = account?.accountKey;
  const cloudRowsPending = cloud.shellState === null;
  const cloudWorkspaceRows = cloud.shellState?.workspaces;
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
  const [targetWorkspaceLocalId, setTargetWorkspaceLocalId] = useState<
    string | undefined
  >(undefined);
  const [newTaskWorkspaceLocalId, setNewTaskWorkspaceLocalId] = useState<
    string | undefined
  >(undefined);
  const noticeWorkspaceLocalId =
    newTaskWorkspaceLocalId ?? targetWorkspaceLocalId;
  const handleRemoteControlTargetChange = useCallback(
    (target: RemoteControlSidebarTarget): void => {
      mirrorChatSelectionSoon(accountKey, target);
      setDirectSelection((current) =>
        current?.owner === directSelectionOwner && current.target === target
          ? current
          : { owner: directSelectionOwner, target },
      );
      const workspaceLocalId =
        target.kind === 'workspace' || target.kind === 'worktree'
          ? target.workspaceLocalId
          : undefined;
      setTargetWorkspaceLocalId(workspaceLocalId);
      if (workspaceLocalId === undefined && cloudRowsPending) return;
      const next = cloudModelCatalogOwnerOf(
        workspaceLocalId,
        sharedCloudRowOf(workspaceLocalId),
      );
      setShellCloudModelOwner((current) =>
        isSameCloudModelCatalogOwner(current, next) ? current : next,
      );
    },
    [accountKey, cloudRowsPending, directSelectionOwner, sharedCloudRowOf],
  );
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
  const newTaskWorktreeRefusal =
    noticeWorkspaceLocalId === undefined ||
    !worktreeCreationUnavailableWorkspaceIds.has(noticeWorkspaceLocalId)
      ? null
      : cloudGitEnabled && worktreeCreationAvailable
        ? CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE
        : CLOUD_WORKTREE_CREATION_UNAVAILABLE_MESSAGE;
  const creditRecovery = cloud.creditRecovery;
  const dismissCreditRecovery = cloud.dismissCreditRecovery;
  const recheckCreditRecovery = cloud.recheckCreditRecovery;
  const projectArchiveBlock = cloud.projectArchiveBlock;
  const worktreeLifecycle = cloud.worktreeLifecycle;
  const retryHeldFirstMessage = cloud.retryHeldFirstMessage;
  const modelGatewayNotice = cloud.modelGatewayNotice;
  const renderProjectArchiveBlock = useCallback(
    (workspaceLocalId: string | undefined): ReactNode =>
      projectArchiveBlock !== null &&
      projectArchiveBlock.workspaceLocalId === workspaceLocalId ? (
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
  const projectedShellState = cloud.shellState;
  const worktreeAttention = cloud.worktreeAttention;
  const refreshCatalogOnKeyChange = cloud.refreshModelLibrary;
  const refreshCatalogAfterKeyChange = useCallback((): void => {
    void refreshCatalogOnKeyChange().catch(() => {});
  }, [refreshCatalogOnKeyChange]);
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
                        ...heldFirstMessageModel(
                          `cloud:${heldFirstMessage.chatId}`,
                        ),
                        onKeyConnected: refreshCatalogAfterKeyChange,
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
  const firstRunTargetIsPersonal =
    targetWorkspaceLocalId === undefined
      ? createOwnerOrganizationId === null
      : isCloudLocalId(targetWorkspaceLocalId) &&
        cloudComposerWallet?.isPersonalWorkspace(targetWorkspaceLocalId) ===
          true;
  const firstRunWallet = useSidebarAiCreditsBalance(
    cloudAgentsEnabled && composerWalletIdentity !== null
      ? { kind: 'personal' }
      : null,
    composerWalletIdentity ?? '',
    { eager: true },
  );
  const firstRunWalletEmpty =
    firstRunWallet.rawCredits !== null && firstRunWallet.rawCredits <= 0;
  const newTaskFundingHold = useSendFundingHold('new-task');
  const pendingOwnModelRef = useRef<PaidSendOwnSource | null>(null);
  const refreshModelLibrary = cloud.refreshModelLibrary;
  const handleOwnSourceConnected = useCallback(
    (source: PaidSendOwnSource): void => {
      pendingOwnModelRef.current = source;
      void refreshModelLibrary().catch(() => {});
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
        moveToModel: async (model) => {
          const moved = await moveCloudChatToModel(
            { chatId, workspaceLocalId, worktreeLocalId },
            model,
          );
          if (moved) {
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
  if (
    !landingSendSeen &&
    (newTaskFundingHold !== null || pendingSignInSend === true)
  )
    setLandingSendSeen(true);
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
    eligible:
      cloudAgentsEnabled &&
      firstRunTargetIsPersonal &&
      pendingSignInSend === false &&
      !landingSendSeen &&
      newTaskFundingHold === null &&
      !billingGateShown,
    creditsBalance: firstRunCreditsBalance,
    onSourceConnected: handleOwnSourceConnected,
    onSourceRemoved: refreshCatalogAfterKeyChange,
  });
  const hasCloudChat = (cloud.shellState?.chatSummaries.length ?? 0) > 0;
  const finishConnectProviders = connectProvidersCard.finish;
  useEffect(() => {
    if (hasCloudChat) finishConnectProviders();
  }, [finishConnectProviders, hasCloudChat]);
  const firstRunRunChoice = useFirstRunRunChoice(
    cloudAgentsEnabled &&
      firstRunWalletEmpty &&
      firstRunTargetIsPersonal &&
      !landingSendSeen &&
      newTaskFundingHold === null &&
      connectProvidersCard.node === undefined &&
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
    const projectNotice = renderProjectArchiveBlock(noticeWorkspaceLocalId);
    if (projectNotice !== null) return projectNotice;
    const executionRefusal =
      noticeWorkspaceLocalId !== undefined &&
      executionUnavailableWorkspaceIds.has(noticeWorkspaceLocalId)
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
    noticeWorkspaceLocalId,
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
      reloadCloud();
      const workspaceLocalId = cloudWorkspaceLocalId(destination.projectId);
      if (!(await ensureCloudWorkspaceListed(workspaceLocalId)))
        return 'not-listed';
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
  const filesOnlyReason = filesOnlyCloneReason(
    remote.client,
    direct.selection?.name,
  );
  const cloneEligible = remoteCommandEligible && filesOnlyReason === undefined;
  const orgOwnerComputerId = cloneEligible ? remote.authorityId : null;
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
    setOrgAddHandoff((current) =>
      current?.requestId === requestId
        ? { ...current, consumed: true }
        : current,
    );
  }, []);
  useEffect(() => {
    if (!addWorkspaceOpen) return undefined;
    return (): void => setOrgAddHandoff(null);
  }, [addWorkspaceOpen, orgOwnerOrigin, remote.authorityId]);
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
  const addWorkspaceRole =
    contextOrganizationId === null
      ? undefined
      : organizations.find(
          (organization) => organization.id === contextOrganizationId,
        )?.role;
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

  const [openIntent, setOpenIntent] = useState<RemoteControlOpenIntent | null>(
    null,
  );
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
  const directAuthorityId = remote.authorityId;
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

  const sidebarNotice = useMemo(
    () =>
      resolveDirectSidebarNotice({
        mode: remoteControlMode,
        state: direct.state,
        selection: direct.selection,
        closedComputers: direct.closedComputers,
        linkStatus,
        shellShown: remoteShellPresent,
        rowsFailed: remote.rowsFailed,
        chatsPending: remote.pairedChatsPending === true,
      }),
    [
      remoteControlMode,
      direct.state,
      direct.selection,
      direct.closedComputers,
      linkStatus,
      remoteShellPresent,
      remote.rowsFailed,
      remote.pairedChatsPending,
    ],
  );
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
  const closeDirectComputer = direct.closeSelected;
  const retryRows = remote.retryRows;
  const selectedFilesOnly = direct.state?.computers.find(
    (computer) => computer.deviceId === direct.selection?.deviceId,
  )?.filesOnly;
  const openComputerFiles = useMemo((): (() => void) | undefined => {
    const landing = firstFilesOnlyWorktree(selectedFilesOnly);
    if (landing === null) return undefined;
    return (): void => {
      setWorkspaceContext({ kind: 'personal' });
      setWorktreeLanding((current) => ({
        ...landing,
        requestId: (current?.requestId ?? 0) + 1,
      }));
    };
  }, [selectedFilesOnly, setWorkspaceContext]);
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
      onCloseComputer: closeDirectComputer,
      onOpenFiles: openComputerFiles,
    }),
    [
      retryDirect,
      openPairing,
      retryRows,
      closeDirectComputer,
      openComputerFiles,
    ],
  );
  const organizationSelected = workspaceContext.kind === 'organization';
  const sharesChats = remote.pairedChats?.sharesChats === true;
  const sidebarFooterCallout = useMemo(
    () =>
      directNotice !== null ? (
        <DirectRemoteControlNotice
          notice={directNotice}
          actions={directNoticeActions}
          organizationSelected={organizationSelected}
          sharesChats={sharesChats}
        />
      ) : undefined,
    [directNotice, directNoticeActions, organizationSelected, sharesChats],
  );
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

  const visibleStatus: RemoteControlConnectionStatus = cloudAgentsEnabled
    ? 'active'
    : remote.visibleStatus;
  const commandsDisabled = cloudAgentsEnabled ? false : remote.commandsDisabled;

  const cloudPending =
    cloudAgentsEnabled && cloud.shellState === null && cloud.error === null;
  const pathname = usePathname();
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
    <LayoutTierProvider tier={layoutTier}>
      <main className="flex h-full w-full flex-col">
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
                  <FilesOnlyAccessBridge
                    state={direct.state}
                    selection={direct.selection}
                    attached={directLive}
                    roots={remote.filesOnlyRoots}
                  />
                  <PairedProjectAccessBridge
                    state={direct.state}
                    deviceId={direct.selection?.deviceId}
                    projects={
                      directLive && remote.filesOnlyRoots === undefined
                        ? remote.shellState?.workspaces
                        : undefined
                    }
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
                                <PairedChatsContext.Provider
                                  value={remote.pairedChats ?? null}
                                >
                                  {cloud.bindings}
                                  <RemoteControlShell
                                    pinnedToasts={pinnedToasts}
                                    toastStore={pageToastStore}
                                    remoteControlClient={workspacesClient}
                                    sessionId={CHAT_SHELL_SESSION_ID}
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
                                    cloudArchivedHasItems={
                                      cloud.hasRetainedItems ||
                                      cloud.retainedEvidenceUnavailable
                                    }
                                    archivedContent={
                                      cloudTrashEnabled &&
                                      searchParams?.get('view') ===
                                        'archived' ? (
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
                                    archivedScope={searchParams?.get(
                                      'workspace',
                                    )}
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
                                                hiddenCount={
                                                  hiddenWorktreeCount
                                                }
                                              />
                                            ) : null
                                        : undefined
                                    }
                                    sidebarHiddenWorktreesPlacement={
                                      cloudTrashEnabled
                                        ? (localId) =>
                                            localId.startsWith('cloud:ws:')
                                              ? 'more'
                                              : 'inline'
                                        : undefined
                                    }
                                    sidebarWorktreeRetentionDaysFor={(
                                      localId,
                                    ) =>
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
                                    sidebarSharedWorkspaceIds={
                                      sharedWorkspaceIds
                                    }
                                    sidebarHiddenWorktreeIds={
                                      hiddenSharedWorktreeIds
                                    }
                                    sidebarFooterCallout={sidebarFooterCallout}
                                    sidebarFooter={sidebarAccountFooter}
                                    sidebarContextRow={sidebarContextRow}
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
                                    openIntent={
                                      routeChatId === undefined
                                        ? openIntent
                                        : null
                                    }
                                    workspaceProvisioning={
                                      workspaceProvisioning
                                    }
                                    onNewTaskWorkspaceChange={
                                      setNewTaskWorkspaceLocalId
                                    }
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
                                    newTaskComposerReplacement={
                                      billingSetupGate
                                    }
                                    newTaskComposerNoticeHandledSubmitError={
                                      cloudAgentsEnabled
                                        ? (newTaskWorktreeRefusal ??
                                          INSUFFICIENT_CREDITS_MESSAGE)
                                        : undefined
                                    }
                                    chatComposerNotice={({
                                      chatId,
                                    }): ReactNode => {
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
                                          {renderWorktreeNotices(chatId)}
                                          <ComposerNoticeRank kind="wake-parked">
                                            <CloudWakeParkedNotice
                                              chatId={chatId}
                                            />
                                          </ComposerNoticeRank>
                                          {cloud.v1ChatIds.some(
                                            (id) =>
                                              id === chatId ||
                                              cloudExternalIdOf(id) === chatId,
                                          ) ? null : (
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
                                                        tryItGate.setup
                                                          .requestId,
                                                      ),
                                                    }
                                                  : {})}
                                              />
                                            </ComposerNoticeRank>
                                          ) : null}
                                          <ComposerNoticeRank kind="capabilities-pruned">
                                            <ChatCapabilityPruneNotice
                                              notice={
                                                cloud.capabilityPruneNotice
                                              }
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
                                    isChatCommandDisabled={
                                      isChatCommandDisabled
                                    }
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
                                </PairedChatsContext.Provider>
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
        {pairingOpen && directPairing !== null && (
          <DirectConnectDialog
            direct={directPairing}
            onClose={() => setPairingOpen(false)}
            selectedDeviceId={direct.selection?.deviceId}
            onOpenFiles={openComputerFiles}
          />
        )}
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
                cloudGit={addWorkspace.cloudGit}
                cloudRepository={cloudRepositoryHost}
                cloud={
                  cloudAgentsEnabled
                    ? { onCreate: createCloudWorkspace }
                    : undefined
                }
                blueprints={curatedBlueprints}
                sharedTemplates={sharedProjectTemplates}
                device={
                  cloneEligible
                    ? { onCreate: createDeviceWorkspace }
                    : remoteChecking
                      ? { checking: true }
                      : {
                          unavailableReason: `${REMOTE_CONTROL_LABEL} is not connected.`,
                          ...(filesOnlyReason ? { filesOnlyReason } : {}),
                        }
                }
                onConnectDevice={
                  canPairFromAddWorkspace ? openPairing : undefined
                }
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
