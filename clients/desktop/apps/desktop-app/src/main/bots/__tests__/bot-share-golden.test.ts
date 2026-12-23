/**
 * @jest-environment-options {"releaseFinishedTests": true}
 *
 * Bot sharing goldens, split from bot-proposals-golden (CAN-9918): sharing
 * a Bot's reviewed version (CAN-9525), adding a shared Bot (CAN-9527), sharing
 * its routines (CAN-9528), and installing the skills and plugins it needs
 * (CAN-9774).
 *
 * The opt-in above (CAN-9907): many cases here load main's modules afresh,
 * and real timers those modules arm, such as a 60 s one, kept each loaded
 * set until the file ended, so the file outgrew CI's 6 GB worker heap.
 */
import type * as MutationPeer from '../../plugins/__tests__/plugin-mutation-peer';
jest.mock('../../lib/daemon-plugin-mutation-route', () =>
  jest
    .requireActual<
      typeof MutationPeer
    >('../../plugins/__tests__/plugin-mutation-peer')
    .pluginMutationPeer(),
);
import { registerDaemonHelperRouteSuite } from '../../helper-runs/__tests__/daemon-helper-run-suite';
import { registerPluginImportInstallSuite } from './plugin-import-install-golden-suite';
import {
  DIGEST_WORKFLOW,
  catalogLoads,
  forgetDoMock,
  gate,
  mainShare,
  shareSchedules,
  sharedChat,
  sharedWorkflowAction,
  storage,
} from './bot-proposals-golden-fixtures';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BotShareIncludedList,
  SHARED_BOT_PREVIEW_COPY,
  SharedBotPluginList,
  sharedBotNeedsReview,
  SharedBotTurnOnRoutines,
  SharedBotWorkflowRoutineList,
} from '@canopy/ui-app/bots';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type {
  CollectionIndexEntry,
  SharedCollectionSummary,
} from '@canopy/protocol/collections';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { buildUnifiedPluginEntries } from '@canopy/ui-app/capability/unifiedPluginEntries';
import {
  loadPublicCollectionFreshness,
  parsePublicCollectionFreshness,
  publicCollectionFreshnessKey,
  publicCollectionFreshnessRequests,
} from '@canopy/ui-app/capability/publicCollectionShareFreshness';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os, { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import { BotHomeUnavailableError, getBotHomeService } from '../bot-home';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { getCustomBotSettingsFilePath } from '../../lib/paths';
import { projectIdForBotId, type BotId } from '@canopy/protocol/chat-targets';
import {
  BotAgentGlyphSchema,
  BotRecordSchema,
  CapabilitySetupShareablePluginRefSchema,
  CapabilitySetupUnpinnedShareablePluginRefSchema,
  CatalogProjectSetupItemSchema,
  CatalogShareablePluginRefSchema,
  type BotRecord,
  type CatalogProjectSetupItem,
  type BotSharedUpdateReviewResult,
} from '@canopy/protocol/canopy-core';
import type { OrganizationInstallDeps } from '../../organization-capabilities/install';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  IPC_CHANNELS,
  type ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { getBotRegistryStore } from '../store-runtime';
import type * as PublicShareClient from '../../canopy-cloud/public-share-client';
import type * as CollectionMutations from '../../collections/collection-mutations';
import type * as CollectionMutationPorts from '../../collections/collection-mutation-ports';
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import {
  BotShareContents,
  botShareCanShare,
  botShareIncludedSummary,
  botShareProblems,
  BotSharePreviewBody,
  SHARE_EVERYTHING,
} from '@canopy/ui-app/bots';
import { collapsePeopleRows } from '@canopy/ui-app/sharing';
import {
  shareLandingErrorCopy,
  shareLandingRecoveryAction,
  shareLandingRecoveryActionLabel,
  shareUpdateRequiredCopy,
} from '@canopy/ui-app/sharing/share-install-copy';
import {
  parseDesktopShareDeepLink,
  parseDesktopShareUpdateRequiredDeepLink,
} from '@canopy/protocol/share-deep-link';
import {
  handleDeepLinkUrl,
  notifyDeepLinkStartupUnlocked,
  resetDeepLinkServiceForTests,
  setDeepLinkSender,
} from '../../deep-link/deep-link-service';
import {
  deliverDeepLink,
  type DesktopNavigationDeepLink,
} from '../../deep-link/deep-link-delivery';
import {
  applyBotShareFixes,
  botShareFixableLines,
  parseBotJobSuggestion,
  screenSharedBotContent,
} from '@canopy/protocol/bots';
import { EventEmitter } from 'node:events';
import type * as BotShareFixRoute from '../../ipc/bot-share-fix';
import type * as JobSuggestion from '../job-suggestion';
import type * as BotJobSuggestionRoute from '../../ipc/bot-job-suggestion';
import type * as AvatarGeneration from '../avatar-generation';
import type * as ShareFix from '../share-fix';
import type * as SlackRelevance from '../slack-relevance-triage';
import type {
  HelperRouteLease,
  StructuredHelperOutcome,
  StructuredHelperRequest,
} from '@canopy/core-runtime/node/agent/helpers';
import type * as ClaudeStructuredHelperQuery from '@canopy/execution-engine/node/lib/claude-structured-helper-query';
import type * as ConnectorReadHelperLaunch from '@canopy/execution-engine/node/lib/connector-read-helper-launch';
import type * as GmailTriggerPoll from '../gmail-trigger-poll-helper';
import type * as GmailTriggerReader from '../gmail-trigger-reader';
import type * as StructuredHelperPorts from '../../helper-runs/structured-helper-ports';
import { isRecord } from '../../lib/type-guards';
import type * as SlackAgentTriage from '../slack-agent-triage';
import type * as DeepLinkModule from '../../ipc/deep-link';
import type * as DaemonAgentSharingRoute from '../../canopy-runtime/daemon-agent-sharing-route';
import type * as CoreClient from '@canopy/core-client';
import {
  AgentSharingHostError,
  toAgentSharingOperationError,
} from '@canopy/core-runtime/node/agent/sharing';
import {
  SHARED_BOT_WORKFLOW_HASH_MESSAGE,
  SHARED_BOT_WORKFLOW_INPUT_NAME_MESSAGE,
  SHARED_BOT_WORKFLOW_STEPS,
  SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE,
} from '@canopy/pipeline-interop/shared-bot-workflow-routine';
import {
  CORE_COWORK_CHAT_PROJECT_QUERY_DEFINITIONS,
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR } from '@canopy/pipeline-interop/automation-target';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import type { ShareListedActivity } from '../share/bot-routines-share';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';
import type { BotCreateResponse } from '@canopy/desktop-shared/lib/bot-proposals';
import {
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  reviewedPluginRevision,
  SHARED_PLUGIN_READER_VERSION_HEADER,
  withReviewedRevision,
  type PinnedShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import {
  validateSharedWorkspaceTemplateDocument,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol/workspace-templates';
import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import {
  equivalentShareablePluginRefKeys,
  pluginShareableRefKeys,
  sharedPluginMatches,
} from '@canopy/execution-engine/plugin-refs';
import { resolvePortableRefsFromDataRoot } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-storage';
import { resolveReviewedTemplatePluginPins } from '@canopy/core-runtime/node/workspace/cowork-template-share';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  sharedMarketplaceGuardArgs,
  sharedMarketplaceGuardNames,
  spawnedMarketplaceGuardNames,
} from '@canopy/execution-engine/node/plugins/catalog-read-health';
import type * as MainShareImport from '../share/main-bot-share-import';
import type * as MainBotUpdate from '../share/main-bot-update';
import type * as CanopyCloudClient from '../../canopy-cloud/client';
import type * as CanopyServerClient from '../../plugins/canopy-server-client';
import type * as ResourceContextModule from '../../lib/resource-context';
import type * as AgentModels from '../../ipc/agent-models';
import type * as PluginResolver from '../../plugins/plugin-resolver';
import type * as PluginResolution from '../../plugins/shareable-plugin-resolution';
import type * as PluginService from '../../plugins/plugin-service';
import type * as PluginCatalogStore from '../../plugins/plugin-catalog-store';
import type * as PluginCopyProviderEvidence from '../../plugins/plugin-copy-provider-evidence';
import type * as PluginHandlers from '../../plugins/plugin-handlers';
import type * as PluginWriteRoute from '../../lib/daemon-plugin-write-route';
import type * as SharedImportPortModule from '../../app-advisor/shared-import-port';
import type { SharedImportPort } from '@canopy/desktop-shared/lib/shared-import/port';
import { installSharedPluginRefWithOutcome } from '@canopy/desktop-shared/lib/shared-import/public-share-plugin-install';
import { importSharedMarketplacePlugin } from '@canopy/desktop-shared/lib/shared-import/shared-plugin-marketplace-import';
import {
  resolveSharedCollectionImport,
  summarizeSharedCollectionInstall,
} from '@canopy/desktop-shared/lib/shared-import/shared-collection-import';
import type * as SkillInstaller from '../../skills/installer';
import type * as SkillService from '../../skills/skill-service';
import type * as RemoteInstall from '@canopy/protocol/plugins/remote-install';
import type * as TemplateImport from '../../plugins/workspace-template-import';
import type * as TemplateAuthoring from '../../plugins/workspace-template-authoring';
import type * as AutomationInstall from '../../automations/shared-automation-install';
import type * as ArchivedContainerRetention from '../../lib/archived-container-retention';
import type * as AtomicFile from '../../lib/atomic-file';
import {
  createSharedBotImporter,
  type FetchedSharedBot,
  type ImportReceipt,
  type PendingImport,
  type SharedBotImportDependencies,
  type SharedBotPluginSelection,
} from '../share/import-shared-bot';
import type {
  SharedBotRoutineCreate,
  SharedBotRoutineKey,
} from '../share/bot-routines-install';
import { localPromptModelFields } from '@canopy/desktop-shared/lib/automation-install';
import { sharedRoutineCreateRequest } from '../share/bot-routines-install';
import {
  applySharedBotUpdate,
  type CopyIdentity,
  type SharedBotApplyDependencies,
  type SharedBotUpdateTarget,
} from '../share/bot-update-apply';
import { createSharedBotUpdateChecker } from '../share/bot-update';
import { provenance } from '../share/import-shared-bot';
import type * as SharedBotUpdateLogicLazy from '../share/shared-bot-update-logic-lazy';
import type * as SharedBotUpdateLogic from '../share/shared-bot-update-logic';

// No case reads diagnostics. The real service loads preferences and leaves
// daemon listeners holding module graphs after an isolated load ends.
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordSessionDiagnostic: (): void => undefined,
  }),
  peekObservabilityService: (): null => null,
}));

// CAN-10050: main loads the shared-Bot update logic from its built leaf;
// here the same loader reads the leaf's source instead.
const mockLoadSharedBotUpdateLogic = jest.fn(() =>
  jest.requireActual<typeof SharedBotUpdateLogic>(
    '../share/shared-bot-update-logic',
  ),
);
jest.mock('../share/shared-bot-update-logic-lazy', (): object => {
  const actual = jest.requireActual<typeof SharedBotUpdateLogicLazy>(
    '../share/shared-bot-update-logic-lazy',
  );
  return {
    ...actual,
    sharedBotUpdateLogic: actual.lazySharedBotUpdateLogic(() =>
      mockLoadSharedBotUpdateLogic(),
    ),
  };
});
import {
  SHARED_WORKFLOW_OWNER,
  sharedWorkflowPipelineId,
  type StoredSharedWorkflow,
} from '../share/bot-workflow-routine-install';
import type { AutomationCreateRequest } from '@canopy/desktop-shared/types';
import type { IpcMainInvokeEvent } from 'electron';
import {
  botSharePath,
  parseSharedBotReaderVersion,
  readSharedBotDocumentFor,
  serializeSharedBotForHash,
  sharedBotIdForCreateKey,
  SHARED_BOT_CREATE_STOPPED_CODE,
  SHARED_BOT_DOCUMENT_VERSION,
  SHARED_BOT_READER_VERSION,
  SHARED_BOT_READER_VERSION_HEADER,
  SHARED_BOT_TOO_LARGE_ERROR,
  type SharedBotDetail,
  type SharedBotDocument,
  type SharedBotPublicShareInfo,
  validateSharedBotDocument,
} from '@canopy/protocol/bots';
import {
  sharedBotAddChoice,
  type BotShareImportRequest,
  type BotShareImportResponse,
  type BotShareInspectImportResponse,
  type BotShareState,
  type BotSharePublishResponse,
  type BotShareStopResponse,
  type SharedBotPluginOutcome,
  type SharedBotSource,
} from '@canopy/desktop-shared/lib/bot-share';
import { buildSync } from 'esbuild';
import {
  createBotShareHandlers as createCoreBotShareHandlers,
  type BotShareErrorClasses,
  type BotShareHandlerDependencies as CoreBotShareHandlerDependencies,
  type BotShareHandlers as CoreBotShareHandlers,
} from '@canopy/core-runtime/node/bots/share/handlers';
import { registerBotShareImportHandlers } from '../../ipc/bot-share-lazy';
import { createBotSettingsHandlers } from '../../ipc/bot-settings';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import {
  REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX,
  REMOTE_DEVICE_PRINCIPAL_PREFIX,
} from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { writeBotArchiveForIpc } from '../../ipc/bots-registry';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { BOT_GRANTS } from '@canopy/protocol/canopy-core/core';
import { getBotVisibility } from '../visibility';
import { createBotArchiveService } from '../archive';
import {
  BotDeleteError,
  createBotDeletionService,
  type BotDeletionService,
} from '../deletion';
import {
  BotShareNotAllowedError,
  BotShareSettingsUnreadableError,
  buildSharedBotDocument,
  type BuildSharedBotDocumentDependencies,
  type BuiltSharedBotDocument,
  type SharedBotInclude,
} from '../share/build-shared-bot-document';
import { buildMainSharedBotDocuments } from '../share/main-bot-share';
import {
  chatAutomationToPipeline,
  type ChatAutomationTrigger,
} from '@canopy/desktop-shared/lib/chat-automation-conversion';
import type {
  IPCResult,
  IPCResultWithAppError,
  Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import type {
  MarketplaceInfo,
  PluginInfo,
  PluginProvider,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import { daemonDefinitionStore } from '../../pipelines/__tests__/fixtures/daemon-store-definition-route';
import { getStoredPipelineBySource } from '../../pipelines/pipeline-service';
import {
  recordUserPipelineMarkerUnconfirmed,
  setUserPipelineChatPluginDefaults,
  setUserPipelineOwnerAutomation,
} from '../../pipelines/pipeline-local-metadata-store';
import {
  botShareClient,
  type PublishedPublicLink,
} from '../share/bot-share-client';
import {
  botSettingsForWrite,
  BotSettingsUnreadableError,
  normalizeBotSettings,
  parseBotShareForCleanup,
  readBotSettings,
  updateBotSettings,
  getBotSettingsStore,
  dismissedInstalledFrom,
  updateInstalledFrom,
  type BotInstalledFrom,
  type BotSettingsFile,
  type BotShareCleanupRead,
  type BotSettingsPatch,
  type BotShareRecord,
} from '../bot-settings';
import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
} from '../../canopy-cloud/client';
import type * as CatalogCacheRouteModule from '../../lib/daemon-catalog-cache-route';
import type * as CatalogCacheDaemonHarness from '../../__tests__/helpers/catalog-cache-daemon';
import type * as CoworkChatProjectRouteModule from '../../lib/daemon-cowork-chat-project-route';
import type * as DaemonAccessModule from '../../canopy-runtime/electron-daemon-access';
import { createDaemonPreferenceLinks } from '../../__tests__/helpers/daemon-preference-links';

// CAN-9911 T03: the plugin catalog's single writer is the daemon. This golden
// drives the real plugin service without a daemon process, so its
// publications run the daemon's own worker.catalog.cache handler in process.
jest.mock('../../lib/daemon-catalog-cache-route', (): object => {
  const actual = jest.requireActual<typeof CatalogCacheRouteModule>(
    '../../lib/daemon-catalog-cache-route',
  );
  const harness = jest.requireActual<typeof CatalogCacheDaemonHarness>(
    '../../__tests__/helpers/catalog-cache-daemon',
  );
  return {
    ...actual,
    daemonCatalogCacheRoute: actual.createDaemonCatalogCacheRoute({
      platform: 'darwin',
      reachable: () => true,
      session: harness.inProcessCatalogCacheSession(),
    }),
  };
});

// CAN-9912 L6: reviewed template plugin pin resolution runs on core-daemon.
// This golden drives the real plugin service and template/automation authoring
// without a daemon process, so `resolveReviewedTemplatePinsInDaemon` runs the
// daemon's own `core.workspace.templateShare.pins.resolve` handler over the
// test's data directory. Keep the heavy daemon modules outside each isolated
// world so `jest.isolateModules` stays within CAN-10069's memory budget.
const mockPinsResolveDef =
  CORE_COWORK_CHAT_PROJECT_QUERY_DEFINITIONS[
    'core.workspace.templateShare.pins.resolve'
  ];
const mockResolveReviewedTemplatePinsInDaemon = async (
  refs: readonly PinnedShareablePluginRef[],
): Promise<PinnedShareablePluginRef[]> => {
  const parsedParams = mockPinsResolveDef.params.parse({ refs: [...refs] });
  const read = await readDaemonPluginsCache(getCanopyDataDir()).catch(
    () => null,
  );
  const marketplaces = read?.state === 'valid' ? read.cache.marketplaces : [];
  const result = mockPinsResolveDef.result.parse({
    refs: resolveReviewedTemplatePluginPins(parsedParams.refs, marketplaces),
  });
  return result.refs.map((entry, idx) => {
    try {
      return normalizePinnedShareablePluginRef(entry);
    } catch {
      const original = refs[idx];
      if (!original) {
        throw new Error('Invalid plugin pin resolution response');
      }
      if (original.type !== 'plugin' && original.type !== 'claude_plugin') {
        return original;
      }
      const unpinned = { ...original };
      delete unpinned.revision;
      return unpinned;
    }
  });
};
jest.mock('../../lib/daemon-cowork-chat-project-route', (): object => {
  let actual: typeof CoworkChatProjectRouteModule | undefined;
  const loadActual = (): typeof CoworkChatProjectRouteModule =>
    (actual ??= jest.requireActual<typeof CoworkChatProjectRouteModule>(
      '../../lib/daemon-cowork-chat-project-route',
    ));
  return new Proxy<Record<PropertyKey, unknown>>(
    {
      __esModule: true,
      resolveReviewedTemplatePinsInDaemon: (
        refs: readonly PinnedShareablePluginRef[],
      ): Promise<PinnedShareablePluginRef[]> =>
        mockResolveReviewedTemplatePinsInDaemon(refs),
    },
    {
      get(target, prop, receiver): unknown {
        if (prop in target) return Reflect.get(target, prop, receiver);
        if (typeof prop === 'symbol') return undefined;
        return Reflect.get(loadActual(), prop);
      },
    },
  );
});

// CAN-10069: the worlds this file loads start preferences stores whose daemon
// links would keep every such world's module graph until the file ends; each
// test's links are cut as it ends.
const mockDaemonLinks = createDaemonPreferenceLinks();
jest.mock('../../canopy-runtime/electron-daemon-access', (): object => {
  const actual = jest.requireActual<typeof DaemonAccessModule>(
    '../../canopy-runtime/electron-daemon-access',
  );
  return {
    ...actual,
    getElectronDaemonPreferenceSessions: (
      clientInstanceId: string,
    ): ReturnType<typeof actual.getElectronDaemonPreferenceSessions> =>
      mockDaemonLinks.track(
        actual.getElectronDaemonPreferenceSessions(clientInstanceId),
      ),
  };
});
afterEach(() => {
  mockDaemonLinks.release();
});

/** Not now's settings CAS, the write core-daemon makes (CAN-9910 B4a). */
const dismissBotUpdate = (
  botId: BotId,
  expected: { readonly installedContentHash: string },
  contentHash: string,
): Promise<boolean> =>
  getBotSettingsStore().dismissUpdate(botId, expected, contentHash);

/**
 * One real data dir for the blocks that use the production Bot registry: its
 * singleton keeps the path it was created with, so every such block shares it.
 */
let realDataDir: string | undefined;
function sharedRealDataDir(): string {
  realDataDir ??= mkdtempSync(join(tmpdir(), 'bot-proposals-real-'));
  return realDataDir;
}
afterAll(() => {
  if (realDataDir !== undefined)
    rmSync(realDataDir, { recursive: true, force: true });
});

/** A refreshed plugin catalog holding `marketplaces` (CAN-9924). */
function catalogCache(
  marketplaces: MarketplaceInfo[],
): IPCResult<PluginsCache> {
  return {
    success: true,
    data: {
      version: 2,
      lastRefreshed: '2026-12-10T00:00:00.000Z',
      marketplaces,
    },
  };
}
/** A marketplace as the catalog caches it, its plugins for `providers`. */
function catalogMarketplace(
  id: string,
  sourceUrl: string,
  pluginNames: readonly string[],
  over: Partial<MarketplaceInfo> = {},
  providers: readonly PluginProvider[] = ['claude'],
): MarketplaceInfo {
  const status = (
    provider: PluginProvider,
  ): MarketplaceInfo['providerStatus']['claude'] => ({
    provider,
    state: providers.includes(provider) ? 'valid' : 'invalid',
    accepted: providers.includes(provider),
    pluginCount: pluginNames.length,
    lastCheckedAt: '2026-12-10T00:00:00.000Z',
  });
  return {
    id,
    name: id,
    sourceType: 'github',
    sourceUrl,
    // Inside an admitted root: the catalog's single writer refuses host
    // paths outside them (CAN-9911 T03).
    installLocation: join(homedir(), 'marketplaces', id),
    pluginCount: pluginNames.length,
    plugins: pluginNames.map((name) => ({
      name,
      sourcePath: `./plugins/${name}`,
      marketplaceId: id,
      providerSupport: {
        claude: providers.includes('claude') ? 'native' : 'none',
        codex: providers.includes('codex') ? 'native' : 'none',
      },
      facets: Object.fromEntries(
        providers.map((provider) => [
          provider,
          {
            provider,
            mode: 'native' as const,
            name,
            installLocation: '',
            sourcePath: '',
          },
        ]),
      ),
    })),
    providerStatus: { claude: status('claude'), codex: status('codex') },
    validProviders: [...providers],
    ...over,
  };
}

/**
 * CAN-9525 round 3: sharing a Bot from its menu. Rule V: every cloud write
 * is tied to the exact version the person reviewed (content hash and
 * audience revision), so a change made elsewhere is refused with nothing
 * written. Rule U: only a confirmed state counts as done or gone.
 */
/**
 * CAN-10047: the IPC handler main registered for `channel`, from the
 * electron mock, called as the renderer's invoke would.
 */
/**
 * CAN-9910: Share, Publish update and Stop sharing run in core-daemon, on
 * core-runtime's share state machine (`node/bots/share/handlers`); main
 * registers only the daemon channels. These goldens drive that state machine
 * on main's settings store, cloud client and error classes.
 */
type BotShareHandlerDependencies = CoreBotShareHandlerDependencies<
  IpcMainInvokeEvent,
  CanopyCloudCredentialContext
>;
const BOT_SHARE_MAIN_ERRORS: BotShareErrorClasses = {
  BotHomeUnavailableError,
  BotShareNotAllowedError,
  BotShareSettingsUnreadableError,
  CanopyCloudClientError,
};
const createBotShareHandlers = (
  dependencies: BotShareHandlerDependencies,
): CoreBotShareHandlers<IpcMainInvokeEvent> =>
  createCoreBotShareHandlers(dependencies);
const customBotLifecycleProbe = (): ReturnType<
  BotShareHandlerDependencies['lifecycleProbe']
> => getBotHomeService().customBotLifecycleProbe();
const readBotShareForCleanup = (botId: BotId): Promise<BotShareCleanupRead> =>
  getBotSettingsStore().readShareForCleanup(botId);
const recordBotShare = (
  ...args: Parameters<ReturnType<typeof getBotSettingsStore>['recordShare']>
): Promise<BotSettingsFile> => getBotSettingsStore().recordShare(...args);
/** One copy, as the daemon share call's builds make it. */
async function buildMainSharedBotDocument(
  botId: BotId,
  include: SharedBotInclude,
): Promise<BuiltSharedBotDocument> {
  const [only] = await buildMainSharedBotDocuments(botId, [include]);
  if (only === undefined) throw new Error('No copy was built.');
  if (only.built.status === 'rejected') throw only.built.reason;
  return only.built.value;
}

function ipcChannel(
  channel: string,
): (event: IpcMainInvokeEvent, request: unknown) => Promise<unknown> {
  const { ipcMain } = jest.requireMock<{
    ipcMain: {
      handle: jest.Mock<
        void,
        [string, (event: IpcMainInvokeEvent, request: unknown) => unknown]
      >;
    };
  }>('electron');
  const handler = ipcMain.handle.mock.calls
    .filter(([name]) => name === channel)
    .at(-1)?.[1];
  if (handler === undefined) throw new Error(`${channel} is not registered`);
  return (event, request) =>
    Promise.resolve().then(() => handler(event, request));
}

describe('Bot share: reviewed version only, confirmed state only (CAN-9525)', () => {
  const SHARE_BOT = 'bot_01m989c9m0zc6vwdz24r4730bx';
  const SHARED_ID = '11111111-1111-4111-8111-111111111111';
  // A public link's id is its share row's (CAN-9780), never the Bot's.
  const LINK_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
  const LINK_2 = 'aaaaaaaa-2222-4222-8222-222222222222';
  const T1 = '2026-12-07T10:00:00.000Z';
  const T2 = '2026-12-07T11:00:00.000Z';
  // The revision a public link moves the cloud row to.
  const T3 = '2026-12-07T12:00:00.000Z';
  const event = {} as unknown as IpcMainInvokeEvent;
  const document: SharedBotDocument = {
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: SHARE_BOT,
    name: 'Release helper',
    description: null,
    glyph: { kind: 'default' },
    instructions: 'Be helpful.',
    plugins: [],
    routines: [],
  };
  const row = (over: Partial<SharedBotDetail> = {}): SharedBotDetail => ({
    id: SHARED_ID,
    name: 'Release helper',
    description: null,
    contentHash: 'h1',
    shareScope: 'private',
    owner: { type: 'user', id: 'u1', name: null },
    createdAt: T1,
    updatedAt: T1,
    createdBy: { id: 'u1', name: null, email: null },
    canUpdate: true,
    canDelete: true,
    publicShare: null,
    bot: document,
    ...over,
  });
  const link: SharedBotPublicShareInfo = {
    externalId: LINK_ID,
    pinnedContentHash: 'h1',
    upToDate: true,
    sharePath: botSharePath(LINK_ID),
    createdAt: T1,
    updatedAt: T1,
  };
  const record = (over: Partial<BotShareRecord> = {}): BotShareRecord => ({
    sharedBotId: SHARED_ID,
    audience: 'public',
    publishedContentHash: 'h1',
    externalId: null,
    publishedAt: T1,
    includePlugins: true,
    includeRoutines: false,
    accountId: 'u1',
    pendingAudience: null,
    pendingInclude: null,
    pendingCreate: null,
    ...over,
  });
  // The local Bot the real builder reads, for the rows that fail its
  // settings read.
  const sharedBot: BotRecord = {
    botId: SHARE_BOT,
    kind: 'custom',
    name: 'Release helper',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: null,
    primaryRevision: 0,
    createdAt: T1,
    updatedAt: T1,
    revision: 1,
    deletedAt: null,
  };
  // Rule N (c): the account every review below is under.
  const ACCOUNT_ID = 'u1';
  const credential: CanopyCloudCredentialContext = {
    baseUrl: 'https://cloud.test',
    apiKey: 'key-u1',
    account: {
      id: ACCOUNT_ID,
      name: 'Ada',
      email: 'ada@example.test',
      role: 'ADMIN',
    },
  };
  const notFound = (): CanopyCloudClientError =>
    new CanopyCloudClientError('http-error', 'Bot not found', 404);

  type ShareHandlers = ReturnType<typeof createBotShareHandlers>;
  type HookStep = 'build' | 'credential' | 'save' | 'settings';
  interface Reviewed {
    readonly contentHash: string;
    readonly updatedAt: string;
    readonly publicShareId: string | null;
  }
  interface ShareHarness {
    readonly handlers: ShareHandlers;
    readonly client: {
      readonly get: jest.Mock<Promise<SharedBotDetail>, []>;
      /** The Share dialog's bounded read (CAN-9628); answers as `get`. */
      readonly readState: jest.Mock<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.readState>
      >;
      readonly create: jest.Mock<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.create>
      >;
      readonly update: jest.Mock<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.update>
      >;
      readonly publishPublic: jest.Mock<
        Promise<PublishedPublicLink>,
        [string, Reviewed, CanopyCloudCredentialContext]
      >;
      readonly remove: jest.Mock<
        Promise<void>,
        Parameters<typeof botShareClient.remove>
      >;
      readonly fence: jest.Mock<
        Promise<void>,
        Parameters<typeof botShareClient.fence>
      >;
    };
    /** The cloud row each read returns, in order; the last one repeats. */
    readonly reads: (SharedBotDetail | Error)[];
    readonly writes: string[];
    readonly settings: () => BotSettingsFile;
    /** Overrides the share record read; null goes back to the stored one. */
    readonly setCleanupRead: (next: BotShareCleanupRead | null) => void;
    /**
     * Makes reading the settings file fail with `error`: on every lenient
     * read, or only on the shared copy's build (the real builder).
     */
    readonly failSettingsRead: (
      error: Error,
      during: 'every_read' | 'build',
    ) => void;
    /** Makes the nth settings save (counted from 1) fail. */
    readonly failSave: (call: number) => void;
    /** How many settings saves were made so far. */
    readonly saveCount: () => number;
    /** Reads the share record with the real strict reader and its guard. */
    readonly useRealShareReader: () => void;
    /** The dialog's preview: the hash Share would send now. */
    readonly preview: () => Promise<string>;
    /** Turns Bots on or off in Labs (the live gate). */
    readonly setEnabled: (enabled: boolean) => void;
    /**
     * Runs `run` once (and waits for it), while the next build or credential
     * read is pending, or right after the next forward settings save lands
     * (`save`).
     */
    readonly during: (step: HookStep, run: () => void | Promise<void>) => void;
    /** Signs in as another account (rule N c), or out with null. */
    readonly signIn: (next: CanopyCloudCredentialContext | null) => void;
    /** Replaces this computer's share record, as another window would. */
    readonly replaceRecord: (next: BotShareRecord | null) => void;
    /**
     * Makes the Bot's instructions longer than the shared format allows, so
     * the real builder refuses every preview.
     */
    readonly oversize: () => void;
  }

  function share(
    start: {
      stored?: BotShareRecord | null;
      /**
       * A real custom Bot whose settings the handlers read and write through
       * the production settings writers and their availability guard; the
       * live gate is then the Labs gate they read.
       */
      realBot?: BotId;
      /** Builds each shared copy, instead of the fixed document. */
      build?: (include: {
        readonly plugins: boolean;
        readonly routines: boolean;
      }) => Promise<BuiltSharedBotDocument>;
    } = {},
  ): ShareHarness {
    const realBot = start.realBot;
    let settings: BotSettingsFile = {
      ...normalizeBotSettings(undefined),
      share: start.stored ?? null,
    };
    let cleanupRead: BotShareCleanupRead | null = null;
    let realShareReader = false;
    let settingsError: {
      error: Error;
      during: 'every_read' | 'build';
    } | null = null;
    let oversized = false;
    const failingSaves = new Set<number>();
    let saves = 0;
    let enabled = true;
    let signedInAs: CanopyCloudCredentialContext | null = credential;
    const hooks = new Map<HookStep, () => void | Promise<void>>();
    const runHook = async (step: HookStep): Promise<void> => {
      const run = hooks.get(step);
      hooks.delete(step);
      await run?.();
    };
    const writes: string[] = [];
    const reads: (SharedBotDetail | Error)[] = [];
    const client: ShareHarness['client'] = {
      get: jest.fn((): Promise<SharedBotDetail> => {
        const next = reads.length > 1 ? reads.shift() : reads[0];
        if (next === undefined) return Promise.reject(notFound());
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve(next);
      }),
      readState: jest.fn<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.readState>
      >((): Promise<SharedBotDetail> => client.get()),
      create: jest.fn<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.create>
      >((): Promise<SharedBotDetail> => {
        writes.push('create');
        return Promise.resolve(row());
      }),
      update: jest.fn<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.update>
      >((): Promise<SharedBotDetail> => {
        writes.push('update');
        return Promise.resolve(row({ updatedAt: T2 }));
      }),
      publishPublic: jest.fn(
        (
          _id: string,
          expected: Reviewed,
          sentAs: CanopyCloudCredentialContext,
        ): Promise<PublishedPublicLink> => {
          writes.push(
            `publish:${expected.contentHash}:${sentAs.account?.id ?? ''}`,
          );
          return Promise.resolve({ publicShare: link, revision: T3 });
        },
      ),
      remove: jest.fn<Promise<void>, Parameters<typeof botShareClient.remove>>(
        (): Promise<void> => {
          writes.push('remove');
          return Promise.resolve();
        },
      ),
      fence: jest.fn<Promise<void>, Parameters<typeof botShareClient.fence>>(
        (): Promise<void> => {
          writes.push('fence');
          return Promise.resolve();
        },
      ),
    };
    const dependencies: Omit<BotShareHandlerDependencies, 'errors'> = {
      isTrustedSender: () => true,
      isEnabled: () => (realBot === undefined ? enabled : gate.enabled),
      build: async (botId, include) => {
        await runHook('build');
        if (oversized)
          return buildSharedBotDocument(botId, include, {
            readBot: () => Promise.resolve(sharedBot),
            readInstructions: () => Promise.resolve('x'.repeat(200_001)),
            readPluginSelections: () =>
              Promise.resolve({
                collectionIds: [],
                skillRefs: [],
                pluginRefs: [],
                mcpServerRefs: [],
              }),
            readMarketplaces: () => Promise.resolve(null),
            listActivities: () => Promise.resolve([]),
            checkInstallable: checkSharedBotDocumentInstallable,
          });
        if (start.build !== undefined) return start.build(include);
        if (settingsError === null) return { document, excluded: [] };
        const { error } = settingsError;
        return buildSharedBotDocument(botId, include, {
          readBot: () => Promise.resolve(sharedBot),
          readInstructions: () => Promise.resolve(document.instructions),
          readPluginSelections: () => Promise.reject(error),
          readMarketplaces: () => Promise.resolve(null),
          listActivities: () => Promise.resolve([]),
          checkInstallable: checkSharedBotDocumentInstallable,
        });
      },
      readSettings: async (botId) => {
        if (realBot !== undefined) return readBotSettings(botId);
        await runHook('settings');
        if (settingsError?.during === 'every_read') throw settingsError.error;
        return settings;
      },
      lifecycleProbe: () =>
        realBot === undefined
          ? Promise.resolve(() => null)
          : customBotLifecycleProbe(),
      readShareForCleanup: (botId) =>
        realShareReader || realBot !== undefined
          ? readBotShareForCleanup(botId)
          : Promise.resolve(
              cleanupRead ?? { status: 'read', share: settings.share },
            ),
      updateSettings: async (botId, patch, options) => {
        if (realBot !== undefined) {
          const saved = await updateBotSettings(botId, patch, options);
          await runHook('save');
          return saved;
        }
        saves += 1;
        if (failingSaves.has(saves)) throw new Error('The disk is full.');
        settings = {
          ...settings,
          ...(patch.share === undefined ? {} : { share: patch.share }),
        };
        await runHook('save');
        return settings;
      },
      recordShare: (botId, recorded, options) => {
        if (realBot !== undefined)
          return recordBotShare(botId, recorded, options);
        saves += 1;
        if (failingSaves.has(saves))
          return Promise.reject(new Error('The disk is full.'));
        settings = { ...settings, share: recorded };
        return Promise.resolve(settings);
      },
      resolveCredential: async () => {
        await runHook('credential');
        return signedInAs;
      },
      client,
      webUrl: (path) => `https://cloud.test${path}`,
    };
    const handlers = createBotShareHandlers({
      ...dependencies,
      errors: BOT_SHARE_MAIN_ERRORS,
    });
    return {
      handlers,
      client,
      reads,
      writes,
      settings: (): BotSettingsFile => settings,
      setCleanupRead: (next: BotShareCleanupRead | null): void => {
        cleanupRead = next;
      },
      failSettingsRead: (error, during): void => {
        settingsError = { error, during };
      },
      failSave: (call: number): void => {
        failingSaves.add(call);
      },
      saveCount: (): number => saves,
      useRealShareReader: (): void => {
        realShareReader = true;
      },
      preview: async (): Promise<string> =>
        (await handlers.getState(event, { botId: SHARE_BOT }))
          .currentContentHash,
      setEnabled: (next: boolean): void => {
        if (realBot === undefined) enabled = next;
        else gate.enabled = next;
      },
      during: (step, run): void => {
        hooks.set(step, run);
      },
      signIn: (next): void => {
        signedInAs = next;
      },
      replaceRecord: (next): void => {
        settings = { ...settings, share: next };
      },
      oversize: (): void => {
        oversized = true;
      },
    };
  }

  function refusal(
    response: BotSharePublishResponse,
  ): Extract<BotSharePublishResponse, { ok: false }> {
    if (response.ok) throw new Error('expected a refusal');
    return response;
  }

  function stopReason(response: BotShareStopResponse): string {
    return response.ok ? 'ok' : response.reason;
  }

  // Rule Q′ (CAN-9589): the cloud's keyed create and fence.
  const sha1 = (data: Uint8Array): Uint8Array =>
    createHash('sha1').update(data).digest();
  const TEAM_SHARE = {
    botId: SHARE_BOT,
    audience: 'team',
    teamId: 'team-1',
    include: { plugins: true, routines: false },
    expectedAccountId: ACCOUNT_ID,
  } as const;
  const lostReply = (): CanopyCloudClientError =>
    new CanopyCloudClientError('network-error', 'socket hang up');
  const stoppedReply = (): CanopyCloudClientError =>
    new CanopyCloudClientError(
      'http-error',
      'This share was stopped.',
      409,
      SHARED_BOT_CREATE_STOPPED_CODE,
      undefined,
      true,
    );
  /**
   * What happens to a create: `ok`; `lost`, its reply lost after it
   * landed; `delayed`, its reply lost and the create held back, to land
   * only at `cloud.deliverDelayed()`; or a refusal.
   */
  type Reply = 'ok' | 'lost' | 'delayed' | CanopyCloudClientError;
  /**
   * The cloud's keyed create and fence (rule Q′): a key is claimed once,
   * forever. The first create under a key makes one share (its id named
   * by the account and the key) and a repeat returns it; a claimed key
   * with no share answers `share_stopped`. The fence claims the key and
   * deletes its share. `fenceReplies` says what happens to each fence:
   * `lost`, its reply lost after it landed; `unsent`, it failed before
   * reaching the cloud.
   */
  function keyedCloud(
    f: ShareHarness,
    replies: Reply[],
    fenceReplies: ('ok' | 'lost' | 'unsent')[] = [],
  ): {
    readonly live: Map<string, SharedBotDetail>;
    readonly keys: string[];
    readonly deliverDelayed: () => Promise<SharedBotDetail | Error>;
  } {
    const live = new Map<string, SharedBotDetail>();
    const claimed = new Set<string>();
    const keys: string[] = [];
    const delayed: (() => SharedBotDetail | Error)[] = [];
    const land = (
      accountId: string,
      body: { readonly createKey: string; readonly shareScope?: string },
    ): SharedBotDetail | Error => {
      const id = sharedBotIdForCreateKey(accountId, body.createKey, sha1);
      if (claimed.has(body.createKey)) {
        return live.get(id) ?? stoppedReply();
      }
      claimed.add(body.createKey);
      const made = row({
        id,
        shareScope: body.shareScope === 'team' ? 'team' : 'private',
      });
      live.set(id, made);
      return made;
    };
    f.client.create.mockImplementation((body, sentAs) => {
      keys.push(body.createKey);
      f.writes.push('create');
      const reply = replies.shift() ?? 'ok';
      if (reply instanceof Error) return Promise.reject(reply);
      const accountId = sentAs.account?.id ?? '';
      if (reply === 'delayed') {
        delayed.push(() => land(accountId, body));
        return Promise.reject(lostReply());
      }
      const landed = land(accountId, body);
      if (landed instanceof Error) return Promise.reject(landed);
      if (reply === 'lost') return Promise.reject(lostReply());
      return Promise.resolve(landed);
    });
    f.client.remove.mockImplementation((id) => {
      f.writes.push('remove');
      live.delete(id);
      return Promise.resolve();
    });
    f.client.fence.mockImplementation((key, sentAs) => {
      f.writes.push('fence');
      const reply = fenceReplies.shift() ?? 'ok';
      if (reply === 'unsent') return Promise.reject(lostReply());
      claimed.add(key);
      live.delete(sharedBotIdForCreateKey(sentAs.account?.id ?? '', key, sha1));
      return reply === 'lost' ? Promise.reject(lostReply()) : Promise.resolve();
    });
    return {
      live,
      keys,
      deliverDelayed: () =>
        Promise.resolve(delayed.shift()?.() ?? new Error('nothing held')),
    };
  }
  describe('rule V: a change made elsewhere is refused, nothing written', () => {
    it('rule U′: an update never creates. Publish update for a share stopped elsewhere, one with no reviewed copy, or an unfinished create is refused: no create, fence or link call', async () => {
      const update = {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'public',
        include: { plugins: true, routines: false },
        update: true,
      } as const;
      const reviewedCopy = {
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: T1,
        expectedPublicShareId: LINK_ID,
      };
      // Another window stopped the share: its record is gone. The dialog's
      // check had failed, so it names no share; or it names the stopped one.
      const f = share();
      const preview = await f.preview();
      for (const named of [{}, reviewedCopy]) {
        const response = refusal(
          await f.handlers.publish(event, {
            ...update,
            ...named,
            previewContentHash: preview,
          }),
        );
        expect(response.reason).toBe('changed_elsewhere');
      }
      expect(f.client.create).not.toHaveBeenCalled();
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.settings().share ?? null).toBeNull();
      // A share whose create didn't finish is not a share to update: no
      // fence and no new create.
      const pending = record({
        pendingCreate: {
          key: 'k1',
          body: { bot: document, shareScope: 'private' },
        },
      });
      // The same Bot's preview: a share read now would fence that create.
      const g = share({ stored: pending });
      const refused = refusal(
        await g.handlers.publish(event, {
          ...update,
          expectedSharedBotId: SHARED_ID,
          previewContentHash: preview,
        }),
      );
      expect(refused.reason).toBe('changed_elsewhere');
      expect(g.client.create).not.toHaveBeenCalled();
      expect(g.client.publishPublic).not.toHaveBeenCalled();
      expect(g.writes).toEqual([]);
      expect(g.settings().share).toEqual(pending);
      // Control: the same update of the live share it reviewed updates it
      // and keeps its link.
      const h = share({ stored: record({ externalId: LINK_ID }) });
      h.reads.push(row({ publicShare: link }));
      h.client.update.mockResolvedValueOnce(
        row({ updatedAt: T2, publicShare: link }),
      );
      const hPreview = await h.preview();
      const kept = await h.handlers.publish(event, {
        ...update,
        ...reviewedCopy,
        previewContentHash: hPreview,
      });
      expect(kept.ok).toBe(true);
      expect(h.client.create).not.toHaveBeenCalled();
      expect(h.client.update).toHaveBeenCalledTimes(1);
    });

    it('refuses the first public link when the cloud copy changed after it was saved', async () => {
      const f = share();
      const preview = await f.preview();
      // The copy is saved (h1), then another window edits it before the link.
      f.reads.push(row({ contentHash: 'h2', updatedAt: T2 }));
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(response.message).toBe('Changed elsewhere. Review again.');
      expect(f.writes).toEqual(['create']);
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      // A partial result: the saved copy is recorded and returned.
      expect(response.savedShare?.sharedBotId).toBe(SHARED_ID);
      expect(f.settings().share?.sharedBotId).toBe(SHARED_ID);
    });

    it('sends the reviewed hash with the link, and the cloud compare refuses a later change', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      f.client.publishPublic.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Bot has changed since it was loaded',
          409,
        ),
      );
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(f.client.publishPublic).toHaveBeenCalledWith(
        SHARED_ID,
        { contentHash: 'h1', updatedAt: T1, publicShareId: null },
        credential,
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(response.savedShare?.sharedBotId).toBe(SHARED_ID);
    });

    it('refuses a link retry when the cloud copy changed since it was shared', async () => {
      const f = share({ stored: record() });
      f.reads.push(row({ contentHash: 'h2', updatedAt: T2 }));
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record());
    });

    it('a review that saw a public link revoked since by an older server (same revision) is refused: nothing is updated or published again', async () => {
      // The dialog reviewed h1 at T1 with link LINK_ID. A server before rule
      // R1 then revoked the link without moving the revision.
      const reviewedWithLink = {
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: T1,
        expectedPublicShareId: LINK_ID,
      };
      const f = share({ stored: record({ externalId: LINK_ID }) });
      f.reads.push(row({ publicShare: null }));
      const preview = await f.preview();
      const shared = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          ...reviewedWithLink,
          previewContentHash: preview,
        }),
      );
      expect(shared.reason).toBe('changed_elsewhere');
      const retried = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          ...reviewedWithLink,
        }),
      );
      expect(retried.reason).toBe('changed_elsewhere');
      expect(f.client.update).not.toHaveBeenCalled();
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record({ externalId: LINK_ID }));
      // The same review, with the link still there, is sent with its link
      // for the cloud to compare under its row lock.
      const g = share({ stored: record({ externalId: LINK_ID }) });
      g.reads.push(row({ publicShare: link }));
      g.client.update.mockResolvedValueOnce(
        row({ updatedAt: T2, publicShare: link }),
      );
      const kept = await g.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'public',
        include: { plugins: true, routines: false },
        ...reviewedWithLink,
        previewContentHash: await g.preview(),
      });
      expect(kept.ok).toBe(true);
      expect(g.client.update).toHaveBeenCalledWith(
        SHARED_ID,
        expect.objectContaining({ expectedPublicShareId: LINK_ID }),
        credential,
      );
    });

    it('a link retry publishes only the version the dialog reviewed: a newer share saved elsewhere is refused, and nothing is published', async () => {
      // This dialog's share (h1 at T1) failed its link; another window then
      // saved a newer public share (h2 at T2), and this computer recorded it.
      const f = share({
        stored: record({ publishedContentHash: 'h2', publishedAt: T2 }),
      });
      f.reads.push(row({ contentHash: 'h2', updatedAt: T2 }));
      const stale = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        }),
      );
      expect(stale.reason).toBe('changed_elsewhere');
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      // A retry from a review of the newer share publishes exactly that
      // one, and the record takes the link's new revision.
      const current = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h2',
        expectedUpdatedAt: T2,
        expectedPublicShareId: null,
      });
      expect(current.ok).toBe(true);
      expect(f.client.publishPublic).toHaveBeenCalledWith(
        SHARED_ID,
        { contentHash: 'h2', updatedAt: T2, publicShareId: null },
        credential,
      );
      expect(f.settings().share).toEqual(
        record({
          publishedContentHash: 'h2',
          publishedAt: T3,
          externalId: LINK_ID,
        }),
      );
    });

    it('a link reply without the revision (a server that didn’t check the reviewed version) is not saved as a confirmed public link', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      // The real client, over a reply with no `botUpdatedAt`.
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ publicShare: link }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      f.client.publishPublic.mockImplementationOnce((id, reviewed, sentAs) =>
        botShareClient.publishPublic(id, reviewed, sentAs),
      );
      try {
        const response = refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        // The reviewed version, its public link included (none yet).
        const sent = fetchSpy.mock.calls[0]?.[1]?.body;
        expect(typeof sent === 'string' ? JSON.parse(sent) : sent).toEqual({
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        });
        expect(response.reason).toBe('unconfirmed');
        expect(response.savedShare?.link).toBeNull();
        // The share is recorded (Stop still finds it), its link is not.
        expect(f.settings().share).toEqual(record({ externalId: null }));
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('a link retry after an audience move to public whose reply was lost follows the cloud row, and saves the public audience', async () => {
      // The move from Team to public committed (T2) but its reply was lost:
      // the record still says Team, with public pending.
      const f = share({
        stored: record({ audience: 'team', pendingAudience: 'public' }),
      });
      f.reads.push(row({ updatedAt: T2 }));
      const response = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: T2,
        expectedPublicShareId: null,
      });
      expect(response.ok).toBe(true);
      expect(f.client.publishPublic).toHaveBeenCalledWith(
        SHARED_ID,
        { contentHash: 'h1', updatedAt: T2, publicShareId: null },
        credential,
      );
      expect(f.settings().share).toEqual(
        record({ publishedAt: T3, externalId: LINK_ID }),
      );
      // A cloud row that isn't public refuses the retry, with nothing sent.
      const g = share({ stored: record() });
      g.reads.push(row({ shareScope: 'team', updatedAt: T2 }));
      const refused = refusal(
        await g.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T2,
          expectedPublicShareId: null,
        }),
      );
      expect(refused.message).toBe(
        'This Bot isn’t shared with a public link anymore. Close and reopen Share.',
      );
      expect(g.writes).toEqual([]);
    });

    it('a link retry whose publish fails answers the cloud row it confirmed (public, its revision, no link), and a retry from that answer succeeds', async () => {
      // The move from Team to public committed (T2), its reply was lost.
      const f = share({
        stored: record({ audience: 'team', pendingAudience: 'public' }),
      });
      f.reads.push(row({ updatedAt: T2 }));
      f.client.publishPublic.mockRejectedValueOnce(
        new CanopyCloudClientError('network-error', 'Network error'),
      );
      const first = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: T2,
        expectedPublicShareId: null,
      });
      if (!first.ok) throw new Error('expected the link to be left to retry');
      expect(first.publicLinkFailed).toBe(true);
      expect(first.share).toEqual(
        expect.objectContaining({
          audience: 'public',
          publishedAt: T2,
          link: null,
        }),
      );
      const second = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: first.share.publishedAt,
        expectedPublicShareId: null,
      });
      expect(second.ok).toBe(true);
      expect(f.settings().share).toEqual(
        record({ publishedAt: T3, externalId: LINK_ID }),
      );
    });

    it('against a hosted server older than the reviewed routes, no guarded write is accepted and the desktop says so', async () => {
      // An older server: its original routes write without comparing the
      // reviewed version; it has no reviewed routes (Next's HTML 404).
      const accepted: string[] = [];
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation((input, init) => {
          const url =
            input instanceof Request
              ? input.url
              : input instanceof URL
                ? input.href
                : input;
          const method = init?.method ?? 'GET';
          const json = (body: unknown): Response =>
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          if (method === 'PUT' && url.endsWith(`/api/v1/bots/${SHARED_ID}`)) {
            accepted.push('update');
            return Promise.resolve(json(row({ updatedAt: T2 })));
          }
          if (
            method === 'POST' &&
            url.endsWith(`/api/v1/bots/${SHARED_ID}/public-share`)
          ) {
            accepted.push('publish');
            return Promise.resolve(json({ publicShare: link }));
          }
          return Promise.resolve(
            new Response('<!DOCTYPE html><title>404</title>', {
              status: 404,
              headers: { 'Content-Type': 'text/html' },
            }),
          );
        });
      try {
        // An audience update (Team to Anyone with the link).
        const f = share({ stored: record({ audience: 'team' }) });
        f.reads.push(row({ shareScope: 'team' }));
        f.client.update.mockImplementationOnce((id, body, sentAs) =>
          botShareClient.update(id, body, sentAs),
        );
        const preview = await f.preview();
        const updated = refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
            previewContentHash: preview,
          }),
        );
        // Nothing reached a route that writes without the compare.
        expect(accepted).toEqual([]);
        expect(updated.reason).toBe('failed');
        expect(updated.message).toBe(
          'The cloud can’t take this change yet, so nothing was changed. Try again later.',
        );
        expect(f.settings().share).toEqual(record({ audience: 'team' }));
        // A public link retry.
        const g = share({ stored: record() });
        g.reads.push(row());
        g.client.publishPublic.mockImplementationOnce((id, reviewed, sentAs) =>
          botShareClient.publishPublic(id, reviewed, sentAs),
        );
        const retried = refusal(
          await g.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
          }),
        );
        expect(accepted).toEqual([]);
        expect(retried.message).toBe(
          'Shared, but the cloud can’t publish its public link yet. Try again later.',
        );
        expect(retried.savedShare?.link).toBeNull();
        expect(g.settings().share).toEqual(record());
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('refuses a Publish update when the audience changed elsewhere', async () => {
      const f = share({ stored: record({ audience: 'team' }) });
      // The dialog showed the Team share at T1 ...
      f.reads.push(row({ shareScope: 'team' }));
      const preview = await f.preview();
      // ... then another window moved it to an organization (same content).
      f.reads.length = 0;
      f.reads.push(row({ shareScope: 'organization', updatedAt: T2 }));
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record({ audience: 'team' }));
    });

    it('refuses a share from a dialog that saw no share when one was recorded since', async () => {
      // Another window shared the Bot with a team after this dialog's
      // preview, which had no cloud copy to send back.
      const f = share({ stored: record({ audience: 'team' }) });
      f.reads.push(row({ shareScope: 'team' }));
      const preview = await f.preview();
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
    });

    it('sends the reviewed revision with an update, and the cloud compare refuses an audience moved elsewhere after the reread', async () => {
      const f = share({ stored: record() });
      f.reads.push(row());
      const preview = await f.preview();
      // The reread still matches; then another window narrows the audience
      // (same content, a later revision) before this update reaches the
      // cloud, whose compare under the row lock refuses it.
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Bot has changed since it was loaded',
          409,
        ),
      );
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(f.client.update).toHaveBeenCalledWith(
        SHARED_ID,
        expect.objectContaining({
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        }),
        credential,
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(response.message).toBe('Changed elsewhere. Review again.');
      expect(f.writes).toEqual([]);
      // Rule U: the refused update left the record as it was.
      expect(f.settings().share).toEqual(record());
    });

    it('refuses a stale publish after Stop in another window: no share is created again', async () => {
      // This dialog reviewed the shared copy; another window then stopped
      // sharing, which cleared the record.
      const f = share({ stored: null });
      const preview = await f.preview();
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.client.create).not.toHaveBeenCalled();
      expect(f.settings().share).toBeNull();
    });
  });

  describe('rule U: only a confirmed state counts as done or gone', () => {
    it('keeps the record after a lost audience reply, so a later 404 never clears it', async () => {
      const f = share({ stored: record() });
      f.reads.push(row());
      const preview = await f.preview();
      // The move to a team commits in the cloud, but its reply is lost.
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError('network-error', 'socket hang up'),
      );
      const moved = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(moved.reason).toBe('failed');
      expect(f.settings().share?.pendingAudience).toBe('team');
      // The publisher then leaves the team: Stop gets a 404.
      f.client.remove.mockRejectedValueOnce(notFound());
      const stopped = await f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
      });
      expect(stopReason(stopped)).toBe('unconfirmed');
      expect(f.settings().share?.sharedBotId).toBe(SHARED_ID);
    });

    it('never reports Stop as done when the share record can’t be read', async () => {
      for (const unreadable of [
        { status: 'unreadable' },
        { status: 'malformed_share' },
      ] as const) {
        const f = share({ stored: record() });
        f.setCleanupRead(unreadable);
        const stopped = await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
        });
        expect(stopReason(stopped)).toBe('share_state_unreadable');
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toEqual(record());
      }
      // The lenient reads show these as "not shared"; Stop's read doesn't.
      expect(parseBotShareForCleanup('{"version":1,')).toEqual({
        status: 'unreadable',
      });
      expect(
        parseBotShareForCleanup(JSON.stringify({ share: { audience: 'x' } })),
      ).toEqual({ status: 'malformed_share' });
      expect(
        parseBotShareForCleanup(
          JSON.stringify({ share: { ...record(), pendingAudience: 'x' } }),
        ),
      ).toEqual({ status: 'malformed_share' });
      expect(parseBotShareForCleanup(JSON.stringify({ version: 1 }))).toEqual({
        status: 'read',
        share: null,
      });
      // Forget this share is the person's deliberate way on: nothing is sent.
      const f = share({ stored: record() });
      f.setCleanupRead({ status: 'malformed_share' });
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: null,
          forget: true,
        }),
      ).toEqual({ ok: true });
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toBeNull();
    });

    it('refuses another account’s Stop as other_account; Forget clears only the record', async () => {
      const f = share({ stored: record({ accountId: 'u2' }) });
      const stopped = await f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
      });
      expect(stopReason(stopped)).toBe('other_account');
      expect(f.writes).toEqual([]);
      expect(f.settings().share?.accountId).toBe('u2');
      // Delete anyway: the record goes, the other account's share is untouched.
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
          forget: true,
        }),
      ).toEqual({ ok: true });
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toBeNull();
    });

    it('reads another account’s share as other_account, not a load failure: its message, the record’s known link, no cloud read', async () => {
      const f = share({
        stored: record({ accountId: 'u2', externalId: LINK_ID }),
      });
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(state.remote).toEqual({
        status: 'other_account',
        message:
          'This Bot was shared from another account. Log in to that account to change or stop its sharing.',
      });
      // Rule T (CAN-9780): the cached link is the share row's, not the Bot's.
      expect(state.share?.link).toBe(
        `https://cloud.test${botSharePath(LINK_ID)}`,
      );
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      // Without a confirmed link, none is shown.
      const unlinked = share({ stored: record({ accountId: 'u2' }) });
      const read = await unlinked.handlers.getState(event, {
        botId: SHARE_BOT,
      });
      expect(read.remote.status).toBe('other_account');
      expect(read.share?.link).toBeNull();
    });

    it('reads a damaged publisher account as a malformed record: Stop refuses with no cloud call, and other saves keep it', async () => {
      for (const accountId of [42, '', 'x'.repeat(513)]) {
        const raw = JSON.stringify({
          version: 1,
          share: { ...record(), accountId },
        });
        const read = parseBotShareForCleanup(raw);
        expect(read).toEqual({ status: 'malformed_share' });
        const f = share({ stored: record() });
        f.setCleanupRead(read);
        const stopped = await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
        });
        expect(stopReason(stopped)).toBe('share_state_unreadable');
        expect(f.client.remove).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        // A retention save copies the record through as stored.
        expect(
          JSON.parse(
            botSettingsForWrite(raw, { archiveRetentionDays: 30 }).text,
          ),
        ).toEqual(
          expect.objectContaining({ share: { ...record(), accountId } }),
        );
      }
      // A record from an earlier build, with no account, still reads.
      const legacy: Record<string, unknown> = { ...record() };
      delete legacy['accountId'];
      for (const stored of [legacy, { ...legacy, accountId: null }])
        expect(
          parseBotShareForCleanup(
            JSON.stringify({ version: 1, share: stored }),
          ),
        ).toEqual({ status: 'read', share: record({ accountId: null }) });
    });

    it('never reads an unreadable share record as not shared before a share', async () => {
      for (const unreadable of [
        { status: 'unreadable' },
        { status: 'malformed_share' },
      ] as const) {
        // The lenient settings read shows no share; the share read can't
        // tell, so nothing may be shared as if this were a first share.
        const f = share();
        const preview = await f.preview();
        f.setCleanupRead(unreadable);
        await expect(
          f.handlers.getState(event, { botId: SHARE_BOT }),
        ).rejects.toThrow('Couldn’t read whether this Bot is shared');
        const shared = refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        );
        expect(shared.reason).toBe('share_state_unreadable');
        const retried = refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
          }),
        );
        expect(retried.reason).toBe('share_state_unreadable');
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toBeNull();
      }
    });

    it('answers an unreadable settings file with share_state_unreadable, before any cloud call', async () => {
      const denied = (): Error =>
        Object.assign(new Error('permission denied'), { code: 'EACCES' });
      const publishFirst = (
        f: ShareHarness,
        preview: string,
      ): Promise<BotSharePublishResponse> =>
        f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        });
      const retryLink = (f: ShareHarness): Promise<BotSharePublishResponse> =>
        f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        });
      // The file can't be read at all: the share read reports it first.
      for (const stored of [null, record()]) {
        const f = share({ stored });
        const preview = await f.preview();
        // The preview's own cloud read is not part of the answer.
        f.client.get.mockClear();
        f.setCleanupRead({ status: 'unreadable' });
        f.failSettingsRead(denied(), 'every_read');
        expect(refusal(await publishFirst(f, preview)).reason).toBe(
          'share_state_unreadable',
        );
        expect(refusal(await retryLink(f)).reason).toBe(
          'share_state_unreadable',
        );
        expect(f.client.get).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toEqual(stored);
      }
      // The share read passed, then the file fails while the shared copy is
      // built (or on the next settings read): the same refusal, nothing sent.
      for (const during of ['build', 'every_read'] as const) {
        const f = share();
        const preview = await f.preview();
        f.failSettingsRead(denied(), during);
        expect(refusal(await publishFirst(f, preview)).reason).toBe(
          'share_state_unreadable',
        );
        expect(f.client.get).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toBeNull();
      }
    });

    it('answers a Bot folder the storage guard can’t read with share_state_unreadable, before any cloud call; its refusals stay refusals', async () => {
      for (const stored of [null, record()]) {
        const f = share({ stored });
        const preview = await f.preview();
        // The preview's own cloud read is not part of the answer.
        f.client.get.mockClear();
        f.useRealShareReader();
        storage.guardError = Object.assign(new Error('permission denied'), {
          code: 'EACCES',
        });
        try {
          const shared = refusal(
            await f.handlers.publish(event, {
              botId: SHARE_BOT,
              expectedAccountId: ACCOUNT_ID,
              audience: 'public',
              include: { plugins: true, routines: false },
              previewContentHash: preview,
            }),
          );
          expect(shared.reason).toBe('share_state_unreadable');
          expect(
            stopReason(
              await f.handlers.stop(event, {
                botId: SHARE_BOT,
                expectedSharedBotId: SHARED_ID,
              }),
            ),
          ).toBe('share_state_unreadable');
          // A lifecycle refusal is the guard's own answer, not "unreadable",
          // typed (rule N), never a thrown error.
          storage.guardError = new BotHomeUnavailableError('archived');
          expect(
            await f.handlers.stop(event, {
              botId: SHARE_BOT,
              expectedSharedBotId: SHARED_ID,
            }),
          ).toEqual({
            ok: false,
            reason: 'failed',
            message: 'This Bot is archived.',
          });
        } finally {
          storage.guardError = null;
        }
        expect(f.client.get).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toEqual(stored);
      }
    });

    it('records a first public share before its link: when the save after the link fails, Stop still finds and removes it', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      // What a restart would read the moment the link goes out.
      let recordedAtPublish: BotShareRecord | null = null;
      f.client.publishPublic.mockImplementationOnce(() => {
        recordedAtPublish = f.settings().share;
        f.writes.push('publish');
        return Promise.resolve({ publicShare: link, revision: T3 });
      });
      // The pending create (rule Q) and the save before the link land; the
      // one after the link fails.
      f.failSave(3);
      const published = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'public',
        include: { plugins: true, routines: false },
        previewContentHash: preview,
      });
      expect(recordedAtPublish).toEqual(
        record({ externalId: null, pendingAudience: 'public' }),
      );
      const response = refusal(published);
      expect(response.reason).toBe('failed');
      expect(response.savedShare?.sharedBotId).toBe(SHARED_ID);
      // The earlier record is kept, never removed with the share live.
      expect(f.settings().share).toEqual(
        record({ externalId: null, pendingAudience: 'public' }),
      );
      expect(f.writes).toEqual(['create', 'publish']);
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'publish', 'remove']);
      expect(f.settings().share).toBeNull();
    });

    it('a first public share this computer can’t record is removed before any link exists', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      // The save after the create (the first is the pending create, rule Q).
      f.failSave(2);
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(response.message).toBe(
        'Couldn’t save the share on this computer, so it was undone. Try again.',
      );
      expect(f.writes).toEqual(['create', 'remove']);
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.settings().share).toBeNull();
    });

    it('returns the saved share when the copy saved but its public link was refused', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      f.client.publishPublic.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Log in to share Bots.',
          403,
          undefined,
          undefined,
          true,
        ),
      );
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('failed');
      expect(response.message).toBe('Log in to share Bots.');
      expect(response.savedShare).toEqual(
        expect.objectContaining({ sharedBotId: SHARED_ID, audience: 'public' }),
      );
      expect(f.settings().share?.sharedBotId).toBe(SHARED_ID);
    });
    it('a link retry whose cloud copy answers “not found” is unconfirmed, and nothing is published', async () => {
      const retry = (f: ShareHarness): Promise<BotSharePublishResponse> =>
        f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        });
      // The reread: the share isn't found, or this account lost access.
      const f = share({ stored: record() });
      f.reads.push(notFound());
      const reread = refusal(await retry(f));
      expect(reread.reason).toBe('unconfirmed');
      expect(reread.savedShare).toBeUndefined();
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record());
      // The reviewed route's own "not found" for the share: the same.
      const g = share({ stored: record() });
      g.reads.push(row());
      g.client.publishPublic.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Bot not found',
          404,
          undefined,
          undefined,
          true,
        ),
      );
      expect(refusal(await retry(g)).reason).toBe('unconfirmed');
      expect(g.writes).toEqual([]);
      expect(g.settings().share).toEqual(record());
    });

    it('a 404 never confirms a share gone: Stop keeps the record, the read says unconfirmed', async () => {
      // A public share this account published, no change pending: another
      // device may have moved it to a team this account has since left.
      const f = share({ stored: record() });
      f.reads.push(notFound());
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(state.remote).toEqual({ status: 'unconfirmed' });
      f.client.remove.mockRejectedValueOnce(notFound());
      const stopped = await f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
      });
      expect(stopReason(stopped)).toBe('unconfirmed');
      expect(f.settings().share).toEqual(record());
      // Only the cloud's own delete confirms it.
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
        }),
      ).toEqual({
        ok: true,
      });
      expect(f.settings().share).toBeNull();
    });

    it('a cloud read with no public link returns no link; the cached one stands in only when the cloud can’t be read', async () => {
      const f = share({ stored: record({ externalId: LINK_ID }) });
      f.reads.push(row({ publicShare: null }));
      const revoked = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(revoked.remote.status).toBe('ok');
      expect(revoked.share?.link).toBeNull();
      // Rule T (CAN-9780): the link is the public-share row's id, never the
      // Bot's, whatever path an older cloud sends.
      f.reads.length = 0;
      f.reads.push(
        row({
          publicShare: { ...link, sharePath: botSharePath(SHARED_ID) },
        }),
      );
      const online = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(online.share?.link).toBe(
        `https://cloud.test${botSharePath(LINK_ID)}`,
      );
      for (const failure of [
        new CanopyCloudClientError('http-error', 'Bad gateway', 502),
        notFound(),
      ]) {
        f.reads.length = 0;
        f.reads.push(failure);
        const offline = await f.handlers.getState(event, { botId: SHARE_BOT });
        expect(offline.remote.status).not.toBe('ok');
        expect(offline.share?.link).toBe(online.share?.link);
      }
    });

    it('a public link is shown only for a share row id, never built from the Bot’s id (CAN-9780)', async () => {
      // A confirmed public share with no cached row id (an older record)
      // shows no link offline rather than the Bot's, which never opens.
      const f = share({ stored: record({ externalId: null }) });
      f.reads.push(
        new CanopyCloudClientError('http-error', 'Bad gateway', 502),
      );
      const offline = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(offline.remote.status).not.toBe('ok');
      expect(offline.share?.link).toBeNull();
      // A cloud row id that isn't a link id is no link either.
      f.reads.length = 0;
      f.reads.push(
        row({ publicShare: { ...link, externalId: `${SHARED_ID}/../x` } }),
      );
      const odd = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(odd.remote.status).toBe('ok');
      expect(odd.share?.link).toBeNull();
    });

    it('a successful cloud read is the share’s state: an audience committed elsewhere shows the cloud’s audience and link, not the record’s', async () => {
      const f = share();
      const hash = await f.preview();
      // The record says Team: its update to an organization committed in
      // the cloud, but the reply was lost.
      f.setCleanupRead({
        status: 'read',
        share: record({ audience: 'team', pendingAudience: 'organization' }),
      });
      f.reads.push(
        row({ shareScope: 'organization', contentHash: hash, updatedAt: T2 }),
      );
      const moved = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(moved.share).toEqual({
        sharedBotId: SHARED_ID,
        audience: 'organization',
        publishedAt: T2,
        includePlugins: true,
        includeRoutines: false,
        link: `https://cloud.test${botSharePath(SHARED_ID)}`,
      });
      // What the cloud holds is what this computer would send.
      expect(moved.changedSinceShared).toBe(false);
      // A private cloud row is the public audience, with the cloud's link.
      f.reads.length = 0;
      f.reads.push(
        row({
          contentHash: hash,
          updatedAt: T3,
          publicShare: {
            ...link,
            externalId: LINK_2,
            sharePath: botSharePath(LINK_2),
          },
        }),
      );
      const linked = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(linked.share).toEqual(
        expect.objectContaining({
          audience: 'public',
          publishedAt: T3,
          link: `https://cloud.test${botSharePath(LINK_2)}`,
        }),
      );
    });

    it('a refused update puts the pending audience and include choice back; an unknown outcome keeps them', async () => {
      const f = share({ stored: record() });
      f.reads.push(row());
      const preview = await f.preview();
      const moveToTeam = async (): Promise<BotSharePublishResponse> =>
        f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        });
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError('http-error', 'No permission', 403),
      );
      expect(refusal(await moveToTeam()).reason).toBe('failed');
      expect(f.settings().share).toEqual(record());
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError('http-error', 'Bad gateway', 502),
      );
      expect(refusal(await moveToTeam()).reason).toBe('failed');
      // CAN-9528: the sent choice and version stay with the pending mark.
      expect(f.settings().share).toEqual(
        record({
          pendingAudience: 'team',
          pendingInclude: {
            plugins: true,
            routines: false,
            contentHash: preview,
          },
        }),
      );
    });

    it('the reviewed update’s own 404 for the share is unconfirmed: the pending audience goes back and nothing else is sent', async () => {
      // The reread succeeds; the publisher then loses access before the
      // reviewed update, which answers the cloud's own "not found".
      const f = share({ stored: record() });
      f.reads.push(row());
      const preview = await f.preview();
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Bot not found',
          404,
          undefined,
          undefined,
          true,
        ),
      );
      const moved = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(moved.reason).toBe('unconfirmed');
      expect(f.settings().share).toEqual(record());
      expect(f.client.update).toHaveBeenCalledTimes(1);
      expect(f.client.create).not.toHaveBeenCalled();
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.client.remove).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
    });

    it('a retention or plugins save keeps a damaged share record as stored, and never writes over an unreadable file', () => {
      const damaged = { audience: 'everyone', sharedBotId: SHARED_ID };
      const raw = JSON.stringify({ version: 1, share: damaged });
      const defaults = normalizeBotSettings(undefined);
      for (const patch of [
        { archiveRetentionDays: 30 },
        { pluginSelections: defaults.definition.pluginSelections },
      ]) {
        const written: unknown = JSON.parse(
          botSettingsForWrite(raw, patch).text,
        );
        expect(written).toEqual(expect.objectContaining({ share: damaged }));
        // A well-formed record is kept too, and none appears from nowhere.
        expect(
          JSON.parse(
            botSettingsForWrite(JSON.stringify({ share: record() }), patch)
              .text,
          ),
        ).toEqual(expect.objectContaining({ share: record() }));
        expect(JSON.parse(botSettingsForWrite(null, patch).text)).toEqual(
          expect.objectContaining({ share: null }),
        );
        for (const unreadable of ['{"version":1,', '[]'])
          expect(() => botSettingsForWrite(unreadable, patch)).toThrow(
            BotSettingsUnreadableError,
          );
      }
      // Only an explicit share (Stop sharing, Forget this share) replaces it.
      expect(
        JSON.parse(botSettingsForWrite(raw, { share: null }).text),
      ).toEqual(expect.objectContaining({ share: null }));
    });
  });

  describe('rule N: every queued write re-checks what was reviewed, at the moment it writes', () => {
    const SHARED_B = '33333333-3333-4333-8333-333333333333';
    const TEAM = '22222222-2222-4222-8222-222222222222';
    const reviewedA = {
      expectedSharedBotId: SHARED_ID,
      expectedContentHash: 'h1',
      expectedUpdatedAt: T1,
      expectedPublicShareId: null,
    };

    it('a stale Stop, Forget, update or link retry for share A never touches share B made since: changed_elsewhere, and Stop still reaches B', async () => {
      const f = share({ stored: record({ audience: 'team' }) });
      // One window forgets A.
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
          forget: true,
        }),
      ).toEqual({ ok: true });
      expect(f.settings().share).toBeNull();
      // Another window reviews a fresh "no share" state and creates B.
      f.client.create.mockImplementationOnce(() => {
        f.writes.push('create');
        return Promise.resolve(
          row({ id: SHARED_B, shareScope: 'team', updatedAt: T2 }),
        );
      });
      const preview = await f.preview();
      const created = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'team',
        teamId: TEAM,
        include: { plugins: true, routines: false },
        previewContentHash: preview,
      });
      expect(created.ok).toBe(true);
      const recordB = f.settings().share;
      expect(recordB?.sharedBotId).toBe(SHARED_B);
      f.client.get.mockClear();
      // Dialogs still showing A act late.
      for (const forget of [true, undefined]) {
        expect(
          stopReason(
            await f.handlers.stop(event, {
              botId: SHARE_BOT,
              expectedSharedBotId: SHARED_ID,
              ...(forget === true ? { forget } : {}),
            }),
          ),
        ).toBe('changed_elsewhere');
      }
      // A dialog that saw an unreadable record can't forget B either.
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: null,
            forget: true,
          }),
        ),
      ).toBe('changed_elsewhere');
      expect(
        refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            ...reviewedA,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(
        refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            ...reviewedA,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // Nothing was read, sent or written for A.
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.writes).toEqual(['create']);
      expect(f.settings().share).toEqual(recordB);
      // Stop for B, as reviewed, still reaches B in the cloud.
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_B,
          }),
        ),
      ).toBe('ok');
      expect(f.client.remove).toHaveBeenCalledWith(SHARED_B, credential);
      expect(f.writes).toEqual(['create', 'remove']);
      expect(f.settings().share).toBeNull();
    });

    it('Bots turned off during the link retry’s reread: experiment_off, and no public link is sent', async () => {
      const f = share({ stored: record() });
      f.client.get.mockImplementationOnce(() => {
        f.setEnabled(false);
        return Promise.resolve(row());
      });
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          ...reviewedA,
        }),
      );
      expect(response.reason).toBe('experiment_off');
      expect(f.client.get).toHaveBeenCalledTimes(1);
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record());
    });

    it('Bots turned off mid-operation stops every other write before it is sent: create, update, Stop and a queued Forget', async () => {
      // Share: turned off while the copy is built.
      const c = share();
      const preview = await c.preview();
      c.during('build', () => c.setEnabled(false));
      expect(
        refusal(
          await c.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'team',
            teamId: TEAM,
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('experiment_off');
      expect(c.client.create).not.toHaveBeenCalled();
      expect(c.settings().share).toBeNull();
      // Update: turned off during the reread of the reviewed copy.
      const u = share({ stored: record() });
      const updatePreview = await u.preview();
      u.client.get.mockImplementationOnce(() => {
        u.setEnabled(false);
        return Promise.resolve(row());
      });
      expect(
        refusal(
          await u.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'team',
            teamId: TEAM,
            include: { plugins: true, routines: false },
            ...reviewedA,
            previewContentHash: updatePreview,
          }),
        ).reason,
      ).toBe('experiment_off');
      expect(u.client.update).not.toHaveBeenCalled();
      // Not even marked pending.
      expect(u.settings().share).toEqual(record());
      // Stop: turned off while the credential is read.
      const s = share({ stored: record() });
      s.during('credential', () => s.setEnabled(false));
      expect(
        stopReason(
          await s.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
          }),
        ),
      ).toBe('experiment_off');
      expect(s.client.remove).not.toHaveBeenCalled();
      expect(s.settings().share).toEqual(record());
      // Forget: queued behind a link retry, and turned off before it runs.
      const q = share({ stored: record() });
      let release: (detail: SharedBotDetail) => void = () => undefined;
      q.client.get.mockImplementationOnce(
        () =>
          new Promise<SharedBotDetail>((resolve) => {
            release = resolve;
          }),
      );
      const retry = q.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        ...reviewedA,
      });
      const forget = q.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
        forget: true,
      });
      // Both passed the gate before they were queued.
      await new Promise((resolve) => setImmediate(resolve));
      q.setEnabled(false);
      release(row());
      expect(refusal(await retry).reason).toBe('experiment_off');
      expect(stopReason(await forget)).toBe('experiment_off');
      expect(q.client.publishPublic).not.toHaveBeenCalled();
      expect(q.writes).toEqual([]);
      expect(q.settings().share).toEqual(record());
    });

    it('a stale Delete anyway after the record was replaced forgets nothing: changed_elsewhere, and the new share stays recorded', async () => {
      const f = share({ stored: record({ audience: 'team' }) });
      // Stop of A gets a 404: the confirm offers Forget for A.
      f.client.remove.mockRejectedValueOnce(notFound());
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
          }),
        ),
      ).toBe('unconfirmed');
      // While the offer is open, A is cleared and the Bot shared again as B.
      f.replaceRecord(record({ sharedBotId: SHARED_B, audience: 'public' }));
      // Delete anyway names A.
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
            forget: true,
          }),
        ),
      ).toBe('changed_elsewhere');
      expect(f.settings().share?.sharedBotId).toBe(SHARED_B);
      expect(f.writes).toEqual([]);
    });

    it('rule N (c): a share reviewed under one account is never written under another: changed_elsewhere, and nothing is sent', async () => {
      const other: CanopyCloudCredentialContext = {
        ...credential,
        apiKey: 'key-u2',
        account: {
          id: 'u2',
          name: 'Bo',
          email: 'bo@example.test',
          role: 'ADMIN',
        },
      };
      // Reviewed under u1, confirmed after switching to u2.
      const f = share();
      const preview = await f.preview();
      f.signIn(other);
      expect(
        refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // Switched while the copy is built: the create is never sent.
      const b = share();
      const buildPreview = await b.preview();
      b.during('build', () => b.signIn(other));
      expect(
        refusal(
          await b.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: buildPreview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // Signed out during the reread before a link retry: no link.
      const r = share({ stored: record() });
      r.client.get.mockImplementationOnce(() => {
        r.signIn(null);
        return Promise.resolve(row());
      });
      expect(
        refusal(
          await r.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            ...reviewedA,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      for (const h of [f, b, r]) {
        expect(h.writes).toEqual([]);
        expect(h.client.create).not.toHaveBeenCalled();
        expect(h.client.publishPublic).not.toHaveBeenCalled();
      }
      expect(f.settings().share).toBeNull();
      expect(b.settings().share).toBeNull();
      expect(r.settings().share).toEqual(record());
    });

    it('rule N′: the account switches while the last settings read is awaited: changed_elsewhere, and no create, update or link is sent', async () => {
      const other: CanopyCloudCredentialContext = {
        ...credential,
        apiKey: 'key-u2',
        account: {
          id: 'u2',
          name: 'Bo',
          email: 'bo@example.test',
          role: 'ADMIN',
        },
      };
      // A first share: the switch lands during the settings read of the
      // check made after the pending create is saved, immediately before
      // the create.
      const c = share();
      const preview = await c.preview();
      c.during('save', () => c.during('settings', () => c.signIn(other)));
      expect(
        refusal(
          await c.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // An update: the switch lands during the settings read after the
      // reread.
      const u = share({ stored: record() });
      const updatePreview = await u.preview();
      u.client.get.mockImplementationOnce(() => {
        u.during('settings', () => u.signIn(other));
        return Promise.resolve(row());
      });
      expect(
        refusal(
          await u.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            ...reviewedA,
            previewContentHash: updatePreview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // A link retry: the same, before the link is published.
      const l = share({ stored: record() });
      l.client.get.mockImplementationOnce(() => {
        l.during('settings', () => l.signIn(other));
        return Promise.resolve(row());
      });
      expect(
        refusal(
          await l.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            ...reviewedA,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      for (const h of [c, u, l]) {
        expect(h.writes).toEqual([]);
        expect(h.client.create).not.toHaveBeenCalled();
        expect(h.client.update).not.toHaveBeenCalled();
        expect(h.client.publishPublic).not.toHaveBeenCalled();
      }
      // Nothing was sent, so nothing is recorded or left pending.
      expect(c.settings().share).toBeNull();
      expect(u.settings().share).toEqual(record());
      expect(l.settings().share).toEqual(record());
    });

    it('rule N (a′): a Bot whose preview fails (instructions over the shared-format limit) still names its share from the record; Stop with that id removes it, so Delete goes on', async () => {
      const f = share({ stored: record({ audience: 'team' }) });
      f.oversize();
      await expect(f.preview()).rejects.toThrow();
      // The record-only read (the window's api.bots.shareGetRecord, on the
      // get-state channel) builds nothing and asks no cloud.
      expect(
        await f.handlers.getRecord(event, {
          botId: SHARE_BOT,
          recordOnly: true,
        }),
      ).toEqual({ sharedBotId: SHARED_ID });
      expect(f.client.get).not.toHaveBeenCalled();
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['remove']);
      expect(f.settings().share).toBeNull();
      // An unreadable record is a refusal, never "not shared": the gate
      // offers Delete anyway.
      f.setCleanupRead({ status: 'unreadable' });
      await expect(
        f.handlers.getRecord(event, { botId: SHARE_BOT, recordOnly: true }),
      ).rejects.toThrow();
    });

    it('rule N (a″): a share published after Archive’s opening read is stopped at Confirm, which reads the record again', async () => {
      const f = share();
      const read = (): Promise<{ sharedBotId: string | null }> =>
        f.handlers.getRecord(event, { botId: SHARE_BOT, recordOnly: true });
      // The confirm opens: not shared.
      expect(await read()).toEqual({ sharedBotId: null });
      // Another window shares the Bot before Confirm.
      const preview = await f.preview();
      expect(
        (
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            audience: 'team',
            teamId: TEAM,
            include: { plugins: false, routines: false },
            expectedAccountId: ACCOUNT_ID,
            previewContentHash: preview,
          })
        ).ok,
      ).toBe(true);
      // Confirm (ticked by default) reads the record again and stops it.
      const atConfirm = await read();
      expect(atConfirm.sharedBotId).not.toBeNull();
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: atConfirm.sharedBotId,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'remove']);
      expect(f.settings().share).toBeNull();
    });

    describe('the record of a cloud write that landed is saved even when Bots were turned off meanwhile (production settings writer and Labs gate)', () => {
      let root: string;
      let previousDataDir: string | undefined;
      beforeAll(() => {
        previousDataDir = process.env.CANOPY_DATA_DIR;
        root = sharedRealDataDir();
        process.env.CANOPY_DATA_DIR = root;
        resetResolvedCanopyDataDirForTests();
      });
      afterEach(() => {
        gate.enabled = true;
      });
      afterAll(() => {
        if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = previousDataDir;
        resetResolvedCanopyDataDirForTests();
      });

      /** A custom Bot in the real registry, its settings on disk. */
      async function realBot(name: string): Promise<BotId> {
        gate.enabled = true;
        const store = getBotRegistryStore();
        await store.load();
        return (
          await store.create({
            name,
            description: null,
            glyph: { kind: 'default' },
            pins: [],
            showInSidebar: true,
            pinnedToTop: false,
          })
        ).botId;
      }

      it('Stop: Bots turned off while the delete is in flight; the delete lands, the record is cleared, and a retried Stop after Bots come back finds no share', async () => {
        const botId = await realBot('Stop helper');
        await updateBotSettings(botId, { share: record() });
        const f = share({ realBot: botId });
        f.client.remove.mockImplementationOnce((): Promise<void> => {
          f.writes.push('remove');
          f.setEnabled(false);
          return Promise.resolve();
        });
        expect(
          stopReason(
            await f.handlers.stop(event, {
              botId,
              expectedSharedBotId: SHARED_ID,
            }),
          ),
        ).toBe('ok');
        expect(f.writes).toEqual(['remove']);
        // The gate still holds every forward settings write.
        await expect(
          updateBotSettings(botId, { share: null }),
        ).rejects.toBeInstanceOf(BotHomeUnavailableError);
        f.setEnabled(true);
        expect(await readBotShareForCleanup(botId)).toEqual({
          status: 'read',
          share: null,
        });
        expect(
          stopReason(
            await f.handlers.stop(event, {
              botId,
              expectedSharedBotId: SHARED_ID,
            }),
          ),
        ).toBe('ok');
        const state = await f.handlers.getState(event, { botId });
        expect(state.share).toBeNull();
        expect(state.remote).toEqual({ status: 'none' });
        expect(f.client.remove).toHaveBeenCalledTimes(1);
        expect(f.client.get).not.toHaveBeenCalled();
      });

      it('CAN-9808: a confirmed Stop on a deleted Bot clears its record, so the restored Bot reads as not shared; a Stop that was not confirmed keeps it, and Stop reaches it after the restore', async () => {
        const store = getBotRegistryStore();
        const deleted = async (name: string): Promise<BotId> => {
          const botId = await realBot(name);
          await updateBotSettings(botId, { share: record() });
          const live = store.snapshot().find((bot) => bot.botId === botId);
          await store.delete(botId, live?.revision ?? 0);
          return botId;
        };
        const stop = (
          f: ShareHarness,
          botId: BotId,
        ): Promise<BotShareStopResponse> =>
          f.handlers.stop(event, { botId, expectedSharedBotId: SHARED_ID });
        const recorded = async (botId: BotId): Promise<unknown> => {
          const read = await readBotShareForCleanup(botId);
          return read.status === 'read' ? read.share : read.status;
        };

        // Confirmed: the cloud's delete lands while the Bot is deleted.
        const gone = await deleted('Stopped deleted helper');
        const f = share({ realBot: gone });
        expect(stopReason(await stop(f, gone))).toBe('ok');
        expect(f.writes).toEqual(['remove']);
        expect(await recorded(gone)).toBeNull();
        await store.restoreDeleted(gone);
        const state = await f.handlers.getState(event, { botId: gone });
        expect(state.share).toBeNull();
        expect(state.remote).toEqual({ status: 'none' });
        expect(f.client.get).not.toHaveBeenCalled();

        // Not confirmed: the delete's reply is lost. The record stays, so
        // the restored Bot still shows the share, and Stop removes it.
        const kept = await deleted('Unstopped deleted helper');
        const g = share({ realBot: kept });
        g.client.remove.mockRejectedValueOnce(lostReply());
        expect(stopReason(await stop(g, kept))).toBe('failed');
        expect(await recorded(kept)).toEqual(record());
        await store.restoreDeleted(kept);
        expect(
          (await g.handlers.getState(event, { botId: kept })).share,
        ).not.toBeNull();
        expect(stopReason(await stop(g, kept))).toBe('ok');
        expect(await recorded(kept)).toBeNull();

        // A purge removed the files but not yet the tombstone: the clear
        // after a confirmed Stop never brings the folder back (a guard for
        // the lock's `createDirectory: false`; develop refused the clear).
        const purged = await deleted('Purged deleted helper');
        const p = share({ realBot: purged });
        const folder = dirname(getCustomBotSettingsFilePath(purged));
        p.client.remove.mockImplementationOnce((): Promise<void> => {
          p.writes.push('remove');
          rmSync(folder, { recursive: true, force: true });
          return Promise.resolve();
        });
        expect(stopReason(await stop(p, purged))).toBe('ok');
        expect(p.writes).toEqual(['remove']);
        expect(existsSync(folder)).toBe(false);
        expect(
          store.snapshot().find((bot) => bot.botId === purged)?.deletedAt,
        ).toEqual(expect.any(String));
      });

      describe('CAN-9594: a Bot is deleted only once its share is gone, whoever asks', () => {
        /** Main's delete owner over the real registry and the share handlers. */
        function deletion(
          f: ShareHarness,
          hooks: {
            running?: () => boolean;
            beforeArchive?: () => Promise<void>;
            beforeTombstone?: () => Promise<void>;
            /** Once a stop, or the undo of a restore, waits its turn. */
            queued?: () => void;
          } = {},
        ): BotDeletionService {
          const store = getBotRegistryStore();
          const archive = createBotArchiveService({
            store,
            isEnabled: () => true,
            log: () => undefined,
            beginStops: () => [],
          });
          return createBotDeletionService({
            store,
            archive: {
              archive: async (botId, options) => {
                await hooks.beforeArchive?.();
                return archive.archive(botId, options);
              },
            },
            share: {
              ...f.handlers,
              stopForDelete: (botId, accept) => {
                const stop = f.handlers.stopForDelete(botId, accept);
                hooks.queued?.();
                return stop;
              },
              runIfUnshared: (botId, run) => {
                const ran = f.handlers.runIfUnshared(botId, run);
                hooks.queued?.();
                return ran;
              },
            },
            isEnabled: () => true,
            log: () => undefined,
            hasRunningTurns: () => Promise.resolve(hooks.running?.() === true),
            listTasks: () => Promise.resolve([]),
            archiveTask: () => Promise.resolve(),
            tombstone: async (botId, revision) => {
              await hooks.beforeTombstone?.();
              return store.delete(botId, revision);
            },
            markSchedulesDeleted: () => Promise.resolve([]),
            clearSchedulesDeletedReason: () => Promise.resolve(),
            countArchivedEntries: () => Promise.resolve(0),
            retentionDays: () => Promise.resolve(30),
            removeBotFiles: () => Promise.resolve(),
          });
        }
        const bot = (botId: BotId): BotRecord => {
          const found = getBotRegistryStore()
            .snapshot()
            .find((candidate) => candidate.botId === botId);
          if (found === undefined) throw new Error('The Bot is gone.');
          return found;
        };
        /** The delete's refusal, or `deleted`. */
        const outcome = async (
          run: Promise<unknown>,
        ): Promise<{ reason: string; message: string }> => {
          try {
            await run;
            return { reason: 'deleted', message: '' };
          } catch (error) {
            if (!(error instanceof BotDeleteError)) throw error;
            return { reason: error.reason, message: error.message };
          }
        };
        const shareNow = async (
          f: ShareHarness,
          botId: BotId,
        ): Promise<BotSharePublishResponse> =>
          f.handlers.publish(event, {
            ...TEAM_SHARE,
            botId,
            previewContentHash: (await f.handlers.getState(event, { botId }))
              .currentContentHash,
          });

        /** Holds the next Share's reply back, the share already made. */
        const holdCreate = (
          f: ShareHarness,
        ): { readonly sent: Promise<void>; readonly answer: () => void } => {
          const create = f.client.create.getMockImplementation();
          let release = (): void => undefined;
          let started = (): void => undefined;
          const sent = new Promise<void>((resolve) => {
            started = resolve;
          });
          f.client.create.mockImplementation(async (body, sentAs) => {
            const reply = create?.(body, sentAs);
            const held = new Promise<void>((resolve) => {
              release = resolve;
            });
            started();
            await held;
            if (reply === undefined) throw new Error('no cloud');
            return reply;
          });
          return { sent, answer: () => release() };
        };

        it('a delete that no window stopped the share for stops it first; a Bot never shared deletes signed out, with no cloud call', async () => {
          const shared = await realBot('Delete shared');
          const f = share({ realBot: shared });
          const cloud = keyedCloud(f, []);
          expect((await shareNow(f, shared)).ok).toBe(true);
          await deletion(f).delete(shared);
          expect(cloud.live.size).toBe(0);
          expect(bot(shared).deletedAt).not.toBeNull();

          const plain = await realBot('Delete plain');
          const g = share({ realBot: plain });
          g.signIn(null);
          await deletion(g).delete(plain);
          expect(g.writes).toEqual([]);
          expect(bot(plain).deletedAt).not.toBeNull();
        });

        it('another window’s Share between the stop and the delete, its reply still pending, is stopped before the Bot goes; one sent later is refused', async () => {
          const botId = await realBot('Delete raced');
          const f = share({ realBot: botId });
          const cloud = keyedCloud(f, []);
          const held = holdCreate(f);
          let other: Promise<BotSharePublishResponse> | undefined;
          let late: Promise<BotSharePublishResponse> | undefined;
          const preview = await f.handlers.getState(event, { botId });
          await deletion(f, {
            beforeArchive: async () => {
              other = shareNow(f, botId);
              await held.sent;
            },
            // The reply lands only once the delete waits behind it.
            queued: () => held.answer(),
            beforeTombstone: async () => {
              late = f.handlers.publish(event, {
                ...TEAM_SHARE,
                botId,
                previewContentHash: preview.currentContentHash,
              });
              await late;
            },
          }).delete(botId);
          expect((await other)?.ok).toBe(true);
          expect((await late)?.ok).toBe(false);
          expect(f.client.create).toHaveBeenCalledTimes(1);
          expect(cloud.live.size).toBe(0);
          expect(bot(botId).deletedAt).not.toBeNull();
        });

        it('a stop that fails changes nothing and says why; only a share that can’t be confirmed gone may be forgotten', async () => {
          const botId = await realBot('Delete refused');
          await updateBotSettings(botId, { share: record() });
          const f = share({ realBot: botId });
          const before = bot(botId);
          const refused = async (): Promise<{
            reason: string;
            message: string;
          }> => {
            const result = await outcome(deletion(f).delete(botId));
            expect(bot(botId)).toEqual(before);
            expect(await readBotShareForCleanup(botId)).toMatchObject({
              share: { sharedBotId: SHARED_ID },
            });
            return result;
          };
          f.client.remove.mockRejectedValueOnce(lostReply());
          expect(await refused()).toEqual({
            reason: 'sharing_not_stopped',
            message: 'socket hang up',
          });
          f.signIn(null);
          expect(await refused()).toEqual({
            reason: 'sharing_not_stopped',
            message: 'Log in to stop sharing this Bot.',
          });
          f.signIn({
            ...credential,
            account: {
              id: 'u2',
              name: 'Bea',
              email: 'bea@example.test',
              role: 'ADMIN',
            },
          });
          expect((await refused()).reason).toBe('share_unconfirmed');
          f.signIn(credential);
          f.client.remove.mockRejectedValueOnce(notFound());
          expect((await refused()).reason).toBe('share_unconfirmed');
          // Nor is an edit made while the stop ran deleted unseen.
          f.client.remove.mockImplementationOnce(async () => {
            await getBotRegistryStore().update(botId, before.revision, {
              name: 'Delete renamed',
            });
          });
          expect(
            (await outcome(deletion(f).delete(botId, before.revision))).reason,
          ).toBe('changed_meanwhile');
          expect(bot(botId)).toMatchObject({
            name: 'Delete renamed',
            deletedAt: null,
          });
          expect(bot(botId).archive).toBeUndefined();
        });

        it('an Unarchive and Share after the last stop refuse the delete; a running chat refuses it before the share is stopped', async () => {
          const botId = await realBot('Delete unarchived');
          const f = share({ realBot: botId });
          const cloud = keyedCloud(f, []);
          const service = deletion(f, {
            beforeTombstone: async () => {
              await getBotRegistryStore().setArchiveState(
                botId,
                'archived',
                'active',
              );
              await shareNow(f, botId);
            },
          });
          expect((await outcome(service.delete(botId))).reason).toBe(
            'changed_meanwhile',
          );
          expect(bot(botId).deletedAt).toBeNull();
          expect(cloud.live.size).toBe(1);
          expect(
            (await outcome(deletion(f, { running: () => true }).delete(botId)))
              .reason,
          ).toBe('turns_running');
          expect(cloud.live.size).toBe(1);
        });

        it('Bot settings’ Delete answers both share refusals with their own reason and sentence', async () => {
          const botId = await realBot('Delete over IPC');
          await updateBotSettings(botId, { share: record() });
          const f = share({ realBot: botId });
          const runtime = createDesktopRuntime({
            botsHost: {
              store: getBotRegistryStore(),
              visibility: getBotVisibility(),
              postCreate: [],
              deletion: deletion(f),
            },
          });
          const handlers = createBotSettingsHandlers({
            isTrustedSender: () => true,
            isEnabled: () => true,
            runtime: () => runtime,
            readAlwaysAllow: () => Promise.resolve(false),
            setAlwaysAllow: () => Promise.resolve(),
          });
          f.signIn(null);
          expect(await handlers.remove(event, { botId })).toEqual({
            ok: false,
            reason: 'sharing_not_stopped',
            message: 'Log in to stop sharing this Bot.',
          });
          f.signIn(credential);
          f.client.remove.mockRejectedValueOnce(notFound());
          expect(await handlers.remove(event, { botId })).toMatchObject({
            ok: false,
            reason: 'share_unconfirmed',
            message:
              'Couldn’t confirm this Bot’s shared copy is gone, so it still counts as shared. This account may have lost access to it. Open Share to try again or forget this share.',
          });
          expect(await handlers.remove(event, { botId })).toMatchObject({
            ok: true,
          });
        });

        it('a share made during the delete that can’t be stopped keeps the Bot, archived, and the next delete finishes', async () => {
          const botId = await realBot('Delete late failure');
          const f = share({ realBot: botId });
          const cloud = keyedCloud(f, []);
          f.client.remove.mockRejectedValueOnce(lostReply());
          const service = deletion(f, {
            beforeArchive: async () => {
              if (f.client.create.mock.calls.length === 0)
                await shareNow(f, botId);
            },
          });
          expect(await outcome(service.delete(botId))).toEqual({
            reason: 'sharing_not_stopped',
            message:
              'This Bot is archived, but not deleted: it was shared while it was being deleted, and sharing couldn’t be stopped. Try deleting it again.',
          });
          expect(bot(botId)).toMatchObject({
            archive: { state: 'archived' },
            deletedAt: null,
          });
          expect(cloud.live.size).toBe(1);
          await service.delete(botId);
          expect(cloud.live.size).toBe(0);
          expect(bot(botId).deletedAt).not.toBeNull();
        });

        it('an unreadable share record keeps the Bot until the person accepts it in the Delete dialog, for one delete only', async () => {
          const botId = await realBot('Delete unreadable');
          const f = share({ realBot: botId });
          f.useRealShareReader();
          const file = getCustomBotSettingsFilePath(botId);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, '{ not json');
          let running = false;
          const service = deletion(f, { running: () => running });
          const refused = async (): Promise<string> =>
            (await outcome(service.delete(botId))).reason;
          const forget = (forDelete: boolean): Promise<BotShareStopResponse> =>
            f.handlers.stop(event, {
              botId,
              expectedSharedBotId: null,
              forget: true,
              ...(forDelete ? { forDelete: true } : {}),
            });
          expect(await refused()).toBe('share_unconfirmed');
          // "Archive anyway" accepts nothing for a delete.
          expect(stopReason(await forget(false))).toBe('ok');
          expect(await refused()).toBe('share_unconfirmed');
          // Any outcome uses the acceptance up.
          expect(stopReason(await forget(true))).toBe('ok');
          // Nor does it outlive the confirm it was given in.
          await expect(
            f.handlers.getRecord(event, { botId, recordOnly: true }),
          ).rejects.toThrow();
          expect(await refused()).toBe('share_unconfirmed');
          expect(stopReason(await forget(true))).toBe('ok');
          running = true;
          expect(await refused()).toBe('turns_running');
          running = false;
          expect(await refused()).toBe('share_unconfirmed');
          expect(bot(botId).archive).toBeUndefined();
          expect(stopReason(await forget(true))).toBe('ok');
          await service.delete(botId);
          expect(bot(botId).deletedAt).not.toBeNull();
          expect(f.writes).toEqual([]);
        });

        it('a failed restore deletes the Bot again only while it has no share', async () => {
          for (const shares of [false, true]) {
            const botId = await realBot(`Restore undone ${String(shares)}`);
            const f = share({ realBot: botId });
            const cloud = keyedCloud(f, []);
            const held = holdCreate(f);
            let restoring = false;
            const service = deletion(f, {
              queued: () => {
                if (restoring) held.answer();
              },
            });
            await service.delete(botId);
            restoring = true;
            let other: Promise<BotSharePublishResponse> | undefined;
            await expect(
              service.restoreForEntry(projectIdForBotId(botId), {
                read: () => Promise.resolve('entry'),
                restored: () => Promise.resolve(false),
                restore: async () => {
                  if (shares) {
                    other = shareNow(f, botId);
                    await held.sent;
                  }
                  throw new Error('The disk is full.');
                },
              }),
            ).rejects.toThrow('The disk is full.');
            expect((await other)?.ok).toBe(shares ? true : undefined);
            expect(bot(botId).deletedAt === null).toBe(shares);
            expect(cloud.live.size).toBe(shares ? 1 : 0);
          }
        });

        describe('CAN-9988, CAN-9910: an archive that stops the share is core-daemon’s; main keeps only an unticked archive by this computer’s person', () => {
          const PERSON: CanopyCallerDescriptor = {
            principalId: 'local-desktop-user',
            clientInstanceId: 'renderer:main',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: [BOT_GRANTS.archiveWrite],
          };
          const CONTROLLER: CanopyCallerDescriptor = {
            ...PERSON,
            principalId: `${REMOTE_DEVICE_PRINCIPAL_PREFIX}phone`,
            clientInstanceId: `${REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX}1`,
          };
          /** The real dispatcher and archive service; no share queue in main. */
          function archiving(): ReturnType<typeof createDesktopRuntime> {
            return createDesktopRuntime({
              botsHost: {
                store: getBotRegistryStore(),
                visibility: getBotVisibility(),
                postCreate: [],
                archive: createBotArchiveService({
                  store: getBotRegistryStore(),
                  isEnabled: () => true,
                  log: () => undefined,
                  beginStops: () => [],
                }),
              },
            });
          }

          // The daemon's refusal words for these archives are pinned in the
          // daemon bots route seam (bot-proposals-golden.test.ts).
          it('unticked by this computer’s person archives and keeps the share; ticked, no choice or Remote Control goes to core-daemon, which isn’t here: refused, with the Bot active and the share untouched', async () => {
            for (const [name, stopSharing] of [
              ['Archive ticked', true],
              ['Archive older', undefined],
              ['Archive kept', false],
            ] as const) {
              const botId = await realBot(name);
              const f = share({ realBot: botId });
              const cloud = keyedCloud(f, []);
              expect((await shareNow(f, botId)).ok).toBe(true);
              const recorded = await readBotShareForCleanup(botId);
              expect(recorded).toMatchObject({ share: { audience: 'team' } });
              const runtime = archiving();
              const before = bot(botId);
              const archived = runtime.instruction(
                'core.bots.archive',
                stopSharing === undefined ? { botId } : { botId, stopSharing },
                { caller: PERSON },
              );
              if (stopSharing === false) {
                await archived;
                expect(bot(botId).archive?.state).toBe('archived');
              } else {
                await expect(archived).rejects.toBeInstanceOf(Error);
                expect(bot(botId)).toEqual(before);
                // Remote Control can't keep it, so it goes the same way.
                const remote = await writeBotArchiveForIpc(
                  runtime,
                  event,
                  () => CONTROLLER,
                  'core.bots.archive',
                  { botId, stopSharing: false },
                );
                expect(remote.ok).toBe(false);
                expect(bot(botId)).toEqual(before);
              }
              // Main never stopped the share itself.
              expect(f.client.remove).not.toHaveBeenCalled();
              expect(cloud.live.size).toBe(1);
              expect(await readBotShareForCleanup(botId)).toEqual(recorded);
            }
          });
        });
      });

      describe('rule Q′: a deleted Bot’s pending create is only fenced', () => {
        for (const forget of [false, true]) {
          it(`${forget ? 'Forget' : 'Stop'}: no create is sent, the key is fenced, and no share stays live`, async () => {
            const botId = await realBot(
              forget ? 'Fenced forget helper' : 'Fenced stop helper',
            );
            const f = share({ realBot: botId });
            const cloud = keyedCloud(f, ['lost']);
            const preview = (await f.handlers.getState(event, { botId }))
              .currentContentHash;
            refusal(
              await f.handlers.publish(event, {
                ...TEAM_SHARE,
                botId,
                previewContentHash: preview,
              }),
            );
            const id = sharedBotIdForCreateKey('u1', cloud.keys[0] ?? '', sha1);
            expect(cloud.live.has(id)).toBe(true);
            const store = getBotRegistryStore();
            const live = store.snapshot().find((bot) => bot.botId === botId);
            await store.delete(botId, live?.revision ?? 0);
            // The share read refuses a deleted Bot before any resend.
            await expect(
              f.handlers.getState(event, { botId }),
            ).rejects.toThrow();
            expect(
              stopReason(
                await f.handlers.stop(event, {
                  botId,
                  expectedSharedBotId: id,
                  ...(forget ? { forget: true as const } : {}),
                }),
              ),
            ).toBe('ok');
            expect(f.writes).toEqual(['create', 'fence']);
            expect(f.client.create).toHaveBeenCalledTimes(1);
            expect(cloud.live.size).toBe(0);
          });
        }
      });

      it('Share: Bots turned off while the create is in flight; the new share is recorded, not undone', async () => {
        const botId = await realBot('Share helper');
        const f = share({ realBot: botId });
        const preview = (await f.handlers.getState(event, { botId }))
          .currentContentHash;
        f.client.create.mockImplementationOnce((): Promise<SharedBotDetail> => {
          f.writes.push('create');
          f.setEnabled(false);
          return Promise.resolve(row());
        });
        const response = await f.handlers.publish(event, {
          botId,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: TEAM,
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        });
        expect(response.ok).toBe(true);
        expect(f.writes).toEqual(['create']);
        f.setEnabled(true);
        const stored = await readBotShareForCleanup(botId);
        expect(
          stored.status === 'read' ? stored.share?.sharedBotId : null,
        ).toBe(SHARED_ID);
      });

      it('rule Z: an Archive that starts during the account lookup before a create, update or link: refused, and nothing is sent', async () => {
        const archive = (botId: BotId) => async (): Promise<void> => {
          await getBotRegistryStore().setArchiveState(
            botId,
            'active',
            'archiving',
          );
        };
        const archived = {
          reason: 'failed',
          message: 'This Bot is archived.',
        };
        // A first share: during the lookup in the check made after the
        // pending create is saved, immediately before the create.
        const createBot = await realBot('Rule Z create');
        const c = share({ realBot: createBot });
        const createPreview = (
          await c.handlers.getState(event, { botId: createBot })
        ).currentContentHash;
        c.during('save', () => c.during('credential', archive(createBot)));
        expect(
          refusal(
            await c.handlers.publish(event, {
              botId: createBot,
              expectedAccountId: ACCOUNT_ID,
              audience: 'team',
              teamId: TEAM,
              include: { plugins: true, routines: false },
              previewContentHash: createPreview,
            }),
          ),
        ).toMatchObject(archived);
        // An update: during the lookup after the cloud reread.
        const updateBot = await realBot('Rule Z update');
        await updateBotSettings(updateBot, {
          share: record({ audience: 'team' }),
        });
        const u = share({ realBot: updateBot });
        const updatePreview = (
          await u.handlers.getState(event, { botId: updateBot })
        ).currentContentHash;
        u.client.get.mockImplementationOnce(() => {
          u.during('credential', archive(updateBot));
          return Promise.resolve(row({ shareScope: 'team' }));
        });
        expect(
          refusal(
            await u.handlers.publish(event, {
              botId: updateBot,
              expectedAccountId: ACCOUNT_ID,
              audience: 'team',
              teamId: TEAM,
              include: { plugins: true, routines: false },
              ...reviewedA,
              previewContentHash: updatePreview,
            }),
          ),
        ).toMatchObject(archived);
        // A link retry: during the lookup before the link is published.
        const linkBot = await realBot('Rule Z link');
        await updateBotSettings(linkBot, { share: record() });
        const l = share({ realBot: linkBot });
        l.client.get.mockImplementationOnce(() => {
          l.during('credential', archive(linkBot));
          return Promise.resolve(row());
        });
        expect(
          refusal(
            await l.handlers.publish(event, {
              botId: linkBot,
              expectedAccountId: ACCOUNT_ID,
              retryPublicLink: true,
              ...reviewedA,
            }),
          ),
        ).toMatchObject(archived);
        for (const h of [c, u, l]) {
          expect(h.writes).toEqual([]);
          expect(h.client.create).not.toHaveBeenCalled();
          expect(h.client.update).not.toHaveBeenCalled();
          expect(h.client.publishPublic).not.toHaveBeenCalled();
        }
        // Nothing was sent: no share recorded, and the others unchanged.
        expect(await readBotShareForCleanup(createBot)).toEqual({
          status: 'read',
          share: null,
        });
        expect(await readBotShareForCleanup(updateBot)).toEqual({
          status: 'read',
          share: record({ audience: 'team' }),
        });
        expect(await readBotShareForCleanup(linkBot)).toEqual({
          status: 'read',
          share: record(),
        });
      });

      describe('rule N matrix: every forward write, at each of its admission points, under each refusal (production settings reader and availability guard)', () => {
        type Refusal = 'identity' | 'labs_off' | 'archived';
        type Outcome = 'refused' | 'allowed';
        /** The record a row leaves: as it started, the other share, the share created, or none. */
        type Left = 'initial' | 'other' | 'created' | 'none';
        const OTHER = '44444444-4444-4444-8444-444444444444';
        const reviewedA = {
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          // Rule N (c): the account the dialog reviewed under.
          expectedAccountId: ACCOUNT_ID,
        };
        const refusedAs: Record<
          Refusal,
          { readonly reason: string; readonly message: string }
        > = {
          identity: {
            reason: 'changed_elsewhere',
            message: 'Changed elsewhere. Review again.',
          },
          labs_off: {
            reason: 'experiment_off',
            message: "Bots aren't available.",
          },
          archived: { reason: 'failed', message: 'This Bot is archived.' },
        };
        interface MatrixRow {
          readonly op: string;
          readonly point: string;
          readonly start: 'none' | 'team' | 'public' | 'malformed';
          /** Arranges for `fire` to run at the point, then runs the op. */
          readonly act: (
            f: ShareHarness,
            botId: BotId,
            fire: () => Promise<void>,
          ) => Promise<BotSharePublishResponse | BotShareStopResponse>;
          /** Cloud writes sent before the point. */
          readonly sentBefore: readonly string[];
          /** A pending mark was written before the point. */
          readonly pendingMark: boolean;
          /** A share landed before the point (`savedShare` is its record). */
          readonly landed: boolean;
          /** An archived Bot passes (Stop and Forget): the op's own success. */
          readonly archived: Outcome;
          readonly allowedWrites?: readonly string[];
          readonly left: Record<Refusal, Left>;
        }
        const team = {
          audience: 'team' as const,
          teamId: TEAM,
          include: { plugins: true, routines: false },
          expectedAccountId: ACCOUNT_ID,
        };
        const rows: readonly MatrixRow[] = [
          {
            op: 'Share (create)',
            point: 'before the create, after the build',
            start: 'none',
            act: async (f, botId, fire) => {
              const previewContentHash = await previewOf(f, botId);
              f.during('build', fire);
              return f.handlers.publish(event, {
                botId,
                ...team,
                previewContentHash,
              });
            },
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'refused',
            left: { identity: 'other', labs_off: 'none', archived: 'none' },
          },
          {
            op: 'Update',
            point: 'before the pending mark, after the cloud reread',
            start: 'team',
            act: async (f, botId, fire) => {
              const previewContentHash = await previewOf(f, botId);
              f.client.get.mockImplementationOnce(async () => {
                await fire();
                return row({ shareScope: 'team' });
              });
              return f.handlers.publish(event, {
                botId,
                ...team,
                ...reviewedA,
                previewContentHash,
              });
            },
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'refused',
            left: {
              identity: 'other',
              labs_off: 'initial',
              archived: 'initial',
            },
          },
          {
            op: 'Update',
            point: 'before the PUT, after the pending mark',
            start: 'team',
            act: async (f, botId, fire) => {
              const previewContentHash = await previewOf(f, botId);
              f.reads.push(row({ shareScope: 'team' }));
              f.during('save', fire);
              return f.handlers.publish(event, {
                botId,
                ...team,
                ...reviewedA,
                previewContentHash,
              });
            },
            sentBefore: [],
            pendingMark: true,
            landed: false,
            archived: 'refused',
            // Another share's record is not this mark to put back.
            left: {
              identity: 'other',
              labs_off: 'initial',
              archived: 'initial',
            },
          },
          {
            op: 'Public link after a first public share',
            point: 'before the link publish, after its reread',
            start: 'none',
            act: async (f, botId, fire) => {
              const previewContentHash = await previewOf(f, botId);
              f.client.get.mockImplementationOnce(async () => {
                await fire();
                return row();
              });
              return f.handlers.publish(event, {
                botId,
                audience: 'public',
                include: { plugins: true, routines: false },
                expectedAccountId: ACCOUNT_ID,
                previewContentHash,
              });
            },
            sentBefore: ['create'],
            pendingMark: false,
            landed: true,
            archived: 'refused',
            // The record of the create that landed is always saved.
            left: {
              identity: 'created',
              labs_off: 'created',
              archived: 'created',
            },
          },
          {
            op: 'Link retry',
            point: 'before the link publish, after its reread',
            start: 'public',
            act: (f, botId, fire) => {
              f.client.get.mockImplementationOnce(async () => {
                await fire();
                return row();
              });
              return f.handlers.publish(event, {
                botId,
                retryPublicLink: true,
                ...reviewedA,
              });
            },
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'refused',
            left: {
              identity: 'other',
              labs_off: 'initial',
              archived: 'initial',
            },
          },
          {
            op: 'Stop',
            point: 'before the DELETE, after the credential read',
            start: 'public',
            act: (f, botId, fire) => {
              f.during('credential', fire);
              return f.handlers.stop(event, {
                botId,
                expectedSharedBotId: SHARED_ID,
              });
            },
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'allowed',
            allowedWrites: ['remove'],
            left: { identity: 'other', labs_off: 'initial', archived: 'none' },
          },
          {
            op: 'Forget',
            point: 'before the record clear, while queued',
            start: 'public',
            act: (f, botId, fire) => queuedForget(f, botId, fire, SHARED_ID),
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'allowed',
            allowedWrites: [],
            left: { identity: 'other', labs_off: 'initial', archived: 'none' },
          },
          {
            op: 'Forget (malformed record)',
            point: 'before the record drop, while queued',
            start: 'malformed',
            act: (f, botId, fire) => queuedForget(f, botId, fire, null),
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'allowed',
            allowedWrites: [],
            left: { identity: 'other', labs_off: 'initial', archived: 'none' },
          },
        ];

        /**
         * Forget, queued behind a link retry that holds the per-Bot queue
         * (its credential read is pending); `fire` runs while it waits. The
         * retry is refused or fails on its own and sends nothing.
         */
        async function queuedForget(
          f: ShareHarness,
          botId: BotId,
          fire: () => Promise<void>,
          expectedSharedBotId: string | null,
        ): Promise<BotShareStopResponse> {
          let release: () => void = () => undefined;
          const waiting = new Promise<void>((resolve) => {
            release = resolve;
          });
          f.during('credential', () => waiting);
          const held = f.handlers.publish(event, {
            botId,
            retryPublicLink: true,
            ...reviewedA,
          });
          const forget = f.handlers.stop(event, {
            botId,
            expectedSharedBotId,
            forget: true,
          });
          // Both passed the gate before they were queued.
          await new Promise((resolve) => setImmediate(resolve));
          await fire();
          release();
          await held;
          return forget;
        }

        async function previewOf(
          f: ShareHarness,
          botId: BotId,
        ): Promise<string> {
          return (await f.handlers.getState(event, { botId }))
            .currentContentHash;
        }

        async function refuse(
          f: ShareHarness,
          botId: BotId,
          kind: Refusal,
        ): Promise<void> {
          if (kind === 'labs_off') f.setEnabled(false);
          else if (kind === 'archived')
            await getBotRegistryStore().setArchiveState(
              botId,
              'active',
              'archiving',
            );
          else
            await recordBotShare(botId, record({ sharedBotId: OTHER }), {
              allowArchived: true,
            });
        }

        let botCount = 0;
        for (const r of rows)
          for (const kind of ['identity', 'labs_off', 'archived'] as const) {
            const outcome: Outcome =
              kind === 'archived' ? r.archived : 'refused';
            it(`${r.op}, ${r.point}: ${kind} → ${outcome === 'refused' ? refusedAs[kind].reason : 'ok'}`, async () => {
              botCount += 1;
              const botId = await realBot(`Matrix ${botCount}`);
              const initial =
                r.start === 'team'
                  ? record({ audience: 'team' })
                  : r.start === 'public'
                    ? record()
                    : null;
              if (initial !== null)
                await updateBotSettings(botId, { share: initial });
              if (r.start === 'malformed') {
                await updateBotSettings(botId, { share: null });
                writeFileSync(
                  getCustomBotSettingsFilePath(botId),
                  JSON.stringify({ share: { sharedBotId: 42 } }),
                );
              }
              const f = share({ realBot: botId });
              const response = await r.act(f, botId, () =>
                refuse(f, botId, kind),
              );
              f.setEnabled(true);
              const after = await readBotShareForCleanup(botId);
              if (outcome === 'allowed') {
                expect(response).toEqual({ ok: true });
                expect(f.writes).toEqual(r.allowedWrites);
              } else {
                // The typed refusal, never a thrown error.
                expect(response).toMatchObject({
                  ok: false,
                  ...refusedAs[kind],
                });
                // Nothing is sent after the refusal.
                expect(f.writes).toEqual(r.sentBefore);
                expect(f.client.publishPublic).not.toHaveBeenCalled();
                expect(f.client.update).not.toHaveBeenCalled();
                expect(f.client.remove).not.toHaveBeenCalled();
                // The share that landed comes back as the partial result.
                expect(
                  'savedShare' in response
                    ? response.savedShare?.sharedBotId
                    : undefined,
                ).toBe(r.landed ? SHARED_ID : undefined);
              }
              const left = r.left[kind];
              if (left === 'initial' && r.start === 'malformed')
                expect(after).toEqual({ status: 'malformed_share' });
              else if (left === 'initial')
                // A pending mark written before the point is put back.
                expect(after).toEqual({ status: 'read', share: initial });
              else if (left === 'other')
                expect(
                  after.status === 'read' ? after.share?.sharedBotId : null,
                ).toBe(OTHER);
              else if (left === 'created')
                expect(after).toMatchObject({
                  status: 'read',
                  share: { sharedBotId: SHARED_ID, pendingAudience: null },
                });
              else expect(after).toEqual({ status: 'read', share: null });
              if (r.pendingMark && left === 'initial')
                expect(
                  after.status === 'read' ? after.share?.pendingAudience : '',
                ).toBeNull();
            });
          }
      });
    });
  });

  describe('rule S: a write whose reply was lost settles on its own retry (CAN-9794, CAN-9658)', () => {
    const T4 = '2026-12-07T13:00:00.000Z';
    const T5 = '2026-12-07T14:00:00.000Z';
    const hashOf = (bot: SharedBotDocument): string =>
      createHash('sha256').update(serializeSharedBotForHash(bot)).digest('hex');
    // The cloud's own "not found" (validated), as its routes answer it.
    const goneReply = (): CanopyCloudClientError =>
      new CanopyCloudClientError(
        'http-error',
        'Bot not found',
        404,
        undefined,
        undefined,
        true,
      );
    const conflictReply = (): CanopyCloudClientError =>
      new CanopyCloudClientError(
        'http-error',
        'This Bot changed.',
        409,
        undefined,
        undefined,
        true,
      );
    type CloudWrite = 'update' | 'publish' | 'remove';
    /**
     * One cloud row, kept as the hosted service keeps it: an update and a
     * public link each move its revision (rule R1, `advanceRevision`) and
     * are compared with the reviewed version first (409 otherwise); the
     * link is pinned to the row's content hash; a delete removes the row,
     * and a read or another delete then answers the cloud's own 404.
     * `lose(write)`: the next such write lands and its reply is lost.
     * `cutRead()`: the next read fails before reaching the cloud.
     */
    function revisionCloud(
      f: ShareHarness,
      start: SharedBotDetail | null,
    ): {
      readonly row: () => SharedBotDetail | null;
      readonly lose: (write: CloudWrite) => void;
      readonly cutRead: () => void;
    } {
      let current = start;
      const revisions = [T3, T4, T5];
      const lost = new Set<CloudWrite>();
      let readCut = false;
      const nextRevision = (): string => {
        const next = revisions.shift();
        if (next === undefined) throw new Error('No revision left.');
        return next;
      };
      const reply = <T>(write: CloudWrite, value: T): Promise<T> =>
        lost.delete(write)
          ? Promise.reject(lostReply())
          : Promise.resolve(value);
      const isReviewed = (now: SharedBotDetail, expected: Reviewed): boolean =>
        now.contentHash === expected.contentHash &&
        now.updatedAt === expected.updatedAt &&
        (now.publicShare?.externalId ?? null) === expected.publicShareId;
      f.client.get.mockImplementation(() => {
        if (readCut) {
          readCut = false;
          return Promise.reject(lostReply());
        }
        return current === null
          ? Promise.reject(goneReply())
          : Promise.resolve(current);
      });
      f.client.create.mockImplementation((body) => {
        f.writes.push('create');
        current = row({
          contentHash: hashOf(body.bot),
          shareScope: body.shareScope === 'team' ? 'team' : 'private',
        });
        return Promise.resolve(current);
      });
      f.client.update.mockImplementation((_id, body) => {
        f.writes.push('update');
        if (current === null) return Promise.reject(goneReply());
        if (
          body.expectedContentHash === undefined ||
          body.expectedUpdatedAt === undefined ||
          body.expectedPublicShareId === undefined ||
          !isReviewed(current, {
            contentHash: body.expectedContentHash,
            updatedAt: body.expectedUpdatedAt,
            publicShareId: body.expectedPublicShareId,
          })
        )
          return Promise.reject(conflictReply());
        const contentHash = hashOf(body.bot);
        const shareScope = body.shareScope ?? current.shareScope;
        // A private share's link is pinned again to the new content, as the
        // hosted update does; these cases never move a linked share to a
        // team (the cloud would refuse that without a revoke).
        const kept = shareScope === 'private' ? current.publicShare : null;
        current = {
          ...current,
          bot: body.bot,
          contentHash,
          shareScope,
          updatedAt: nextRevision(),
          publicShare:
            kept === null
              ? null
              : { ...kept, pinnedContentHash: contentHash, upToDate: true },
        };
        return reply('update', current);
      });
      f.client.publishPublic.mockImplementation((_id, expected, sentAs) => {
        f.writes.push(
          `publish:${expected.contentHash}:${sentAs.account?.id ?? ''}`,
        );
        if (current === null) return Promise.reject(goneReply());
        if (!isReviewed(current, expected))
          return Promise.reject(conflictReply());
        const publicShare = {
          ...link,
          pinnedContentHash: current.contentHash,
          upToDate: true,
        };
        current = { ...current, updatedAt: nextRevision(), publicShare };
        return reply('publish', { publicShare, revision: current.updatedAt });
      });
      f.client.remove.mockImplementation(() => {
        f.writes.push('remove');
        if (current === null) return Promise.reject(goneReply());
        current = null;
        return reply('remove', undefined);
      });
      return {
        row: () => current,
        lose: (write) => {
          lost.add(write);
        },
        cutRead: () => {
          readCut = true;
        },
      };
    }
    const stopShared = (f: ShareHarness): Promise<BotShareStopResponse> =>
      f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
      });

    it('CAN-9794 case 1: a first public Share whose link reply is lost; the link retry from its answer finds the reviewed version public and sends no second link; Stop removes it', async () => {
      const f = share();
      const cloud = revisionCloud(f, null);
      const preview = await f.preview();
      cloud.lose('publish');
      const first = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'public',
        include: { plugins: true, routines: false },
        previewContentHash: preview,
      });
      if (!first.ok) throw new Error('expected the share, its link to retry');
      expect(first.publicLinkFailed).toBe(true);
      // The link landed: the cloud row moved past the revision the answer
      // (and the dialog's pin) carries.
      expect(cloud.row()?.updatedAt).toBe(T3);
      expect(first.share.publishedAt).toBe(T1);
      const retried = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        retryPublicLink: true,
        expectedSharedBotId: first.share.sharedBotId,
        expectedAccountId: ACCOUNT_ID,
        expectedContentHash: preview,
        expectedUpdatedAt: first.share.publishedAt,
        expectedPublicShareId: null,
      });
      expect(retried).toMatchObject({
        ok: true,
        share: {
          sharedBotId: SHARED_ID,
          audience: 'public',
          publishedAt: T3,
          link: `https://cloud.test${botSharePath(LINK_ID)}`,
        },
        publicLinkFailed: false,
      });
      // One create, one link: nothing was sent again.
      expect(f.writes).toEqual(['create', `publish:${preview}:${ACCOUNT_ID}`]);
      expect(f.settings().share).toEqual(
        record({
          publishedContentHash: preview,
          externalId: LINK_ID,
          publishedAt: T3,
        }),
      );
      // The link Stop can reach: Stop removes the share and its link.
      expect(stopReason(await stopShared(f))).toBe('ok');
      expect(cloud.row()).toBeNull();
      expect(f.settings().share).toBeNull();
    });

    it('CAN-9794 case 2: a Stop whose record clear fails after the delete landed, or whose delete reply is lost, succeeds on its retry; a 404 to a delete this account never sent stays unconfirmed', async () => {
      const f = share({ stored: record() });
      const cloud = revisionCloud(f, row());
      // Save 1 is the Stop mark; save 2, the clear after the delete, fails.
      f.failSave(2);
      await expect(stopShared(f)).rejects.toThrow('The disk is full.');
      expect(cloud.row()).toBeNull();
      expect(f.settings().share).toEqual(
        record({ pendingStop: { accountId: ACCOUNT_ID } }),
      );
      expect(stopReason(await stopShared(f))).toBe('ok');
      expect(f.settings().share).toBeNull();
      expect(f.writes).toEqual(['remove', 'remove']);

      // The delete lands and its reply is lost: the mark stays, and the
      // retry's 404 confirms it.
      const g = share({ stored: record() });
      const lostCloud = revisionCloud(g, row());
      lostCloud.lose('remove');
      expect(stopReason(await stopShared(g))).toBe('failed');
      expect(g.settings().share).toEqual(
        record({ pendingStop: { accountId: ACCOUNT_ID } }),
      );
      expect(stopReason(await stopShared(g))).toBe('ok');
      expect(g.settings().share).toBeNull();

      // Gone elsewhere, or out of this account's sight, with no delete
      // sent before: every Stop stays unconfirmed and the record is kept
      // as it was, unmarked.
      const h = share({ stored: record() });
      revisionCloud(h, null);
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        expect(stopReason(await stopShared(h))).toBe('unconfirmed');
        expect(h.settings().share).toEqual(record());
      }
      // A mark another account left (a record with no publisher account
      // passes the account check): its 404 under this account settles
      // nothing.
      const other = { pendingStop: { accountId: 'u2' }, accountId: null };
      const k = share({ stored: record(other) });
      revisionCloud(k, null);
      expect(stopReason(await stopShared(k))).toBe('unconfirmed');
      expect(k.settings().share).toEqual(record(other));
      // A mark whose share is live: a refused update puts back the record
      // the reread settled, so no later 404 can take that mark for a
      // delete that landed.
      const marked = record({ pendingStop: { accountId: ACCOUNT_ID } });
      const m = share({ stored: marked });
      revisionCloud(m, row());
      const preview = await m.preview();
      m.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError('http-error', 'No permission', 403),
      );
      expect(
        refusal(
          await m.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            update: true,
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('failed');
      expect(m.settings().share).toEqual(record());
      // The cloud's own 403 to a Stop refuses a row it read: the earlier
      // mark goes, and the record is otherwise kept.
      const n = share({ stored: marked });
      revisionCloud(n, row());
      n.client.remove.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'No permission',
          403,
          undefined,
          undefined,
          true,
        ),
      );
      expect(stopReason(await stopShared(n))).toBe('failed');
      expect(n.settings().share).toEqual(record());
    });

    it('CAN-9794 case 3: a link retry whose reread fails answers the reviewed revision, not the record’s older one, and a retry from that answer publishes the link', async () => {
      // The move from Team to public committed (T2), its reply was lost:
      // the record still says Team at T1, with public pending.
      const f = share({
        stored: record({ audience: 'team', pendingAudience: 'public' }),
      });
      const cloud = revisionCloud(f, row({ updatedAt: T2 }));
      cloud.cutRead();
      const retry = {
        botId: SHARE_BOT,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedAccountId: ACCOUNT_ID,
        expectedContentHash: 'h1',
        expectedPublicShareId: null,
      } as const;
      const first = await f.handlers.publish(event, {
        ...retry,
        expectedUpdatedAt: T2,
      });
      if (!first.ok) throw new Error('expected the link to be left to retry');
      expect(first.publicLinkFailed).toBe(true);
      expect(first.share.publishedAt).toBe(T2);
      expect(f.writes).toEqual([]);
      const second = await f.handlers.publish(event, {
        ...retry,
        expectedUpdatedAt: first.share.publishedAt,
      });
      expect(second).toMatchObject({ ok: true, publicLinkFailed: false });
      expect(f.writes).toEqual([`publish:h1:${ACCOUNT_ID}`]);
      expect(f.settings().share).toEqual(
        record({ publishedAt: T3, externalId: LINK_ID }),
      );
    });

    it('CAN-9658: an update with Plugins off whose reply is lost, then one with Plugins on that never reaches the cloud: a reopen shows Plugins off, as the cloud copy has it', async () => {
      const withPlugin: SharedBotDocument = {
        ...document,
        plugins: [
          {
            type: 'claude_plugin',
            marketplace: { type: 'builtin', id: 'app' },
            plugin_name: 'docs',
          },
        ],
      };
      const f = share({
        stored: record({ publishedContentHash: hashOf(withPlugin) }),
        build: (include) =>
          Promise.resolve({
            document: include.plugins ? withPlugin : document,
            excluded: [],
          }),
      });
      const cloud = revisionCloud(
        f,
        row({ bot: withPlugin, contentHash: hashOf(withPlugin) }),
      );
      const on = { plugins: true, routines: false };
      const off = { plugins: false, routines: false };
      const update = async (
        include: typeof on,
      ): Promise<BotSharePublishResponse> => {
        const reviewed = await f.handlers.getState(event, {
          botId: SHARE_BOT,
          include,
        });
        if (reviewed.remote.status !== 'ok') throw new Error('No cloud copy.');
        const { summary } = reviewed.remote;
        return f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include,
          update: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: summary.contentHash,
          expectedUpdatedAt: summary.updatedAt,
          expectedPublicShareId: null,
          previewContentHash: reviewed.currentContentHash,
        });
      };
      cloud.lose('update');
      expect(refusal(await update(off)).reason).toBe('failed');
      expect(cloud.row()?.contentHash).toBe(hashOf(document));
      f.client.update.mockRejectedValueOnce(lostReply());
      expect(refusal(await update(on)).reason).toBe('failed');
      // The cloud copy still has Plugins off.
      expect(cloud.row()?.contentHash).toBe(hashOf(document));
      const reopened = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(reopened.include).toEqual(off);
      expect(reopened.share?.includePlugins).toBe(false);
      expect(reopened.changedSinceShared).toBe(false);
    });
  });

  describe('rule Q′: a create key is claimed once, and Stop never creates (CAN-9589)', () => {
    const lostCreate = async (
      f: ShareHarness,
      cloud: { readonly keys: string[] },
    ): Promise<string> => {
      const preview = await f.preview();
      const response = refusal(
        await f.handlers.publish(event, {
          ...TEAM_SHARE,
          previewContentHash: preview,
        }),
      );
      const key = cloud.keys[0] ?? '';
      const id = sharedBotIdForCreateKey('u1', key, sha1);
      // The share may be live: its pending record is the share the dialog
      // shows, so Stop sharing has something to reach.
      expect(response).toMatchObject({
        reason: 'failed',
        savedShare: { sharedBotId: id, audience: 'team' },
      });
      expect(f.settings().share).toMatchObject({
        sharedBotId: id,
        pendingAudience: 'team',
        pendingCreate: { key, body: { shareScope: 'team', teamId: 'team-1' } },
      });
      return id;
    };

    it('the create reply is lost, then Stop: no create is sent, one fence; Stop succeeds and no share stays live', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const id = await lostCreate(f, cloud);
      expect(cloud.live.has(id)).toBe(true);
      f.writes.length = 0;
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['fence']);
      expect(f.client.fence).toHaveBeenCalledWith(cloud.keys[0], credential);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('the original create is held back past Stop: when it lands it makes nothing, and no share stays live', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['delayed']);
      const id = await lostCreate(f, cloud);
      expect(cloud.live.size).toBe(0);
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'fence']);
      const late = await cloud.deliverDelayed();
      expect(late).toMatchObject({
        status: 409,
        serverCode: SHARED_BOT_CREATE_STOPPED_CODE,
      });
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('a stale Stop or Forget (another share reviewed) with a pending create: changed_elsewhere, and nothing is sent', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      await lostCreate(f, cloud);
      const pending = f.settings().share;
      f.writes.length = 0;
      for (const forget of [false, true]) {
        expect(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
            ...(forget ? { forget: true as const } : {}),
          }),
        ).toEqual({
          ok: false,
          reason: 'changed_elsewhere',
          message: 'Changed elsewhere. Review again.',
        });
      }
      // The link retry of another share doesn't resend it either.
      expect(
        refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            retryPublicLink: true,
            expectedSharedBotId: SHARED_ID,
            expectedAccountId: ACCOUNT_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.settings().share).toEqual(pending);
    });

    it('the fence reply is lost: Stop is a typed failure, and the pending create is kept', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost'], ['lost']);
      const id = await lostCreate(f, cloud);
      const pending = f.settings().share;
      const stopped = await f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: id,
      });
      expect(stopped).toEqual({
        ok: false,
        reason: 'failed',
        message: 'Couldn’t confirm the earlier share. Try again.',
      });
      expect(f.writes).toEqual(['create', 'fence']);
      expect(f.settings().share).toEqual(pending);
      // Stop again: the fence is idempotent, and this one is confirmed.
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'fence', 'fence']);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('rule N (a′) with rule Q′: the stop gate’s record-only read names a pending create’s share, and Stop with that name fences it', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const id = await lostCreate(f, cloud);
      // No resend, no preview, no cloud read: only the record.
      expect(
        await f.handlers.getRecord(event, {
          botId: SHARE_BOT,
          recordOnly: true,
        }),
      ).toEqual({ sharedBotId: id });
      expect(f.writes).toEqual(['create']);
      expect(f.client.get).not.toHaveBeenCalled();
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'fence']);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('rule N (c) with rule Q′: an account switch right before the create is sent clears the pending create, and nothing is sent', async () => {
      const f = share();
      const cloud = keyedCloud(f, []);
      const preview = await f.preview();
      const other: CanopyCloudCredentialContext = {
        ...credential,
        apiKey: 'key-u2',
        account: {
          id: 'u2',
          name: 'Bo',
          email: 'bo@example.test',
          role: 'ADMIN',
        },
      };
      // The operation's start and the first admission check read u1; the
      // check after the pending create is saved reads u2.
      f.during('credential', () =>
        f.during('credential', () =>
          f.during('credential', () => f.signIn(other)),
        ),
      );
      expect(
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(cloud.keys).toEqual([]);
      expect(f.writes).toEqual([]);
      // Nothing was sent, so nothing is left pending to fence.
      expect(f.settings().share).toBeNull();
    });

    for (const forget of [false, true])
      it(`rule N (c) with rule Q′: an account switch right before the fence of ${forget ? 'Forget' : 'Stop'} is changed_elsewhere; nothing is sent and the pending create stays`, async () => {
        const f = share();
        const cloud = keyedCloud(f, ['lost']);
        const id = await lostCreate(f, cloud);
        const pending = f.settings().share;
        const other: CanopyCloudCredentialContext = {
          ...credential,
          apiKey: 'key-u2',
          account: {
            id: 'u2',
            name: 'Bo',
            email: 'bo@example.test',
            role: 'ADMIN',
          },
        };
        // The fence's account read is u1; the admission check right before
        // the fence reads u2.
        f.during('credential', () =>
          f.during('credential', () => f.signIn(other)),
        );
        expect(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
            ...(forget ? { forget: true as const } : {}),
          }),
        ).toEqual({
          ok: false,
          reason: 'changed_elsewhere',
          message: 'Changed elsewhere. Review again.',
        });
        expect(f.writes).toEqual(['create']);
        expect(f.client.fence).not.toHaveBeenCalled();
        expect(f.settings().share).toEqual(pending);
      });

    it('a definite 4xx on create: the pending create is cleared', async () => {
      const f = share();
      const cloud = keyedCloud(f, [
        new CanopyCloudClientError(
          'http-error',
          'You aren’t a member of this team.',
          403,
          undefined,
          undefined,
          true,
        ),
      ]);
      const preview = await f.preview();
      const response = refusal(
        await f.handlers.publish(event, {
          ...TEAM_SHARE,
          previewContentHash: preview,
        }),
      );
      expect(response).toEqual({
        ok: false,
        reason: 'failed',
        message: 'You aren’t a member of this team.',
      });
      expect(cloud.keys).toHaveLength(1);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('the create reply is lost, then Forget: no create is sent; the fence removes the share and the record is dropped', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const id = await lostCreate(f, cloud);
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
            forget: true,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'fence']);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });
  });

  describe('rule Q″: a create is sent at most once; an unknown one is only ever fenced (CAN-9589)', () => {
    const CANCELLED = 'earlier_share_cancelled';
    const lostCreate = async (
      f: ShareHarness,
      cloud: { readonly keys: string[] },
    ): Promise<string> => {
      const preview = await f.preview();
      refusal(
        await f.handlers.publish(event, {
          ...TEAM_SHARE,
          previewContentHash: preview,
        }),
      );
      const id = sharedBotIdForCreateKey('u1', cloud.keys[0] ?? '', sha1);
      expect(f.settings().share?.pendingCreate?.key).toBe(cloud.keys[0]);
      return id;
    };

    it('the create reply is lost, then the share read: no create is resent, one fence, and the Bot reads as not shared, its earlier share cancelled', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const id = await lostCreate(f, cloud);
      expect(cloud.live.has(id)).toBe(true);
      f.writes.length = 0;
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(f.writes).toEqual(['fence']);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(state.share).toBeNull();
      expect(state.remote).toEqual({ status: 'none' });
      expect(state.notice).toBe(CANCELLED);
      expect(state.earlierShareFailure).toBeUndefined();
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
      // The notice is a one-time note: the next read has none.
      expect(
        (await f.handlers.getState(event, { botId: SHARE_BOT })).notice,
      ).toBeUndefined();
    });

    it('the create reply is lost, then Share: one fence, then one create with a new key', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      // The dialog's preview, read before the create (a read now would
      // fence it).
      const preview = await f.preview();
      const id = await lostCreate(f, cloud);
      f.writes.length = 0;
      const shared = await f.handlers.publish(event, {
        ...TEAM_SHARE,
        expectedSharedBotId: id,
        previewContentHash: preview,
      });
      expect(shared.ok).toBe(true);
      expect(f.writes).toEqual(['fence', 'create']);
      const [first, second] = cloud.keys;
      expect(cloud.keys).toHaveLength(2);
      expect(second).not.toBe(first);
      const made = sharedBotIdForCreateKey('u1', second ?? '', sha1);
      expect([...cloud.live.keys()]).toEqual([made]);
      expect(f.settings().share).toMatchObject({
        sharedBotId: made,
        audience: 'team',
        pendingAudience: null,
        pendingCreate: null,
      });
    });

    it('a Share not reviewed for the pending create: changed_elsewhere, and nothing is sent', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const preview = await f.preview();
      await lostCreate(f, cloud);
      const pending = f.settings().share;
      f.writes.length = 0;
      expect(
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(f.settings().share).toEqual(pending);
    });

    it('a stale Update (another share reviewed) with a pending create: changed_elsewhere, and no network call at all', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const preview = await f.preview();
      await lostCreate(f, cloud);
      const pending = f.settings().share;
      f.writes.length = 0;
      f.client.get.mockClear();
      expect(
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(f.client.fence).not.toHaveBeenCalled();
      expect(f.settings().share).toEqual(pending);
    });

    it('the fence fails before reaching the cloud during Stop, then the share read: no create is sent, the fence is tried again, and an unknown fence is a typed failure, never shared', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost'], ['unsent', 'unsent', 'ok']);
      const id = await lostCreate(f, cloud);
      const pending = f.settings().share;
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: id,
        }),
      ).toEqual({
        ok: false,
        reason: 'failed',
        message: 'Couldn’t confirm the earlier share. Try again.',
      });
      expect(f.settings().share).toEqual(pending);
      const unknown = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(f.writes).toEqual(['create', 'fence', 'fence']);
      expect(unknown.earlierShareFailure).toEqual({
        reason: 'failed',
        message: 'Couldn’t confirm the earlier share. Try again.',
      });
      expect(unknown.remote).toEqual({ status: 'unavailable' });
      expect(unknown.notice).toBeUndefined();
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.settings().share).toEqual(pending);
      const cancelled = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(f.writes).toEqual(['create', 'fence', 'fence', 'fence']);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(cancelled.notice).toBe(CANCELLED);
      expect(cancelled.share).toBeNull();
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    describe('CAN-10088, rule R-B′: the share read waits for the fence at most 8 seconds', () => {
      const UNCONFIRMED = {
        reason: 'failed',
        message: 'Couldn’t confirm the earlier share. Try again.',
      };
      /** A fence the cloud doesn't answer until `land` is called. */
      const hangingFence = (
        f: ShareHarness,
        cloud: { readonly live: Map<string, SharedBotDetail> },
        id: string,
      ): { land: () => void } => {
        const held = { land: (): void => undefined };
        f.client.fence.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              f.writes.push('fence');
              held.land = (): void => {
                cloud.live.delete(id);
                resolve();
              };
            }),
        );
        return {
          land: (): void => {
            held.land();
          },
        };
      };
      function settledAt(promise: Promise<unknown>): { settled: boolean } {
        const state = { settled: false };
        const done = (): void => {
          state.settled = true;
        };
        void promise.then(done, done);
        return state;
      }

      it('a fence the cloud doesn’t answer: the read shows the earlier share unconfirmed at 8 seconds with no other cloud call; the fence lands later, and the next read shows the Bot not shared with no second fence or create', async () => {
        const f = share();
        const cloud = keyedCloud(f, ['lost']);
        const id = await lostCreate(f, cloud);
        const pending = f.settings().share;
        const fence = hangingFence(f, cloud, id);
        f.writes.length = 0;
        f.client.get.mockClear();
        jest.useFakeTimers();
        try {
          const reading = f.handlers.getState(event, { botId: SHARE_BOT });
          const read = settledAt(reading);
          await jest.advanceTimersByTimeAsync(7_999);
          expect(read.settled).toBe(false);
          await jest.advanceTimersByTimeAsync(1);
          expect(read.settled).toBe(true);
          const unknown = await reading;
          expect(unknown.remote).toEqual({ status: 'unavailable' });
          expect(unknown.earlierShareFailure).toEqual(UNCONFIRMED);
          expect(unknown.notice).toBeUndefined();
          expect(f.writes).toEqual(['fence']);
          expect(f.client.readState).not.toHaveBeenCalled();
          expect(f.client.get).not.toHaveBeenCalled();
          expect(f.settings().share).toEqual(pending);
          // The fence was never abandoned: it lands and clears the record.
          fence.land();
          await jest.advanceTimersByTimeAsync(0);
          expect(f.settings().share).toBeNull();
          expect(cloud.live.size).toBe(0);
          const after = await f.handlers.getState(event, { botId: SHARE_BOT });
          expect(after.share).toBeNull();
          expect(after.remote).toEqual({ status: 'none' });
          expect(after.earlierShareFailure).toBeUndefined();
          expect(f.writes).toEqual(['fence']);
          expect(f.client.create).toHaveBeenCalledTimes(1);
        } finally {
          jest.useRealTimers();
        }
      });

      it('a fence that fails after the read gave up, its result unsaved: no unhandled rejection, the pending create is kept, and the next read fences once more and shows the earlier share cancelled, with no create', async () => {
        const f = share();
        const cloud = keyedCloud(f, ['lost']);
        const id = await lostCreate(f, cloud);
        const pending = f.settings().share;
        const fence = hangingFence(f, cloud, id);
        // The landed fence's record save fails, so its task rejects.
        f.failSave(f.saveCount() + 1);
        f.writes.length = 0;
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
          unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        jest.useFakeTimers();
        try {
          const reading = f.handlers.getState(event, { botId: SHARE_BOT });
          await jest.advanceTimersByTimeAsync(8_000);
          expect((await reading).earlierShareFailure).toEqual(UNCONFIRMED);
          fence.land();
          await jest.advanceTimersByTimeAsync(0);
          jest.useRealTimers();
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
          expect(unhandled).toEqual([]);
          expect(f.settings().share).toEqual(pending);
          const cancelled = await f.handlers.getState(event, {
            botId: SHARE_BOT,
          });
          expect(f.writes).toEqual(['fence', 'fence']);
          expect(cancelled.notice).toBe(CANCELLED);
          expect(cancelled.share).toBeNull();
          expect(f.client.create).toHaveBeenCalledTimes(1);
          expect(cloud.live.size).toBe(0);
          expect(f.settings().share).toBeNull();
        } finally {
          jest.useRealTimers();
          process.off('unhandledRejection', onUnhandled);
        }
      });
    });

    it('a create refused at its last check, after its pending create was saved: nothing is sent, and the share read fences it without a create', async () => {
      const f = share();
      const cloud = keyedCloud(f, []);
      const preview = await f.preview();
      f.during('save', () => {
        f.setCleanupRead({ status: 'unreadable' });
      });
      expect(
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('share_state_unreadable');
      expect(f.writes).toEqual([]);
      const key = f.settings().share?.pendingCreate?.key;
      expect(key).toEqual(expect.any(String));
      f.setCleanupRead(null);
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(f.writes).toEqual(['fence']);
      expect(f.client.fence).toHaveBeenCalledWith(key, credential);
      expect(f.client.create).not.toHaveBeenCalled();
      expect(cloud.keys).toEqual([]);
      expect(state.share).toBeNull();
      expect(state.notice).toBe(CANCELLED);
      expect(f.settings().share).toBeNull();
    });

    it('a create held back past the read’s fence: when it lands it makes nothing', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['delayed']);
      await lostCreate(f, cloud);
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(state.notice).toBe(CANCELLED);
      expect(await cloud.deliverDelayed()).toMatchObject({
        status: 409,
        serverCode: SHARED_BOT_CREATE_STOPPED_CODE,
      });
      expect(cloud.live.size).toBe(0);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(f.settings().share).toBeNull();
    });

    it('a read that observed pending create A, with Stop A and a lost Share B run before it fences: it shows B and fences nothing', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost', 'lost']);
      const a = await lostCreate(f, cloud);
      f.writes.length = 0;
      // The read has observed A; Stop A, then Share B whose reply is
      // lost, run before its queued fence.
      f.during('credential', async () => {
        expect(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: a,
          }),
        ).toEqual({ ok: true });
        const preview = await f.preview();
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            previewContentHash: preview,
          }),
        );
      });
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      const b = sharedBotIdForCreateKey('u1', cloud.keys[1] ?? '', sha1);
      expect(f.writes).toEqual(['fence', 'create']);
      expect(f.client.fence).toHaveBeenCalledTimes(1);
      expect(f.client.fence).toHaveBeenCalledWith(cloud.keys[0], credential);
      expect(state.share?.sharedBotId).toBe(b);
      expect(state.remote).toEqual({ status: 'unavailable' });
      expect(state.notice).toBeUndefined();
      expect(state.earlierShareFailure).toBeUndefined();
      expect([...cloud.live.keys()]).toEqual([b]);
      expect(f.settings().share?.pendingCreate?.key).toBe(cloud.keys[1]);
    });

    it('a pending create with no account, a key that isn’t a UUID, or an id its account and key don’t derive reads as malformed_share: Stop refuses with no fence, Forget clears it, other saves keep it', async () => {
      const key = '3f2b8c1e-6d4a-4b7e-9c21-5a8e0f7d1b43';
      const pending = (
        over: Partial<BotShareRecord>,
        pendingKey: string,
      ): Record<string, unknown> => ({
        ...record({
          sharedBotId: sharedBotIdForCreateKey('u1', key, sha1),
          audience: 'team',
          pendingAudience: 'team',
          ...over,
        }),
        pendingCreate: {
          key: pendingKey,
          body: { bot: document, shareScope: 'team', teamId: 'team-1' },
        },
      });
      // A pending create as the writer saves it reads.
      expect(
        parseBotShareForCleanup(
          JSON.stringify({ version: 1, share: pending({}, key) }),
        ).status,
      ).toBe('read');
      for (const stored of [
        pending({ accountId: null }, key),
        pending({}, 'not-a-uuid'),
        pending({ sharedBotId: SHARED_ID }, key),
        pending({ accountId: 'u2' }, key),
      ]) {
        const raw = JSON.stringify({ version: 1, share: stored });
        const read = parseBotShareForCleanup(raw);
        expect(read).toEqual({ status: 'malformed_share' });
        const f = share({ stored: record() });
        f.setCleanupRead(read);
        expect(
          stopReason(
            await f.handlers.stop(event, {
              botId: SHARE_BOT,
              expectedSharedBotId: SHARED_ID,
            }),
          ),
        ).toBe('share_state_unreadable');
        expect(f.client.fence).not.toHaveBeenCalled();
        expect(f.client.remove).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: null,
            forget: true,
          }),
        ).toEqual({ ok: true });
        expect(f.client.fence).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toBeNull();
        // A retention save copies the record through as stored.
        expect(
          JSON.parse(
            botSettingsForWrite(raw, { archiveRetentionDays: 30 }).text,
          ),
        ).toEqual(expect.objectContaining({ share: stored }));
      }
    });
  });

  describe('rule M: the shared copy reads only the cached plugin catalog', () => {
    const ORG = { type: 'organization' as const, organizationId: 'org-1' };
    const selections = (
      over: Partial<ChatTabPluginSelections> = {},
    ): ChatTabPluginSelections => ({
      ...normalizeBotSettings(undefined).definition.pluginSelections,
      ...over,
    });
    function buildMain(
      stored: ChatTabPluginSelections,
      plugins: boolean,
    ): ReturnType<typeof buildMainSharedBotDocument> {
      mainShare.bot = sharedBot;
      mainShare.selections = stored;
      return buildMainSharedBotDocument(SHARE_BOT, {
        plugins,
        routines: false,
      });
    }
    beforeEach(() => {
      catalogLoads.shareable.mockClear();
      catalogLoads.marketplaces.mockClear();
      catalogLoads.cached.mockClear();
    });
    afterEach(() => {
      mainShare.bot = null;
      mainShare.selections = null;
      mainShare.cache = null;
    });

    it('building a preview, with Plugins unchecked and checked, never refreshes the plugin catalog, so global plugin preferences stay as they are; a plugin a cold catalog can’t name is listed, not dropped', async () => {
      const stored = selections({
        skillRefs: [{ sourceId: 'github:Acme:Tools', skillName: 'review' }],
        pluginRefs: [{ marketplaceId: 'acme/plugins', pluginName: 'lint' }],
        collectionIds: ['my-collection'],
      });
      const unchecked = await buildMain(stored, false);
      expect(catalogLoads.shareable).not.toHaveBeenCalled();
      expect(catalogLoads.marketplaces).not.toHaveBeenCalled();
      expect(unchecked.document.plugins).toEqual([]);
      expect(unchecked.excluded).toEqual([]);
      expect(catalogLoads.cached).not.toHaveBeenCalled();
      const checked = await buildMain(stored, true);
      expect(checked.document.plugins).toEqual([
        {
          type: 'skill',
          source: { type: 'github', repo: 'acme/tools' },
          skill_name: 'review',
        },
      ]);
      // A marketplace plugin's portable form needs the catalog (CAN-9924),
      // and this one was never refreshed.
      expect(checked.excluded).toEqual([
        { kind: 'plugin', label: 'lint', reason: 'not-in-catalog' },
        { kind: 'plugin', label: 'my-collection', reason: 'local-only' },
      ]);
      expect(catalogLoads.shareable).not.toHaveBeenCalled();
      expect(catalogLoads.marketplaces).not.toHaveBeenCalled();
    });

    it('leaves out an organization’s selection that has a personal namesake, and shares the personal one as itself', async () => {
      const built = await buildMain(
        selections({
          skillRefs: [
            { sourceId: 'github:acme:tools', skillName: 'review', owner: ORG },
            { sourceId: 'github:acme:tools', skillName: 'review' },
            { sourceId: 'builtin:app', skillName: 'notes', owner: ORG },
            { sourceId: 'builtin:app', skillName: 'notes' },
            { sourceId: 'custom:app', skillName: 'mine' },
          ],
          pluginRefs: [
            { marketplaceId: 'builtin/app', pluginName: 'docs', owner: ORG },
          ],
        }),
        true,
      );
      expect(built.excluded).toEqual([
        { kind: 'plugin', label: 'review', reason: 'local-only' },
        { kind: 'plugin', label: 'notes', reason: 'local-only' },
        { kind: 'plugin', label: 'mine', reason: 'local-only' },
        { kind: 'plugin', label: 'docs', reason: 'local-only' },
      ]);
      // The document keeps its references in canonical (sorted) order.
      expect(built.document.plugins).toEqual([
        {
          type: 'skill',
          source: { type: 'builtin', id: 'app' },
          skill_name: 'notes',
        },
        {
          type: 'skill',
          source: { type: 'github', repo: 'acme/tools' },
          skill_name: 'review',
        },
      ]);
      // An organization's selection alone is never shared as a personal one.
      const orgOnly = await buildMain(
        selections({
          skillRefs: [
            { sourceId: 'github:acme:tools', skillName: 'review', owner: ORG },
          ],
        }),
        true,
      );
      expect(orgOnly.document.plugins).toEqual([]);
      expect(catalogLoads.shareable).not.toHaveBeenCalled();
      expect(catalogLoads.marketplaces).not.toHaveBeenCalled();
    });

    it('CAN-9924: shares a plugin with a portable source and lists every other one with its reason; no private address travels', async () => {
      const SECRET_URL = 'https://x-token:hunter2secret@git.acme.test/a/b';
      mainShare.cache = catalogCache([
        catalogMarketplace('builtin/app', 'builtin:app', ['docs'], {
          builtIn: true,
          sourceType: 'builtin',
        }),
        catalogMarketplace(
          'claude-code-plugins',
          'https://github.com/Anthropics/claude-code',
          ['commit-commands'],
        ),
        catalogMarketplace(
          'openai-curated',
          'openai-curated',
          ['security'],
          { sourceType: 'codex' },
          ['codex'],
        ),
        // Codex-only: the mapping names it by its marketplace's raw id.
        catalogMarketplace(SECRET_URL, SECRET_URL, ['a1'], {}, ['codex']),
        catalogMarketplace(
          'my-codex',
          'my-codex',
          ['a2'],
          { sourceType: 'codex' },
          ['codex'],
        ),
        // An official name from anywhere else is not the official catalog.
        catalogMarketplace(
          'openai-api-curated',
          '/Users/ada/codex',
          ['a3'],
          { sourceType: 'local' },
          ['codex'],
        ),
        catalogMarketplace('cred', 'https://ada:tok@github.com/acme/private', [
          'a4',
        ]),
        catalogMarketplace('gitlab', 'https://gitlab.com/acme/private', ['a5']),
        catalogMarketplace('folder', '/Users/ada/plugins', ['a6']),
        catalogMarketplace('org', 'https://github.com/acme/org', ['a7'], {
          owner: { type: 'organization', id: 'org-1', name: 'Acme' },
        }),
      ]);
      const pluginRefs = [
        { marketplaceId: 'builtin/app', pluginName: 'docs' },
        { marketplaceId: 'claude-code-plugins', pluginName: 'commit-commands' },
        { marketplaceId: 'openai-curated', pluginName: 'security' },
        { marketplaceId: SECRET_URL, pluginName: 'a1' },
        { marketplaceId: 'my-codex', pluginName: 'a2' },
        { marketplaceId: 'openai-api-curated', pluginName: 'a3' },
        { marketplaceId: 'cred', pluginName: 'a4' },
        { marketplaceId: 'gitlab', pluginName: 'a5' },
        { marketplaceId: 'folder', pluginName: 'a6' },
        { marketplaceId: 'org', pluginName: 'a7' },
        // Its marketplace is here, but it isn't; and one whose
        // marketplace was removed.
        { marketplaceId: 'claude-code-plugins', pluginName: 'gone' },
        { marketplaceId: 'removed', pluginName: 'lost' },
      ];
      const built = await buildMain(
        selections({
          pluginRefs,
          unresolvedCapabilities: [
            {
              kind: 'mcp',
              sourceId: 'curated/cloud',
              catalogId: 'linear',
              name: 'Linear',
            },
          ],
        }),
        true,
      );
      expect(built.document.plugins).toEqual([
        {
          type: 'claude_plugin',
          marketplace: { type: 'builtin', id: 'app' },
          plugin_name: 'docs',
        },
        {
          type: 'claude_plugin',
          marketplace: { type: 'github', repo: 'anthropics/claude-code' },
          plugin_name: 'commit-commands',
        },
        {
          type: 'codex_plugin',
          marketplace: { type: 'codex-builtin', id: 'openai-curated' },
          plugin_name: 'security',
        },
      ]);
      expect(built.excluded).toEqual([
        ...['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].map((label) => ({
          kind: 'plugin',
          label,
          reason: 'local-only',
        })),
        { kind: 'plugin', label: 'gone', reason: 'not-in-catalog' },
        { kind: 'plugin', label: 'lost', reason: 'not-in-catalog' },
        { kind: 'plugin', label: 'Linear', reason: 'not-set-up' },
      ]);
      expect(JSON.stringify(built)).not.toMatch(
        /hunter2secret|acme|gitlab|Users/i,
      );
      expect(catalogLoads.cached).toHaveBeenCalledTimes(1);
      expect(catalogLoads.marketplaces).not.toHaveBeenCalled();
      // A catalog that can't be read still shares the Bot, and says so.
      mainShare.cache = { success: false, error: 'damaged' };
      const unread = await buildMain(
        selections({ pluginRefs: pluginRefs.slice(0, 2) }),
        true,
      );
      expect(unread.document.plugins).toEqual([]);
      expect(unread.excluded.map((row) => [row.label, row.reason])).toEqual([
        ['docs', 'not-in-catalog'],
        ['commit-commands', 'not-in-catalog'],
      ]);
    });

    it('CAN-9966: a plugin whose own name differs is shared by the name its marketplace lists', async () => {
      const marketplace = catalogMarketplace(
        'claude-code-plugins',
        'https://github.com/anthropics/claude-code',
        ['Commit'],
      );
      mainShare.cache = catalogCache([
        {
          ...marketplace,
          plugins: marketplace.plugins.map((plugin) => ({
            ...plugin,
            provenance: {
              sourceUrl: 'https://github.com/acme/commit',
              installedAt: '',
              marketplaceEntryName: 'commit-commands',
            },
          })),
        },
      ]);
      const built = await buildMain(
        selections({
          pluginRefs: [
            { marketplaceId: 'claude-code-plugins', pluginName: 'Commit' },
          ],
        }),
        true,
      );
      expect(built.document.plugins).toEqual([
        {
          type: 'claude_plugin',
          marketplace: { type: 'github', repo: 'anthropics/claude-code' },
          plugin_name: 'commit-commands',
        },
      ]);
    });

    it('CAN-9924: a Bot already shared without its plugin shows as changed, and only Publish update sends it', async () => {
      const stored = selections({
        pluginRefs: [
          {
            marketplaceId: 'claude-code-plugins',
            pluginName: 'commit-commands',
          },
        ],
      });
      const hashOf = (built: BuiltSharedBotDocument): string =>
        createHash('sha256')
          .update(serializeSharedBotForHash(built.document))
          .digest('hex');
      const before = hashOf(await buildMain(stored, true));
      mainShare.cache = catalogCache([
        catalogMarketplace(
          'claude-code-plugins',
          'https://github.com/anthropics/claude-code',
          ['commit-commands'],
        ),
      ]);
      const f = share({
        stored: record({
          audience: 'organization',
          publishedContentHash: before,
        }),
        build: () => buildMain(stored, true),
      });
      f.reads.push(row({ contentHash: before, shareScope: 'organization' }));
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(state.changedSinceShared).toBe(true);
      expect(state.document.plugins).toHaveLength(1);
      // CAN-10655: the cloud copy from the same read, for what changed.
      expect(state.published).toEqual(row().bot);
      expect(state.published?.plugins).toEqual([]);
      expect(state.excluded).toEqual([]);
      expect(f.writes).toEqual([]);
      // The catalog lost the plugin after this preview: nothing is sent.
      mainShare.cache = null;
      const refused = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        audience: 'organization',
        include: { plugins: true, routines: false },
        previewContentHash: state.currentContentHash,
        expectedAccountId: ACCOUNT_ID,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: before,
        expectedUpdatedAt: T1,
        expectedPublicShareId: null,
      });
      expect(refused).toMatchObject({ ok: false, reason: 'content_changed' });
      expect(f.writes).toEqual([]);
    });
  });
  describe('CAN-10047 / CAN-9910: Bot share and shared-Bot import channels route only through core-daemon', () => {
    // CAN-9910 (Ruling 21:41 Q2): the share and import channels are
    // core-daemon's on every OS, with no in-process arm. Each channel's daemon
    // send, and the refusals of a daemon that doesn't serve sharing, are pinned
    // in the daemon bots route seam (bot-proposals-golden.test.ts).
    it('CAN-9910: Share, update and Stop register only as core-daemon channels: a stranger is refused, and a request that isn’t one is refused in main before anything is sent', async () => {
      const trusted = { sender: 'own window' } as unknown as IpcMainInvokeEvent;
      const stranger = { sender: 'other' } as unknown as IpcMainInvokeEvent;
      const botId = 'bot_01m989c9m0zc6vwdz24r4730bx';
      const channels = [
        IPC_CHANNELS.botsShareGetState,
        IPC_CHANNELS.botsSharePublish,
        IPC_CHANNELS.botsShareStop,
      ];
      const { registerBotShareHandlers } =
        await import('../../ipc/bot-share-lazy');
      registerBotShareHandlers({
        isTrustedSender: (sender) => sender === trusted,
      });
      for (const channel of channels) {
        await expect(
          ipcChannel(channel)(stranger, { botId, recordOnly: true }),
        ).rejects.toThrow(
          'Bots are shared only in this computer’s app window.',
        );
        await expect(
          ipcChannel(channel)(trusted, { botId, extra: true }),
        ).rejects.toThrow('Invalid Bot share request.');
      }
    });

    it('CAN-9910: Add from a link (inspect, then import) registers only as core-daemon channels: a stranger is refused, invalid requests are refused before send, and onImportAnswered always fires', async () => {
      const trusted = { sender: 'own window' } as unknown as IpcMainInvokeEvent;
      const stranger = { sender: 'other' } as unknown as IpcMainInvokeEvent;
      const answered = jest.fn();
      registerBotShareImportHandlers({
        isTrustedSender: (sender) => sender === trusted,
        onImportAnswered: answered,
      });
      const inspect = ipcChannel(IPC_CHANNELS.botsShareInspectImport);
      const add = ipcChannel(IPC_CHANNELS.botsShareImport);
      const source = { kind: 'shared', sharedBotId: 'design-1' } as const;
      await expect(inspect(stranger, { source })).rejects.toThrow(
        'Shared Bots are added only in this computer’s app window.',
      );
      await expect(add(stranger, { source })).rejects.toThrow(
        'Shared Bots are added only in this computer’s app window.',
      );
      expect(answered).toHaveBeenCalledTimes(1);
      await expect(inspect(trusted, { source, extra: true })).rejects.toThrow(
        'Invalid shared Bot request.',
      );
      await expect(add(trusted, { source, extra: true })).rejects.toThrow(
        'Invalid shared Bot request.',
      );
      expect(answered).toHaveBeenCalledTimes(2);
    });
  });
  describe('CAN-10050: main loads the shared-Bot update logic on first use', () => {
    const source = jest.requireActual<typeof SharedBotUpdateLogic>(
      '../share/shared-bot-update-logic',
    );
    const { lazySharedBotUpdateLogic } = jest.requireActual<
      typeof SharedBotUpdateLogicLazy
    >('../share/shared-bot-update-logic-lazy');

    it('two first calls at once load it once; a load that throws fails each call with its own error and keeps nothing', async () => {
      let failing = true;
      const load = jest.fn((): typeof SharedBotUpdateLogic => {
        if (failing)
          throw new Error('Cannot find module shared-bot-update-logic');
        return source;
      });
      const logic = lazySharedBotUpdateLogic(load);
      expect(load).not.toHaveBeenCalled();
      const failed = await Promise.allSettled([
        Promise.resolve().then(logic),
        Promise.resolve().then(logic),
      ]);
      expect(
        failed.map((result) =>
          result.status === 'rejected' && result.reason instanceof Error
            ? result.reason.message
            : result.status,
        ),
      ).toEqual([
        'Cannot find module shared-bot-update-logic',
        'Cannot find module shared-bot-update-logic',
      ]);
      failing = false;
      const [first, second] = await Promise.all([
        Promise.resolve().then(logic),
        Promise.resolve().then(logic),
      ]);
      expect(first).toBe(source);
      expect(second).toBe(source);
      expect(load).toHaveBeenCalledTimes(3);
      expect(logic()).toBe(source);
      expect(load).toHaveBeenCalledTimes(3);
    });

    it('the built logic holds no copy of main: only the Update modules and their pure helpers', () => {
      const appRoot = join(__dirname, '../../../..');
      const { metafile } = buildSync({
        absWorkingDir: join(appRoot, '../..'),
        entryPoints: [
          join(appRoot, 'src/main/bots/share/shared-bot-update-logic.ts'),
        ],
        tsconfig: join(appRoot, 'tsconfig.node.json'),
        bundle: true,
        write: false,
        metafile: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'node:*'],
        logLevel: 'silent',
      });
      // An allow-list of main's modules: no store, cloud client, settings
      // store or class of main's reaches the leaf.
      const main = 'apps/desktop-app/src/main/';
      const allowed = [
        'automations/review-hold.ts',
        'bots/share/bot-routines-install.ts',
        'bots/share/bot-update-apply.ts',
        'bots/share/bot-update-diff.ts',
        'bots/share/bot-update-name.ts',
        'bots/share/bot-update.ts',
        'bots/share/bot-workflow-routine-install.ts',
        'bots/share/shared-bot-update-logic.ts',
      ];
      const mainInputs = Object.keys(metafile.inputs)
        .map((path) => path.replaceAll('\\', '/'))
        .filter((path) => path.startsWith(main))
        .map((path) => path.slice(main.length))
        .sort();
      expect(mainInputs).toEqual(allowed);
    });
  });

  describe('CAN-9628, rule R-B: the Share dialog’s state read ends within 8 seconds', () => {
    const SHARED = '11111111-1111-4111-8111-111111111111';
    const sentAs = { baseUrl: 'https://cloud.test', apiKey: 'key-u1' };
    const aborted = (): Error =>
      Object.assign(new Error('The operation was aborted.'), {
        name: 'AbortError',
      });
    /** A request that never answers: it settles only when aborted. */
    const hang = (init: RequestInit | undefined): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            reject(aborted());
          },
          { once: true },
        );
      });
    function watch(promise: Promise<unknown>): {
      settled: boolean;
      error: unknown;
    } {
      const state: { settled: boolean; error: unknown } = {
        settled: false,
        error: undefined,
      };
      void promise.then(
        () => {
          state.settled = true;
        },
        (error: unknown) => {
          state.settled = true;
          state.error = error;
        },
      );
      return state;
    }
    const methodsSent = (spy: jest.SpiedFunction<typeof fetch>): string[] =>
      spy.mock.calls.map(([, init]) => init?.method ?? 'GET');

    it('a cloud that answers nothing fails the state read at 8 seconds after one retry; the reread before a write and a write keep the cloud client’s 15 seconds', async () => {
      jest.useFakeTimers();
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation((_url, init) => hang(init));
      try {
        const read = watch(botShareClient.readState(SHARED, sentAs));
        const reread = watch(botShareClient.get(SHARED, sentAs));
        const write = watch(botShareClient.remove(SHARED, sentAs));
        await jest.advanceTimersByTimeAsync(7_999);
        expect(read.settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(read.error).toBeInstanceOf(CanopyCloudClientError);
        expect(read.error).toMatchObject({ code: 'network-error' });
        // Two state-read attempts, and one each for the reread and the write.
        expect(methodsSent(fetchSpy).sort()).toEqual([
          'DELETE',
          'GET',
          'GET',
          'GET',
        ]);
        expect(reread.settled).toBe(false);
        expect(write.settled).toBe(false);
        await jest.advanceTimersByTimeAsync(7_000);
        // The write's own 15 seconds, never retried; the reread retries.
        expect(write.error).toMatchObject({ code: 'network-error' });
        expect(reread.settled).toBe(false);
        expect(methodsSent(fetchSpy).filter((m) => m === 'DELETE')).toEqual([
          'DELETE',
        ]);
        await jest.advanceTimersByTimeAsync(60_000);
        // The state read sent nothing after its deadline: its two GETs and
        // the reread's three.
        expect(reread.error).toMatchObject({ code: 'network-error' });
        expect(methodsSent(fetchSpy).filter((m) => m === 'GET')).toHaveLength(
          5,
        );
      } finally {
        fetchSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('a 503 whose Retry-After outlasts the deadline still ends the state read at 8 seconds', async () => {
      jest.useFakeTimers();
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              setTimeout(() => {
                resolve(
                  new Response('{}', {
                    status: 503,
                    headers: {
                      'Content-Type': 'application/json',
                      'Retry-After': '5',
                    },
                  }),
                );
              }, 3_900);
            }),
        )
        .mockImplementation((_url, init) => hang(init));
      try {
        const read = watch(botShareClient.readState(SHARED, sentAs));
        await jest.advanceTimersByTimeAsync(7_999);
        expect(read.settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(read.error).toMatchObject({ code: 'network-error' });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('a timed-out state read shows the cloud copy as unavailable, with Try again loading it later, and settles no pending record', async () => {
      const pending = record({
        pendingStop: { accountId: ACCOUNT_ID },
        pendingInclude: {
          plugins: false,
          routines: false,
          contentHash: 'h-pending',
        },
      });
      const f = share({ stored: pending });
      f.client.readState.mockRejectedValueOnce(
        new CanopyCloudClientError('network-error', 'Request timed out.'),
      );
      const failed = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(failed.remote).toEqual({ status: 'unavailable' });
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.settings().share).toEqual(pending);
      expect(f.writes).toEqual([]);
      // Try again, with the cloud back: the read loads, and only a write
      // settles the record.
      f.reads.push(row());
      const loaded = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(loaded.remote.status).toBe('ok');
      expect(f.settings().share).toEqual(pending);
      expect(f.writes).toEqual([]);
    });
  });
});

/**
 * CAN-9527: a person adds a shared Bot as their own copy. Rule K: one
 * canonical share id. Rule P: a pending import resumes only for the
 * version, account and Bot it recorded, skipping finished steps. Rule I:
 * each write runs inside the account fence, after the account check.
 */
describe('Adding a shared Bot (CAN-9527)', () => {
  const BOT_SHARE = { kind: 'public', externalId: 'bot-share-id-01' } as const;
  const PUBLICATION = { kind: 'public', externalId: 'publication-01' } as const;
  const TEAM = { kind: 'shared', sharedBotId: 'shared-bot-01' } as const;
  /** The same cloud Bot as BOT_SHARE, after its audience became a Team. */
  const BOT_SHARE_AS_TEAM = {
    kind: 'shared',
    sharedBotId: BOT_SHARE.externalId,
  } as const;
  const [ACCOUNT_A, ACCOUNT_B] = [
    'cloud\u0000account:A',
    'cloud\u0000account:B',
  ];
  const RECORD = {
    kind: 'custom',
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: null,
    primaryRevision: 0,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    revision: 0,
    deletedAt: null,
  };

  async function published(
    source: SharedBotSource,
    name: string,
    instructions: string,
    plugins: readonly ShareablePluginRef[] = [],
    routines: readonly unknown[] = [],
  ): Promise<FetchedSharedBot> {
    const raw = {
      version: 1,
      id: 'bot_01m989c9m0zc6vwdz24r4730bx',
      name,
      description: null,
      glyph: { kind: 'default' },
      instructions,
      plugins,
      routines,
    };
    const checked = await checkSharedBotDocumentInstallable(raw);
    if (!checked.ok) throw new Error(checked.error);
    const hash = createHash('sha256').update(
      serializeSharedBotForHash(checked.document),
    );
    return {
      source,
      document: raw,
      contentHash: hash.digest('hex'),
      authorUsername: null,
      reader: null,
    };
  }

  /** Runs `value` a turn later, as the real stores do. */
  const later = <T>(value: () => T): Promise<T> =>
    Promise.resolve().then(value);

  interface Computer {
    share: { current: FetchedSharedBot };
    bots: Map<string, BotRecord>;
    receipts: Map<string, BotRecord>;
    instructions: Map<string, { content: string; revision: string }>;
    settings: Map<string, BotSettingsPatch>;
    pending: Map<string, PendingImport>;
    /** CAN-9652 Rule R: each finished Add's receipt, by its request key. */
    importReceipts: Map<string, ImportReceipt>;
    /**
     * CAN-9652 Rule L: Bots in Labs. Off, as in production, every Bot is
     * hidden from the visibility reads and a create refuses.
     */
    labs: { on: boolean };
    /** CAN-9833: each routine an Add saved, by its key, as the keyed create. */
    routines: Map<
      string,
      { request: AutomationCreateRequest; key: SharedBotRoutineKey }
    >;
    /** The signed-in person's account; null when signed out. */
    account: { value: string | null };
    hooks: {
      failSettings: boolean;
      failCopies: boolean;
      beforeSave: () => void;
      /** Runs while the copy scan is pending. */
      duringCopies: () => Promise<void>;
      /** Run while the share fetch is pending, before and after its read. */
      beforeRead: () => Promise<void>;
      afterRead: () => Promise<void>;
      /** What the share fetch throws, if anything. */
      fetchError: Error | null;
      /**
       * CAN-9833: what each routine create does: saves it, finds Bots off in
       * Labs or refuses before any write, or saves it and loses the reply.
       */
      routineCreate: SharedBotRoutineCreate | 'lost_reply';
      /** Runs inside each routine create, before its write. */
      duringRoutine: () => void;
      /**
       * CAN-9819: refuse a create asked to turn its routine on, before any
       * write, as an enable check of the service would.
       */
      refuseTurnOn: boolean;
      /**
       * CAN-9550 slice 3: what each pipeline save does: saves it, fails
       * before any write, or saves it and loses the reply.
       */
      pipelineSave: 'saved' | 'failed' | 'lost_reply';
    };
    /** CAN-9550 slice 3: the user pipeline store, by id. */
    pipelines: Map<string, StoredSharedWorkflow>;
    /** Each pipeline save asked for, by id, refused or not. */
    pipelineSaves: string[];
    /** Each pipeline's owning routine, by the routine's Add key. */
    claims: Map<string, string>;
    writtenAs: string[];
    /** Each install beacon the importer sent. */
    installs: Array<{ source: SharedBotSource; audience: string }>;
    /**
     * CAN-9774: this computer's cached catalog, by ref key. An install adds
     * to it (as the real install updates the cache the re-read sees),
     * unless its key is in `failInstall`; each install call's keys.
     */
    catalog: {
      present: Map<string, SharedBotPluginSelection>;
      failInstall: Set<string>;
      installCalls: string[][];
      /** CAN-9968: the keys recorded as shared, per call. */
      recordCalls: string[][];
      failRecord: boolean;
      /** How many records save before the next fails; null for all. */
      failRecordAfter: number | null;
    };
    importer: ReturnType<typeof createSharedBotImporter>;
    switchAccount: (next: string | null) => Promise<void>;
    add: (
      key?: string,
      from?: SharedBotSource,
      options?: Partial<BotShareImportRequest>,
    ) => Promise<BotShareImportResponse>;
    failOnce: () => Promise<string>;
    ok: (
      result: BotShareImportResponse,
    ) => Extract<BotShareImportResponse, { status: 'imported' }>;
  }

  /** This computer: a registry with replayable receipts, and the fence. */
  async function setup(source: SharedBotSource = BOT_SHARE): Promise<Computer> {
    const share = {
      current: await published(source, 'Release helper', 'Help.'),
    };
    const bots = new Map<string, BotRecord>();
    const receipts = new Map<string, BotRecord>();
    const instructions = new Map<
      string,
      { content: string; revision: string }
    >();
    const settings = new Map<string, BotSettingsPatch>();
    const pending = new Map<string, PendingImport>();
    const importReceipts = new Map<string, ImportReceipt>();
    const labs = { on: true };
    const account: Computer['account'] = { value: ACCOUNT_A };
    const hooks: Computer['hooks'] = {
      failSettings: false,
      failCopies: false,
      beforeSave: (): void => {},
      duringCopies: () => Promise.resolve(),
      beforeRead: () => Promise.resolve(),
      afterRead: () => Promise.resolve(),
      fetchError: null,
      routineCreate: 'saved',
      duringRoutine: (): void => {},
      refuseTurnOn: false,
      pipelineSave: 'saved',
    };
    const routines: Computer['routines'] = new Map();
    const pipelines: Computer['pipelines'] = new Map();
    const pipelineSaves: string[] = [];
    const claims: Computer['claims'] = new Map();
    const writtenAs: string[] = [];
    const installs: Computer['installs'] = [];
    const catalog: Computer['catalog'] = {
      present: new Map(),
      failInstall: new Set(),
      installCalls: [],
      recordCalls: [],
      failRecord: false,
      failRecordAfter: null,
    };
    const selectionOf = (ref: ShareablePluginRef): SharedBotPluginSelection =>
      ref.type === 'skill'
        ? {
            kind: 'skill',
            // As `deriveSourceId`: github:owner:repo.
            sourceId: `github:${ref.source.type === 'github' ? ref.source.repo.replace('/', ':') : 'builtin'}`,
            skillName: ref.skill_name,
          }
        : {
            kind: 'plugin',
            marketplaceId: 'marketplace',
            pluginName: ref.plugin_name,
          };
    let tail: Promise<unknown> = Promise.resolve();
    const fence = <T>(operation: () => Promise<T>): Promise<T> => {
      const next = tail.then(operation);
      tail = next.catch(() => undefined);
      return next;
    };
    /** An account change, as main makes it: inside the fence. */
    const switchAccount = (next: string | null): Promise<void> =>
      fence(() =>
        later(() => {
          account.value = next;
        }),
      );
    const deps: Omit<SharedBotImportDependencies, 'workflowRoutines'> = {
      isEnabled: () => labs.on,
      currentAccount: () => later(() => account.value),
      withAccountFence: fence,
      pendingImports: {
        get: (key) => later(() => pending.get(key) ?? null),
        put: (key, value) =>
          later(() => {
            pending.set(key, value);
          }),
        remove: (key) =>
          later(() => {
            pending.delete(key);
          }),
        receipt: (key) => later(() => importReceipts.get(key) ?? null),
        // One write, as the file store: the record goes, the receipt stays.
        finish: (key, requestKey, receipt) =>
          later(() => {
            pending.delete(key);
            importReceipts.set(requestKey, receipt);
          }),
      },
      botResumable: (botId) =>
        later(() => {
          const bot = bots.get(botId);
          return labs.on && bot !== undefined && bot.archive === undefined;
        }),
      // Either id of a public share resolves to the share's Bot id. A Team
      // share is read with the credential of the account signed in when
      // the read is made, as main captures it.
      fetch: async (from) => {
        await hooks.beforeRead();
        const reader = from.kind === 'shared' ? account.value : null;
        await hooks.afterRead();
        if (hooks.fetchError !== null) throw hooks.fetchError;
        return later(() => ({
          ...share.current,
          source: from.kind === 'public' ? BOT_SHARE : from,
          reader,
        }));
      },
      checkInstallable: checkSharedBotDocumentInstallable,
      listInstalledFrom: async () => {
        await hooks.duringCopies();
        return later(() => {
          if (hooks.failCopies) throw new Error('EIO');
          if (!labs.on) return [];
          return [...bots.values()].flatMap((bot) => {
            const from = settings.get(bot.botId)?.installedFrom;
            return from
              ? [
                  {
                    botId: bot.botId,
                    source: from.source,
                    archived: bot.archive !== undefined,
                  },
                ]
              : [];
          });
        });
      },
      createBot: (request) =>
        later((): BotCreateResponse => {
          // As the registry: Labs is checked before any receipt.
          if (!labs.on) return { ok: false, reason: 'experiment_off' };
          const replay = receipts.get(request.idempotencyKey);
          if (replay) return { ok: true, bot: replay, instructionsSaved: true };
          if ([...bots.values()].some((bot) => bot.name === request.name))
            return { ok: false, reason: 'name_conflict' };
          const bot = BotRecordSchema.parse({
            ...RECORD,
            botId: `bot_${String(receipts.size + 1).padStart(26, '0')}`,
            name: request.name,
            description: request.description,
            glyph: request.glyph,
          });
          bots.set(bot.botId, bot);
          receipts.set(request.idempotencyKey, bot);
          instructions.set(bot.botId, { content: 'template', revision: '0' });
          return { ok: true, bot, instructionsSaved: true };
        }),
      readInstructions: (botId) =>
        later(() => {
          const current = instructions.get(botId);
          if (!current) throw new Error('No Bot home.');
          return current;
        }),
      saveInstructions: async (botId, request) => {
        hooks.beforeSave();
        // The writer's own queue: the disk write comes a turn later.
        await new Promise((resolve) => setTimeout(resolve, 0));
        writtenAs.push(account.value ?? 'signed out');
        const current = instructions.get(botId);
        if (current?.revision !== request.revision) throw new Error('Changed.');
        const revision = String(Number(current.revision) + 1);
        instructions.set(botId, { content: request.content, revision });
      },
      flushInstructions: () => later(() => undefined),
      updateSettings: (botId, patch) =>
        later(() => {
          if (hooks.failSettings) throw new Error('disk full');
          // As the real write: an archived Bot's home isn't available.
          if (bots.get(botId)?.archive !== undefined)
            throw new Error('Archived.');
          settings.set(botId, { ...settings.get(botId), ...patch });
        }),
      reportInstalled: ({ source: from, audience }) =>
        later(() => {
          installs.push({ source: from, audience });
        }),
      resolvePlugins: (refs) =>
        later(() => ({
          uninstallableRefs: [],
          missingRefs: refs
            .map(getShareablePluginRefKey)
            .filter((key) => !catalog.present.has(key)),
          present: refs.flatMap((ref) => {
            const key = getShareablePluginRefKey(ref);
            const selection = catalog.present.get(key);
            return selection === undefined ? [] : [{ key, selection }];
          }),
        })),
      recordSharedRefs: (refs) =>
        later(() => {
          if (
            catalog.failRecord ||
            catalog.recordCalls.length === catalog.failRecordAfter
          )
            throw new Error('disk full');
          catalog.recordCalls.push(refs.map(getShareablePluginRefKey));
        }),
      installPlugins: (refs) =>
        later(() => {
          catalog.installCalls.push(refs.map(getShareablePluginRefKey));
          return refs.map((ref) => {
            const key = getShareablePluginRefKey(ref);
            // As production: a plugin's marketplace is added before its
            // install fails, so the plugin reads as present after all.
            if (catalog.failInstall.has(key) && ref.type !== 'skill')
              catalog.present.set(key, selectionOf(ref));
            if (catalog.failInstall.has(key))
              return {
                key,
                outcome: 'failed' as const,
                reason: 'install_failed' as const,
              };
            catalog.present.set(key, selectionOf(ref));
            return { key, outcome: 'installed' as const };
          });
        }),
      // As `AutomationsService.create` with a key: one write, create-if-absent.
      createRoutine: (request, key) =>
        later((): SharedBotRoutineCreate => {
          hooks.duringRoutine();
          writtenAs.push(account.value ?? 'signed out');
          const outcome = hooks.routineCreate;
          if (outcome === 'labs_off' || outcome === 'refused') return outcome;
          if (hooks.refuseTurnOn && key.turnOn === true) return 'refused';
          const id = `${key.importKey}/${key.sharedRoutineId}`;
          if (!routines.has(id)) routines.set(id, { request, key });
          if (outcome === 'lost_reply') throw new Error('Reply lost.');
          return 'saved';
        }),
      now: () => new Date('2026-12-08T00:00:00.000Z'),
    };
    /**
     * CAN-9550 slice 3: the user pipeline store as `saveUserPipeline` with a
     * caller-chosen id: a new id only, never overwritten or replayed.
     */
    const workflowRoutines: SharedBotImportDependencies['workflowRoutines'] = {
      hasRoutine: (key) =>
        later(() => routines.has(`${key.importKey}/${key.sharedRoutineId}`)),
      readPipeline: (pipelineId) =>
        later(() => pipelines.get(pipelineId) ?? null),
      savePipeline: ({ pipelineId, rawContent }) =>
        later(() => {
          pipelineSaves.push(pipelineId);
          writtenAs.push(account.value ?? 'signed out');
          if (hooks.pipelineSave === 'failed') throw new Error('EIO');
          if (pipelines.has(pipelineId)) throw new Error('Exists.');
          pipelines.set(pipelineId, {
            rawContent,
            owner: SHARED_WORKFLOW_OWNER,
          });
          if (hooks.pipelineSave === 'lost_reply')
            throw new Error('Reply lost.');
        }),
      // The one claim rule: the first routine to claim a pipeline owns it.
      claimPipeline: (key, pipelineId) =>
        later(() => {
          const id = `${key.importKey}/${key.sharedRoutineId}`;
          if (!routines.has(id)) throw new Error('No routine.');
          if (!claims.has(pipelineId)) claims.set(pipelineId, id);
        }),
    };
    const importer = createSharedBotImporter({ ...deps, workflowRoutines });
    const add: Computer['add'] = (
      key = 'click-key-0001',
      from = source,
      options = {},
    ) =>
      importer.importBot({
        source: from,
        expectedContentHash: share.current.contentHash,
        addAnotherCopy: false,
        idempotencyKey: key,
        ...options,
      });
    /** An Add whose settings write fails: an unfinished copy and a record. */
    const failOnce = async (): Promise<string> => {
      hooks.failSettings = true;
      expect(await add()).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      hooks.failSettings = false;
      return [...bots.keys()][0] ?? '';
    };
    const ok: Computer['ok'] = (result) => {
      if (result.status !== 'imported') throw new Error(result.status);
      return result;
    };
    const parts = {
      share,
      bots,
      receipts,
      instructions,
      settings,
      pending,
      routines,
      pipelines,
      pipelineSaves,
      claims,
    };
    return {
      ...parts,
      importReceipts,
      labs,
      account,
      hooks,
      writtenAs,
      installs,
      catalog,
      importer,
      switchAccount,
      add,
      failOnce,
      ok,
    };
  }

  it('Rule K: adding one share by its publication id and its Bot id at once gives one Bot and one install, keyed by the Bot id', async () => {
    const pc = await setup();
    const results = await Promise.all([
      pc.add('click-key-pub1', PUBLICATION),
      pc.add('click-key-bot1', BOT_SHARE),
    ]);
    expect(pc.bots.size).toBe(1);
    expect(results.map((r) => pc.ok(r).outcome)).toEqual([
      'created',
      'existing',
    ]);
    expect(results.map((r) => pc.ok(r).source)).toEqual([BOT_SHARE, BOT_SHARE]);
    const [botId = ''] = pc.bots.keys();
    expect(pc.settings.get(botId)?.installedFrom?.source).toEqual(BOT_SHARE);
  });

  describe('CAN-9774: Add installs the missing plugins the person reviewed', () => {
    const SKILL: ShareablePluginRef = {
      type: 'skill',
      source: { type: 'github', repo: 'acme/skills' },
      skill_name: 'release_notes',
    };
    const PLUGIN: ShareablePluginRef = {
      type: 'plugin',
      marketplace: { type: 'github', repo: 'acme/marketplace' },
      plugin_name: 'changelog',
    };
    const PRESENT: ShareablePluginRef = {
      type: 'skill',
      source: { type: 'github', repo: 'acme/tools' },
      skill_name: 'review',
    };
    const keyOf = getShareablePluginRefKey;

    async function withPlugins(): Promise<Computer> {
      const pc = await setup();
      pc.share.current = await published(BOT_SHARE, 'Release helper', 'Help.', [
        SKILL,
        PLUGIN,
        PRESENT,
      ]);
      pc.catalog.present.set(keyOf(PRESENT), {
        kind: 'skill',
        sourceId: 'github:acme:tools',
        skillName: 'review',
      });
      return pc;
    }

    async function reviewedMissing(pc: Computer): Promise<readonly string[]> {
      const review = await pc.importer.inspect(BOT_SHARE);
      if (review.status !== 'ready') throw new Error(review.status);
      if (review.missingRefs === null) throw new Error('unknown');
      return review.missingRefs;
    }

    it('ticked: the review lists the missing plugin and skill; Add installs both and selects every shared one now here, keeping the person’s own picks', async () => {
      const pc = await withPlugins();
      const reviewed = await reviewedMissing(pc);
      // The install gate orders the shared refs; compare as sets.
      expect([...reviewed].sort()).toEqual([keyOf(PLUGIN), keyOf(SKILL)]);
      const result = pc.ok(
        await pc.add('click-key-9774a', BOT_SHARE, {
          installMissing: { reviewedMissingRefs: reviewed, install: true },
        }),
      );
      expect(result.outcome).toBe('created');
      expect(pc.catalog.installCalls.map((keys) => [...keys].sort())).toEqual([
        [keyOf(PLUGIN), keyOf(SKILL)],
      ]);
      expect(result.pluginOutcomes).toHaveLength(2);
      expect(result.pluginOutcomes).toEqual(
        expect.arrayContaining([
          { key: keyOf(SKILL), outcome: 'installed' },
          { key: keyOf(PLUGIN), outcome: 'installed' },
        ]),
      );
      const added = pc.settings.get(result.botId)?.addedPluginSelections;
      expect(added?.skillRefs.map((ref) => ref.skillName).sort()).toEqual([
        'release_notes',
        'review',
      ]);
      expect(added?.pluginRefs).toEqual([
        { marketplaceId: 'marketplace', pluginName: 'changelog' },
      ]);
      // The real settings write adds them to the person's own selections.
      const own = { sourceId: 'local', skillName: 'mine' };
      const current = JSON.stringify({
        version: 1,
        definition: {
          definitionVersion: 1,
          pluginSelections: {
            collectionIds: ['collection-1'],
            skillRefs: [
              own,
              { sourceId: 'github:acme:tools', skillName: 'review' },
            ],
            pluginRefs: [],
          },
        },
      });
      const written = botSettingsForWrite(current, {
        addedPluginSelections: added ?? { skillRefs: [], pluginRefs: [] },
      }).settings.definition.pluginSelections;
      expect(written.collectionIds).toEqual(['collection-1']);
      // The person's picks stay first, and `review` isn't added twice.
      expect(written.skillRefs.map((ref) => ref.skillName)).toEqual([
        'mine',
        'review',
        ...(added?.skillRefs ?? [])
          .map((ref) => ref.skillName)
          .filter((name) => name !== 'review'),
      ]);
      expect(written.pluginRefs.map((ref) => ref.pluginName)).toEqual([
        'changelog',
      ]);
    });

    it('unticked: nothing installs; only the shared ones already here are selected', async () => {
      const pc = await withPlugins();
      const reviewed = await reviewedMissing(pc);
      const result = pc.ok(
        await pc.add('click-key-9774b', BOT_SHARE, {
          installMissing: { reviewedMissingRefs: reviewed, install: false },
        }),
      );
      expect(pc.catalog.installCalls).toEqual([]);
      expect(result.pluginOutcomes).toEqual([]);
      expect(pc.settings.get(result.botId)?.addedPluginSelections).toEqual({
        skillRefs: [{ sourceId: 'github:acme:tools', skillName: 'review' }],
        pluginRefs: [],
      });
      // CAN-9968: selecting alone records what the share named, too.
      expect(pc.catalog.recordCalls).toEqual([
        expect.arrayContaining([keyOf(PLUGIN), keyOf(PRESENT)]),
      ]);
    });

    it('CAN-9968: when what the share named can’t be recorded, the Bot is finished with nothing installed or selected', async () => {
      const pc = await withPlugins();
      const reviewed = await reviewedMissing(pc);
      pc.catalog.failRecord = true;
      const result = pc.ok(
        await pc.add('click-key-9968', BOT_SHARE, {
          installMissing: { reviewedMissingRefs: reviewed, install: true },
        }),
      );
      expect(pc.catalog.installCalls).toEqual([]);
      expect(result.pluginOutcomes.map((entry) => entry.outcome)).toEqual(
        reviewed.map(() => 'failed'),
      );
      expect(pc.settings.get(result.botId)?.addedPluginSelections).toEqual({
        skillRefs: [],
        pluginRefs: [],
      });
    });

    it('CAN-9966: a plugin selected by its own name is recorded by that name first; when that can’t be saved, nothing is selected', async () => {
      for (const failSecond of [false, true]) {
        const pc = await withPlugins();
        pc.catalog.present.set(keyOf(PLUGIN), {
          kind: 'plugin',
          marketplaceId: 'acme',
          pluginName: 'Own name',
        });
        pc.catalog.failRecordAfter = failSecond ? 1 : null;
        const result = pc.ok(
          await pc.add('click-key-9966', BOT_SHARE, {
            installMissing: {
              reviewedMissingRefs: await reviewedMissing(pc),
              install: false,
            },
          }),
        );
        const added = pc.settings.get(result.botId)?.addedPluginSelections;
        expect(added?.pluginRefs).toEqual(
          failSecond ? [] : [{ marketplaceId: 'acme', pluginName: 'Own name' }],
        );
        if (!failSecond)
          expect(pc.catalog.recordCalls.at(-1)).toEqual([
            keyOf({ ...PLUGIN, plugin_name: 'Own name' }),
          ]);
      }
    });

    it('a failed install never fails the Add: the Bot is finished, the item is reported and left unselected', async () => {
      const pc = await withPlugins();
      pc.catalog.failInstall.add(keyOf(PLUGIN));
      const reviewed = await reviewedMissing(pc);
      const result = pc.ok(
        await pc.add('click-key-9774c', BOT_SHARE, {
          installMissing: { reviewedMissingRefs: reviewed, install: true },
        }),
      );
      expect(result.outcome).toBe('created');
      expect(pc.pending.size).toBe(0);
      expect(result.pluginOutcomes).toContainEqual({
        key: keyOf(PLUGIN),
        outcome: 'failed',
        reason: 'install_failed',
      });
      const added = pc.settings.get(result.botId)?.addedPluginSelections;
      expect(added?.pluginRefs).toEqual([]);
      expect(added?.skillRefs.map((ref) => ref.skillName).sort()).toEqual([
        'release_notes',
        'review',
      ]);
    });

    it('Rule C: a missing set other than the reviewed one is refused with plugins_changed before any write or install', async () => {
      const pc = await withPlugins();
      const reviewed = await reviewedMissing(pc);
      // Since the review, the skill that was here went away.
      pc.catalog.present.delete(keyOf(PRESENT));
      const result = await pc.add('click-key-9774d', BOT_SHARE, {
        installMissing: { reviewedMissingRefs: reviewed, install: true },
      });
      expect(result.status).toBe('plugins_changed');
      if (result.status !== 'plugins_changed') return;
      expect([...(result.missingRefs ?? [])].sort()).toEqual(
        [keyOf(SKILL), keyOf(PLUGIN), keyOf(PRESENT)].sort(),
      );
      expect(pc.bots.size).toBe(0);
      expect(pc.pending.size).toBe(0);
      expect(pc.settings.size).toBe(0);
      expect(pc.catalog.installCalls).toEqual([]);
    });

    describe('CAN-10048: "Open it" on a copy you have', () => {
      // A copy added with the box unticked: its plugin and skill stay missing.
      async function withCopy(): Promise<{
        readonly pc: Computer;
        readonly botId: BotId;
        readonly reviewed: readonly string[];
      }> {
        const pc = await withPlugins();
        const added = pc.ok(
          await pc.add('click-key-10048-add', BOT_SHARE, {
            installMissing: {
              reviewedMissingRefs: await reviewedMissing(pc),
              install: false,
            },
          }),
        );
        return { pc, botId: added.botId, reviewed: await reviewedMissing(pc) };
      }

      it('ticked: installs the reviewed plugins still missing and answers that Bot, writing nothing to it and counting no install', async () => {
        const { pc, botId, reviewed } = await withCopy();
        const before = structuredClone(pc.settings.get(botId));
        const result = pc.ok(
          await pc.add('click-key-10048a', BOT_SHARE, {
            openBotId: botId,
            linkAudience: 'PUBLIC',
            installMissing: { reviewedMissingRefs: reviewed, install: true },
          }),
        );
        expect(result).toMatchObject({ outcome: 'existing', botId });
        expect(pc.catalog.installCalls.map((keys) => [...keys].sort())).toEqual(
          [[keyOf(PLUGIN), keyOf(SKILL)]],
        );
        expect(result.pluginOutcomes).toEqual(
          expect.arrayContaining([
            { key: keyOf(SKILL), outcome: 'installed' },
            { key: keyOf(PLUGIN), outcome: 'installed' },
          ]),
        );
        expect(pc.bots.size).toBe(1);
        expect(pc.settings.get(botId)).toEqual(before);
        expect(pc.installs).toEqual([]);
        // Pressed again (or from a second window): nothing is missing now.
        const again = pc.ok(
          await pc.add('click-key-10048b', BOT_SHARE, {
            openBotId: botId,
            installMissing: { reviewedMissingRefs: reviewed, install: true },
          }),
        );
        expect(again.pluginOutcomes).toEqual([]);
        expect(pc.catalog.installCalls).toHaveLength(1);
      });

      it('unticked: installs nothing and answers that Bot', async () => {
        const { pc, botId, reviewed } = await withCopy();
        const result = pc.ok(
          await pc.add('click-key-10048c', BOT_SHARE, {
            openBotId: botId,
            installMissing: { reviewedMissingRefs: reviewed, install: false },
          }),
        );
        expect(result).toMatchObject({ outcome: 'existing', botId });
        expect(result.pluginOutcomes).toEqual([]);
        expect(pc.catalog.installCalls).toEqual([]);
      });

      it('a failed install still answers that Bot, with the failure reported', async () => {
        const { pc, botId, reviewed } = await withCopy();
        pc.catalog.failInstall.add(keyOf(PLUGIN));
        const result = pc.ok(
          await pc.add('click-key-10048d', BOT_SHARE, {
            openBotId: botId,
            installMissing: { reviewedMissingRefs: reviewed, install: true },
          }),
        );
        expect(result).toMatchObject({ outcome: 'existing', botId });
        expect(result.pluginOutcomes).toContainEqual({
          key: keyOf(PLUGIN),
          outcome: 'failed',
          reason: 'install_failed',
        });
        expect(result.pluginOutcomes).toContainEqual({
          key: keyOf(SKILL),
          outcome: 'installed',
        });
      });

      it('a copy archived or gone since is refused: no Bot is made and nothing installs', async () => {
        const { pc, botId, reviewed } = await withCopy();
        const open = (
          key: string,
          id: BotId,
        ): Promise<BotShareImportResponse> =>
          pc.add(key, BOT_SHARE, {
            openBotId: id,
            installMissing: { reviewedMissingRefs: reviewed, install: true },
          });
        const bot = pc.bots.get(botId);
        if (!bot) throw new Error('No copy.');
        pc.bots.set(botId, {
          ...bot,
          archive: { state: 'archived', since: '2026-12-12T01:00:00.000Z' },
        });
        expect(await open('click-key-10048e', botId)).toMatchObject({
          status: 'refused',
          reason: 'archived_copy',
        });
        expect(await open('click-key-10048f', 'bot_gone')).toMatchObject({
          status: 'refused',
          reason: 'failed',
        });
        expect(pc.bots.size).toBe(1);
        expect(pc.pending.size).toBe(0);
        expect(pc.catalog.installCalls).toEqual([]);
      });
    });
  });

  it.each([
    ['public, then Team', BOT_SHARE, BOT_SHARE_AS_TEAM],
    ['Team, then public', BOT_SHARE_AS_TEAM, BOT_SHARE],
  ] as const)(
    'Rule K: one cloud Bot is one key: added from its link, then opened from its new link after an audience change (%s), it is the copy you have; a plain Add adds no Bot and counts no install',
    async (_, first, second) => {
      const pc = await setup(first);
      const audienceOf = (from: SharedBotSource): 'PUBLIC' | 'TEAM' =>
        from.kind === 'public' ? 'PUBLIC' : 'TEAM';
      const added = pc.ok(
        await pc.add('click-key-k101', first, {
          linkAudience: audienceOf(first),
        }),
      );
      expect(added.outcome).toBe('created');
      expect(await pc.importer.inspect(second)).toMatchObject({
        status: 'ready',
        existingBotIds: [added.botId],
        archivedBotIds: [],
      });
      expect(
        pc.ok(
          await pc.add('click-key-k102', second, {
            linkAudience: audienceOf(second),
          }),
        ),
      ).toMatchObject({ outcome: 'existing', botId: added.botId });
      expect(pc.bots.size).toBe(1);
      expect(pc.installs).toEqual([
        { source: first, audience: audienceOf(first) },
      ]);
    },
  );

  /** A shared chat routine, as the sharer published it. */
  const sharedRoutine = (id: string, prompt: string): unknown => ({
    id,
    name: `Routine ${id}`,
    schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
    action: { kind: 'chat', prompt, plugins: [] },
  });

  /** This computer, with a share of two routines. */
  async function setupWithRoutines(
    source: SharedBotSource = BOT_SHARE,
  ): Promise<Computer> {
    const pc = await setup(source);
    pc.share.current = await published(
      source,
      'Release helper',
      'Help.',
      [],
      [
        sharedRoutine('routine-01', 'Say hello.'),
        sharedRoutine('routine-02', 'Say bye.'),
      ],
    );
    return pc;
  }

  /** CAN-9550 slice 3: a shared workflow routine, as the sharer published it. */
  const sharedWorkflowRoutine = (id: string): unknown => ({
    id,
    name: `Routine ${id}`,
    schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
    action: sharedWorkflowAction(DIGEST_WORKFLOW),
  });

  /** This computer, and a share with a chat and a workflow routine. */
  async function setupWithWorkflow(
    source: SharedBotSource = BOT_SHARE,
  ): Promise<Computer> {
    const pc = await setup(source);
    pc.share.current = await published(
      source,
      'Release helper',
      'Help.',
      [],
      [
        sharedRoutine('routine-01', 'Say hello.'),
        sharedWorkflowRoutine('routine-02'),
      ],
    );
    return pc;
  }

  /** The workflow routines an Add saved. */
  const workflowRoutinesOf = (
    pc: Computer,
  ): Array<{ request: AutomationCreateRequest; key: SharedBotRoutineKey }> =>
    [...pc.routines.values()].filter(
      ({ request }) => request.action.type === 'worktree_pipeline',
    );

  it('CAN-9550 slice 3 I2–I9: Add saves the workflow once as a Personal user pipeline under a stable id, and its routine off and held, running it for the new copy', async () => {
    const pc = await setupWithWorkflow();
    expect(await pc.importer.inspect(BOT_SHARE)).toMatchObject({
      status: 'ready',
    });
    const result = pc.ok(await pc.add());
    expect(result).toMatchObject({ outcome: 'created', routinesCreated: 2 });
    expect(pc.pending.size).toBe(0);
    const pipelineId = sharedWorkflowPipelineId(result.botId, 'routine-02');
    expect(pipelineId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // The exact bytes the gate checked, owned by Personal from its save.
    expect([...pc.pipelines]).toEqual([
      [
        pipelineId,
        { rawContent: DIGEST_WORKFLOW, owner: SHARED_WORKFLOW_OWNER },
      ],
    ]);
    const [workflow] = workflowRoutinesOf(pc);
    expect(workflow?.request).toEqual({
      name: 'Routine routine-02',
      schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        target: { kind: 'global' },
        pipelineId,
        pipelineSource: 'user',
        inputs: { bot_id: result.botId },
      },
      enabled: false,
      executionContext: SHARED_WORKFLOW_OWNER,
    });
    // I7: no consent turns a workflow routine on.
    expect(workflow?.key.turnOn).toBeUndefined();
    expect(pc.claims.get(pipelineId)).toBe(
      `${workflow?.key.importKey}/routine-02`,
    );
    // An existing copy adds none.
    expect(pc.ok(await pc.add('click-key-w002'))).toMatchObject({
      outcome: 'existing',
      routinesCreated: 0,
    });
    expect(pc.pipelineSaves).toEqual([pipelineId]);
    expect(pc.routines.size).toBe(2);
  });

  it.each([
    ['the routine create loses its reply', 'lost_reply', 'failed', 1],
    ['the routine create is refused', 'refused', 'failed', 1],
    [
      'Bots are off in Labs at the routine create',
      'labs_off',
      'experiment_off',
      1,
    ],
    ['the pipeline save fails', 'save_failed', 'failed', 2],
  ] as const)(
    'CAN-9550 slice 3 I3–I5, I11: when %s the Add is not finished; the next Add finishes it with one pipeline and one routine, deleting nothing',
    async (_, failure, reason, saves) => {
      const pc = await setupWithWorkflow();
      let creates = 0;
      if (failure === 'save_failed') pc.hooks.pipelineSave = 'failed';
      else
        pc.hooks.duringRoutine = (): void => {
          creates += 1;
          // The chat routine saves; the workflow routine's create fails.
          pc.hooks.routineCreate = creates === 2 ? failure : 'saved';
        };
      expect(await pc.add()).toMatchObject({ status: 'refused', reason });
      expect(pc.pending.size).toBe(1);
      expect(pc.settings.size).toBe(0);
      const kept = [...pc.pipelines];
      expect(kept).toHaveLength(failure === 'save_failed' ? 0 : 1);
      pc.hooks.duringRoutine = (): void => {};
      pc.hooks.routineCreate = 'saved';
      pc.hooks.pipelineSave = 'saved';
      const finished = pc.ok(await pc.add('click-key-w003'));
      expect(finished).toMatchObject({
        outcome: 'created',
        routinesCreated: 2,
      });
      expect(pc.bots.size).toBe(1);
      expect(pc.pending.size).toBe(0);
      // The pipeline an earlier attempt wrote is the one used: no second save.
      expect(pc.pipelineSaves).toHaveLength(saves);
      expect(pc.pipelines.size).toBe(1);
      expect([...pc.pipelines].slice(0, kept.length)).toEqual(kept);
      expect(workflowRoutinesOf(pc)).toHaveLength(1);
      expect(pc.claims.size).toBe(1);
    },
  );

  it('CAN-9550 slice 3 I4: a pipeline save that loses its reply is read back, and the Add finishes with that one pipeline', async () => {
    const pc = await setupWithWorkflow();
    pc.hooks.pipelineSave = 'lost_reply';
    expect(pc.ok(await pc.add())).toMatchObject({
      outcome: 'created',
      routinesCreated: 2,
    });
    expect(pc.pipelineSaves).toHaveLength(1);
    expect(pc.pipelines.size).toBe(1);
    expect(workflowRoutinesOf(pc)).toHaveLength(1);
  });

  it.each([
    [
      'other text',
      { rawContent: 'name: Edited\n', owner: SHARED_WORKFLOW_OWNER },
    ],
    [
      'another owner',
      { rawContent: DIGEST_WORKFLOW, owner: 'organization:org-01' },
    ],
  ] as const)(
    'CAN-9550 slice 3 I4: a pipeline changed to %s since an earlier attempt wrote it is never written over or run; the Add finishes without that routine',
    async (_, changed) => {
      const pc = await setupWithWorkflow();
      let creates = 0;
      pc.hooks.duringRoutine = (): void => {
        creates += 1;
        pc.hooks.routineCreate = creates === 2 ? 'refused' : 'saved';
      };
      expect(await pc.add()).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      const [pipelineId = ''] = pc.pipelines.keys();
      pc.pipelines.set(pipelineId, changed);
      pc.hooks.duringRoutine = (): void => {};
      pc.hooks.routineCreate = 'saved';
      expect(pc.ok(await pc.add('click-key-w004'))).toMatchObject({
        outcome: 'created',
        routinesCreated: 1,
      });
      expect(pc.pipelines.get(pipelineId)).toEqual(changed);
      expect(pc.pipelineSaves).toHaveLength(1);
      expect(workflowRoutinesOf(pc)).toEqual([]);
      expect(pc.claims.size).toBe(0);
    },
  );

  it('CAN-9550 slice 3 Rule I: an account switch before the pipeline save stops it; nothing is written after the switch', async () => {
    const pc = await setupWithWorkflow(TEAM);
    let switched = Promise.resolve();
    let creates = 0;
    pc.hooks.duringRoutine = (): void => {
      creates += 1;
      // Queued behind the chat routine's create, ahead of the pipeline save.
      if (creates === 1) switched = pc.switchAccount(ACCOUNT_B);
    };
    const result = await pc.add();
    await switched;
    expect(result).toMatchObject({
      status: 'refused',
      reason: 'account_changed',
    });
    expect(pc.writtenAs).toEqual([ACCOUNT_A, ACCOUNT_A]);
    expect(pc.pipelineSaves).toEqual([]);
    expect(workflowRoutinesOf(pc)).toEqual([]);
    expect(pc.settings.size).toBe(0);
  });

  it('CAN-9550 slice 3 I3: two Adds at once make one copy, one pipeline and one workflow routine', async () => {
    const pc = await setupWithWorkflow();
    await Promise.all([pc.add('click-key-w005'), pc.add('click-key-w006')]);
    expect(pc.ok(await pc.add('click-key-w007')).botId).toBe(
      [...pc.bots.keys()][0],
    );
    expect(pc.bots.size).toBe(1);
    expect(pc.pipelines.size).toBe(1);
    expect(workflowRoutinesOf(pc)).toHaveLength(1);
    expect(pc.pending.size).toBe(0);
  });

  it('CAN-9833 Rule H0: Add saves each shared routine once, off, on the new copy, under its Add key, before the copy is finished', async () => {
    const pc = await setupWithRoutines();
    const result = pc.ok(await pc.add());
    expect(result).toMatchObject({ outcome: 'created', routinesCreated: 2 });
    expect(pc.pending.size).toBe(0);
    const saved = [...pc.routines.values()];
    expect(saved.map(({ key }) => key.sharedRoutineId)).toEqual([
      'routine-01',
      'routine-02',
    ]);
    // One Add, one key.
    expect(new Set(saved.map(({ key }) => key.importKey)).size).toBe(1);
    expect(saved[0]?.request).toEqual({
      name: 'Routine routine-01',
      schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
      action: {
        type: 'app_advisor_prompt',
        botId: result.botId,
        prompt: 'Say hello.',
      },
      enabled: false,
    });
    // An existing copy adds none.
    expect(pc.ok(await pc.add('click-key-r002'))).toMatchObject({
      outcome: 'existing',
      routinesCreated: 0,
    });
    expect(pc.routines.size).toBe(2);
  });

  it.each([
    ['a lost reply', 'lost_reply', 'failed'],
    ['a refused create', 'refused', 'failed'],
    ['Bots off in Labs', 'labs_off', 'experiment_off'],
  ] as const)(
    'CAN-9833 Rule A: after %s the Add is not finished and keeps its pending import; the next Add saves each routine exactly once and deletes nothing',
    async (_, failure, reason) => {
      const pc = await setupWithRoutines();
      let creates = 0;
      pc.hooks.duringRoutine = (): void => {
        creates += 1;
        // The first routine saves; the second fails.
        pc.hooks.routineCreate = creates === 2 ? failure : 'saved';
      };
      expect(await pc.add()).toMatchObject({ status: 'refused', reason });
      expect(pc.pending.size).toBe(1);
      expect(pc.settings.size).toBe(0);
      const kept = [...pc.routines.keys()];
      expect(kept).toHaveLength(failure === 'lost_reply' ? 2 : 1);
      pc.hooks.duringRoutine = (): void => {};
      pc.hooks.routineCreate = 'saved';
      const finished = pc.ok(await pc.add('click-key-r003'));
      expect(finished).toMatchObject({
        outcome: 'created',
        routinesCreated: 2,
      });
      expect(pc.bots.size).toBe(1);
      expect(pc.pending.size).toBe(0);
      expect(pc.routines.size).toBe(2);
      expect([...pc.routines.keys()].slice(0, kept.length)).toEqual(kept);
    },
  );

  it('CAN-9833 Rule I: an account switch before a routine create stops it; nothing is written after the switch', async () => {
    const pc = await setupWithRoutines(TEAM);
    let switched = Promise.resolve();
    let creates = 0;
    pc.hooks.duringRoutine = (): void => {
      creates += 1;
      // Queued behind the first create, ahead of the second.
      if (creates === 1) switched = pc.switchAccount(ACCOUNT_B);
    };
    const result = await pc.add();
    await switched;
    expect(result).toMatchObject({
      status: 'refused',
      reason: 'account_changed',
    });
    expect(pc.writtenAs).toEqual([ACCOUNT_A, ACCOUNT_A]);
    expect(pc.routines.size).toBe(1);
    expect(pc.settings.size).toBe(0);
  });

  /** CAN-9819: the consent a ticked dialog sends for `ids`. */
  const consent = (
    pc: Computer,
    ids: readonly string[],
    contentHash = pc.share.current.contentHash,
  ): Partial<BotShareImportRequest> => ({
    routinesConsent: { contentHash, routineIds: ids },
  });
  /** CAN-9819: the routines whose one write turned them on, by shared id. */
  const turnedOn = (pc: Computer): string[] =>
    [...pc.routines.values()]
      .filter(({ key }) => key.turnOn === true)
      .map(({ key }) => key.sharedRoutineId);

  it.each([
    [
      'both listed',
      ['routine-01', 'routine-02'],
      'current',
      ['routine-01', 'routine-02'],
    ],
    ['one listed', ['routine-01'], 'current', ['routine-01']],
    ['another version', ['routine-01', 'routine-02'], 'other', []],
    ['an unknown id only', ['routine-09'], 'current', []],
    ['unticked', null, 'current', []],
  ] as const)(
    'CAN-9819 Rule T: a ticked Add turns on only the listed routines of the version it writes (%s)',
    async (_, ids, version, expected) => {
      const pc = await setupWithRoutines();
      const options =
        ids === null
          ? {}
          : consent(pc, ids, version === 'other' ? 'f'.repeat(64) : undefined);
      const result = pc.ok(await pc.add('click-key-t001', undefined, options));
      expect(result).toMatchObject({ outcome: 'created', routinesCreated: 2 });
      expect(pc.routines.size).toBe(2);
      expect(turnedOn(pc)).toEqual(expected);
    },
  );

  it('CAN-9819 Rule K: a ticked retry never turns on a routine an earlier attempt wrote held', async () => {
    const pc = await setupWithRoutines();
    let creates = 0;
    pc.hooks.duringRoutine = (): void => {
      creates += 1;
      pc.hooks.routineCreate = creates === 2 ? 'refused' : 'saved';
    };
    // Unticked: routine-01 is written held, routine-02 is refused.
    expect(await pc.add()).toMatchObject({ status: 'refused' });
    pc.hooks.duringRoutine = (): void => {};
    pc.hooks.routineCreate = 'saved';
    const retry = pc.ok(
      await pc.add(
        'click-key-t002',
        undefined,
        consent(pc, ['routine-01', 'routine-02']),
      ),
    );
    expect(retry).toMatchObject({ outcome: 'created', routinesCreated: 2 });
    expect(pc.routines.size).toBe(2);
    expect(turnedOn(pc)).toEqual(['routine-02']);
  });

  it('CAN-9819 Rule F: a consented create the service refuses is written held instead, and the Add finishes', async () => {
    const pc = await setupWithRoutines();
    pc.hooks.refuseTurnOn = true;
    const result = pc.ok(
      await pc.add(
        'click-key-t003',
        undefined,
        consent(pc, ['routine-01', 'routine-02']),
      ),
    );
    expect(result).toMatchObject({ outcome: 'created', routinesCreated: 2 });
    expect(pc.pending.size).toBe(0);
    expect(pc.routines.size).toBe(2);
    expect(turnedOn(pc)).toEqual([]);
  });

  it('Rule K: an Add left unfinished on the public link is finished by an Add from its Team link after the audience change: one Bot', async () => {
    const pc = await setup();
    const unfinished = await pc.failOnce();
    const finished = pc.ok(await pc.add('click-key-k201', BOT_SHARE_AS_TEAM));
    expect(finished).toMatchObject({ outcome: 'created', botId: unfinished });
    expect(pc.bots.size).toBe(1);
    expect(pc.pending.size).toBe(0);
  });

  it('Rule P: republished between a failed write and the retry, the copy is all the new version', async () => {
    const pc = await setup();
    await pc.failOnce();
    pc.share.current = await published(BOT_SHARE, 'Release writer', 'Two.');
    // The same key, the worst case: no receipt of the old import replays.
    const retry = pc.ok(await pc.add());
    expect(retry.outcome).toBe('created');
    const botId = retry.botId;
    expect(pc.bots.get(botId)?.name).toBe('Release writer');
    expect(pc.instructions.get(botId)?.content).toBe('Two.');
    expect(pc.settings.get(botId)?.installedFrom).toMatchObject({
      installedContentHash: pc.share.current.contentHash,
      installedName: 'Release writer',
    });
    expect(pc.pending.size).toBe(0);
  });

  it('Rule P: another account retrying, or the Bot deleted meanwhile, starts over with a new Bot', async () => {
    const pc = await setup();
    const first = await pc.failOnce();
    await pc.switchAccount(ACCOUNT_B);
    const asB = pc.ok(await pc.add());
    expect(asB.botId).not.toBe(first);
    expect(pc.settings.has(first)).toBe(false);
    const deleted = await setup();
    const gone = await deleted.failOnce();
    deleted.bots.delete(gone);
    const retry = deleted.ok(await deleted.add());
    expect(retry.outcome).toBe('created');
    expect(deleted.bots.has(retry.botId)).toBe(true);
    expect(deleted.pending.size).toBe(0);
  });

  it('Rule P: an unfinished copy archived since is not resumed; Add again creates a new Bot', async () => {
    const pc = await setup();
    const unfinished = await pc.failOnce();
    const bot = pc.bots.get(unfinished);
    if (!bot) throw new Error('No unfinished copy.');
    pc.bots.set(unfinished, {
      ...bot,
      archive: { state: 'archived', since: '2026-12-08T01:00:00.000Z' },
    });
    // The same key, the worst case: its old receipt doesn't replay.
    const retry = pc.ok(await pc.add());
    expect(retry.outcome).toBe('created');
    expect(retry.botId).not.toBe(unfinished);
    expect(pc.settings.get(retry.botId)?.installedFrom?.source).toEqual(
      BOT_SHARE,
    );
    expect(pc.settings.get(unfinished)?.installedFrom).toBeUndefined();
    expect(pc.bots.get(unfinished)?.archive).toBeDefined();
    expect(pc.pending.size).toBe(0);
  });

  it('Rule P: with the receipts expired, a retry finishes the recorded Bot without another create, keeping instructions edited since', async () => {
    const pc = await setup();
    const botId = await pc.failOnce();
    expect(pc.instructions.get(botId)?.content).toBe('Help.');
    pc.receipts.clear();
    pc.instructions.set(botId, { content: 'My own edit.', revision: '7' });
    const retry = pc.ok(await pc.add('click-key-0002'));
    expect(retry).toMatchObject({ outcome: 'created', botId });
    expect(pc.bots.size).toBe(1);
    expect(pc.instructions.get(botId)?.content).toBe('My own edit.');
  });

  it('CAN-9652 Rule R: a replay of a finished "Add another copy" returns the Bot it made and makes none; only that account, and never a Bot archived or deleted since', async () => {
    const pc = await setup();
    const first = await pc.failOnce();
    const another = { addAnotherCopy: true };
    // Rule S finishes the pending Bot under its own key; this reply is lost.
    expect(
      pc.ok(await pc.add('click-key-0002', BOT_SHARE, another)),
    ).toMatchObject({
      outcome: 'created',
      botId: first,
      finishedEarlierAdd: true,
    });
    expect(pc.pending.size).toBe(0);
    const installs = pc.installs.length;
    // The replay answers from the receipt: that Bot, nothing made again.
    expect(
      pc.ok(await pc.add('click-key-0002', BOT_SHARE, another)),
    ).toMatchObject({
      outcome: 'existing',
      botId: first,
      finishedEarlierAdd: false,
    });
    expect(pc.bots.size).toBe(1);
    expect(pc.installs).toHaveLength(installs);
    // Archived since: refused, not returned and not made again.
    const bot = pc.bots.get(first);
    if (!bot) throw new Error('No copy.');
    pc.bots.set(first, {
      ...bot,
      archive: { state: 'archived', since: '2026-12-11T01:00:00.000Z' },
    });
    expect(await pc.add('click-key-0002', BOT_SHARE, another)).toMatchObject({
      status: 'refused',
      reason: 'archived_copy',
    });
    // Deleted since: refused, and nothing is made for that key.
    pc.bots.delete(first);
    expect(await pc.add('click-key-0002', BOT_SHARE, another)).toEqual({
      status: 'refused',
      reason: 'failed',
      message: 'Couldn’t add the Bot. Try again.',
    });
    expect(pc.bots.size).toBe(0);
    // Another account reads no receipt: its Add is its own.
    await pc.switchAccount(ACCOUNT_B);
    const asB = pc.ok(await pc.add('click-key-0002', BOT_SHARE, another));
    expect(asB.outcome).toBe('created');
    expect(asB.botId).not.toBe(first);
  });

  it('CAN-9652 Rule I: an Add reviewed as one account is refused under another before any write', async () => {
    const pc = await setup();
    const review = await pc.importer.inspect(BOT_SHARE);
    if (review.status !== 'ready') throw new Error('No review.');
    expect(review.reviewerDigest).toBe(
      createHash('sha256').update(ACCOUNT_A).digest('hex'),
    );
    await pc.switchAccount(ACCOUNT_B);
    expect(
      await pc.add('click-key-0001', BOT_SHARE, {
        reviewerDigest: review.reviewerDigest,
      }),
    ).toMatchObject({ status: 'refused', reason: 'account_changed' });
    expect(pc.bots.size).toBe(0);
    expect(pc.pending.size).toBe(0);
    expect(pc.writtenAs).toEqual([]);
  });

  it('CAN-9652 Rule L: Bots turned off during a queued Add hides the unfinished Bot, which is not taken as gone; with Bots on again the next Add finishes it and makes none', async () => {
    const pc = await setup();
    const unfinished = await pc.failOnce();
    const recorded = (): unknown => [...pc.pending.values()][0]?.botId;
    expect(recorded()).toBe(unfinished);
    // The first Add holds the queue in its share read; a second waits.
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    pc.hooks.beforeRead = (): Promise<void> =>
      reads++ === 0 ? held : Promise.resolve();
    const first = pc.add('click-key-0002');
    const second = pc.add('click-key-0003');
    pc.labs.on = false;
    release();
    for (const answer of await Promise.all([first, second]))
      expect(answer).toMatchObject({
        status: 'refused',
        reason: 'experiment_off',
      });
    expect(recorded()).toBe(unfinished);
    // Off during the read itself: the same.
    pc.hooks.beforeRead = (): Promise<void> => {
      pc.labs.on = false;
      return Promise.resolve();
    };
    pc.labs.on = true;
    expect(await pc.add('click-key-0004')).toMatchObject({
      reason: 'experiment_off',
    });
    expect(recorded()).toBe(unfinished);
    pc.hooks.beforeRead = (): Promise<void> => Promise.resolve();
    // A review whose copy scan sees Bots go off reviews again as Bots off.
    pc.labs.on = true;
    pc.hooks.duringCopies = (): Promise<void> => {
      pc.labs.on = false;
      return Promise.resolve();
    };
    expect(await pc.importer.inspect(BOT_SHARE)).toMatchObject({
      status: 'ready',
      botsEnabled: false,
      pendingImport: false,
    });
    pc.hooks.duringCopies = (): Promise<void> => Promise.resolve();
    pc.labs.on = true;
    expect(pc.ok(await pc.add('click-key-0005'))).toMatchObject({
      outcome: 'created',
      botId: unfinished,
    });
    expect(pc.bots.size).toBe(1);
    expect(pc.pending.size).toBe(0);
  });

  it('Rule I: an account switch asked for during a queued write waits for it; every later write of the Team share is refused', async () => {
    const pc = await setup(TEAM);
    let switched = Promise.resolve();
    pc.hooks.beforeSave = (): void => {
      switched = pc.switchAccount(ACCOUNT_B);
    };
    const result = await pc.add();
    await switched;
    expect(pc.writtenAs).toEqual([ACCOUNT_A]);
    expect(result).toMatchObject({
      status: 'refused',
      reason: 'account_changed',
    });
    expect(pc.settings.size).toBe(0);
  });

  it('Rule I: an account switch that reaches the fence first stops the write', async () => {
    const pc = await setup(TEAM);
    const created = pc.receipts;
    pc.hooks.beforeSave = (): void => {
      throw new Error('Instructions were written after the switch.');
    };
    // Queued right after the create, before the instruction write.
    const original = created.set.bind(created);
    created.set = (key, bot): Map<string, BotRecord> => {
      void pc.switchAccount(ACCOUNT_B);
      return original(key, bot);
    };
    const result = await pc.add();
    expect(result).toMatchObject({
      status: 'refused',
      reason: 'account_changed',
    });
    expect(pc.settings.size).toBe(0);
  });

  it('Rule A: an archived copy is a copy the person has: the review names it, a plain Add adds nothing, and an unreadable copy refuses', async () => {
    const pc = await setup();
    const botId = pc.ok(await pc.add()).botId;
    const bot = pc.bots.get(botId);
    if (!bot) throw new Error('No copy.');
    pc.bots.set(botId, {
      ...bot,
      archive: { state: 'archived', since: '2026-12-08T01:00:00.000Z' },
    });
    expect(await pc.importer.inspect(BOT_SHARE)).toMatchObject({
      status: 'ready',
      existingBotIds: [],
      archivedBotIds: [botId],
    });
    expect(await pc.add('click-key-a002')).toMatchObject({
      status: 'refused',
      reason: 'archived_copy',
    });
    expect(pc.bots.size).toBe(1);
    // Only "Add another copy" adds beside it.
    expect(
      pc.ok(await pc.add('click-key-a003', BOT_SHARE, { addAnotherCopy: true }))
        .outcome,
    ).toBe('created');
    expect(pc.bots.size).toBe(2);
    pc.hooks.failCopies = true;
    expect(await pc.importer.inspect(BOT_SHARE)).toMatchObject({
      status: 'refused',
      reason: 'failed',
    });
    expect(await pc.add('click-key-a004')).toMatchObject({
      status: 'refused',
      reason: 'failed',
    });
    expect(pc.bots.size).toBe(2);
  });

  /** Switches the account, or signs out, while the next copy scan waits. */
  const switchDuringScan = (pc: Computer, next: string | null): void => {
    pc.hooks.duringCopies = async (): Promise<void> => {
      pc.hooks.duringCopies = (): Promise<void> => Promise.resolve();
      await pc.switchAccount(next);
    };
  };

  /** A refusal that carries no shared document. */
  const refusedBare = (
    result: BotShareInspectImportResponse | BotShareImportResponse,
    reason: string,
  ): void => {
    expect(result).toMatchObject({ status: 'refused', reason });
    expect(Object.keys(result).sort()).toEqual(['message', 'reason', 'status']);
  };

  it('Rule I: a Team share read as another account, signed in again before the check (A, B, A), shows and adds nothing', async () => {
    const pc = await setup(TEAM);
    const roundTrip = (): void => {
      pc.hooks.beforeRead = (): Promise<void> => pc.switchAccount(ACCOUNT_B);
      pc.hooks.afterRead = (): Promise<void> => pc.switchAccount(ACCOUNT_A);
    };
    roundTrip();
    refusedBare(await pc.importer.inspect(TEAM), 'account_changed');
    roundTrip();
    refusedBare(await pc.add(), 'account_changed');
    expect(pc.bots.size).toBe(0);
    expect(pc.pending.size).toBe(0);
    // Read as A throughout: the review shows it.
    pc.hooks.beforeRead = (): Promise<void> => Promise.resolve();
    pc.hooks.afterRead = (): Promise<void> => Promise.resolve();
    expect(await pc.importer.inspect(TEAM)).toMatchObject({ status: 'ready' });
  });

  // Rule I (final): an Add is bound to the account it started as, so this
  // holds for a public share too, which has no reader.
  it.each([
    ['Team', TEAM],
    ['public', BOT_SHARE],
  ] as const)(
    'Rule I: an account switch between the Add and its %s read (A, then B) adds nothing; B’s own Add, after a failed write, finishes one Bot',
    async (_kind, source) => {
      const pc = await setup(source);
      pc.hooks.beforeRead = (): Promise<void> => {
        pc.hooks.beforeRead = (): Promise<void> => Promise.resolve();
        return pc.switchAccount(ACCOUNT_B);
      };
      pc.hooks.failSettings = true;
      refusedBare(await pc.add(), 'account_changed');
      pc.hooks.failSettings = false;
      expect(pc.bots.size).toBe(0);
      expect(pc.pending.size).toBe(0);
      // B's Add: a write fails, and B's retry resumes the same pending import.
      const unfinished = await pc.failOnce();
      const retry = pc.ok(await pc.add());
      expect(retry).toMatchObject({ outcome: 'created', botId: unfinished });
      expect(pc.bots.size).toBe(1);
      expect(pc.pending.size).toBe(0);
    },
  );

  it('a Team share read with a rejected or missing credential asks the person to log in', async () => {
    const pc = await setup(TEAM);
    pc.hooks.fetchError = new CanopyCloudClientError(
      'http-error',
      'Unauthorized',
      401,
    );
    refusedBare(await pc.importer.inspect(TEAM), 'login_required');
    refusedBare(await pc.add(), 'login_required');
    pc.hooks.fetchError = new CanopyCloudClientError(
      'missing-api-key',
      'Log in to read this shared Bot.',
    );
    refusedBare(await pc.importer.inspect(TEAM), 'login_required');
    expect(pc.bots.size).toBe(0);
  });

  it('Rule I: an account change while the copy scan is pending returns no document, to the review or to an Add that found a newer version', async () => {
    const pc = await setup(TEAM);
    // The review of a Team share: switched, or signed out, during the scan.
    switchDuringScan(pc, ACCOUNT_B);
    refusedBare(await pc.importer.inspect(TEAM), 'account_changed');
    await pc.switchAccount(ACCOUNT_A);
    switchDuringScan(pc, null);
    refusedBare(await pc.importer.inspect(TEAM), 'login_required');
    // Add of a version the review didn't show: the newer one is not returned.
    await pc.switchAccount(ACCOUNT_A);
    switchDuringScan(pc, ACCOUNT_B);
    refusedBare(
      await pc.add('click-key-i101', TEAM, { expectedContentHash: 'older' }),
      'account_changed',
    );
    await pc.switchAccount(ACCOUNT_A);
    expect(
      await pc.add('click-key-i102', TEAM, { expectedContentHash: 'older' }),
    ).toMatchObject({
      status: 'changed',
      document: { name: 'Release helper' },
    });
    // A public share's Add whose person signed out during the scan.
    const pub = await setup();
    switchDuringScan(pub, null);
    refusedBare(
      await pub.add('click-key-i103', BOT_SHARE, {
        expectedContentHash: 'older',
      }),
      'login_required',
    );
    // Its review still shows a guest the preview, as signed out now.
    await pub.switchAccount(ACCOUNT_A);
    switchDuringScan(pub, null);
    expect(await pub.importer.inspect(BOT_SHARE)).toMatchObject({
      status: 'ready',
      signedIn: false,
    });
    expect(pc.bots.size + pub.bots.size).toBe(0);
    expect(pc.settings.size + pub.settings.size).toBe(0);
  });

  /** What `loadMainImporter` replaces; each is forgotten when the describe ends. */
  const MAIN_MOCKED = [
    '../../plugins/plugin-service',
    '../../skills/skill-service',
    '../../plugins/workspace-template-import',
    '../../plugins/shareable-plugin-resolution',
    '../../canopy-cloud/public-share-client',
    '../../canopy-cloud/config',
    '../../canopy-cloud/share-handoff-events',
    '../../lib/canopy-cloud-account-store',
    '../../lib/paths',
    '../visibility',
    '../bot-home',
    '../bot-settings',
    '../../lib/atomic-file',
  ] as const;

  /** One case's inputs to main's wiring, read by the shared graphs per call. */
  interface MainWiringCase {
    readonly dir: string;
    readonly snapshot: FetchedSharedBot | undefined;
    readonly bots: readonly BotRecord[];
    readonly account: { value: { apiKey: string; account: { id: string } } };
    readonly afterSettingsWrite: (() => void) | undefined;
    readonly settingsFlush:
      | { fail: boolean; pendingFails?: boolean }
      | undefined;
    /** What the cache-only catalog read answers; the real read if unset. */
    readonly catalog: (() => IPCResult<PluginsCache>) | undefined;
    readonly marketplaces: string[];
    readonly settingsWrites: Array<[string, BotSettingsPatch]>;
    readonly beacons: unknown[][];
    /** Each id the public snapshot was read by (CAN-9780: a link id). */
    readonly publicReads: string[];
  }
  /**
   * The two shapes of main's wiring: the settings reader and writer stubbed,
   * or the real ones (with the settings writer's folder-flush fault).
   */
  type MainWiringShape = 'stub' | 'real';
  interface MainWiringGraph {
    readonly main: typeof MainShareImport;
    readonly retention: typeof ArchivedContainerRetention;
  }
  /**
   * CAN-9923: each shape of main's wiring is loaded once for the describe,
   * not once per case. Its mocks read the running case's inputs when called,
   * never when built, and its spies are cleared for each case.
   */
  const mainWiring: {
    current: MainWiringCase | null;
    /** The shape whose mocks are registered for lazy loads right now. */
    registered: MainWiringShape | null;
    readonly graphs: Map<MainWiringShape, MainWiringGraph>;
    /**
     * Case-reading mocks called with no case running: work a case left
     * behind. Mocks that read no case input don't record here.
     */
    readonly strayCalls: string[];
  } = { current: null, registered: null, graphs: new Map(), strayCalls: [] };
  function wiringCase(mock: string): MainWiringCase {
    const current = mainWiring.current;
    if (current === null) {
      mainWiring.strayCalls.push(mock);
      throw new Error(`${mock} was called with no case running.`);
    }
    return current;
  }
  /** The installers main's wiring reaches, as spies cleared for each case. */
  const mainInstallers = {
    // With a cold cache, the real loader refreshes the marketplaces.
    loadShareablePluginCatalog: jest.fn(() =>
      Promise.resolve({ skills: [], marketplaces: [] }),
    ),
    addMarketplace: jest.fn((repo: string) => {
      wiringCase('addMarketplace').marketplaces.push(repo);
      return Promise.resolve({ success: true });
    }),
    updateMarketplace: jest.fn(() => Promise.resolve({ success: true })),
    refreshMarketplaces: jest.fn(() => Promise.resolve()),
    installPlugin: jest.fn(() => Promise.resolve({ success: true })),
    installSkills: jest.fn(() => Promise.resolve({ success: true })),
    prepareDesktopWorkspaceTemplateRefs: jest.fn<
      Promise<SharedBotPluginOutcome[] | void>,
      [readonly ShareablePluginRef[]]
    >(() => Promise.resolve()),
  };

  let mainPluginService: typeof PluginService | undefined;

  /**
   * Registers main's mocks for `shape`. Main's importer loads some modules
   * lazily, in the shared registry, so the registered shape must be the
   * running case's, and the registry is reset whenever it changes.
   */
  function registerMainMocks(shape: MainWiringShape): void {
    for (const path of MAIN_MOCKED) forgetDoMock(path);
    // The file's top-level mocks of '../bot-home' and '../bot-settings' are
    // already built in the shared registry, and Jest returns a built mock
    // before an isolated factory: clear it so the factories below apply.
    jest.resetModules();
    // Both wiring shapes use the same plugin service. Reloading it on a
    // shape switch retains another module graph through the cached importers.
    const pluginService = (mainPluginService ??= jest.requireActual<
      typeof PluginService
    >('../../plugins/plugin-service'));
    jest.doMock('../../plugins/plugin-service', (): object => ({
      ...pluginService,
      loadMarketplacesCacheOnly: (): Promise<IPCResult<PluginsCache>> => {
        const catalog = mainWiring.current?.catalog;
        return catalog === undefined
          ? pluginService.loadMarketplacesCacheOnly()
          : Promise.resolve(catalog());
      },
      addMarketplace: mainInstallers.addMarketplace,
      updateMarketplace: mainInstallers.updateMarketplace,
      refreshMarketplaces: mainInstallers.refreshMarketplaces,
      installPlugin: mainInstallers.installPlugin,
    }));
    jest.doMock('../../skills/skill-service', (): object => ({
      ...jest.requireActual<object>('../../skills/skill-service'),
      installSkills: mainInstallers.installSkills,
    }));
    jest.doMock('../../plugins/workspace-template-import', (): object => ({
      prepareDesktopWorkspaceTemplateRefs:
        mainInstallers.prepareDesktopWorkspaceTemplateRefs,
    }));
    jest.doMock('../../plugins/shareable-plugin-resolution', (): object => ({
      ...jest.requireActual<object>(
        '../../plugins/shareable-plugin-resolution',
      ),
      loadShareablePluginCatalog: mainInstallers.loadShareablePluginCatalog,
    }));
    jest.doMock('../../canopy-cloud/public-share-client', (): object => ({
      getPublicBotShareSnapshot: (id: string) => {
        const { snapshot, publicReads } = wiringCase(
          'getPublicBotShareSnapshot',
        );
        publicReads.push(id);
        // As production (CAN-9780): only a link opens a public Bot.
        if (id !== BOT_SHARE.externalId && id !== PUBLICATION.externalId)
          return Promise.reject(
            new CanopyCloudClientError('http-error', 'Not found', 404),
          );
        return Promise.resolve({
          externalId: BOT_SHARE.externalId,
          bot: snapshot?.document,
          contentHash: snapshot?.contentHash,
          authorUsername: null,
        });
      },
    }));
    jest.doMock('../../canopy-cloud/config', (): object => ({
      getCanopyCloudBaseUrl: () => 'https://cloud.example',
    }));
    jest.doMock('../../canopy-cloud/share-handoff-events', (): object => ({
      reportShareHandoffEvent: (...args: unknown[]) => {
        wiringCase('reportShareHandoffEvent').beacons.push(args);
        return Promise.resolve();
      },
    }));
    jest.doMock('../../lib/canopy-cloud-account-store', (): object => ({
      ...jest.requireActual<object>('../../lib/canopy-cloud-account-store'),
      loadCanopyCloudAccount: () =>
        Promise.resolve(wiringCase('loadCanopyCloudAccount').account.value),
      withCanopyCloudAccountFence: <T>(run: () => Promise<T>): Promise<T> =>
        run(),
    }));
    jest.doMock('../../lib/paths', (): object => ({
      ...jest.requireActual<object>('../../lib/paths'),
      getBotImportsPendingFilePath: () =>
        join(wiringCase('getBotImportsPendingFilePath').dir, 'pending.json'),
      getCustomBotSettingsFilePath: (botId: string) =>
        join(
          wiringCase('getCustomBotSettingsFilePath').dir,
          `${botId}.settings.json`,
        ),
    }));
    jest.doMock('../visibility', (): object => ({
      readVisibleBots: () =>
        Promise.resolve(wiringCase('readVisibleBots').bots),
    }));
    // The real reader and writer, past the guards that need a Bot registry.
    jest.doMock('../bot-home', (): object => ({
      ...jest.requireActual<object>('../bot-home'),
      guardCustomBotStorage: () => Promise.resolve(),
      assertCustomBotHomeAvailable: () => Promise.resolve(),
    }));
    if (shape === 'stub') {
      jest.doMock('../bot-settings', (): object => ({
        readBotSettingsForArchive: () =>
          Promise.resolve({ installedFrom: null }),
        updateBotSettings: (botId: string, patch: BotSettingsPatch) => {
          const current = wiringCase('updateBotSettings');
          current.settingsWrites.push([botId, patch]);
          current.afterSettingsWrite?.();
          return Promise.resolve();
        },
      }));
      return;
    }
    // The real settings module, not the file's wrapper of it: as every case
    // here read it before CAN-9923, once a case had forgotten that mock.
    jest.doMock('../bot-settings', (): object =>
      jest.requireActual<object>('../bot-settings'),
    );
    // While the case's `settingsFlush.fail` is set, a durable settings write
    // installs its file and then reports that its folder flush failed; while
    // `pendingFails` is set, a pending-import write fails and changes
    // nothing. With no `settingsFlush`, every write is the real one.
    jest.doMock('../../lib/atomic-file', (): object => {
      const actual = jest.requireActual<typeof AtomicFile>(
        '../../lib/atomic-file',
      );
      return {
        ...actual,
        writeFileAtomically: async (
          ...args: Parameters<typeof actual.writeFileAtomically>
        ): Promise<void> => {
          const [target, , writeOptions] = args;
          const flush = wiringCase('writeFileAtomically').settingsFlush;
          if (flush?.pendingFails === true && target.endsWith('pending.json'))
            throw new Error('The disk is full.');
          await actual.writeFileAtomically(...args);
          if (
            flush?.fail === true &&
            writeOptions?.durable === true &&
            target.endsWith('.settings.json')
          )
            throw new Error('The folder flush failed.');
        },
      };
    });
  }

  /**
   * Main's own wiring, loaded with this computer's stores replaced: the
   * plugin catalog loader, the marketplace and the plugin and skill
   * installers are spies, and nothing else is real but the importer, the
   * install gate and the given settings reader. Each shape loads once
   * (CAN-9923); this sets the case's inputs and clears the spies.
   */
  function loadMainImporter(options: {
    readonly dir: string;
    readonly snapshot?: FetchedSharedBot;
    readonly bots?: readonly BotRecord[];
    readonly settingsReader?: 'real';
    /** The saved account; signed in as A with `key` when omitted. */
    readonly account?: { value: { apiKey: string; account: { id: string } } };
    /** This computer's cached plugin catalog; the real read if unset. */
    readonly catalog?: () => IPCResult<PluginsCache>;
    /** Runs right after each settings write: the Add's last write. */
    readonly afterSettingsWrite?: () => void;
    /**
     * With the real settings writer: while `fail` is set, a durable settings
     * write installs its file and then reports that its folder flush failed.
     * While `pendingFails` is set, a pending-import write fails and changes
     * nothing.
     */
    readonly settingsFlush?: { fail: boolean; pendingFails?: boolean };
  }): {
    readonly main: typeof MainShareImport;
    /** The retention purge's settings read, loaded with the same stores. */
    readonly retention: typeof ArchivedContainerRetention;
    readonly installers: Record<string, jest.Mock>;
    readonly marketplaces: string[];
    readonly settingsWrites: Array<[string, BotSettingsPatch]>;
    /** Each install beacon sent: its event and the credential it used. */
    readonly beacons: unknown[][];
    readonly publicReads: string[];
  } {
    if (
      options.settingsFlush !== undefined &&
      options.settingsReader !== 'real'
    )
      throw new Error('A settings flush fault needs the real settings writer.');
    const shape: MainWiringShape =
      options.settingsReader === 'real' ? 'real' : 'stub';
    const current: MainWiringCase = {
      dir: options.dir,
      snapshot: options.snapshot,
      bots: options.bots ?? [],
      account: options.account ?? {
        value: { apiKey: 'key', account: { id: 'A' } },
      },
      afterSettingsWrite: options.afterSettingsWrite,
      settingsFlush: options.settingsFlush,
      catalog: options.catalog,
      marketplaces: [],
      settingsWrites: [],
      beacons: [],
      publicReads: [],
    };
    for (const spy of Object.values(mainInstallers)) spy.mockClear();
    mainWiring.current = current;
    if (mainWiring.registered !== shape) {
      registerMainMocks(shape);
      mainWiring.registered = shape;
    }
    let graph = mainWiring.graphs.get(shape);
    if (graph === undefined) {
      let main: typeof MainShareImport | null = null;
      let retention: typeof ArchivedContainerRetention | null = null;
      jest.isolateModules(() => {
        main = jest.requireActual<typeof MainShareImport>(
          '../share/main-bot-share-import',
        );
        retention = jest.requireActual<typeof ArchivedContainerRetention>(
          '../../lib/archived-container-retention',
        );
      });
      if (main === null || retention === null)
        throw new Error('Main importer not loaded.');
      graph = { main, retention };
      mainWiring.graphs.set(shape, graph);
    }
    return {
      main: graph.main,
      retention: graph.retention,
      installers: mainInstallers,
      marketplaces: current.marketplaces,
      settingsWrites: current.settingsWrites,
      beacons: current.beacons,
      publicReads: current.publicReads,
    };
  }

  describe("main's wiring", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'can-9527-'));
    });
    afterEach(async () => {
      // Give work the case left queued two turns before its inputs go; longer
      // work would read the next case's inputs, and no case leaves any.
      for (let turn = 0; turn < 2; turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 0));
      mainWiring.current = null;
      rmSync(dir, { recursive: true, force: true });
    });
    // The first load of each importer graph transforms and requires all of
    // main's modules (about 14 s cold on a loaded shard), and Jest would
    // charge it to whichever case asks first, against its 5 s limit. Load
    // both here, with their own limit; the cases then reuse the cached graphs.
    beforeAll(() => {
      for (const settingsReader of ['real', undefined] as const)
        loadMainImporter({ dir: tmpdir(), settingsReader });
      mainWiring.current = null;
    }, 120_000);
    afterAll(() => {
      for (const path of MAIN_MOCKED) forgetDoMock(path);
      jest.resetModules();
      mainWiring.registered = null;
      mainWiring.graphs.clear();
      mainPluginService = undefined;
      expect(mainWiring.strayCalls).toEqual([]);
    });

    it('Rule M (CAN-9774): with a cold plugin catalog, main reviews and adds a Bot that uses plugins without refreshing the catalog or touching a marketplace; the review can’t tell what is missing, and an Add without installMissing selects no plugin', async () => {
      const refs: ShareablePluginRef[] = [
        {
          type: 'skill',
          source: { type: 'github', repo: 'acme/skills' },
          skill_name: 'release_notes',
        },
        {
          type: 'plugin',
          marketplace: { type: 'github', repo: 'acme/marketplace' },
          plugin_name: 'changelog',
        },
        {
          type: 'claude_plugin',
          marketplace: { type: 'builtin', id: 'app' },
          plugin_name: 'builtin-git',
        },
      ];
      const snapshot = await published(
        BOT_SHARE,
        'Release helper',
        'Help.',
        refs,
      );
      const { main, installers, marketplaces, settingsWrites } =
        loadMainImporter({ dir, snapshot });
      const bot = BotRecordSchema.parse({
        ...RECORD,
        botId: `bot_${'1'.padStart(26, '0')}`,
        name: 'Release helper',
        description: null,
        glyph: { kind: 'default' },
      });
      const importer = main.createMainSharedBotImporter({
        createBot: () =>
          Promise.resolve({ ok: true, bot, instructionsSaved: true }),
        readInstructions: () =>
          Promise.resolve({ content: 'template', revision: '0' }),
        saveInstructions: () => Promise.resolve(),
        flushInstructions: () => Promise.resolve(),
      });
      // The review lists the shared plugins as shared. The cache was never
      // refreshed here, so what is missing is unknown: no install offered.
      const review = await importer.inspect(BOT_SHARE);
      if (review.status !== 'ready') throw new Error(review.status);
      expect(installers.loadShareablePluginCatalog).not.toHaveBeenCalled();
      expect(review.missingRefs).toBeNull();
      expect(
        review.document.plugins.map(getShareablePluginRefKey).sort(),
      ).toEqual(refs.map(getShareablePluginRefKey).sort());
      expect(Object.keys(review).sort()).toEqual([
        'archivedBotIds',
        'authorUsername',
        'botsEnabled',
        'contentHash',
        'document',
        'existingBotIds',
        'missingRefs',
        'pendingImport',
        'reviewerDigest',
        'signedIn',
        'status',
        'uninstallableRefs',
      ]);
      const result = await importer.importBot({
        source: BOT_SHARE,
        expectedContentHash: snapshot.contentHash,
        addAnotherCopy: false,
        idempotencyKey: 'click-key-m001',
      });
      expect(result).toMatchObject({ status: 'imported', outcome: 'created' });
      for (const installer of Object.values(installers))
        expect(installer).not.toHaveBeenCalled();
      expect(marketplaces).toEqual([]);
      // Only provenance: no plugin selection, built-in or from a marketplace.
      expect(settingsWrites).toHaveLength(1);
      expect(Object.keys(settingsWrites[0]?.[1] ?? {})).toEqual([
        'installedFrom',
      ]);
    });

    it('CAN-9780: a public Bot is read only through its link; a copy keeps that link for its updates', async () => {
      const snapshot = await published(BOT_SHARE, 'Release helper', 'Help.');
      const { main, publicReads } = loadMainImporter({ dir, snapshot });
      // A request names the link; the snapshot names the Bot (rule K), and
      // the link it was read through is kept.
      const added = await main.fetchSharedBot(BOT_SHARE);
      expect(added.source).toEqual({
        kind: 'public',
        externalId: BOT_SHARE.externalId,
        linkId: BOT_SHARE.externalId,
      });
      // A saved copy's update reads its link, never its Bot's id.
      const update = await main.fetchSharedBot({
        kind: 'public',
        externalId: 'bot-cloud-id-01',
        linkId: BOT_SHARE.externalId,
      });
      expect(update.source).toEqual(added.source);
      // A copy saved before CAN-9780 has only its Bot's id, which no
      // longer opens it.
      await expect(
        main.fetchSharedBot({ kind: 'public', externalId: 'bot-cloud-id-01' }),
      ).rejects.toMatchObject({ status: 404 });
      expect(publicReads).toEqual([
        BOT_SHARE.externalId,
        BOT_SHARE.externalId,
        'bot-cloud-id-01',
      ]);
    });

    it('CAN-9924 round trip: a Bot shared with a marketplace plugin is offered on another computer, and once installed there the copy selects it under that computer’s own marketplace id', async () => {
      const SOURCE_URL = 'https://github.com/anthropics/claude-code';
      const bot = BotRecordSchema.parse({
        ...RECORD,
        botId: `bot_${'9'.padStart(26, '0')}`,
        name: 'Release helper',
        description: null,
        glyph: { kind: 'default' },
      });
      let shared: BuiltSharedBotDocument;
      mainShare.bot = bot;
      mainShare.selections = {
        ...normalizeBotSettings(undefined).definition.pluginSelections,
        pluginRefs: [
          {
            marketplaceId: 'claude-code-plugins',
            pluginName: 'commit-commands',
          },
        ],
      };
      mainShare.cache = catalogCache([
        catalogMarketplace('claude-code-plugins', SOURCE_URL, [
          'commit-commands',
        ]),
      ]);
      try {
        shared = await buildMainSharedBotDocument(bot.botId, {
          plugins: true,
          routines: false,
        });
      } finally {
        mainShare.bot = null;
        mainShare.selections = null;
        mainShare.cache = null;
      }
      const snapshot = await published(
        BOT_SHARE,
        shared.document.name,
        shared.document.instructions,
        shared.document.plugins,
      );
      // The other computer's catalog: refreshed, without that marketplace
      // until the install registers it, under an id of its own.
      let there = catalogCache([]);
      const { main, installers, settingsWrites } = loadMainImporter({
        dir,
        snapshot,
        catalog: () => there,
      });
      installers.prepareDesktopWorkspaceTemplateRefs?.mockImplementationOnce(
        (refs: readonly ShareablePluginRef[]) => {
          there = catalogCache([
            catalogMarketplace('anthropics-claude-code', SOURCE_URL, [
              'commit-commands',
            ]),
          ]);
          return Promise.resolve(
            refs.map((ref) => ({
              key: getShareablePluginRefKey(ref),
              outcome: 'installed',
            })),
          );
        },
      );
      const importer = main.createMainSharedBotImporter({
        createBot: () =>
          Promise.resolve({ ok: true, bot, instructionsSaved: true }),
        readInstructions: () =>
          Promise.resolve({ content: 'template', revision: '0' }),
        saveInstructions: () => Promise.resolve(),
        flushInstructions: () => Promise.resolve(),
      });
      const key = 'claude_plugin:github:anthropics/claude-code:commit-commands';
      const review = await importer.inspect(BOT_SHARE);
      if (review.status !== 'ready') throw new Error(review.status);
      expect(review.missingRefs).toEqual([key]);
      const result = await importer.importBot({
        source: BOT_SHARE,
        expectedContentHash: snapshot.contentHash,
        addAnotherCopy: false,
        idempotencyKey: 'click-key-9924',
        installMissing: { reviewedMissingRefs: [key], install: true },
      });
      expect(result).toMatchObject({
        status: 'imported',
        pluginOutcomes: [{ key, outcome: 'installed' }],
      });
      expect(settingsWrites[0]?.[1].addedPluginSelections?.pluginRefs).toEqual([
        {
          marketplaceId: 'anthropics-claude-code',
          pluginName: 'commit-commands',
        },
      ]);
    });

    it('CAN-9966: the review names the missing plugins Add can’t install, from the cached catalog', async () => {
      const github = (plugin_name: string): ShareablePluginRef => ({
        type: 'claude_plugin',
        marketplace: { type: 'github', repo: 'anthropics/claude-code' },
        plugin_name,
      });
      const codex: ShareablePluginRef = {
        type: 'codex_plugin',
        marketplace: { type: 'codex-builtin', id: 'openai-curated' },
        plugin_name: 'linear',
      };
      const refs = [github('from-npm'), github('from-git'), codex];
      const snapshot = await published(BOT_SHARE, 'Helper', 'Help.', refs);
      const marketplace = catalogMarketplace(
        'claude-code-plugins',
        'https://github.com/anthropics/claude-code',
        ['from-npm', 'from-git'],
      );
      const { main } = loadMainImporter({
        dir,
        snapshot,
        catalog: () =>
          catalogCache([
            {
              ...marketplace,
              plugins: marketplace.plugins.map((plugin) => ({
                ...plugin,
                externalSource:
                  plugin.name === 'from-npm'
                    ? { source: 'npm' }
                    : { source: 'url', url: 'https://github.com/acme/tools' },
              })),
            },
          ]),
      });
      const review = await main
        .createMainSharedBotImporter({
          createBot: () => Promise.reject(new Error('Not added.')),
          readInstructions: () =>
            Promise.resolve({ content: 'template', revision: '0' }),
          saveInstructions: () => Promise.resolve(),
          flushInstructions: () => Promise.resolve(),
        })
        .inspect(BOT_SHARE);
      if (review.status !== 'ready') throw new Error(review.status);
      expect([...(review.missingRefs ?? [])].sort()).toEqual(
        refs.map(getShareablePluginRefKey).sort(),
      );
      expect([...review.uninstallableRefs].sort()).toEqual(
        [refs[0], codex].map(getShareablePluginRefKey).sort(),
      );
    });

    it('the pending-import store is owner-only (0600) under a 022 umask, after a put and after a remove', async () => {
      const previousUmask = process.umask(0o022);
      try {
        const snapshot = await published(BOT_SHARE, 'Release helper', 'Help.');
        const { main } = loadMainImporter({ dir, snapshot });
        const bot = BotRecordSchema.parse({
          ...RECORD,
          botId: `bot_${'5'.padStart(26, '0')}`,
          name: 'Release helper',
          description: null,
          glyph: { kind: 'default' },
        });
        const pendingFile = join(dir, 'pending.json');
        const fileMode = (): number => statSync(pendingFile).mode & 0o777;
        const modesDuringCreate: number[] = [];
        const importer = main.createMainSharedBotImporter({
          // The Add's record is put before the create.
          createBot: () => {
            modesDuringCreate.push(fileMode());
            return Promise.resolve({ ok: true, bot, instructionsSaved: true });
          },
          readInstructions: () =>
            Promise.resolve({ content: 'template', revision: '0' }),
          saveInstructions: () => Promise.resolve(),
          flushInstructions: () => Promise.resolve(),
        });
        const result = await importer.importBot({
          source: BOT_SHARE,
          expectedContentHash: snapshot.contentHash,
          addAnotherCopy: false,
          idempotencyKey: 'click-key-p600',
        });
        expect(result).toMatchObject({
          status: 'imported',
          outcome: 'created',
        });
        expect(modesDuringCreate).toEqual([0o600]);
        // The finished Add replaced its record with its receipt (CAN-9652
        // Rule R), in one write; the store is still there.
        const file: unknown = JSON.parse(readFileSync(pendingFile, 'utf8'));
        expect(file).toMatchObject({
          version: 1,
          imports: {},
          receipts: {
            'click-key-p600': {
              botId: bot.botId,
              shareKey: `bot:${BOT_SHARE.externalId}`,
            },
          },
        });
        expect(fileMode()).toBe(0o600);
      } finally {
        process.umask(previousUmask);
      }
    });

    it('Rule I: the install beacon goes out as the account the Add started as; a switch from A to B after the create sends none under B', async () => {
      const snapshot = await published(BOT_SHARE, 'Release helper', 'Help.');
      const account = { value: { apiKey: 'key-a', account: { id: 'A' } } };
      let switchAfterWrite = true;
      const { main, beacons } = loadMainImporter({
        dir,
        snapshot,
        account,
        // After the Add's last write and account check: created as A.
        afterSettingsWrite: () => {
          if (switchAfterWrite)
            account.value = { apiKey: 'key-b', account: { id: 'B' } };
        },
      });
      const bot = BotRecordSchema.parse({
        ...RECORD,
        botId: `bot_${'3'.padStart(26, '0')}`,
        name: 'Release helper',
        description: null,
        glyph: { kind: 'default' },
      });
      const importer = main.createMainSharedBotImporter({
        createBot: () =>
          Promise.resolve({ ok: true, bot, instructionsSaved: true }),
        readInstructions: () =>
          Promise.resolve({ content: 'template', revision: '0' }),
        saveInstructions: () => Promise.resolve(),
        flushInstructions: () => Promise.resolve(),
      });
      const add = (key: string): Promise<BotShareImportResponse> =>
        importer.importBot({
          source: BOT_SHARE,
          expectedContentHash: snapshot.contentHash,
          addAnotherCopy: true,
          idempotencyKey: key,
          linkAudience: 'PUBLIC',
        });
      const settle = (): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, 0));
      expect(await add('click-key-i001')).toMatchObject({
        status: 'imported',
        outcome: 'created',
      });
      await settle();
      // Created as A, but B is signed in now: nothing is counted.
      expect(beacons).toEqual([]);
      // Signed in as A throughout: one beacon, with A's credential.
      account.value = { apiKey: 'key-a', account: { id: 'A' } };
      switchAfterWrite = false;
      expect(await add('click-key-i002')).toMatchObject({
        status: 'imported',
        outcome: 'created',
      });
      await settle();
      expect(beacons).toEqual([
        [
          {
            entity: 'bot',
            externalId: BOT_SHARE.externalId,
            eventType: 'INSTALLED',
            audience: 'PUBLIC',
          },
          { baseUrl: 'https://cloud.example', apiKey: 'key-a' },
        ],
      ]);
    });

    /**
     * Rule P: main's importer whose durable settings writes fail their folder
     * flush while `settingsFlush.fail` is set; each new create's Bot comes
     * from `bots`. The registry replays a key it has seen (Rule T) until its
     * `receipts` expire, and each Bot's instructions are kept in
     * `instructions`, with a revision that changes with their text.
     */
    const flushFailureHarness = async (
      bots: readonly BotRecord[],
    ): Promise<{
      readonly add: (
        key: string,
        addAnotherCopy?: boolean,
      ) => Promise<BotShareImportResponse>;
      readonly inspect: () => Promise<BotShareInspectImportResponse>;
      readonly createBot: jest.Mock;
      /** The registry's create receipts, by key; cleared when they expire. */
      readonly receipts: Map<string, BotRecord>;
      /** Runs once a create has made its Bot, before it returns. */
      readonly afterCreate: { run: (() => void) | null };
      readonly beacons: unknown[][];
      readonly settingsFlush: { fail: boolean; pendingFails?: boolean };
      /** While `fail` is set, the instructions' flush rejects. */
      readonly instructionsFlush: { fail: boolean };
      readonly flushInstructions: jest.Mock;
      readonly instructions: Map<string, string>;
      readonly saveInstructions: jest.Mock;
      /**
       * A simulated app restart: as in production, where the reader's
       * revision hashes a per-launch session id, every revision changes
       * while the content stays the same.
       */
      readonly restart: () => void;
      readonly pendingImports: () => Record<string, unknown>;
      readonly settle: () => Promise<void>;
      readonly main: typeof MainShareImport;
    }> => {
      const snapshot = await published(BOT_SHARE, 'Release helper', 'Help.');
      const settingsFlush: { fail: boolean; pendingFails?: boolean } = {
        fail: true,
      };
      const { main, beacons } = loadMainImporter({
        dir,
        snapshot,
        bots,
        settingsReader: 'real',
        settingsFlush,
      });
      let creates = 0;
      const receipts = new Map<string, BotRecord>();
      const afterCreate: { run: (() => void) | null } = { run: null };
      const createBot = jest.fn((request: { idempotencyKey: string }) => {
        let bot = receipts.get(request.idempotencyKey);
        if (bot === undefined) {
          bot = bots[Math.min(creates, bots.length - 1)];
          creates += 1;
          receipts.set(request.idempotencyKey, bot);
        }
        afterCreate.run?.();
        afterCreate.run = null;
        return Promise.resolve({
          ok: true as const,
          bot,
          instructionsSaved: true,
        });
      });
      const instructions = new Map<string, string>();
      let launch = 1;
      const revisionOf = (botId: string): string =>
        `launch-${launch}:${instructions.get(botId) ?? 'template'}`;
      const restart = (): void => {
        launch += 1;
      };
      // As the settings editor: a save at a revision other than the one
      // just read is refused.
      const saveInstructions = jest.fn(
        (botId: string, update: { content: string; revision: string }) => {
          if (update.revision !== revisionOf(botId))
            return Promise.reject(new Error('Changed.'));
          instructions.set(botId, update.content);
          return Promise.resolve();
        },
      );
      const instructionsFlush = { fail: false };
      const flushInstructions = jest.fn(() =>
        instructionsFlush.fail
          ? Promise.reject(new Error('The folder flush failed.'))
          : Promise.resolve(),
      );
      const importer = main.createMainSharedBotImporter({
        createBot,
        readInstructions: (botId: string) =>
          Promise.resolve({
            content: instructions.get(botId) ?? 'template',
            revision: revisionOf(botId),
          }),
        saveInstructions,
        flushInstructions,
      });
      const add = (
        key: string,
        addAnotherCopy = false,
      ): Promise<BotShareImportResponse> =>
        importer.importBot({
          source: BOT_SHARE,
          expectedContentHash: snapshot.contentHash,
          addAnotherCopy,
          idempotencyKey: key,
          linkAudience: 'PUBLIC',
        });
      const settle = (): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, 0));
      /** Each pending import's Bot, by key. */
      const pendingImports = (): Record<string, unknown> => {
        const file: unknown = JSON.parse(
          readFileSync(join(dir, 'pending.json'), 'utf8'),
        );
        const imports =
          typeof file === 'object' && file !== null && 'imports' in file
            ? file.imports
            : null;
        if (typeof imports !== 'object' || imports === null)
          throw new Error('No pending imports.');
        return Object.fromEntries(
          Object.entries(imports).map(([key, pending]: [string, unknown]) => [
            key,
            typeof pending === 'object' &&
            pending !== null &&
            'botId' in pending
              ? pending.botId
              : null,
          ]),
        );
      };
      return {
        add,
        inspect: () => importer.inspect(BOT_SHARE),
        createBot,
        receipts,
        afterCreate,
        beacons,
        settingsFlush,
        instructionsFlush,
        flushInstructions,
        instructions,
        saveInstructions,
        restart,
        pendingImports,
        settle,
        main,
      };
    };
    /**
     * CAN-9652 Rule R: every import receipt past its seven days, so the
     * store drops it at the next read, while the registry's create receipt
     * still replays.
     */
    const expireImportReceipts = (): void => {
      const file = join(dir, 'pending.json');
      const store: unknown = JSON.parse(readFileSync(file, 'utf8'));
      const all =
        typeof store === 'object' && store !== null && 'receipts' in store
          ? store.receipts
          : null;
      if (typeof all !== 'object' || all === null)
        throw new Error('No receipts.');
      const importsOf = (value: unknown): unknown =>
        typeof value === 'object' && value !== null && 'imports' in value
          ? value.imports
          : {};
      const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      const receipts = Object.fromEntries(
        Object.entries(all).map(([key, receipt]: [string, unknown]) => [
          key,
          typeof receipt === 'object' && receipt !== null
            ? { ...receipt, finishedAt: old }
            : receipt,
        ]),
      );
      writeFileSync(
        file,
        JSON.stringify({ version: 1, imports: importsOf(store), receipts }),
        {
          mode: 0o600,
        },
      );
    };
    const flushBot = (n: number): BotRecord =>
      BotRecordSchema.parse({
        ...RECORD,
        botId: `bot_${String(n).padStart(26, '0')}`,
        name: n === 4 ? 'Release helper' : 'Release helper (2)',
        description: null,
        glyph: { kind: 'default' },
      });

    it('Rule P: provenance is on disk before the pending import goes; a settings write that is not durable keeps it, and the next Add finishes the same Bot', async () => {
      const bot = flushBot(4);
      const {
        add,
        createBot,
        beacons,
        settingsFlush,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([bot]);
      // The provenance file is installed, but its folder flush failed: it
      // may not survive a power failure, so the pending import stays.
      expect(await add('click-key-p001')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      expect(pendingImports()).toEqual({
        [`bot:${BOT_SHARE.externalId}`]: bot.botId,
      });
      expect(beacons).toEqual([]);
      // The power failure: the unconfirmed provenance is gone.
      rmSync(join(dir, `${bot.botId}.settings.json`), { force: true });
      settingsFlush.fail = false;
      expect(await add('click-key-p002')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: bot.botId,
      });
      await settle();
      // The same Bot, finished: one create, one install counted.
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: bot.botId, source: BOT_SHARE, archived: false },
      ]);
    });

    it('Rule P: the shared instructions are flushed to disk before they are recorded as saved and before the pending import goes; a failed flush keeps it, and the next Add finishes the same Bot with them', async () => {
      const bot = flushBot(4);
      const {
        add,
        createBot,
        beacons,
        settingsFlush,
        instructionsFlush,
        flushInstructions,
        instructions,
        restart,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([bot]);
      settingsFlush.fail = false;
      const shareKey = `bot:${BOT_SHARE.externalId}`;
      /** The pending import as main stored it, when the flush runs. */
      const pendingAtFlush: unknown[] = [];
      flushInstructions.mockImplementation(() => {
        const file: unknown = JSON.parse(
          readFileSync(join(dir, 'pending.json'), 'utf8'),
        );
        const imports =
          typeof file === 'object' && file !== null && 'imports' in file
            ? file.imports
            : null;
        pendingAtFlush.push(
          typeof imports === 'object' && imports !== null
            ? new Map<string, unknown>(Object.entries(imports)).get(shareKey)
            : null,
        );
        return instructionsFlush.fail
          ? Promise.reject(new Error('The folder flush failed.'))
          : Promise.resolve();
      });
      instructionsFlush.fail = true;
      // The instructions are written, but their folder flush failed: the
      // copy is not finished, and nothing records them as saved.
      expect(await add('click-key-i001')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      expect(instructions.get(bot.botId)).toBe('Help.');
      await expect(main.listInstalledFrom()).resolves.toEqual([]);
      expect(beacons).toEqual([]);
      // The power failure: the unflushed instructions are gone, and the
      // app starts again, so every revision has changed.
      instructions.delete(bot.botId);
      restart();
      instructionsFlush.fail = false;
      expect(await add('click-key-i002')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: bot.botId,
      });
      await settle();
      // The same Bot, finished with the shared instructions, counted once.
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(instructions.get(bot.botId)).toBe('Help.');
      expect(beacons).toHaveLength(1);
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: bot.botId, source: BOT_SHARE, archived: false },
      ]);
      // Every flush ran while the pending import still held the Bot with
      // its instructions not yet recorded as saved.
      expect(flushInstructions.mock.calls).toEqual([[bot.botId], [bot.botId]]);
      expect(pendingAtFlush).toEqual([
        expect.objectContaining({ botId: bot.botId, instructionsSaved: false }),
        expect.objectContaining({ botId: bot.botId, instructionsSaved: false }),
      ]);
      expect(pendingImports()).toEqual({});
    });

    it('Rule P: a pending import wins over a readable copy whose flush failed; the retry finishes that Bot once and counts its install', async () => {
      const bot = flushBot(4);
      const { add, createBot, beacons, settingsFlush, pendingImports, settle } =
        await flushFailureHarness([bot]);
      expect(await add('click-key-p101')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      // The settings file stays readable, so the copy is listed already.
      settingsFlush.fail = false;
      expect(await add('click-key-p102')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: bot.botId,
      });
      await settle();
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
      // Finished: the next Add lands on it and counts nothing more.
      expect(await add('click-key-p103')).toMatchObject({
        status: 'imported',
        outcome: 'existing',
        botId: bot.botId,
      });
      await settle();
      expect(beacons).toHaveLength(1);
    });

    it('Rule S: with a pending import, "Add another copy" finishes the pending Bot and makes no new create; one INSTALLED', async () => {
      const first = flushBot(4);
      const second = flushBot(5);
      const {
        add,
        createBot,
        beacons,
        settingsFlush,
        instructions,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([first, second]);
      expect(await add('click-key-s001')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      const shareKey = `bot:${BOT_SHARE.externalId}`;
      // The copy is listed with its instructions saved; the person edits them.
      instructions.set(first.botId, 'Edited by me.');
      // Its flush fails again: the pending import stays and nothing is added.
      expect(await add('click-key-s002', true)).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      expect(pendingImports()).toEqual({ [shareKey]: first.botId });
      expect(beacons).toEqual([]);
      // Confirmed: the pending Bot is finished and returned, nothing more.
      settingsFlush.fail = false;
      expect(await add('click-key-s003', true)).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: first.botId,
        finishedEarlierAdd: true,
      });
      await settle();
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(beacons).toHaveLength(1);
      expect(instructions.get(first.botId)).toBe('Edited by me.');
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: first.botId, source: BOT_SHARE, archived: false },
      ]);
    });

    it('Rule S: when the pending removal fails, "Add another copy" is not finished and returns no Bot; the retry finishes the pending Bot once and makes no new create', async () => {
      const first = flushBot(4);
      const second = flushBot(5);
      const {
        add,
        createBot,
        beacons,
        settingsFlush,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([first, second]);
      expect(await add('click-key-s101')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      const shareKey = `bot:${BOT_SHARE.externalId}`;
      settingsFlush.fail = false;
      settingsFlush.pendingFails = true;
      const refused = await add('click-key-s102', true);
      expect(refused).toEqual({
        status: 'refused',
        reason: 'failed',
        message: 'The Bot was added but not finished. Try again to finish it.',
      });
      await settle();
      expect(pendingImports()).toEqual({ [shareKey]: first.botId });
      expect(beacons).toEqual([]);
      settingsFlush.pendingFails = false;
      expect(await add('click-key-s103', true)).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: first.botId,
        finishedEarlierAdd: true,
      });
      await settle();
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: first.botId, source: BOT_SHARE, archived: false },
      ]);
    });

    it('Rule S: with a pending import the review offers only Finish adding; once it is finished, a re-read and "Add another copy" make exactly one new Bot and one INSTALLED', async () => {
      const first = flushBot(4);
      const second = flushBot(5);
      const {
        add,
        inspect,
        createBot,
        beacons,
        settingsFlush,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([first, second]);
      expect(await add('click-key-s201')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      const pendingReview = await inspect();
      expect(pendingReview).toMatchObject({
        status: 'ready',
        pendingImport: true,
        existingBotIds: [first.botId],
      });
      if (pendingReview.status !== 'ready') throw new Error('Not ready.');
      // The modal's choice: only Finish adding, never "Add another copy".
      expect(sharedBotAddChoice(pendingReview)).toEqual({ kind: 'finish' });
      settingsFlush.fail = false;
      // Finish adding sends a plain Add.
      expect(await add('click-key-s202')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: first.botId,
        finishedEarlierAdd: true,
      });
      await settle();
      expect(beacons).toHaveLength(1);
      // The re-read: the normal "already have" choices.
      const review = await inspect();
      expect(review).toMatchObject({
        status: 'ready',
        pendingImport: false,
        existingBotIds: [first.botId],
      });
      if (review.status !== 'ready') throw new Error('Not ready.');
      expect(sharedBotAddChoice(review)).toEqual({
        kind: 'open_or_copy',
        botId: first.botId,
      });
      expect(await add('click-key-s203', true)).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: second.botId,
        finishedEarlierAdd: false,
      });
      await settle();
      expect(createBot).toHaveBeenCalledTimes(2);
      const keys = createBot.mock.calls.map(
        ([request]: [{ idempotencyKey: string }]) => request.idempotencyKey,
      );
      expect(keys).toEqual(['click-key-s201-1', 'click-key-s203-1']);
      expect(beacons).toHaveLength(2);
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual(
        expect.arrayContaining([
          { botId: first.botId, source: BOT_SHARE, archived: false },
          { botId: second.botId, source: BOT_SHARE, archived: false },
        ]),
      );
    });

    it('Rule T: a create that replays an old receipt onto a finished copy writes nothing and counts nothing', async () => {
      const first = flushBot(4);
      const {
        add,
        createBot,
        beacons,
        settingsFlush,
        instructions,
        saveInstructions,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([first]);
      settingsFlush.fail = false;
      expect(await add('click-key-t101')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: first.botId,
      });
      await settle();
      expect(beacons).toHaveLength(1);
      instructions.set(first.botId, 'Edited by me.');
      const settingsFile = join(dir, `${first.botId}.settings.json`);
      const settingsBefore = readFileSync(settingsFile, 'utf8');
      const savesBefore = saveInstructions.mock.calls.length;
      // CAN-9652 Rule R: the old key again answers from the import receipt.
      expect(await add('click-key-t101', true)).toMatchObject({
        status: 'imported',
        outcome: 'existing',
        botId: first.botId,
      });
      expect(createBot).toHaveBeenCalledTimes(1);
      // Its import receipt expired: the registry replays its create receipt,
      // the finished copy.
      expireImportReceipts();
      expect(await add('click-key-t101', true)).toMatchObject({
        status: 'imported',
        outcome: 'existing',
        botId: first.botId,
      });
      await settle();
      expect(createBot).toHaveBeenCalledTimes(2);
      expect(saveInstructions).toHaveBeenCalledTimes(savesBefore);
      expect(instructions.get(first.botId)).toBe('Edited by me.');
      expect(readFileSync(settingsFile, 'utf8')).toBe(settingsBefore);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: first.botId, source: BOT_SHARE, archived: false },
      ]);
    });

    it('Rule W: the created Bot is recorded before the copy scan; a scan that fails right after the create, with the receipts expired by the retry, still finishes the same Bot once', async () => {
      const bot = flushBot(4);
      const other = flushBot(5);
      const {
        add,
        createBot,
        receipts,
        afterCreate,
        beacons,
        settingsFlush,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([bot, other]);
      settingsFlush.fail = false;
      const otherSettings = join(dir, `${other.botId}.settings.json`);
      // Another Bot's settings turn unreadable just as the create returns,
      // so the scan after it rejects.
      afterCreate.run = (): void =>
        writeFileSync(otherSettings, '{ not json', { mode: 0o600 });
      expect(await add('click-key-w001')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      // The pending import already names the Bot the create made.
      expect(pendingImports()).toEqual({
        [`bot:${BOT_SHARE.externalId}`]: bot.botId,
      });
      expect(beacons).toEqual([]);
      rmSync(otherSettings, { force: true });
      // The receipts expire before the retry: no replay can find the Bot.
      receipts.clear();
      expect(await add('click-key-w002')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: bot.botId,
        finishedEarlierAdd: true,
      });
      await settle();
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: bot.botId, source: BOT_SHARE, archived: false },
      ]);
    });

    it('Rule W: a recorded Bot the scan never checked is checked on resume; one finished by an earlier Add returns existing with nothing written', async () => {
      const first = flushBot(4);
      const {
        add,
        createBot,
        afterCreate,
        beacons,
        settingsFlush,
        instructions,
        saveInstructions,
        pendingImports,
        settle,
      } = await flushFailureHarness([first]);
      settingsFlush.fail = false;
      expect(await add('click-key-w101')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: first.botId,
      });
      await settle();
      instructions.set(first.botId, 'Edited by me.');
      const settingsFile = join(dir, `${first.botId}.settings.json`);
      const settingsBefore = readFileSync(settingsFile, 'utf8');
      const savesBefore = saveInstructions.mock.calls.length;
      // With its import receipt expired (CAN-9652 Rule R), the old key
      // replays onto the finished copy, and the scan after it can't read
      // the copy: the record names it, unchecked.
      expireImportReceipts();
      afterCreate.run = (): void =>
        writeFileSync(settingsFile, '{ not json', { mode: 0o600 });
      expect(await add('click-key-w101', true)).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      expect(pendingImports()).toEqual({
        [`bot:${BOT_SHARE.externalId}`]: first.botId,
      });
      writeFileSync(settingsFile, settingsBefore, { mode: 0o600 });
      // The next Add checks it before any write: it is the finished copy.
      expect(await add('click-key-w102')).toMatchObject({
        status: 'imported',
        outcome: 'existing',
        botId: first.botId,
      });
      await settle();
      expect(createBot).toHaveBeenCalledTimes(2);
      expect(saveInstructions).toHaveBeenCalledTimes(savesBefore);
      expect(instructions.get(first.botId)).toBe('Edited by me.');
      expect(readFileSync(settingsFile, 'utf8')).toBe(settingsBefore);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
    });

    it('Rule W′: after a failed instruction save and an app restart, with the instructions unchanged, the resumed Add writes the shared instructions; one create, one INSTALLED', async () => {
      const bot = flushBot(4);
      const {
        add,
        createBot,
        beacons,
        settingsFlush,
        instructions,
        saveInstructions,
        restart,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([bot]);
      settingsFlush.fail = false;
      saveInstructions.mockImplementationOnce(() =>
        Promise.reject(new Error('The save failed.')),
      );
      expect(await add('click-key-w101')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      expect(instructions.has(bot.botId)).toBe(false);
      // Nobody touched the instructions, but every revision changed.
      restart();
      expect(await add('click-key-w102')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: bot.botId,
      });
      await settle();
      expect(instructions.get(bot.botId)).toBe('Help.');
      expect(saveInstructions).toHaveBeenCalledTimes(2);
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: bot.botId, source: BOT_SHARE, archived: false },
      ]);
    });

    it('Rule W′: a retry after a failed instruction save and an app restart keeps instructions the person edited meanwhile; the save is fenced on the content the Add first read', async () => {
      const bot = flushBot(4);
      const {
        add,
        createBot,
        beacons,
        settingsFlush,
        instructions,
        saveInstructions,
        restart,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([bot]);
      settingsFlush.fail = false;
      saveInstructions.mockImplementationOnce(() =>
        Promise.reject(new Error('The save failed.')),
      );
      expect(await add('click-key-w201')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      expect(instructions.has(bot.botId)).toBe(false);
      // The person edits the unfinished Bot's instructions, then the app
      // starts again.
      instructions.set(bot.botId, 'Mine.');
      restart();
      expect(await add('click-key-w202')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: bot.botId,
      });
      await settle();
      expect(instructions.get(bot.botId)).toBe('Mine.');
      expect(saveInstructions).toHaveBeenCalledTimes(1);
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: bot.botId, source: BOT_SHARE, archived: false },
      ]);
    });

    it('Rule W′: a pending import from before the content baseline, carrying only the per-process revision, resumes after a restart and writes the shared instructions', async () => {
      const bot = flushBot(4);
      const {
        add,
        createBot,
        beacons,
        settingsFlush,
        instructions,
        saveInstructions,
        restart,
        pendingImports,
        settle,
        main,
      } = await flushFailureHarness([bot]);
      settingsFlush.fail = false;
      saveInstructions.mockImplementationOnce(() =>
        Promise.reject(new Error('The save failed.')),
      );
      expect(await add('click-key-w301')).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      await settle();
      // Rewrite the pending import as the earlier version stored it: the
      // revision it read, and no content baseline.
      const file = join(dir, 'pending.json');
      const stored: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (
        typeof stored !== 'object' ||
        stored === null ||
        !('imports' in stored) ||
        typeof stored.imports !== 'object' ||
        stored.imports === null
      )
        throw new Error('No pending imports.');
      const legacy = Object.fromEntries(
        Object.entries(stored.imports).map(
          ([key, pending]: [string, unknown]) => {
            if (typeof pending !== 'object' || pending === null)
              throw new Error('No pending import.');
            const rest = Object.fromEntries(
              Object.entries(pending).filter(
                ([field]) =>
                  field !== 'instructionsBaseline' &&
                  field !== 'instructionsRevision',
              ),
            );
            return [
              key,
              { ...rest, instructionsRevision: 'launch-1:template' },
            ];
          },
        ),
      );
      writeFileSync(file, JSON.stringify({ ...stored, imports: legacy }), {
        mode: 0o600,
      });
      restart();
      expect(await add('click-key-w302')).toMatchObject({
        status: 'imported',
        outcome: 'created',
        botId: bot.botId,
      });
      await settle();
      expect(instructions.get(bot.botId)).toBe('Help.');
      expect(createBot).toHaveBeenCalledTimes(1);
      expect(beacons).toHaveLength(1);
      expect(pendingImports()).toEqual({});
      await expect(main.listInstalledFrom()).resolves.toEqual([
        { botId: bot.botId, source: BOT_SHARE, archived: false },
      ]);
    });

    it('Rule A: a copy whose settings file, settings root or provenance is malformed fails the copy scan closed; a missing file or null provenance reads as no copy', async () => {
      const bot = BotRecordSchema.parse({
        ...RECORD,
        botId: `bot_${'2'.padStart(26, '0')}`,
        name: 'Corrupt copy',
        description: null,
        glyph: { kind: 'default' },
      });
      const { main, retention } = loadMainImporter({
        dir,
        bots: [bot],
        settingsReader: 'real',
      });
      // No settings file: defaults, with no provenance.
      await expect(main.listInstalledFrom()).resolves.toEqual([]);
      writeFileSync(join(dir, `${bot.botId}.settings.json`), '{ not json', {
        mode: 0o600,
      });
      await expect(main.listInstalledFrom()).rejects.toThrow(SyntaxError);
      // Valid JSON whose provenance is malformed fails closed too; a null
      // provenance is none.
      writeFileSync(
        join(dir, `${bot.botId}.settings.json`),
        JSON.stringify({ version: 1, installedFrom: { source: 'elsewhere' } }),
        { mode: 0o600 },
      );
      await expect(main.listInstalledFrom()).rejects.toMatchObject({
        reason: 'settings_unreadable',
      });
      // A valid JSON root that is not an object can't be read either.
      for (const root of ['null', '[]']) {
        writeFileSync(join(dir, `${bot.botId}.settings.json`), root, {
          mode: 0o600,
        });
        await expect(main.listInstalledFrom()).rejects.toMatchObject({
          reason: 'settings_unreadable',
        });
      }
      writeFileSync(
        join(dir, `${bot.botId}.settings.json`),
        JSON.stringify({ version: 1, installedFrom: { source: 'elsewhere' } }),
        { mode: 0o600 },
      );
      // The purge of a deleted Bot reads it strictly too, but provenance
      // doesn't stop the removal: its retention reads as usual.
      await expect(
        retention.resolveContainerRetentionDays(projectIdForBotId(bot.botId), {
          strictRead: true,
        }),
      ).resolves.toEqual(expect.any(Number));
      writeFileSync(
        join(dir, `${bot.botId}.settings.json`),
        JSON.stringify({ version: 1, installedFrom: null }),
        { mode: 0o600 },
      );
      await expect(main.listInstalledFrom()).resolves.toEqual([]);
    });

    it('CAN-9818 rule D: the cloud Bots here are the copies and the Bots shared from here, so a sharer is not suggested their own Bot; the Add dialog still counts copies only', async () => {
      const own = BotRecordSchema.parse({
        ...RECORD,
        botId: `bot_${'3'.padStart(26, '0')}`,
        name: 'Shared from here',
        description: null,
        glyph: { kind: 'default' },
      });
      const { main } = loadMainImporter({
        dir,
        bots: [own],
        settingsReader: 'real',
      });
      const sharedAs = '0f6f6c55-2f3a-4c1e-9a43-6b5f3c0d9e21';
      writeFileSync(
        join(dir, `${own.botId}.settings.json`),
        JSON.stringify({
          version: 1,
          share: {
            sharedBotId: sharedAs,
            audience: 'organization',
            publishedContentHash: 'a'.repeat(64),
            externalId: null,
            publishedAt: '2026-12-09T00:00:00.000Z',
            includePlugins: true,
            includeRoutines: true,
            accountId: 'A',
          },
        }),
        { mode: 0o600 },
      );
      await expect(main.listCloudBotIdsHere()).resolves.toEqual([sharedAs]);
      await expect(main.listInstalledFrom()).resolves.toEqual([]);
      // Read as strictly as the copies: an unreadable Bot rejects the read.
      writeFileSync(join(dir, `${own.botId}.settings.json`), '{ not json', {
        mode: 0o600,
      });
      await expect(main.listCloudBotIdsHere()).rejects.toThrow(SyntaxError);
    });
  });
});

describe("Sharing a Bot's routines (CAN-9528)", () => {
  const OWN_BOT: BotId = 'bot_01m989c9m0zc6vwdz24r4730bx';

  type ChatAction = Extract<
    ScheduledActivity['action'],
    { type: 'app_advisor_prompt' }
  >;

  function chatRoutine(
    index: number,
    action: Partial<Omit<ChatAction, 'type'>> | null = null,
  ): ScheduledActivity {
    const id = `routine-${String(index).padStart(2, '0')}`;
    return {
      version: 1,
      id,
      name: `Routine ${String(index).padStart(2, '0')}`,
      enabled: true,
      schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
      action: {
        type: 'app_advisor_prompt',
        botId: OWN_BOT,
        prompt: `Do ${id}.`,
        ...action,
      },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      failureCount: 0,
    };
  }

  function shareDeps(
    activities: readonly ScheduledActivity[],
    refused: ReadonlySet<string>,
  ): BuildSharedBotDocumentDependencies {
    return {
      readBot: () =>
        Promise.resolve(
          BotRecordSchema.parse({
            botId: OWN_BOT,
            kind: 'custom',
            name: 'Release helper',
            description: null,
            glyph: { kind: 'default' },
            pins: [],
            showInSidebar: true,
            pinnedToTop: false,
            primaryChatId: null,
            primaryRevision: 0,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            revision: 0,
            deletedAt: null,
          }),
        ),
      readInstructions: () => Promise.resolve('Help.'),
      readPluginSelections: () =>
        Promise.resolve({ collectionIds: [], skillRefs: [], pluginRefs: [] }),
      readMarketplaces: () => Promise.resolve(null),
      listActivities: () => Promise.resolve(activities),
      // The real gate, refusing the routines this row names.
      checkInstallable: async (raw) => {
        const checked = await checkSharedBotDocumentInstallable(raw);
        if (!checked.ok) return checked;
        const [routine] = checked.document.routines;
        return routine !== undefined && refused.has(routine.id)
          ? {
              ok: false,
              error: 'Routine 1: This schedule never runs.',
              routineProblem: 'This schedule never runs.',
            }
          : checked;
      },
    };
  }

  it('Rule G: the gate decides before the limit, so refused routines take no slots', async () => {
    const activities = Array.from({ length: 22 }, (_, index) =>
      chatRoutine(index + 1),
    );
    const refused = new Set(['routine-02', 'routine-07', 'routine-15']);
    const built = await buildSharedBotDocument(
      OWN_BOT,
      { plugins: true, routines: true },
      shareDeps(activities, refused),
    );
    expect(built.document.routines).toHaveLength(19);
    expect(built.document.routines.map((routine) => routine.id)).toContain(
      'routine-22',
    );
    expect(built.excluded.map((row) => [row.label, row.reason])).toEqual([
      ['Routine 02', 'not-installable'],
      ['Routine 07', 'not-installable'],
      ['Routine 15', 'not-installable'],
    ]);
  });

  it('Rule G: the limit still holds over the routines the gate accepts', async () => {
    const activities = Array.from({ length: 22 }, (_, index) =>
      chatRoutine(index + 1),
    );
    const built = await buildSharedBotDocument(
      OWN_BOT,
      { plugins: true, routines: true },
      shareDeps(activities, new Set()),
    );
    expect(built.document.routines).toHaveLength(20);
    expect(
      built.excluded.map((row) => [row.id, row.label, row.reason]),
    ).toEqual([
      ['routine-21', 'Routine 21', 'too-many'],
      ['routine-22', 'Routine 22', 'too-many'],
    ]);
  });

  it('Rule G: a routine whose prompt mentions a plugin stays behind as needs-plugin; Add installs no plugins', async () => {
    const mention: NonNullable<ChatAction['promptReferences']>[number] = {
      kind: 'plugin',
      textStart: 4,
      displayText: 'changelog',
      plugin: {
        kind: 'installed',
        marketplaceId: 'acme-marketplace',
        pluginName: 'changelog',
      },
    };
    const built = await buildSharedBotDocument(
      OWN_BOT,
      { plugins: true, routines: true },
      shareDeps(
        [
          chatRoutine(1),
          chatRoutine(2, {
            prompt: 'Use changelog.',
            promptReferences: [mention],
          }),
        ],
        new Set(),
      ),
    );
    expect(built.document.routines.map((routine) => routine.id)).toEqual([
      'routine-01',
    ]);
    expect(built.excluded).toEqual([
      {
        kind: 'routine',
        id: 'routine-02',
        label: 'Routine 02',
        reason: 'needs-plugin',
      },
    ]);
  });

  it('CAN-9924: a routine shares the plugins it runs with, its selections and its stored references alike, by the Bot’s rules and one catalog read', async () => {
    const readMarketplaces = jest.fn(() =>
      Promise.resolve([
        catalogMarketplace('acme', 'https://github.com/acme/tools', ['lint']),
        catalogMarketplace('folder', '/Users/ada/plugins', ['mine']),
      ]),
    );
    const lint: ShareablePluginRef = {
      type: 'claude_plugin',
      marketplace: { type: 'github', repo: 'acme/tools' },
      plugin_name: 'lint',
    };
    const format: ShareablePluginRef = { ...lint, plugin_name: 'format' };
    const built = await buildSharedBotDocument(
      OWN_BOT,
      { plugins: true, routines: true },
      {
        ...shareDeps(
          [
            chatRoutine(1, {
              pluginSelections: {
                collectionIds: [],
                skillRefs: [],
                pluginRefs: [
                  { marketplaceId: 'acme', pluginName: 'lint' },
                  { marketplaceId: 'folder', pluginName: 'mine' },
                  { marketplaceId: 'acme', pluginName: 'gone' },
                ],
              },
              plugins: [
                { ...lint, plugin_name: 'Lint' },
                format,
                {
                  type: 'codex_plugin',
                  marketplace: {
                    type: 'codex-builtin',
                    id: 'https://git.acme.test/private',
                  },
                  plugin_name: 'internal',
                },
              ],
            }),
          ],
          new Set(),
        ),
        readPluginSelections: () =>
          Promise.resolve({
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [{ marketplaceId: 'acme', pluginName: 'lint' }],
          }),
        readMarketplaces,
      },
    );
    expect(built.document.plugins).toEqual([lint]);
    expect(built.document.routines[0]?.action).toMatchObject({
      plugins: [format, lint],
    });
    expect(built.excluded).toEqual([
      { kind: 'plugin', label: 'mine', reason: 'local-only' },
      { kind: 'plugin', label: 'gone', reason: 'not-in-catalog' },
      { kind: 'plugin', label: 'internal', reason: 'local-only' },
    ]);
    expect(readMarketplaces).toHaveBeenCalledTimes(1);
  });

  it('CAN-9546: the Bot’s own plugins name the commit its copy was downloaded at, the hash covers it, and an older reader is served the Bot without it', async () => {
    const catalog = (
      commit: string,
      cachePath: string | null = '/tmp/plugin-cache/lint',
    ): MarketplaceInfo[] => {
      const marketplace = catalogMarketplace(
        'acme',
        'https://github.com/acme/tools',
        ['lint'],
      );
      return [
        {
          ...marketplace,
          plugins: marketplace.plugins.map((plugin) => ({
            ...plugin,
            externalSource: {
              source: 'url',
              url: 'https://github.com/acme/lint',
            },
            cachePath: cachePath ?? undefined,
            provenance: {
              sourceUrl: 'https://github.com/acme/lint',
              commit,
              installedAt: '2026-12-10T00:00:00.000Z',
            },
          })),
        },
      ];
    };
    const build = (
      marketplaces: MarketplaceInfo[],
    ): ReturnType<typeof buildSharedBotDocument> =>
      buildSharedBotDocument(
        OWN_BOT,
        { plugins: true, routines: false },
        {
          ...shareDeps([], new Set()),
          readPluginSelections: () =>
            Promise.resolve({
              collectionIds: [],
              skillRefs: [],
              pluginRefs: [{ marketplaceId: 'acme', pluginName: 'lint' }],
            }),
          readMarketplaces: () => Promise.resolve(marketplaces),
        },
      );
    const lint: ShareablePluginRef = {
      type: 'claude_plugin',
      marketplace: { type: 'github', repo: 'acme/tools' },
      plugin_name: 'lint',
    };
    const atA = await build(catalog('A'.repeat(40)));
    expect(atA.document.plugins).toEqual([
      { ...lint, revision: 'a'.repeat(40) },
    ]);
    // CAN-10045: Share and Add show a pinned plugin's commit, short; an
    // unpinned one shows none.
    const rows = renderToStaticMarkup(
      createElement(SharedBotPluginList, {
        plugins: [...atA.document.plugins, { ...lint, plugin_name: 'docs' }],
        dataTestId: 'list',
        rowTestId: 'row',
      }),
    );
    expect(
      [...rows.matchAll(/data-testid="row-revision">([^<]*)</g)].map(
        (match) => match[1],
      ),
    ).toEqual(['aaaaaaa']);
    // A pin that couldn't be downloaded says so after Add; other reasons
    // keep the general text.
    expect(SHARED_BOT_PREVIEW_COPY.notInstalled(['lint'], ['lint'])).toBe(
      'Couldn’t install lint. The reviewed version of this plugin could not be downloaded. The Bot works without it. Install from Plugins or Skills to use it.',
    );
    expect(SHARED_BOT_PREVIEW_COPY.notInstalled(['lint'], [])).toBe(
      'Couldn’t install lint. The Bot works without it. Install from Plugins or Skills to use it.',
    );
    const atB = await build(catalog('b'.repeat(40)));
    expect(serializeSharedBotForHash(atB.document)).not.toBe(
      serializeSharedBotForHash(atA.document),
    );
    // A copy no longer here names no commit.
    expect(
      (await build(catalog('a'.repeat(40), null))).document.plugins,
    ).toEqual([lint]);
    // Reader 2 strips the field: it is served the Bot without it, and so a
    // hash of what it reads; reader 3 reads the stored document.
    const older = readSharedBotDocumentFor(atA.document, 2);
    expect(older).toMatchObject({ ok: true, projected: true });
    expect(older.ok && older.document.plugins).toEqual([lint]);
    expect(readSharedBotDocumentFor(atA.document, 3)).toMatchObject({
      ok: true,
      projected: false,
      document: atA.document,
    });
    // Anything but a full commit of a GitHub plugin is not a Bot.
    for (const plugin of [
      { ...lint, revision: 'main' },
      {
        ...lint,
        marketplace: { type: 'builtin', id: 'app' },
        revision: 'a'.repeat(40),
      },
    ])
      expect(
        validateSharedBotDocument({ ...atA.document, plugins: [plugin] }).ok,
      ).toBe(false);
  });

  it('CAN-9528 Rule P: plan-only and approval-pinned routines stay behind with their reason; the others share', async () => {
    const built = await buildSharedBotDocument(
      OWN_BOT,
      { plugins: true, routines: true },
      shareDeps(
        [
          chatRoutine(1, { planMode: true }),
          chatRoutine(2, { approvalMode: 'ask' }),
          chatRoutine(3, {
            planMode: false,
            sidebarGroupName: 'Reports',
            sharedConnectionWrites: { 'connection-1': ['create_issue'] },
          }),
        ],
        new Set(),
      ),
    );
    expect(built.document.routines.map((routine) => routine.id)).toEqual([
      'routine-03',
    ]);
    // Only carried fields travel: no plan mode, group or connection writes.
    expect(Object.keys(built.document.routines[0]?.action ?? {})).toEqual([
      'kind',
      'prompt',
      'plugins',
    ]);
    expect(built.excluded).toEqual([
      {
        kind: 'routine',
        id: 'routine-01',
        label: 'Routine 01',
        reason: 'plan-only',
      },
      {
        kind: 'routine',
        id: 'routine-02',
        label: 'Routine 02',
        reason: 'approval-mode',
      },
    ]);
  });

  const SIGNED_IN: CanopyCloudCredentialContext = {
    baseUrl: 'https://cloud.test',
    apiKey: 'key-u1',
    account: {
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.test',
      role: 'ADMIN',
    },
  };

  /** Main's Share handlers over `activities`, with a cloud that records. */
  function shareHandlers(
    activities: readonly ScheduledActivity[],
    options: {
      readonly loseUpdateReply?: boolean;
      /** Builds through main's wiring instead of `shareDeps`. */
      readonly build?: (
        include: SharedBotInclude,
      ) => Promise<BuiltSharedBotDocument>;
    } = {},
  ): {
    handlers: ReturnType<typeof createBotShareHandlers>;
    created: SharedBotDocument[];
  } {
    const created: SharedBotDocument[] = [];
    let settings = normalizeBotSettings(undefined);
    // The cloud's one copy of the share, once created.
    let hosted: SharedBotDetail | null = null;
    const readHosted = (): Promise<SharedBotDetail> =>
      hosted === null
        ? Promise.reject(
            new CanopyCloudClientError('http-error', 'Bot not found', 404),
          )
        : Promise.resolve(hosted);
    const hashOf = (bot: SharedBotDocument): string =>
      createHash('sha256').update(serializeSharedBotForHash(bot)).digest('hex');
    const handlers = createBotShareHandlers({
      errors: BOT_SHARE_MAIN_ERRORS,
      isTrustedSender: () => true,
      isEnabled: () => true,
      build: (botId, include) =>
        options.build?.(include) ??
        buildSharedBotDocument(
          botId,
          include,
          shareDeps(activities, new Set()),
        ),
      readSettings: () => Promise.resolve(settings),
      lifecycleProbe: () => Promise.resolve(() => null),
      readShareForCleanup: () =>
        Promise.resolve({ status: 'read', share: settings.share }),
      updateSettings: (_botId, patch) => {
        settings = {
          ...settings,
          ...(patch.share === undefined ? {} : { share: patch.share }),
        };
        return Promise.resolve(settings);
      },
      recordShare: (_botId, recorded) => {
        settings = { ...settings, share: recorded };
        return Promise.resolve(settings);
      },
      resolveCredential: () => Promise.resolve(SIGNED_IN),
      client: {
        get: readHosted,
        readState: readHosted,
        create: (body) => {
          created.push(body.bot);
          hosted = {
            id: '22222222-2222-4222-8222-222222222222',
            name: body.bot.name,
            description: body.bot.description,
            contentHash: hashOf(body.bot),
            shareScope: body.shareScope ?? 'private',
            owner: { type: 'user', id: 'u1', name: null },
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
            createdBy: { id: 'u1', name: null, email: null },
            canUpdate: true,
            canDelete: true,
            publicShare: null,
            bot: body.bot,
          };
          return Promise.resolve(hosted);
        },
        // The update lands on the cloud; with `loseUpdateReply` its reply
        // never arrives (a network error, so the outcome is unknown).
        update: (_id, body) => {
          if (hosted === null)
            return Promise.reject(new Error('Not shared yet.'));
          hosted = {
            ...hosted,
            contentHash: hashOf(body.bot),
            updatedAt: '2026-12-09T01:00:00.000Z',
            bot: body.bot,
          };
          return options.loseUpdateReply === true
            ? Promise.reject(new Error('socket hang up'))
            : Promise.resolve(hosted);
        },
        publishPublic: () => Promise.reject(new Error('Not public.')),
        remove: () => Promise.resolve(),
        fence: () => Promise.resolve(),
      },
      webUrl: (path) => `https://cloud.test${path}`,
    });
    return { handlers, created };
  }

  // Trusted by `isTrustedSender` above; the handlers read nothing else.
  const appWindow = {} as unknown as IpcMainInvokeEvent;
  const routinesOn = { plugins: true, routines: true };
  // A first Team share, reviewed as the signed-in account.
  const teamShare = {
    botId: OWN_BOT,
    audience: 'team',
    teamId: 'team-1',
    include: routinesOn,
    expectedAccountId: 'u1',
  } as const;

  it('CAN-9924: the document Share sends holds exactly the plugins, skills and sources the dialog listed, with each box ticked and unticked', async () => {
    const build = (
      include: SharedBotInclude,
    ): Promise<BuiltSharedBotDocument> =>
      buildSharedBotDocument(OWN_BOT, include, {
        ...shareDeps(
          [
            chatRoutine(1, {
              pluginSelections: {
                collectionIds: [],
                skillRefs: [],
                pluginRefs: [
                  { marketplaceId: 'private', pluginName: 'format' },
                  { marketplaceId: 'private', pluginName: 'lint' },
                ],
              },
            }),
          ],
          new Set(),
        ),
        readPluginSelections: () =>
          Promise.resolve({
            collectionIds: [],
            skillRefs: [
              { sourceId: 'github:Acme:Skills', skillName: 'review' },
              { sourceId: 'builtin:app', skillName: 'notes' },
            ],
            pluginRefs: [
              { marketplaceId: 'private', pluginName: 'lint' },
              { marketplaceId: 'builtin/app', pluginName: 'docs' },
              { marketplaceId: 'openai-curated', pluginName: 'security' },
              { marketplaceId: 'folder', pluginName: 'mine' },
            ],
          }),
        readMarketplaces: () =>
          Promise.resolve([
            catalogMarketplace('private', 'https://github.com/Acme/Private', [
              'lint',
              'format',
            ]),
            catalogMarketplace('builtin/app', 'builtin:app', ['docs'], {
              builtIn: true,
              sourceType: 'builtin',
            }),
            catalogMarketplace(
              'openai-curated',
              'openai-curated',
              ['security'],
              { sourceType: 'codex' },
              ['codex'],
            ),
            catalogMarketplace('folder', '/Users/ada/plugins', ['mine']),
          ]),
      });
    /** The dialog's rows, as text: "name kind source", and its note. */
    const listed = (
      state: BotShareState,
    ): { rows: string[]; note: boolean; blocked: boolean } => {
      const html = renderToStaticMarkup(
        createElement(BotShareIncludedList, {
          document: state.document,
          excluded: state.excluded,
        }),
      );
      const rows = [
        ...html.matchAll(
          /<li class="([^"]*)" data-testid="bot-share-plugin">(.*?)<\/li>/g,
        ),
      ];
      return {
        rows: rows
          .map((row) =>
            (row[2] ?? '')
              .replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim(),
          )
          .sort(),
        note: html.includes('People who open this Bot can see these names'),
        // Session replay records no row.
        blocked: rows.every((row) =>
          (row[1] ?? '').split(' ').includes(REPLAY_BLOCK_CLASS),
        ),
      };
    };
    /** What the cloud was sent, read from the document itself. */
    const sentRows = (bot: SharedBotDocument | undefined): string[] => {
      if (bot === undefined) throw new Error('Nothing was sent.');
      const refs = [
        ...bot.plugins,
        ...bot.routines.flatMap((routine) =>
          routine.action.kind === 'chat' ? routine.action.plugins : [],
        ),
      ];
      const label = (ref: ShareablePluginRef): string => {
        const source = ref.type === 'skill' ? ref.source : ref.marketplace;
        const from =
          source.type === 'github'
            ? `github.com/${source.repo}`
            : source.type === 'builtin'
              ? 'Built in'
              : 'Codex catalog';
        return ref.type === 'skill'
          ? `${ref.skill_name} Skill ${from}`
          : `${ref.plugin_name} Plugin ${from}`;
      };
      return [...new Set(refs.map(label))].sort();
    };
    const OWN = [
      'docs Plugin Built in',
      'lint Plugin github.com/acme/private',
      'notes Skill Built in',
      'review Skill github.com/acme/skills',
      'security Plugin Codex catalog',
    ];
    const cases = [
      {
        include: { plugins: true, routines: true },
        rows: [...OWN, 'format Plugin github.com/acme/private'].sort(),
      },
      // The routine's own plugin leaves with it.
      { include: { plugins: true, routines: false }, rows: OWN },
      { include: { plugins: false, routines: true }, rows: [] },
      { include: { plugins: false, routines: false }, rows: [] },
    ] as const;
    for (const { include, rows } of cases) {
      const { handlers, created } = shareHandlers([], { build });
      const shown = { rows: [...rows], note: rows.length > 0, blocked: true };
      const state = await handlers.getState(appWindow, {
        botId: OWN_BOT,
        include,
      });
      expect(listed(state)).toEqual(shown);
      const response = await handlers.publish(appWindow, {
        ...teamShare,
        include,
        previewContentHash: state.currentContentHash,
      });
      expect(response.ok).toBe(true);
      expect(created).toHaveLength(1);
      expect(sentRows(created[0])).toEqual([...rows]);
    }
  });

  describe('CAN-10029: the compact Share dialog', () => {
    const text = (html: string): string =>
      html
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const threePaths = [
      '## Design review',
      '',
      'Open /Users/ada/designs/a.fig first.',
      'Then compare with /Users/ada/designs/b.fig.',
      'Write notes to /Users/ada/notes.md.',
    ].join('\n');
    const contents = (
      document: SharedBotDocument,
      excluded: BotShareState['excluded'] = [],
    ): string =>
      renderToStaticMarkup(
        createElement(BotShareContents, {
          document,
          excluded,
          problems: botShareProblems(screenSharedBotContent(document)),
        }),
      );

    it('every read and publish carries everything; the counts line is what is sent, with no checkboxes', async () => {
      const { handlers } = shareHandlers([chatRoutine(1)]);
      // A first share made with routines left out, as the old boxes allowed.
      const partial = await handlers.getState(appWindow, {
        botId: OWN_BOT,
        include: { plugins: true, routines: false },
      });
      expect(
        (
          await handlers.publish(appWindow, {
            ...teamShare,
            include: { plugins: true, routines: false },
            previewContentHash: partial.currentContentHash,
          })
        ).ok,
      ).toBe(true);
      const state = await handlers.getState(appWindow, {
        botId: OWN_BOT,
        include: SHARE_EVERYTHING,
      });
      expect(state.include).toEqual(SHARE_EVERYTHING);
      expect(state.document.routines).toHaveLength(1);
      // The routine the first share left out is a change to publish.
      expect(state.changedSinceShared).toBe(true);
      const html = contents(state.document, state.excluded);
      expect(html).not.toContain('type="checkbox"');
      expect(text(html)).toContain(botShareIncludedSummary(state.document));
      expect(botShareIncludedSummary(state.document)).toBe('1 routine');
      expect(botShareIncludedSummary({ ...state.document, routines: [] })).toBe(
        'Instructions only',
      );
    });

    it('three local paths give one callout and one table of three rows, never a line each, and block sharing', async () => {
      const { handlers } = shareHandlers([]);
      const clean = await handlers.getState(appWindow, {
        botId: OWN_BOT,
        include: SHARE_EVERYTHING,
      });
      const cleanProblems = botShareProblems(clean.screening);
      expect(cleanProblems).toEqual([]);
      expect(botShareCanShare(cleanProblems)).toBe(true);
      expect(contents(clean.document)).not.toContain('bot-share-problems');

      const document = { ...clean.document, instructions: threePaths };
      const problems = botShareProblems(screenSharedBotContent(document));
      expect(problems.map((problem) => problem.where)).toEqual([
        'Line 3',
        'Line 4',
        'Line 5',
      ]);
      expect(botShareCanShare(problems)).toBe(false);
      const html = contents(document);
      expect(html.match(/data-testid="bot-share-problems"/g)).toHaveLength(1);
      expect(html).toContain('data-count="3"');
      expect(text(html)).toContain('3 problems to fix before sharing Review');
      expect(html).not.toContain('looks like a path on this computer');
      const table = renderToStaticMarkup(
        createElement(BotSharePreviewBody, {
          document,
          excluded: [],
          problems,
        }),
      );
      expect(table.match(/data-testid="bot-share-problem"/g)).toHaveLength(3);
      expect(text(table)).toContain(
        'Line 3 Looks like a path on this computer. People you share with won’t have it.',
      );
    });

    it('the preview renders the instructions as markdown, not their raw text, with the Agent page renderer', async () => {
      const { handlers } = shareHandlers([]);
      const { document } = await handlers.getState(appWindow, {
        botId: OWN_BOT,
        include: SHARE_EVERYTHING,
      });
      const preview = (instructions: string): string =>
        renderToStaticMarkup(
          createElement(BotSharePreviewBody, {
            document: { ...document, instructions },
            excluded: [],
            problems: [],
          }),
        );
      const html = preview('## Steps\n\nOpen **every** screen.');
      // CAN-10035: author headings are bold lines, as on the Agent page.
      expect(html).toMatch(/<p data-description-heading=""[^>]*>Steps<\/p>/);
      expect(html).toContain('<strong>every</strong>');
      expect(html).not.toContain('**every**');
      expect(html).not.toContain('## Steps');
      // A leading `---` block is markdown, never a metadata table.
      const fronted = preview('---\nname: helper\n---\n\nDo **this** first.');
      expect(fronted).not.toContain('<table');
      expect(fronted).toContain('<strong>this</strong>');
      expect(fronted).toContain(
        'data-testid="bot-share-instructions-markdown"',
      );
    });

    it('a long people list shows three rows and "+N more"', () => {
      expect(collapsePeopleRows(['a', 'b', 'c', 'd', 'e'])).toEqual({
        shown: ['a', 'b', 'c'],
        more: 2,
      });
      // "+1 more" saves no row: four show.
      expect(collapsePeopleRows(['a', 'b', 'c', 'd']).more).toBe(0);
      expect(collapsePeopleRows(['a', 'b'])).toEqual({
        shown: ['a', 'b'],
        more: 0,
      });
    });
  });

  it('CAN-9528 Rule V: path and email warnings in a routine prompt reach the preview, naming the routine and its field', async () => {
    const { handlers } = shareHandlers([
      chatRoutine(1),
      chatRoutine(2, {
        prompt: 'Read /Users/alice/notes.md.\nThen mail alice@example.com.',
      }),
    ]);
    const state = await handlers.getState(appWindow, {
      botId: OWN_BOT,
      include: routinesOn,
    });
    expect(state.document.routines.map((routine) => routine.id)).toEqual([
      'routine-01',
      'routine-02',
    ]);
    expect(state.screening.blocked).toEqual([]);
    expect(
      state.screening.warnings.map((finding) => [
        finding.part,
        finding.line,
        finding.kind,
      ]),
    ).toEqual([
      [{ routine: 2, field: 'prompt' }, 1, 'local-path'],
      [{ routine: 2, field: 'prompt' }, 2, 'email'],
    ]);
  });

  it('CAN-9528: a routine that changes between the preview and Publish is not sent; Publish works again once the preview is refreshed', async () => {
    const activities: ScheduledActivity[] = [chatRoutine(1), chatRoutine(2)];
    const { handlers, created } = shareHandlers(activities);
    const seen = await handlers.getState(appWindow, {
      botId: OWN_BOT,
      include: routinesOn,
    });
    // Edited in another window while the dialog is open.
    activities[1] = chatRoutine(2, { prompt: 'Mail bob@example.com.' });
    const refused = await handlers.publish(appWindow, {
      ...teamShare,
      previewContentHash: seen.currentContentHash,
    });
    expect(refused).toMatchObject({ ok: false, reason: 'content_changed' });
    expect(created).toEqual([]);
    // Without the preview's hash, main refuses the request outright.
    await expect(handlers.publish(appWindow, teamShare)).rejects.toThrow(
      'Invalid Bot share request.',
    );
    expect(created).toEqual([]);

    const refreshed = await handlers.getState(appWindow, {
      botId: OWN_BOT,
      include: routinesOn,
    });
    expect(refreshed.currentContentHash).not.toBe(seen.currentContentHash);
    expect(refreshed.screening.warnings).toEqual([
      { part: { routine: 2, field: 'prompt' }, line: 1, kind: 'email' },
    ]);
    const published = await handlers.publish(appWindow, {
      ...teamShare,
      previewContentHash: refreshed.currentContentHash,
    });
    expect(published).toMatchObject({ ok: true });
    expect(
      created.map((bot) =>
        bot.routines.map((routine) => sharedChat(routine).prompt),
      ),
    ).toEqual([['Do routine-01.', 'Mail bob@example.com.']]);
  });

  it('CAN-9528: with Plugins off and Routines on, no routine carries a plugin, skill or repository reference', async () => {
    const selections: ChatAction['pluginSelections'] = {
      collectionIds: [],
      skillRefs: [
        {
          sourceId: 'github:acme:skills',
          skillName: 'release-notes',
        },
      ],
      pluginRefs: [],
    };
    const activities = [chatRoutine(1, { pluginSelections: selections })];
    const withPlugins = await buildSharedBotDocument(
      OWN_BOT,
      { plugins: true, routines: true },
      shareDeps(activities, new Set()),
    );
    // The same routine carries its portable skill when Plugins is on.
    expect(sharedChat(withPlugins.document.routines[0]).plugins).not.toEqual(
      [],
    );
    const built = await buildSharedBotDocument(
      OWN_BOT,
      { plugins: false, routines: true },
      shareDeps(activities, new Set()),
    );
    expect(built.document.plugins).toEqual([]);
    expect(built.document.routines.map((routine) => routine.id)).toEqual([
      'routine-01',
    ]);
    expect(sharedChat(built.document.routines[0]).plugins).toEqual([]);
    expect(JSON.stringify(built.document)).not.toContain('release-notes');
    expect(JSON.stringify(built.document)).not.toContain('acme/skills');
    expect(built.excluded).toEqual([]);
  });

  it('CAN-9528: a workflow schedule whose Start chat step targets the Bot, and each scheduled message to one of its chats, in either stored form, are listed under Not included with their reasons', async () => {
    const workflow: ScheduledActivity & { target?: WorkflowTarget } = {
      ...chatRoutine(1),
      id: 'workflow-01',
      name: 'Nightly triage',
      action: {
        type: 'worktree_pipeline',
        pipelineId: 'pipeline-01',
        pipelineSource: 'user',
      },
      // The authorized workflow-target projection found the Start chat step.
      target: { kind: 'bot', botId: OWN_BOT },
    };
    const other: ScheduledActivity & { target?: WorkflowTarget } = {
      ...workflow,
      id: 'workflow-02',
      name: 'Other Bot triage',
      target: { kind: 'bot', botId: 'bot_01m989c9m0zc6vwdz24r4730by' },
    };
    const message = (
      id: string,
      name: string,
      botId: BotId,
    ): ScheduledActivity => ({
      ...chatRoutine(1),
      id,
      name,
      action: {
        type: 'worktree_session_prompt',
        workspaceId: projectIdForBotId(botId),
        worktreeId: 'task-01',
        chatId: 'chat-01',
        prompt: 'Post the weekly summary.',
      },
    });
    const once: ScheduledActivity['schedule'] = {
      kind: 'one_time',
      runAt: '2026-12-10T12:00:00.000Z',
      timezone: 'local',
    };
    const composerSend: ScheduledActivity = {
      ...message('send-01', 'Send later', OWN_BOT),
      schedule: once,
      action: {
        type: 'worktree_session_prompt',
        workspaceId: projectIdForBotId(OWN_BOT),
        worktreeId: 'task-01',
        chatId: 'chat-01',
        prompt: 'Post the weekly summary.',
        purpose: 'scheduled_send',
      },
    };
    // The same composer send stored as its own pipeline (CAN-4551): the
    // conversion keeps the marker and the Bot input, which a workflow has
    // too, so the marker is read first.
    const converted = (
      id: string,
      name: string,
      botId: BotId,
      schedule: ScheduledActivity['schedule'],
    ): ScheduledActivity => ({
      ...chatRoutine(1),
      id,
      name,
      schedule,
      action: {
        type: 'worktree_pipeline',
        pipelineId: `pipeline-${id}`,
        pipelineSource: 'user',
        inputs: {
          bot_id: botId,
          task_id: 'task-01',
          chat_id: 'chat-01',
          purpose: 'scheduled_send',
        },
      },
    });
    const built = await buildSharedBotDocument(
      OWN_BOT,
      { plugins: true, routines: true },
      shareDeps(
        [
          workflow,
          other,
          chatRoutine(2),
          message('message-01', 'Weekly summary', OWN_BOT),
          // Same name and reason, another schedule: listed too.
          message('message-03', 'Weekly summary', OWN_BOT),
          message(
            'message-02',
            'Other Bot summary',
            'bot_01m989c9m0zc6vwdz24r4730by',
          ),
          composerSend,
          converted('send-02', 'Send at noon', OWN_BOT, once),
          converted('send-03', 'Daily check-in', OWN_BOT, {
            kind: 'cron',
            expression: '0 9 * * *',
            timezone: 'local',
          }),
          converted(
            'send-04',
            'Other Bot check-in',
            'bot_01m989c9m0zc6vwdz24r4730by',
            { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
          ),
        ],
        new Set(),
      ),
    );
    expect(built.document.routines.map((routine) => routine.id)).toEqual([
      'routine-02',
    ]);
    expect(built.excluded).toEqual([
      {
        kind: 'routine',
        id: 'send-03',
        label: 'Daily check-in',
        reason: 'project-target',
      },
      {
        kind: 'routine',
        id: 'workflow-01',
        label: 'Nightly triage',
        reason: 'workflow',
      },
      {
        kind: 'routine',
        id: 'send-02',
        label: 'Send at noon',
        reason: 'one-time',
      },
      {
        kind: 'routine',
        id: 'send-01',
        label: 'Send later',
        reason: 'one-time',
      },
      {
        kind: 'routine',
        id: 'message-01',
        label: 'Weekly summary',
        reason: 'project-target',
      },
      {
        kind: 'routine',
        id: 'message-03',
        label: 'Weekly summary',
        reason: 'project-target',
      },
    ]);
    expect(JSON.stringify(built.document)).not.toContain('weekly summary');
  });

  it('CAN-9528: an update whose reply is lost, then a reopen, shows the Routines choice the cloud copy was published with', async () => {
    const { handlers } = shareHandlers([chatRoutine(1)], {
      loseUpdateReply: true,
    });
    const first = await handlers.getState(appWindow, {
      botId: OWN_BOT,
      include: routinesOn,
    });
    expect(
      await handlers.publish(appWindow, {
        ...teamShare,
        previewContentHash: first.currentContentHash,
      }),
    ).toMatchObject({ ok: true });
    const reopened = await handlers.getState(appWindow, { botId: OWN_BOT });
    expect(reopened.include).toEqual(routinesOn);
    if (reopened.remote.status !== 'ok') throw new Error('No cloud copy.');
    const { summary } = reopened.remote;
    // Routines off, Publish update: the cloud takes it, the reply is lost.
    const routinesOff = { plugins: true, routines: false };
    const unticked = await handlers.getState(appWindow, {
      botId: OWN_BOT,
      include: routinesOff,
    });
    const lost = await handlers.publish(appWindow, {
      ...teamShare,
      include: routinesOff,
      update: true,
      expectedSharedBotId: summary.id,
      expectedContentHash: summary.contentHash,
      expectedUpdatedAt: summary.updatedAt,
      expectedPublicShareId: null,
      previewContentHash: unticked.currentContentHash,
    });
    expect(lost).toMatchObject({ ok: false, reason: 'failed' });
    const again = await handlers.getState(appWindow, { botId: OWN_BOT });
    expect(again.include).toEqual(routinesOff);
    expect(again.share?.includeRoutines).toBe(false);
    expect(again.document.routines).toEqual([]);
    expect(again.changedSinceShared).toBe(false);
  });
  describe('Rule W: a workflow routine travels as its text, its hash and its input names (CAN-9550)', () => {
    type WorkflowAction = Extract<
      ScheduledActivity['action'],
      { type: 'worktree_pipeline' }
    >;
    const OTHER_BOT = 'bot_01m989c9m0zc6vwdz24r4730by';
    const VALUE = 'private value 7f3a';

    /** As main lists it: the authorized target read's Bot and its text. */
    function workflow(
      index: number,
      change: Partial<ShareListedActivity> = {},
      action: Partial<WorkflowAction> = {},
    ): ShareListedActivity {
      return {
        ...chatRoutine(index),
        target: { kind: 'bot', botId: OWN_BOT },
        workflowText: DIGEST_WORKFLOW,
        workflowSchedule: {
          pipelineId: `pipeline-${String(index)}`,
          owner: false,
          agentOrigin: false,
        },
        ...change,
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId: `pipeline-${String(index)}`,
          pipelineSource: 'user',
          inputs: { bot_id: OWN_BOT, topic: VALUE },
          ...action,
        },
      };
    }

    it('carries the exact text read, its hash and the names of the inputs set, never a value or the pipeline id', async () => {
      const built = await buildSharedBotDocument(
        OWN_BOT,
        routinesOn,
        shareDeps([workflow(1)], new Set()),
      );
      expect(built.excluded).toEqual([]);
      expect(built.document.routines).toEqual([
        {
          id: 'routine-01',
          name: 'Routine 01',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1',
            timezone: 'local',
          },
          action: sharedWorkflowAction(DIGEST_WORKFLOW, ['topic']),
        },
      ]);
      const sent = JSON.stringify(built.document);
      expect(sent).not.toContain(VALUE);
      expect(sent).not.toContain('pipeline-1');
    });

    it('Share and Add list each workflow routine with what it runs, when and its text; "Turn on routines" covers chat routines only', async () => {
      const { document, excluded } = await buildSharedBotDocument(
        OWN_BOT,
        routinesOn,
        shareDeps([workflow(1), chatRoutine(2)], new Set()),
      );
      const text = (html: string): string =>
        html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      const share = (): string =>
        text(
          renderToStaticMarkup(
            createElement(BotShareIncludedList, { document, excluded }),
          ),
        );
      const row =
        'Routine 01 Every Monday at 09:00 Uses: Start a chat, Send a message Inputs set by its creator: topic Show workflow';
      expect(botShareIncludedSummary(document)).toContain('2 routines');
      expect(share()).toContain(
        `Workflow routines ${row} Each workflow’s whole text is shared, including its prompts and default values. Values you set on a routine aren’t shared, only their names.`,
      );
      // Its text goes out with the next press, so Includes opens by itself.
      expect(sharedBotNeedsReview(document)).toBe(true);
      expect(
        sharedBotNeedsReview({
          ...document,
          routines: document.routines.slice(1),
        }),
      ).toBe(false);

      const add = (routines: typeof document.routines): string =>
        renderToStaticMarkup(
          createElement(SharedBotTurnOnRoutines, {
            routines,
            checked: true,
            onCheckedChange: () => undefined,
          }),
        );
      const both = add(document.routines);
      expect(
        [
          ...both.matchAll(
            /data-testid="shared-bot-turn-on-routine">([^<]*)</g,
          ),
        ].map((match) => match[1]),
      ).toEqual(['Routine 02']);
      expect(text(both)).toContain(
        'This doesn’t turn on the workflow routines. Each stays off until you review it.',
      );
      expect(text(both)).toContain(
        `${row} They’re added turned off. Review each workflow`,
      );
      // Only workflow routines: listed, with no checkbox to cover them.
      const alone = add(document.routines.slice(0, 1));
      expect(text(alone)).toContain(row);
      expect(alone).not.toContain('checkbox');
    });

    it('every step the gate allows has its words; a text with any other step shows none, never only the known ones', () => {
      const uses = (steps: readonly string[], saved = false): string => {
        const lines = [
          'jobs:',
          '  one:',
          '    steps:',
          ...steps.map((step) => `      - uses: ${step}`),
        ];
        // As the app saves one: under `pipeline`.
        const rawPipeline = (
          saved ? ['pipeline:', ...lines.map((line) => `  ${line}`)] : lines
        ).join('\n');
        const html = renderToStaticMarkup(
          createElement(SharedBotWorkflowRoutineList, {
            routines: [
              {
                id: 'routine-01',
                name: 'One',
                schedule: {
                  kind: 'cron',
                  expression: '0 9 31 * *',
                  timezone: 'local',
                },
                action: {
                  kind: 'workflow',
                  pipeline: {
                    source: 'inline',
                    rawPipeline,
                    pipelineContentHash: '',
                  },
                  inputNames: [],
                },
              },
            ],
            dataTestId: 'list',
            rowTestId: 'row',
          }),
        );
        return /Uses: [^<]*/.exec(html)?.[0] ?? '';
      };
      const allowed = Object.keys(SHARED_BOT_WORKFLOW_STEPS);
      expect(allowed.map((step) => uses([step]))).toEqual([
        'Uses: Start a chat',
        'Uses: Send a message',
        'Uses: Run an agent prompt',
      ]);
      expect(uses(allowed, true)).toBe(
        'Uses: Start a chat, Send a message, Run an agent prompt',
      );
      expect(uses([...allowed, 'builtin/shell'])).toBe('');
    });

    it("a routine the gate refuses stays behind as not-installable with the gate's own reason, and takes no slot", async () => {
      const built = await buildSharedBotDocument(
        OWN_BOT,
        routinesOn,
        shareDeps(
          [
            // W7: no `scope: global`.
            workflow(1, {
              workflowText: DIGEST_WORKFLOW.replace('scope: global\n', ''),
            }),
            // W9: an input the trigger doesn't declare.
            workflow(2, {}, { inputs: { bot_id: OWN_BOT, region: VALUE } }),
            chatRoutine(3),
          ],
          new Set(),
        ),
      );
      expect(built.document.routines.map((routine) => routine.id)).toEqual([
        'routine-03',
      ]);
      expect(built.excluded).toEqual([
        {
          kind: 'routine',
          id: 'routine-01',
          label: 'Routine 01',
          reason: 'not-installable',
          detail: PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR,
        },
        {
          kind: 'routine',
          id: 'routine-02',
          label: 'Routine 02',
          reason: 'not-installable',
          detail: SHARED_BOT_WORKFLOW_INPUT_NAME_MESSAGE,
        },
      ]);
      expect(JSON.stringify(built)).not.toContain(VALUE);
    });

    it('a routine Rule W cannot carry keeps its reason, and its text never travels', async () => {
      const built = await buildSharedBotDocument(
        OWN_BOT,
        routinesOn,
        shareDeps(
          [
            // The target read gave no text.
            workflow(1, { workflowText: undefined }),
            // The read named another Bot.
            workflow(2, { target: { kind: 'bot', botId: OTHER_BOT } }),
            // It runs for another Bot.
            workflow(3, {}, { inputs: { bot_id: OTHER_BOT } }),
            workflow(4, { ifCommand: 'test -f ready' }),
            workflow(5, {
              schedule: {
                kind: 'one_time',
                runAt: '2027-01-01T09:00:00.000Z',
                timezone: 'local',
              },
            }),
            workflow(6, {}, { pipelineSource: 'project' }),
            workflow(7, {}, { projectPipelineFilename: 'digest.yml' }),
            workflow(
              8,
              {},
              { sharedPipeline: { serverId: 's', remoteId: 'r' } },
            ),
            workflow(9, {}, { target: { kind: 'project' } }),
            // Its runs keep an agent's limits, which a copy's wouldn't.
            workflow(10, {
              workflowSchedule: {
                pipelineId: 'pipeline-10',
                owner: true,
                agentOrigin: true,
                agentOriginScope: 'workflow',
              },
            }),
            // Whose limits it keeps can't be told.
            workflow(11, { workflowSchedule: undefined }),
          ],
          new Set(),
        ),
      );
      expect(built.document.routines).toEqual([]);
      expect(built.excluded.map((row) => [row.id, row.reason])).toEqual([
        ['routine-01', 'workflow'],
        ['routine-02', 'workflow'],
        ['routine-03', 'workflow'],
        ['routine-04', 'if-command'],
        ['routine-05', 'one-time'],
        ['routine-06', 'workflow'],
        ['routine-07', 'workflow'],
        ['routine-08', 'workflow'],
        ['routine-09', 'workflow'],
        ['routine-10', 'agent-limits'],
        ['routine-11', 'workflow'],
      ]);
    });

    it('Rule G: a routine that would push the document past its byte bound stays behind, and later ones still fit', async () => {
      // Three bytes a character: past the byte bound in three, yet each one
      // within the text length a copy's pipeline store keeps (W0).
      const large = `${DIGEST_WORKFLOW}description: ${'\u3042'.repeat(1_000_000)}\n`;
      const built = await buildSharedBotDocument(
        OWN_BOT,
        routinesOn,
        shareDeps(
          [
            workflow(1, { workflowText: large }),
            workflow(2, { workflowText: large }),
            workflow(3, { workflowText: large }),
            chatRoutine(4),
          ],
          new Set(),
        ),
      );
      expect(built.document.routines.map((routine) => routine.id)).toEqual([
        'routine-01',
        'routine-02',
        'routine-04',
      ]);
      expect(built.excluded).toEqual([
        {
          kind: 'routine',
          id: 'routine-03',
          label: 'Routine 03',
          reason: 'not-installable',
          detail: SHARED_BOT_TOO_LARGE_ERROR,
        },
      ]);
    });

    it("W0 (CAN-9550 slice 3): a workflow longer than a copy's pipeline store keeps stays behind, though its bytes fit", async () => {
      const long = `${DIGEST_WORKFLOW}description: ${'a'.repeat(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH)}\n`;
      const built = await buildSharedBotDocument(
        OWN_BOT,
        routinesOn,
        shareDeps(
          [workflow(1, { workflowText: long }), chatRoutine(2)],
          new Set(),
        ),
      );
      expect(built.document.routines.map((routine) => routine.id)).toEqual([
        'routine-02',
      ]);
      expect(built.excluded).toEqual([
        {
          kind: 'routine',
          id: 'routine-01',
          label: 'Routine 01',
          reason: 'not-installable',
          detail: SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE,
        },
      ]);
    });

    it('the document gate names a refused routine by its position, never by its name', async () => {
      const built = await buildSharedBotDocument(
        OWN_BOT,
        routinesOn,
        shareDeps([chatRoutine(1), workflow(2)], new Set()),
      );
      const [chat, flow] = built.document.routines;
      if (chat === undefined || flow?.action.kind !== 'workflow')
        throw new Error('Not built.');
      const name = 'Leak 9c1e';
      // W1: the text changed after its hash was taken.
      const edited = {
        ...flow,
        name,
        action: {
          ...flow.action,
          pipeline: {
            ...flow.action.pipeline,
            rawPipeline: `${flow.action.pipeline.rawPipeline}# edited\n`,
          },
        },
      };
      const changed = await checkSharedBotDocumentInstallable({
        ...built.document,
        routines: [chat, edited],
      });
      expect(changed).toEqual({
        ok: false,
        error: `Routine 2: ${SHARED_BOT_WORKFLOW_HASH_MESSAGE}`,
        routineProblem: SHARED_BOT_WORKFLOW_HASH_MESSAGE,
      });
      const never = await checkSharedBotDocumentInstallable({
        ...built.document,
        routines: [
          {
            ...chat,
            name,
            schedule: { ...chat.schedule, expression: '0 9 31 2 *' },
          },
        ],
      });
      if (never.ok) throw new Error('Accepted.');
      expect(never.error.startsWith('Routine 1: ')).toBe(true);
      expect(JSON.stringify([changed, never])).not.toContain(name);
    });
  });

  it('a routine’s next run is the first minute that matches, across clock changes that cross midnight (CAN-9564)', () => {
    // [zone, cron, after, next run], as a minute-by-minute scan finds them.
    const table = [
      // 00:01 falls back to 23:01 the day before: that day's last hour repeats.
      [
        'America/St_Johns',
        '30 23 31 10 *',
        '2009-11-01T02:29',
        '2009-11-01T03:00',
      ],
      [
        'America/St_Johns',
        '0 5 1 11 *',
        '2009-11-01T02:30',
        '2009-11-01T08:30',
      ],
      [
        'America/Goose_Bay',
        '30 23 6 11 *',
        '2010-11-07T02:59',
        '2010-11-07T03:30',
      ],
      // 02:00 falls back three hours, to 23:00 the day before.
      [
        'Antarctica/Casey',
        '30 23 4 3 *',
        '2010-03-04T14:30',
        '2010-03-04T15:30',
      ],
      // 00:00 falls back to 23:00.
      [
        'America/Santiago',
        '30 23 4 4 *',
        '2026-04-05T02:30',
        '2026-04-05T03:30',
      ],
      // 23:30 springs forward to 00:30, and 00:00 to 01:00.
      [
        'America/Toronto',
        '45 0 31 3 *',
        '1919-03-30T12:00',
        '1919-03-31T04:45',
      ],
      ['Africa/Cairo', '0 0 24 4 *', '2026-04-22T22:00', '2027-04-23T22:00'],
      // A half-hour change, a local day that never was, an ordinary zone.
      [
        'Australia/Lord_Howe',
        '45 1 5 4 *',
        '2026-04-04T14:45',
        '2026-04-04T15:15',
      ],
      ['Pacific/Apia', '0 9 30 12 *', '2011-12-29T20:00', '2012-12-29T19:00'],
      [
        'America/New_York',
        '30 1 1 11 *',
        '2026-11-01T05:30',
        '2026-11-01T06:30',
      ],
      ['UTC', '0 0 30 2 *', '2026-01-01T00:00', null],
    ] as const;
    // Jest's `process.env.TZ` doesn't move the clock, so a Node of its own
    // reads the table; the timeout ends a lookup that never returns.
    const script = `
      const { getNextCronRun } = await import(process.argv[1]);
      const runs = JSON.parse(process.argv[2]).map(([zone, cron, after]) => {
        process.env.TZ = zone;
        const next = getNextCronRun(cron, new Date(after + 'Z'));
        return next && next.toISOString().slice(0, 16);
      });
      console.log(JSON.stringify(runs));`;
    const lookup = join(
      __dirname,
      '../../../../../../packages/pipeline-interop/src/cron-schedule.ts',
    );
    const runs: unknown = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--no-warnings',
          '--input-type=module',
          '--eval',
          script,
          pathToFileURL(lookup).href,
          JSON.stringify(table),
        ],
        { encoding: 'utf8', timeout: 20_000 },
      ),
    );
    expect(runs).toEqual(table.map(([, , , next]) => next));
  });

  describe('Rule O: a chat routine stored as its own pipeline shares as a chat routine only through the exact-match projection', () => {
    let root: string;
    let previousDataDir: string | undefined;
    beforeEach(() => {
      previousDataDir = process.env.CANOPY_DATA_DIR;
      root = mkdtempSync(join(tmpdir(), 'can-9528-rule-o-'));
      process.env.CANOPY_DATA_DIR = root;
      resetResolvedCanopyDataDirForTests();
      mainShare.bot = BotRecordSchema.parse({
        botId: OWN_BOT,
        kind: 'custom',
        name: 'Release helper',
        description: null,
        glyph: { kind: 'default' },
        pins: [],
        showInSidebar: true,
        pinnedToTop: false,
        primaryChatId: null,
        primaryRevision: 0,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        revision: 0,
        deletedAt: null,
      });
      mainShare.selections =
        normalizeBotSettings(undefined).definition.pluginSelections;
    });
    afterEach(() => {
      mainShare.bot = null;
      mainShare.selections = null;
      shareSchedules.stored = null;
      shareSchedules.all = [];
      shareSchedules.context = undefined;
      shareSchedules.allowed = new Set();
      shareSchedules.afterTargets = null;
      shareSchedules.pipelineReads = [];
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      resetResolvedCanopyDataDirForTests();
      rmSync(root, { recursive: true, force: true });
    });

    /**
     * `native` as the routine form stores it: its chat action converted by
     * the real converter, saved to the real store and marked owned by it.
     * `edit` changes the saved pipeline, as a hand edit would.
     */
    async function owned(
      native: ScheduledActivity,
      edit?: (pipeline: Pipeline) => Pipeline,
      triggers?: readonly ChatAutomationTrigger[],
    ): Promise<ScheduledActivity> {
      const converted = chatAutomationToPipeline(
        native,
        triggers === undefined ? {} : { triggers },
      );
      const content = edit ? edit(converted.pipeline) : converted.pipeline;
      // The daemon writes the definitions on every platform (CAN-9910).
      const saved = daemonDefinitionStore().saveStoredPipeline({
        name: content.name,
        description: '',
        icon: '',
        content,
      });
      if (!saved.success || !saved.data) throw new Error('Not saved.');
      const pipelineId = saved.data.id;
      await setUserPipelineOwnerAutomation(pipelineId, native.id);
      await setUserPipelineChatPluginDefaults(
        pipelineId,
        converted.pluginDefaults ?? null,
      );
      return {
        ...native,
        executionContext: 'personal',
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId,
          pipelineSource: 'user',
          pipelineName: content.name,
          inputs: converted.inputs,
          ...(converted.modelAliasPreferences
            ? { modelAliasPreferences: converted.modelAliasPreferences }
            : {}),
        },
      };
    }

    function listOnMain(
      activities: ScheduledActivity[],
      allowed: readonly ScheduledActivity[] = activities,
    ): void {
      shareSchedules.stored = activities;
      shareSchedules.allowed = new Set(allowed.map((activity) => activity.id));
    }

    // One of each reason, and one that shares.
    const natives = (): ScheduledActivity[] => [
      chatRoutine(1),
      { ...chatRoutine(2), ifCommand: 'true' },
      {
        ...chatRoutine(3),
        schedule: {
          kind: 'one_time',
          runAt: '2027-01-01T09:00:00.000Z',
          timezone: 'local',
        },
      },
      chatRoutine(4, {
        prompt: 'Use changelog.',
        promptReferences: [
          {
            kind: 'plugin',
            textStart: 4,
            displayText: 'changelog',
            plugin: {
              kind: 'installed',
              marketplaceId: 'acme-marketplace',
              pluginName: 'changelog',
            },
          },
        ],
      }),
      chatRoutine(5, { prompt: 'Read /Users/alice/notes.md.' }),
    ];

    it('CAN-9550: a workflow carries the text its authorized read returned; one whose read is refused stays behind', async () => {
      // The daemon writes the definitions on every platform (CAN-9910).
      const saved = daemonDefinitionStore().saveStoredPipeline({
        name: 'Daily digest',
        description: '',
        icon: '',
        content: parsePipelineText(DIGEST_WORKFLOW),
      });
      if (!saved.success || !saved.data) throw new Error('Not saved.');
      const pipelineId = saved.data.id;
      const runs = (index: number): ScheduledActivity => ({
        ...chatRoutine(index),
        executionContext: 'personal',
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId,
          pipelineSource: 'user',
          inputs: { bot_id: OWN_BOT, topic: 'private value 7f3a' },
        },
      });
      // The second schedule's target read is refused: its text is never sent.
      listOnMain([runs(1), runs(2)], [runs(1)]);
      const on = await buildMainSharedBotDocument(OWN_BOT, routinesOn);
      const stored = getStoredPipelineBySource('user', pipelineId);
      const text = stored.data?.rawContent;
      if (text === undefined) throw new Error('Not stored.');
      expect(on.document.routines.map((routine) => routine.action)).toEqual([
        sharedWorkflowAction(text),
      ]);
      expect(on.excluded.map((row) => [row.id, row.reason])).toEqual([
        ['routine-02', 'workflow'],
      ]);
      expect(JSON.stringify(on.document)).not.toContain('private value 7f3a');
      // Until its save is confirmed, whose limits it keeps can't be told.
      recordUserPipelineMarkerUnconfirmed(pipelineId);
      const unconfirmed = await buildMainSharedBotDocument(OWN_BOT, routinesOn);
      expect(unconfirmed.document.routines).toEqual([]);
      expect(unconfirmed.excluded.map((row) => [row.id, row.reason])).toEqual([
        ['routine-01', 'workflow'],
        ['routine-02', 'workflow'],
      ]);
    });

    it('shares the projected chat action with the same routines, reasons and warnings as the native routine', async () => {
      const native = await buildSharedBotDocument(
        OWN_BOT,
        routinesOn,
        shareDeps(natives(), new Set()),
      );
      const activities: ScheduledActivity[] = [];
      for (const activity of natives()) activities.push(await owned(activity));
      listOnMain(activities);
      const shared = await buildMainSharedBotDocument(OWN_BOT, routinesOn);
      expect(shared.document.routines).toEqual(native.document.routines);
      expect(shared.excluded).toEqual(native.excluded);
      expect(
        shared.document.routines.map((routine) => sharedChat(routine).prompt),
      ).toEqual(['Do routine-01.', 'Read /Users/alice/notes.md.']);
      expect(shared.excluded.map((row) => [row.id, row.reason])).toEqual([
        ['routine-02', 'if-command'],
        ['routine-03', 'one-time'],
        ['routine-04', 'needs-plugin'],
      ]);
      // What leaves the computer names no pipeline.
      const sent = JSON.stringify(shared.document);
      for (const activity of shareSchedules.stored ?? [])
        if (activity.action.type === 'worktree_pipeline')
          expect(sent).not.toContain(activity.action.pipelineId);
    });

    it('a hand-edited pipeline, one another schedule runs, one missing at read time, one the target read refuses (never read) and one that never fires here never share as chat routines', async () => {
      const secret = 'Summarize the Personal release notes.';
      const edited = await owned(chatRoutine(1), (pipeline) => ({
        ...pipeline,
        description: 'Edited by hand.',
      }));
      const twice = await owned(chatRoutine(2));
      // Another context's schedule of the same pipeline.
      shareSchedules.all = [{ ...twice, id: 'routine-99' }];
      const missing = await owned(chatRoutine(3));
      const refused = await owned(chatRoutine(4, { prompt: secret }));
      // An agent's schedule of a pipeline without Manual never fires here.
      const stopped = await owned(
        {
          ...chatRoutine(5),
          agentAuthor: {
            chat: { projectId: 'p-1', worktreeId: 'w-1', chatId: 'c-1' },
            recordedAt: '2026-12-01T00:00:00.000Z',
          },
        },
        undefined,
        ['workflow'],
      );
      listOnMain(
        [edited, twice, missing, refused, stopped],
        [edited, twice, missing, stopped],
      );
      if (
        missing.action.type !== 'worktree_pipeline' ||
        refused.action.type !== 'worktree_pipeline'
      )
        throw new Error('Not a pipeline.');
      const missingId = missing.action.pipelineId;
      // Deleted after the target read named the Bot, before the projection.
      shareSchedules.afterTargets = (): void => {
        expect(
          daemonDefinitionStore().deleteStoredPipeline(missingId).success,
        ).toBe(true);
      };
      shareSchedules.context = 'org:6f1c2a5e-0b7d-4c1e-9a43-2f8d6b0c7e11';
      const shared = await buildMainSharedBotDocument(OWN_BOT, routinesOn);
      expect(shared.document.routines).toEqual([]);
      // The text of the first three is a workflow's now, which the gate
      // refuses: the form's own chat steps don't travel (CAN-9550).
      expect(shared.excluded.map((row) => [row.id, row.reason])).toEqual([
        ['routine-04', 'workflow'],
        ['routine-05', 'agent-limits'],
        ['routine-01', 'not-installable'],
        ['routine-02', 'not-installable'],
        ['routine-03', 'not-installable'],
      ]);
      expect(JSON.stringify(shared.document)).not.toContain(secret);
      // The refused row's pipeline was never read; the missing one was.
      expect(shareSchedules.pipelineReads).not.toContain(
        refused.action.pipelineId,
      );
      expect(shareSchedules.pipelineReads).toContain(missingId);
      // It still never fires here while its save's author can't be told.
      if (stopped.action.type !== 'worktree_pipeline')
        throw new Error('Not a pipeline.');
      recordUserPipelineMarkerUnconfirmed(stopped.action.pipelineId);
      shareSchedules.afterTargets = null;
      listOnMain([stopped]);
      const unconfirmed = await buildMainSharedBotDocument(OWN_BOT, routinesOn);
      expect(unconfirmed.document.routines).toEqual([]);
      expect(unconfirmed.excluded.map((row) => [row.id, row.reason])).toEqual([
        ['routine-05', 'workflow'],
      ]);
    });

    it('an edit while Share is open changes the hash, so Publish is refused until the preview is refreshed', async () => {
      const activities = [
        await owned(chatRoutine(1)),
        await owned(chatRoutine(2)),
      ];
      listOnMain(activities);
      const { handlers, created } = shareHandlers([], {
        build: () => buildMainSharedBotDocument(OWN_BOT, routinesOn),
      });
      const seen = await handlers.getState(appWindow, {
        botId: OWN_BOT,
        include: routinesOn,
      });
      expect(seen.document.routines).toHaveLength(2);
      // Saved again from the routine form in another window.
      activities[1] = await owned(
        chatRoutine(2, { prompt: 'Mail bob@example.com.' }),
      );
      listOnMain(activities);
      const refused = await handlers.publish(appWindow, {
        ...teamShare,
        previewContentHash: seen.currentContentHash,
      });
      expect(refused).toMatchObject({ ok: false, reason: 'content_changed' });
      expect(created).toEqual([]);
      const refreshed = await handlers.getState(appWindow, {
        botId: OWN_BOT,
        include: routinesOn,
      });
      expect(refreshed.screening.warnings).toEqual([
        { part: { routine: 2, field: 'prompt' }, line: 1, kind: 'email' },
      ]);
      expect(
        await handlers.publish(appWindow, {
          ...teamShare,
          previewContentHash: refreshed.currentContentHash,
        }),
      ).toMatchObject({ ok: true });
      expect(
        created.map((bot) =>
          bot.routines.map((routine) => sharedChat(routine).prompt),
        ),
      ).toEqual([['Do routine-01.', 'Mail bob@example.com.']]);
    });
  });
});

describe("Installing a shared Bot's missing skills and plugins (CAN-9774)", () => {
  const REPO = 'acme/release-tools';
  const SKILL = {
    type: 'skill',
    source: { type: 'github', repo: REPO },
    skill_name: 'release_notes',
  } as const;
  const PLUGIN = {
    type: 'claude_plugin',
    marketplace: { type: 'github', repo: REPO },
    plugin_name: 'changelog',
  } as const;

  const UNUSED = [
    '../../lib/http',
    '../../plugins/plugin-service',
    '../../plugins/shareable-plugin-resolution',
    '../../skills/skill-service',
    '../../skills/skill-package-install',
    '../../canopy-cloud/workspace-template-client',
    '../../mcp/connection-status',
  ];
  afterEach(() => {
    for (const unused of UNUSED) forgetDoMock(unused);
    // CAN-10069: each call records the module object of the world that made
    // it as `this`, which would keep that world until the file ends.
    for (const spy of Object.values(productionPlugins)) spy.mockClear();
  });
  /** The plugin service the installer falls back to when given none. */
  const productionPlugins = {
    addMarketplace: jest.fn(),
    installPlugin: jest.fn(() => Promise.resolve({ success: true })),
    recordSharedPluginRefs: jest.fn(() => Promise.resolve()),
  };

  /**
   * The real modules, with the network replaced by `download`. Each call
   * builds them in a fresh registry, measured at 2.9-8.1 s on a loaded
   * machine (CAN-9924), and the production installer's first call then
   * imports its install module lazily, another 3.6-4.1 s: the cases that
   * call it get 30 s, as the cases below that load the real modules do.
   */
  function load(download: (url: string) => Promise<Buffer>): {
    installer: typeof SkillInstaller;
    templates: typeof TemplateImport;
  } {
    let installer: typeof SkillInstaller | null = null;
    let templates: typeof TemplateImport | null = null;
    jest.resetModules();
    jest.isolateModules(() => {
      jest.doMock('../../lib/http', (): object => ({
        ...jest.requireActual<object>('../../lib/http'),
        httpsGetBuffer: download,
      }));
      // The installers are passed in; their modules aren't needed here.
      for (const unused of UNUSED.slice(1))
        jest.doMock(unused, (): object => ({}));
      jest.doMock(
        '../../plugins/plugin-service',
        (): object => productionPlugins,
      );
      installer = jest.requireActual<typeof SkillInstaller>(
        '../../skills/installer',
      );
      templates = jest.requireActual<typeof TemplateImport>(
        '../../plugins/workspace-template-import',
      );
    });
    if (installer === null || templates === null)
      throw new Error('Installers not loaded.');
    return { installer, templates };
  }

  /** Installers that record what they were asked, with the real outcome type. */
  function fakes(skillOutcomes: SkillService.SkillInstallOutcome[] = []): {
    calls: {
      marketplaces: string[];
      skills: string[][];
      plugins: string[];
      keepExisting: Array<boolean | undefined>;
    };
    dependencies: NonNullable<
      Parameters<typeof TemplateImport.prepareDesktopWorkspaceTemplateRefs>[1]
    >;
  } {
    const calls: {
      marketplaces: string[];
      skills: string[][];
      plugins: string[];
      keepExisting: Array<boolean | undefined>;
    } = { marketplaces: [], skills: [], plugins: [], keepExisting: [] };
    const dependencies = {
      recordShared: (): Promise<void> => Promise.resolve(),
      installSkills: jest.fn(
        (
          repo: string,
          names: readonly string[],
          options?: { readonly keepExisting?: boolean },
        ) => {
          if (repo === 'acme/broken')
            return Promise.resolve({ success: false, error: 'offline' });
          calls.skills.push([...names]);
          calls.keepExisting.push(options?.keepExisting);
          return Promise.resolve({ success: true, data: skillOutcomes });
        },
      ),
      addMarketplace: jest.fn((repo: string) => {
        calls.marketplaces.push(repo);
        return Promise.resolve({
          success: true,
          data: {
            marketplace: {
              id: 'acme',
              sourceUrl: `https://github.com/${repo}`,
              plugins: [
                // The marketplace lists it; its files live elsewhere.
                {
                  name: 'Changelog',
                  externalSource: {
                    source: 'git-subdir',
                    url: 'https://github.com/acme/plugins.git',
                    path: 'plugins/changelog',
                  },
                },
                { name: 'Hosted' },
              ],
            },
          },
        });
      }),
      // As the real installer, which clones the address it is given: only
      // the plugin's own source holds the plugin.
      installPlugin: jest.fn((_id: string, name: string, sourceUrl: string) => {
        calls.plugins.push(name);
        return Promise.resolve({
          success: sourceUrl === 'https://github.com/acme/plugins.git',
        });
      }),
    };
    return { calls, dependencies };
  }

  it('Rule K1: an ordinary install that publishes during the download keeps its skill, and the shared one is kept, not written', async () => {
    const held: { release?: () => void } = {};
    let markRequested = (): void => {};
    const requested = new Promise<void>((resolve) => {
      markRequested = resolve;
    });
    let calls = 0;
    // The first download (the shared install) waits; the ordinary one doesn't.
    const download = (): Promise<Buffer> => {
      calls += 1;
      if (calls > 1) return Promise.resolve(Buffer.from('ordinary'));
      return new Promise((resolve) => {
        held.release = (): void => resolve(Buffer.from('shared'));
        markRequested();
      });
    };
    // The same publish the Skills install (`skills:install`) and the shared
    // agent import (`agents:import-shared`) reach through installSkill.
    const { installer } = load(download);
    const sourceDir = mkdtempSync(join(tmpdir(), 'can-9774-'));
    try {
      const skill = {
        name: 'Release_Notes',
        description: '',
        sourcePath: 'skills/release-notes',
      };
      const tree = [{ path: 'skills/release-notes/SKILL.md', type: 'blob' }];
      const install = (keepExisting: boolean): Promise<'installed' | 'kept'> =>
        installer.installSkill(
          'acme',
          'release-tools',
          'main',
          skill,
          tree,
          sourceDir,
          null,
          { keepExisting },
        );
      const shared = install(true);
      // Bounded: an install that fails before its download fails the test.
      await Promise.race([
        requested,
        shared.then(() => {
          throw new Error('The shared install never downloaded.');
        }),
      ]);
      expect(await install(false)).toBe('installed');
      held.release?.();
      expect(await shared).toBe('kept');
      expect(
        readFileSync(join(sourceDir, 'release_notes', 'SKILL.md'), 'utf8'),
      ).toBe('ordinary');
      expect(readdirSync(sourceDir)).toEqual(['release_notes']);
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('Rule M1: approving only a skill registers no marketplace', async () => {
    const { templates } = load(() => Promise.reject(new Error('offline')));
    const { calls, dependencies } = fakes([
      { name: 'release_notes', outcome: 'installed' },
    ]);
    const outcomes = await templates.prepareDesktopWorkspaceTemplateRefs(
      [SKILL],
      dependencies,
      { keepExistingSkills: true },
    );
    expect(outcomes.map((entry) => entry.outcome)).toEqual(['installed']);
    expect(calls.skills).toEqual([['release_notes']]);
    expect(calls.keepExisting).toEqual([true]);
    expect(calls.marketplaces).toEqual([]);
  }, 30_000);

  it('Rule N1: a shared folder name finds its one mixed-case skill; two skills sharing a folder are reported, never skipped', async () => {
    const { installer, templates } = load(() =>
      Promise.reject(new Error('offline')),
    );
    const found = [{ name: 'Release_Notes' }, { name: 'deploy' }];
    expect(installer.resolveDiscoveredSkill(found, 'release_notes')).toBe(
      found[0],
    );
    expect(
      installer.resolveDiscoveredSkill(
        [{ name: 'Release_Notes' }, { name: 'release_notes' }],
        'release_notes',
      ),
    ).toBe('ambiguous');
    expect(installer.resolveDiscoveredSkill(found, 'missing')).toBe(
      'not_found',
    );
    const { dependencies } = fakes([
      { name: 'release_notes', outcome: 'ambiguous' },
    ]);
    const [outcome] = await templates.prepareDesktopWorkspaceTemplateRefs(
      [SKILL],
      dependencies,
    );
    expect(outcome).toMatchObject({ outcome: 'failed', reason: 'ambiguous' });
  }, 30_000);

  it('installs a missing plugin and skill from one repository, each reported installed', async () => {
    const { templates } = load(() => Promise.reject(new Error('offline')));
    const { calls, dependencies } = fakes([
      { name: 'release_notes', outcome: 'installed' },
    ]);
    const outcomes = await templates.prepareDesktopWorkspaceTemplateRefs(
      [SKILL, PLUGIN],
      dependencies,
      { keepExistingSkills: true },
    );
    expect(outcomes.map((entry) => entry.outcome)).toEqual([
      'installed',
      'installed',
    ]);
    expect(calls).toEqual({
      marketplaces: [REPO],
      skills: [['release_notes']],
      plugins: ['Changelog'],
      keepExisting: [true],
    });
  }, 30_000);

  it('CAN-9924: a plugin hosted in its marketplace is installed once the marketplace is added; one the marketplace doesn’t list is not offered', async () => {
    const { templates } = load(() => Promise.reject(new Error('offline')));
    const { calls, dependencies } = fakes();
    const outcomes = await templates.prepareDesktopWorkspaceTemplateRefs(
      [
        { ...PLUGIN, plugin_name: 'hosted' },
        { ...PLUGIN, plugin_name: 'gone' },
      ],
      dependencies,
    );
    expect(outcomes).toEqual([
      expect.objectContaining({ outcome: 'installed' }),
      expect.objectContaining({ outcome: 'failed', reason: 'not_offered' }),
    ]);
    expect(calls.marketplaces).toEqual([REPO]);
    expect(calls.plugins).toEqual([]);
    // CAN-9546 R5 and CAN-10045: a pinned one is never taken from the
    // marketplace's own copy, and says its reviewed version is unavailable.
    expect(
      await templates.prepareDesktopWorkspaceTemplateRefs(
        [{ ...PLUGIN, plugin_name: 'hosted', revision: 'a'.repeat(40) }],
        dependencies,
      ),
    ).toEqual([
      expect.objectContaining({
        outcome: 'failed',
        reason: 'revision_unavailable',
      }),
    ]);
    expect(calls.plugins).toEqual([]);
  }, 30_000);

  it('CAN-9924: the production installer never clones an address a shared plugin’s marketplace names outside the strict source rule', async () => {
    const { templates } = load(() => Promise.reject(new Error('offline')));
    for (const url of [
      'http://github.com/acme/plugins.git',
      'https://192.168.1.5/acme/plugins.git',
      'https://ada:token@github.com/acme/plugins.git',
      'ssh://git@github.com/acme/plugins.git',
      'file:///tmp/plugins',
    ]) {
      productionPlugins.addMarketplace.mockResolvedValueOnce({
        success: true,
        data: {
          marketplace: {
            id: 'acme',
            plugins: [{ name: 'Changelog', externalSource: { url } }],
          },
        },
      });
      expect(
        await templates.prepareDesktopWorkspaceTemplateRefs([PLUGIN]),
      ).toEqual([
        expect.objectContaining({
          outcome: 'failed',
          reason: 'install_failed',
        }),
      ]);
    }
    expect(productionPlugins.addMarketplace).toHaveBeenCalledTimes(5);
    expect(productionPlugins.installPlugin).not.toHaveBeenCalled();
    // A public address installs, with redirects off.
    const url = 'https://140.82.112.3/acme/plugins.git';
    productionPlugins.addMarketplace.mockResolvedValueOnce({
      success: true,
      data: {
        marketplace: {
          id: 'acme',
          plugins: [{ name: 'Changelog', externalSource: { url } }],
        },
      },
    });
    expect(
      await templates.prepareDesktopWorkspaceTemplateRefs([PLUGIN]),
    ).toEqual([expect.objectContaining({ outcome: 'installed' })]);
    expect(productionPlugins.installPlugin.mock.calls).toEqual([
      ['acme', 'Changelog', url, { disableRedirects: true }],
    ]);
  }, 30_000);

  it('CAN-9924: a shared reference naming anything but a GitHub repository adds no marketplace and downloads no skill', async () => {
    const { templates } = load(() => Promise.reject(new Error('offline')));
    const { calls, dependencies } = fakes();
    for (const repo of [
      'x@10.0.0.5:foo/bar',
      '~/plugins',
      './plugins',
      '../x',
      'acme/..',
      '-o/x',
    ])
      expect(
        (
          await templates.prepareDesktopWorkspaceTemplateRefs(
            [
              { ...PLUGIN, marketplace: { type: 'github', repo } },
              { ...SKILL, source: { type: 'github', repo } },
            ],
            dependencies,
          )
        ).map((entry) => entry.outcome === 'failed' && entry.reason),
      ).toEqual(['unsupported_source', 'unsupported_source']);
    expect(calls).toMatchObject({ marketplaces: [], skills: [], plugins: [] });
  }, 30_000);

  it('Rule O1: a skill install error rejects only after every repository was tried, with every outcome', async () => {
    const { templates } = load(() => Promise.reject(new Error('offline')));
    const { calls, dependencies } = fakes([
      { name: 'release_notes', outcome: 'installed' },
    ]);
    const broken = {
      ...SKILL,
      source: { type: 'github', repo: 'acme/broken' },
    } as const;
    const rejected = await templates
      .prepareDesktopWorkspaceTemplateRefs(
        [broken, SKILL, PLUGIN],
        dependencies,
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    if (!(rejected instanceof templates.SharedRefInstallError))
      throw new Error('Not rejected with outcomes.');
    expect(rejected.outcomes.map((entry) => entry.outcome)).toEqual([
      'failed',
      'installed',
      'installed',
    ]);
    expect(rejected.outcomes[0]).toMatchObject({ reason: 'install_failed' });
    expect(calls.plugins).toEqual(['Changelog']);
  }, 30_000);

  // CAN-9968: the real plugin service, import and chat-start install over
  // real files; only the marketplace's download and the clone are replaced.
  describe('a plugin the strict check refused stays refused', () => {
    const DYNAMIC = { ...PLUGIN, type: 'plugin' } as const;
    const REFUSED = 'https://192.168.1.5/acme/plugins.git';
    const ALLOWED = 'https://140.82.112.3/acme/plugins.git';
    /** A public address whose server redirects the clone (CAN-9986). */
    const REDIRECTING = 'https://140.82.112.4/acme/moved.git';
    /** They load and run the real modules, which a busy machine does slowly. */
    const CASE_LIMIT_MS = 30_000;
    const AGENT_ROUTE = '../../canopy-runtime/daemon-agent-definitions-route';
    /**
     * The two command line tools, DNS and the Codex app server: no test
     * leaves this computer or starts a Codex installed on it (CAN-10069).
     */
    const FAKED = [
      '../../agents/claude-process-host-runner',
      '../../plugins/codex-marketplace-service',
      'node:dns/promises',
      '../../codex/runtime-service',
    ] as const;
    type IpcHandler = (event: object, request: object) => Promise<unknown>;
    const savedAgents: unknown[] = [];
    /**
     * CAN-10044 slice 4: what a public Agent link serves a reader of pins
     * (the renderer only holds the unpinned document), and each read's
     * headers.
     */
    const publicLinks = new Map<string, object>();
    const linkReads: Array<Record<string, string> | undefined> = [];
    const clones: Array<readonly [url: string, strict: boolean]> = [];
    const marketplaceClones: Array<readonly [url: string, strict: boolean]> =
      [];
    /**
     * CAN-10114: the commit a clone of the shared marketplace gets (its tip,
     * moved by a republish), and whether that clone fails.
     */
    let marketplaceTip = 'b'.repeat(40);
    let marketplaceCloneFails = false;
    /** CAN-9985: each marketplace fetch, and whether Git LFS was off for it. */
    type Fetch = readonly [
      tool: 'claude' | 'codex',
      step: string,
      lfsOff: boolean,
    ];
    const fetches: Fetch[] = [];
    const lfsOff = (
      environment?: Record<string, string | undefined>,
    ): boolean => environment?.GIT_LFS_SKIP_SMUDGE === '1';
    let root = '';
    let previousDataDir: string | undefined;
    let previousClaudeDir: string | undefined;
    beforeEach(() => {
      previousDataDir = process.env.CANOPY_DATA_DIR;
      previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
      root = realpathSync(mkdtempSync(join(tmpdir(), 'can-9968-')));
      process.env.CANOPY_DATA_DIR = root;
      process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
      clones.length = 0;
      marketplaceClones.length = 0;
      marketplaceTip = 'b'.repeat(40);
      marketplaceCloneFails = false;
      savedAgents.length = 0;
      publicLinks.clear();
      linkReads.length = 0;
    });
    afterEach(() => {
      forgetDoMock('../../lib/git');
      forgetDoMock(AGENT_ROUTE);
      for (const faked of FAKED) forgetDoMock(faked);
      rmSync(root, { recursive: true, force: true });
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      if (previousClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousClaudeDir;
    });

    /**
     * The marketplace lists Changelog at `url`, with a Codex half on disk, or
     * hosts it itself in `hostedIn`.
     */
    /** One address for Changelog, or one per listed plugin name. */
    const list = (
      url: string | Readonly<Record<string, string>>,
      hostedIn?: string,
    ): void => {
      const codex = join(root, 'marketplace', 'codex');
      mkdirSync(codex, { recursive: true });
      const urls = typeof url === 'string' ? { Changelog: url } : url;
      const marketplace = catalogMarketplace(
        'acme',
        `https://github.com/${REPO}`,
        Object.keys(urls),
        {},
        ['claude', 'codex'],
      );
      const sourceOf = (name: string): { source: string; url: string } => ({
        source: 'github',
        url: urls[name] ?? '',
      });
      writeFileSync(
        join(root, 'plugins-cache.json'),
        JSON.stringify({
          version: 2,
          lastRefreshed: '2026-12-11T00:00:00.000Z',
          marketplaces: [
            {
              ...marketplace,
              plugins: marketplace.plugins.map((plugin) =>
                hostedIn === undefined
                  ? {
                      ...plugin,
                      sourcePath: '',
                      externalSource: sourceOf(plugin.name),
                      facets: {
                        claude: {
                          ...plugin.facets.claude,
                          externalSource: sourceOf(plugin.name),
                        },
                        codex: {
                          ...plugin.facets.codex,
                          installLocation: codex,
                        },
                      },
                    }
                  : {
                      ...plugin,
                      facets: {
                        claude: {
                          ...plugin.facets.claude,
                          installLocation: hostedIn,
                        },
                      },
                    },
              ),
            },
          ],
        }),
      );
    };

    /** Lazy: an import cycle reads a module while it still loads. */
    const replacing = (
      actual: object,
      entries: ReadonlyArray<readonly [string, unknown]>,
    ): object => {
      const replaced = new Map<PropertyKey, unknown>(entries);
      return new Proxy(actual, {
        get: (target, key): unknown =>
          replaced.has(key) ? replaced.get(key) : Reflect.get(target, key),
      });
    };
    const stored = async (): Promise<PluginsCache> => {
      const { data } = await app().service.loadMarketplacesCacheOnly();
      if (data === undefined) throw new Error('No catalog.');
      return data;
    };
    const registry = (): string =>
      join(root, 'claude', 'plugins', 'known_marketplaces.json');
    /** The marketplace's own checkout, scanned as adding it does. */
    const checkout = (
      entries: ReadonlyArray<{ name: string; source: unknown }>,
    ): void => {
      const installLocation = join(root, 'checkout');
      mkdirSync(join(installLocation, '.claude-plugin'), { recursive: true });
      mkdirSync(join(root, 'claude', 'plugins'), { recursive: true });
      writeFileSync(
        join(installLocation, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({ name: 'acme', plugins: entries }),
      );
      writeFileSync(
        registry(),
        JSON.stringify({
          acme: {
            source: { source: 'github', repo: REPO },
            installLocation,
            lastUpdated: '2026-12-11T00:00:00.000Z',
          },
        }),
      );
    };

    interface App {
      resolution: typeof PluginResolution;
      service: typeof PluginService;
      /** The publisher's pins, from this computer's own catalog (W3). */
      pinTemplate: typeof TemplateAuthoring.withReviewedTemplatePins;
      /** CAN-10044 slice 4d: the shared producer automations publish with (A3). */
      pinRefs: typeof TemplateAuthoring.withReviewedPluginPins;
      /** CAN-10044 slice 4d: a shared automation install's pin step (A5). */
      automationPins: (
        request: Parameters<
          typeof AutomationInstall.installAutomationPluginPins
        >[0],
        fetched: {
          contentHash: string;
          automation: unknown;
          pipelinePluginPins?: unknown;
        },
      ) => Promise<string[]>;
      /** CAN-10044 slices 4e2/4e3: a workflow share's published pins (B3, C1). */
      workflowPins: (
        document: SharedAutomationDocument,
        packagedYaml?: string,
      ) => ReturnType<typeof AutomationInstall.workflowPluginPins>;
      /** CAN-10044 slice 4e3: Stage A's packaged workflow pin step (C3). */
      packagedPins: (
        input: AutomationInstall.PackagedWorkflowPinInput,
        fetched: {
          contentHash: string;
          automation: unknown;
          pipelinePluginPins?: unknown;
        },
      ) => Promise<string[]>;
      prepare: (
        refs?: readonly PinnedShareablePluginRef[],
      ) => Promise<TemplateImport.SharedRefInstallOutcome[]>;
      importTemplate: (
        ref?: ShareablePluginRef,
      ) => Promise<TemplateImport.ResolvedDesktopWorkspaceTemplate>;
      /** CAN-10044 slice 4c: a template install with main's own preparation. */
      importTemplateDocument: (
        document: SharedWorkspaceTemplateDocument,
      ) => Promise<TemplateImport.ResolvedDesktopWorkspaceTemplate>;
      /** CAN-10044 slice 4c: a shared project template naming these plugins. */
      templateOf: (
        plugins: readonly PinnedShareablePluginRef[],
      ) => SharedWorkspaceTemplateDocument;
      startChat: (warnings?: string[]) => Promise<string | null>;
      customizeInstall: (url: string) => Promise<{ success: boolean }>;
      record: typeof PluginService.recordSharedPluginRefs;
      /** `agents:import-public`, as its window calls it. */
      importAgent: (
        installMissing: boolean,
        plugins?: readonly PinnedShareablePluginRef[],
        link?: {
          contentHash?: string;
          plugins?: readonly object[];
          /** What the renderer sends instead, pins included. */
          rendererSends?: readonly object[];
        },
      ) => Promise<unknown>;
      /** CAN-9986: a window's shared import port, over `plugins:install-plugin`. */
      windowPort: SharedImportPort;
      /** Electron main's, as App Advisor or an organization's plugins use it. */
      mainPort: typeof SharedImportPortModule.mainSharedImportPort;
      /** `plugins:install-plugin` as Customize calls it: no share named. */
      customizeIpcInstall: (url: string) => Promise<unknown>;
    }
    /** Loaded once: each step reads the files again, as after a restart. */
    let loadedApp: App | undefined;
    const app = (): App => {
      if (loadedApp === undefined) throw new Error('Not loaded.');
      return loadedApp;
    };
    beforeAll(() => {
      loadedApp = loadApp();
    }, 60_000);
    // The public-link fake stays for every case. It is registered before any
    // module that reads the link loads, so every importer sees it.
    afterAll(() => {
      forgetDoMock('../../canopy-cloud/client');
    });
    afterAll(() => {
      loadedApp = undefined;
    });
    function loadApp(): App {
      const loaded: {
        service?: typeof PluginService;
        templates?: typeof TemplateImport;
        authoring?: typeof TemplateAuthoring;
        automationInstall?: typeof AutomationInstall;
        resolution?: typeof PluginResolution;
        resolver?: typeof PluginResolver;
        importAgent?: IpcHandler;
        installIpc?: (event: object, ...args: unknown[]) => Promise<unknown>;
        port?: typeof SharedImportPortModule;
        writeRoute?: PluginWriteRoute.DaemonPluginWriteRoute;
      } = {};
      forgetDoMock('../../plugins/shareable-plugin-resolution');
      jest.resetModules();
      jest.isolateModules(() => {
        // The public link, read again by the import as a reader of pins.
        jest.doMock('../../canopy-cloud/client', (): object =>
          replacing(jest.requireActual<object>('../../canopy-cloud/client'), [
            [
              'requestCanopyCloudPublicJson',
              (
                path: string,
                init?: { headers?: Record<string, string> },
              ): Promise<object> => {
                linkReads.push(init?.headers);
                const served = Array.from(publicLinks).find(([id]) =>
                  path.endsWith(`/${id}`),
                )?.[1];
                if (served === undefined)
                  return Promise.reject(new Error('Share not found'));
                // As the web serves it: pins only to a reader of them.
                return Promise.resolve(
                  init?.headers?.['X-Shared-Agent-Reader-Version'] === '2'
                    ? served
                    : (JSON.parse(
                        JSON.stringify(served, (key, value: unknown) =>
                          key === 'revision' ? undefined : value,
                        ),
                      ) as object),
                );
              },
            ],
          ]),
        );
        jest.doMock('../../lib/git', (): object => ({
          ...jest.requireActual<object>('../../lib/git'),
          // CAN-10114: a checkout's HEAD is the commit its clone got,
          // trimmed as `git rev-parse` prints it (CAN-10146 R1 compares it).
          getHeadCommitSha: (directory: string) =>
            Promise.resolve(
              existsSync(join(directory, '.git', 'HEAD'))
                ? readFileSync(join(directory, '.git', 'HEAD'), 'utf8').trim()
                : 'a'.repeat(40),
            ),
          cloneRepo: (
            url: string,
            destination: string,
            options?: { followRedirects?: boolean },
          ) => {
            // CAN-10103: Canopy's own checkout of a shared marketplace for
            // Codex, kept apart from plugin downloads.
            const shared = destination.startsWith(
              join(root, 'codex-shared-marketplaces'),
            );
            (shared ? marketplaceClones : clones).push([
              url,
              options?.followRedirects === false,
            ]);
            if (
              (url === REDIRECTING && options?.followRedirects === false) ||
              (shared && marketplaceCloneFails)
            )
              return Promise.reject(
                new Error(
                  `fatal: unable to access '${url}/': The requested URL returned error: 301`,
                ),
              );
            mkdirSync(join(destination, '.claude-plugin'), { recursive: true });
            // As a real clone: its own `.git` (CAN-10103 checks for it).
            mkdirSync(join(destination, '.git'), { recursive: true });
            if (shared)
              writeFileSync(join(destination, '.git', 'HEAD'), marketplaceTip);
            writeFileSync(
              join(destination, '.claude-plugin', 'plugin.json'),
              JSON.stringify({ name: 'Changelog' }),
            );
            return Promise.resolve();
          },
        }));
        const [claudeCli, codexCli, dns, codexRuntime] = FAKED;
        jest.doMock(claudeCli, (): object => ({
          ...jest.requireActual<object>(claudeCli),
          runClaudeCliProcessOffMain: (options: {
            args: readonly string[];
            env?: Record<string, string | undefined>;
          }) => {
            const [command, kind, step = ''] = options.args;
            if (command === 'plugin' && kind === 'marketplace')
              fetches.push(['claude', step, lfsOff(options.env)]);
            return Promise.resolve({});
          },
        }));
        jest.doMock(codexCli, (): object =>
          replacing(jest.requireActual<object>(codexCli), [
            [
              'addCodexMarketplace',
              (source: string): Promise<object> => {
                // CAN-10103: LFS is off for Codex only when it gets Canopy's
                // own checkout, a folder, never the URL. CAN-10114: Codex
                // registers that folder, so an update refreshes it.
                fetches.push([
                  'codex',
                  'add',
                  source.startsWith(
                    join(root, 'codex-shared-marketplaces') + sep,
                  ),
                ]);
                return Promise.resolve(
                  source.startsWith(join(root, 'codex-shared-marketplaces'))
                    ? {
                        accepted: true,
                        marketplaceName: 'changelog-tools',
                        installedRoot: source,
                      }
                    : { accepted: false },
                );
              },
            ],
            [
              'upgradeCodexMarketplace',
              (): Promise<object> => {
                fetches.push(['codex', 'upgrade', false]);
                return Promise.resolve({ accepted: true });
              },
            ],
            [
              'listCodexPlugins',
              (): Promise<object> => Promise.resolve({ marketplaces: [] }),
            ],
          ]),
        );
        jest.doMock(dns, (): object => ({
          ...jest.requireActual<object>(dns),
          lookup: () =>
            Promise.resolve([{ address: '140.82.112.3', family: 4 }]),
        }));
        // As on a computer without Codex: the catalog's Codex skill count
        // reads none, and no app server is left running.
        jest.doMock(codexRuntime, (): object => ({
          ...jest.requireActual<object>(codexRuntime),
          getCodexRuntimeService: (): never => {
            throw new Error('Codex is not installed here.');
          },
        }));
        jest.doMock('../../plugins/shareable-plugin-resolution', (): object =>
          jest.requireActual('../../plugins/shareable-plugin-resolution'),
        );
        jest.doMock('../../plugins/plugin-service', (): object => {
          const actual = jest.requireActual<typeof PluginService>(
            '../../plugins/plugin-service',
          );
          return replacing(actual, [
            [
              'addMarketplace',
              async (repo: string): Promise<object> => {
                if (existsSync(registry())) return actual.addMarketplace(repo);
                const cache = await actual.loadMarketplacesCacheOnly();
                const marketplace = cache.data?.marketplaces[0];
                return marketplace === undefined
                  ? { success: false }
                  : { success: true, data: { marketplace } };
              },
            ],
            [
              'loadMarketplaces',
              (): Promise<object> => actual.loadMarketplacesCacheOnly(),
            ],
            [
              'installPlugin',
              // The detached refresh would scan marketplaces not here.
              ((id, name, url, options): Promise<IPCResult<PluginInfo>> =>
                actual.installPlugin(id, name, url, {
                  ...options,
                  skipRefresh: true,
                })) satisfies typeof actual.installPlugin,
            ],
          ]);
        });
        loaded.service = jest.requireActual('../../plugins/plugin-service');
        loaded.templates = jest.requireActual(
          '../../plugins/workspace-template-import',
        );
        loaded.authoring = jest.requireActual(
          '../../plugins/workspace-template-authoring',
        );
        loaded.automationInstall = jest.requireActual(
          '../../automations/shared-automation-install',
        );
        loaded.resolution = jest.requireActual(
          '../../plugins/shareable-plugin-resolution',
        );
        loaded.resolver = jest.requireActual('../../plugins/plugin-resolver');
        // Adding an Agent saves it in core-daemon; what it would save is kept.
        jest.doMock(AGENT_ROUTE, (): object => ({
          ...jest.requireActual<object>(AGENT_ROUTE),
          getDaemonAgentDefinitionsRoute: () => ({
            subscribeEvents: () => () => undefined,
            importPublic: (request: unknown) => {
              savedAgents.push(request);
              return Promise.reject(new Error('Saved nowhere.'));
            },
          }),
        }));
        const { ipcMain } = jest.requireMock<{
          ipcMain: { handle: jest.Mock<void, [string, IpcHandler]> };
        }>('electron');
        jest
          .requireActual<typeof AgentModels>('../../ipc/agent-models')
          .registerAgentModelHandlers(() => null);
        loaded.importAgent = ipcMain.handle.mock.calls.findLast(
          ([channel]) => channel === 'agents:import-public',
        )?.[1];
        jest
          .requireActual<typeof PluginHandlers>('../../plugins/plugin-handlers')
          .registerPluginHandlers();
        const { ipcMain: variadic } = jest.requireMock<{
          ipcMain: {
            handle: jest.Mock<
              void,
              [string, (event: object, ...args: unknown[]) => Promise<unknown>]
            >;
          };
        }>('electron');
        loaded.installIpc = variadic.handle.mock.calls.findLast(
          ([channel]) => channel === 'plugins:install-plugin',
        )?.[1];
        loaded.port = jest.requireActual(
          '../../app-advisor/shared-import-port',
        );
        loaded.writeRoute = jest.requireActual<typeof PluginWriteRoute>(
          '../../lib/daemon-plugin-write-route',
        ).daemonPluginWriteRoute;
      });
      const { service, templates, resolution, resolver, importAgent } = loaded;
      const { installIpc, port, authoring, automationInstall } = loaded;
      const { writeRoute } = loaded;
      if (
        !writeRoute ||
        !service ||
        !templates ||
        !authoring ||
        !automationInstall ||
        !resolution ||
        !resolver ||
        !importAgent ||
        !installIpc ||
        !port
      )
        throw new Error('Plugin modules not loaded.');
      const result = (value: unknown): IPCResultWithAppError<PluginInfo> =>
        typeof value === 'object' &&
        value !== null &&
        'success' in value &&
        value.success === true
          ? { success: true }
          : {
              success: false,
              error:
                typeof value === 'object' && value !== null && 'error' in value
                  ? String(value.error)
                  : 'No result.',
            };
      const mainPort = port.mainSharedImportPort({ remote: false });
      return {
        resolution,
        service,
        prepare: (refs = [DYNAMIC]) =>
          templates.prepareDesktopWorkspaceTemplateRefs(refs),
        importTemplate: (ref = DYNAMIC) =>
          templates.resolveDesktopWorkspaceTemplate({
            version: 2,
            name: 'Release room',
            description: '',
            starterPrompts: [],
            instructions: '',
            plugins: [ref],
            customSkills: [],
          }),
        pinTemplate: authoring.withReviewedTemplatePins,
        pinRefs: authoring.withReviewedPluginPins,
        automationPins: async (request, fetched) => {
          // The refetch as the web serves a reader of pins; the install is
          // main's own production preparation.
          const reads: string[] = [];
          await automationInstall.installAutomationPluginPins(request, {
            fetchShared: (id) => {
              reads.push(`shared:${id}`);
              return Promise.resolve(fetched);
            },
            fetchPublic: (id, contentHash) => {
              reads.push(`public:${id}:${contentHash}`);
              return Promise.resolve(fetched);
            },
            prepareRefs: templates.prepareSharedImportRefs,
            refsNeedingPinnedInstall: async (refs) =>
              resolution.refsNeedingPinnedInstall(
                refs,
                await resolution.loadShareablePluginCatalog(),
              ),
          });
          return reads;
        },
        workflowPins: (document, packagedYaml) =>
          automationInstall.workflowPluginPins(
            document,
            (refs) => authoring.withReviewedPluginPins(refs),
            packagedYaml,
          ),
        packagedPins: async (input, fetched) => {
          // The refetch as the web serves a reader of pins; the install is
          // main's own production preparation.
          const reads: string[] = [];
          await automationInstall.installPackagedWorkflowPluginPins(input, {
            fetchShared: (id) => {
              reads.push(`shared:${id}`);
              return Promise.resolve(fetched);
            },
            fetchPublic: (id, contentHash) => {
              reads.push(`public:${id}:${contentHash}`);
              return Promise.resolve(fetched);
            },
            prepareRefs: templates.prepareSharedImportRefs,
            refsNeedingPinnedInstall: async (refs) =>
              resolution.refsNeedingPinnedInstall(
                refs,
                await resolution.loadShareablePluginCatalog(),
              ),
          });
          return reads;
        },
        importTemplateDocument: (document) =>
          templates.resolveDesktopWorkspaceTemplate(document),
        templateOf: (plugins) => ({
          version: 2,
          name: 'Release room',
          description: '',
          starterPrompts: [],
          instructions: '',
          plugins: [...plugins],
          customSkills: [],
        }),
        startChat: async (warnings = []) => {
          const cache = await service.loadMarketplacesCacheOnly();
          const marketplace = cache.data?.marketplaces[0];
          const plugin = marketplace?.plugins[0];
          if (!marketplace || !plugin) throw new Error('Not in the catalog.');
          return resolver.resolvePluginInfoPath(
            plugin,
            marketplace,
            warnings,
            true,
            'claude',
          );
        },
        customizeInstall: (url) =>
          service.installPlugin('acme', 'Changelog', url, {
            skipRefresh: true,
          }),
        record: service.recordSharedPluginRefs,
        windowPort: {
          ...mainPort,
          plugins: {
            ...mainPort.plugins,
            installSharedPlugin: async (ref, marketplaceId, name, url) =>
              result(
                await installIpc(
                  { sender: { id: 1 } },
                  marketplaceId,
                  name,
                  url,
                  undefined,
                  ref,
                ),
              ),
          },
        },
        mainPort: port.mainSharedImportPort,
        customizeIpcInstall: (url) => {
          // core-daemon hands the write back (no plugin host), so main's own
          // install runs; a window's outage refuses instead (CAN-9913).
          jest
            .spyOn(writeRoute, 'installExternal')
            .mockImplementationOnce(async (_request, inProcess) => ({
              routed: false,
              result: await inProcess({ daemonDeclined: true }),
            }));
          return installIpc({ sender: { id: 1 } }, 'acme', 'Changelog', url);
        },
        importAgent: (installMissing, plugins = [DYNAMIC], link = {}) => {
          const agent = {
            version: 1,
            id: 'agent_model_releases',
            name: 'Releases',
            baseModel: 'default',
            instructions: 'Help with releases.',
          };
          const contentHash = 'a'.repeat(64);
          // The link serves the pins to a reader of them; the renderer
          // holds (and sends) what it was served: the same, without them.
          publicLinks.set('agent-9968', {
            entity: 'agent',
            externalId: 'agent-9968',
            agent: { ...agent, plugins: link.plugins ?? [...plugins] },
            contentHash: link.contentHash ?? contentHash,
          });
          return importAgent(
            { sender: { id: 1 } },
            {
              externalId: 'agent-9968',
              contentHash,
              installMissing,
              agent: {
                ...agent,
                plugins:
                  link.rendererSends ??
                  plugins.map((ref) =>
                    'revision' in ref ? normalizeShareablePluginRef(ref) : ref,
                  ),
              },
            },
          );
        },
      };
    }

    it(
      'an import doesn’t select it, and no later chat downloads it, even once its marketplace names another refused address',
      async () => {
        list(REFUSED);
        const imported = await app().importTemplate();
        expect(imported.selections.pluginRefs).toEqual([]);
        expect(imported.unresolvedRefs).toEqual([
          getShareablePluginRefKey(DYNAMIC),
        ]);
        for (const url of [REFUSED, 'ssh://git@github.com/acme/plugins.git']) {
          list(url);
          expect(await app().startChat()).toBeNull();
        }
        expect(clones).toEqual([]);
        // A public address: the automatic install runs, strictly.
        list(ALLOWED);
        expect(await app().startChat()).not.toBeNull();
        expect(clones).toEqual([[ALLOWED, true]]);
      },
      CASE_LIMIT_MS,
    );

    const listed = { ...DYNAMIC, plugin_name: 'changelog-tools' } as const;
    const entry = (
      name: string,
      url: string,
    ): { name: string; source: unknown } => ({
      name,
      source: { source: 'url', url },
    });

    it(
      'CAN-9966: a plugin its marketplace lists under another name installs and is selected, and a chat that downloads it again stays strict',
      async () => {
        checkout([entry('changelog-tools', ALLOWED)]);
        const selected = [{ marketplaceId: 'acme', pluginName: 'Changelog' }];
        const first = await app().importTemplate(listed);
        expect(first.unresolvedRefs).toEqual([]);
        expect(first.selections.pluginRefs).toEqual(selected);
        // An older share names it as installed: it still matches here.
        const older = await app().importTemplate(DYNAMIC);
        expect(older.selections.pluginRefs).toEqual(selected);
        expect(clones.every(([, strict]) => strict)).toBe(true);
        clones.length = 0;
        rmSync(join(root, 'plugin-cache'), { recursive: true });
        expect(await app().startChat()).not.toBeNull();
        expect(clones).toEqual([[ALLOWED, true]]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'CAN-10001: an installed plugin listed under another name is found by every share lookup by either name, through the one identity',
      async () => {
        checkout([entry('changelog-tools', ALLOWED)]);
        await app().importTemplate(listed);
        const { marketplaces } = await stored();
        const marketplace = marketplaces.find(({ id }) => id === 'acme');
        const plugin = marketplace?.plugins.find(
          ({ name }) => name === 'Changelog',
        );
        if (!marketplace || !plugin) throw new Error('Not installed.');
        const keys = pluginShareableRefKeys(plugin, marketplace);
        expect(keys?.listed).toContain(getShareablePluginRefKey(listed));
        expect(keys?.all).toEqual(
          expect.arrayContaining([
            getShareablePluginRefKey(listed),
            getShareablePluginRefKey(DYNAMIC),
            getShareablePluginRefKey(PLUGIN),
          ]),
        );
        // A link by its listed name, and an old one by its own name, find the
        // installed plugin: nothing is downloaded again.
        clones.length = 0;
        for (const ref of [listed, DYNAMIC, PLUGIN]) {
          const { outcome } = await installSharedPluginRefWithOutcome(
            app().windowPort,
            ref,
          );
          expect(outcome).toBe('already-available');
        }
        expect(clones).toEqual([]);
        // The daemon's matcher selects it by either name too.
        for (const ref of [listed, PLUGIN]) {
          const resolved = await resolvePortableRefsFromDataRoot(root, {
            refs: [ref],
          });
          expect(resolved.unresolved).toEqual([]);
          expect(resolved.selections.pluginRefs).toEqual([
            { marketplaceId: 'acme', pluginName: 'Changelog' },
          ]);
        }
        // A row listed under the shared name comes before one an older share
        // named by its own name.
        const named = {
          ...plugin,
          name: 'changelog',
          provenance: undefined,
          facets: {},
        };
        const rows = [plugin, named].map((row) => ({ marketplace, row }));
        expect(
          sharedPluginMatches(
            equivalentShareablePluginRefKeys(DYNAMIC),
            rows,
            ({ row }) => pluginShareableRefKeys(row, marketplace),
          ).map(({ row }) => row),
        ).toEqual([named]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'CAN-10032: every kind of share names a plugin as its marketplace lists it, so an Agent installs on a fresh computer; an older own-name share is still found',
      async () => {
        checkout([entry('changelog-tools', ALLOWED)]);
        await app().importTemplate(listed);
        const { marketplaces } = await stored();
        const marketplace = marketplaces.find(({ id }) => id === 'acme');
        const plugin = marketplace?.plugins.find(
          ({ name }) => name === 'Changelog',
        );
        if (!marketplace || !plugin) throw new Error('Not installed.');
        const listedKeys = equivalentShareablePluginRefKeys(listed);
        // The one builder, in Electron and in the daemon.
        const { computePluginShareableRef, buildShareablePluginRef } =
          await import('@canopy/execution-engine/plugin-refs');
        const built = computePluginShareableRef(plugin, marketplace);
        if (!built) throw new Error('Not shareable.');
        expect(listedKeys).toContain(getShareablePluginRefKey(built));
        const { resolvePortableEnableRefFromDataRoot } =
          await import('@canopy/core-runtime/node/catalog/plugin-read-storage');
        const portable = await resolvePortableEnableRefFromDataRoot(root, {
          enableRef: {
            kind: 'plugin',
            marketplaceId: 'acme',
            pluginName: 'Changelog',
          },
        });
        expect(portable.ref).toEqual(built);
        // A Codex plugin goes by its own name.
        expect(
          buildShareablePluginRef(
            { ...plugin, facets: { codex: {} } },
            marketplace,
            () => REPO,
          ),
        ).toMatchObject({ type: 'codex_plugin', plugin_name: 'Changelog' });
        // A Collection share writes the listed name too.
        const { convertLocalCollectionToEditable } =
          await import('@canopy/desktop-shared/collections/shared-collection-payload');
        const collection = convertLocalCollectionToEditable({
          config: {
            id: 'c1',
            name: 'Release',
            description: '',
            skills: [],
            plugins: [{ marketplaceId: 'acme', pluginName: 'Changelog' }],
            mcpServers: [],
            updatedAt: '',
          },
          installedSkills: [],
          marketplaces,
        });
        expect(collection.editable.items).toMatchObject([
          { kind: 'external_plugin', pluginName: 'changelog-tools' },
        ]);
        // The hook-run summary lists it under both names.
        const { readDaemonHookDiskCatalogSummary } =
          await import('@canopy/core-runtime/node/initiated-work/daemon-hook-catalog');
        const summary = await readDaemonHookDiskCatalogSummary(root);
        expect(
          summary.marketplaces
            .find(({ id }) => id === 'acme')
            ?.plugins.map(({ name }) => name),
        ).toEqual(['Changelog', 'changelog-tools']);
        // A re-share finds this account's older own-name share, and offers
        // Publish update to move it to the listed name.
        const { shareAudienceForTarget } =
          await import('@/lib/invocableShareTarget');
        const { pluginUnpublishedChanges } =
          await import('@/lib/sharing/unpublished-changes');
        const older = {
          owner: { type: 'user', id: 'u1', name: null },
          shareScope: 'organization',
          createdBy: { id: 'u1', name: null },
          externalId: 'share-1',
          refKey: getShareablePluginRefKey(DYNAMIC),
          ref: DYNAMIC,
          name: 'Changelog',
          description: null,
          marketplaceOrigin: REPO,
          createdAt: '',
          updatedAt: '',
        } as const;
        const target = {
          kind: 'plugin',
          marketplaceId: 'acme',
          pluginName: 'Changelog',
        } as const;
        const audience = (accountId: string): unknown =>
          shareAudienceForTarget(target, {
            installedSkills: [],
            marketplaces,
            sharedPlugins: [older],
            accountId,
          });
        expect(audience('u1')).toEqual({
          status: 'shared',
          audience: 'organization',
        });
        expect(audience('u2')).toEqual({ status: 'unshared' });
        // Not when another row is listed under its own name: that share is
        // the other plugin's.
        const { ownShareRefKeys } =
          await import('@canopy/execution-engine/plugin-refs');
        const other = {
          ...plugin,
          name: 'changelog',
          provenance: undefined,
          facets: {},
        };
        expect(ownShareRefKeys(plugin, marketplace)).toContain(
          getShareablePluginRefKey(DYNAMIC),
        );
        expect(
          ownShareRefKeys(plugin, { ...marketplace, plugins: [plugin, other] }),
        ).not.toContain(getShareablePluginRefKey(DYNAMIC));
        expect(
          pluginUnpublishedChanges(
            {
              name: 'Changelog',
              refKey: getShareablePluginRefKey(built),
            },
            older,
          ),
        ).toEqual({ unpublishedChanges: true });
        // An old link still finds the installed plugin.
        clones.length = 0;
        const { outcome } = await installSharedPluginRefWithOutcome(
          app().windowPort,
          DYNAMIC,
        );
        expect(outcome).toBe('already-available');
        // A fresh computer knows only the listing: the Agent shared with the
        // built ref installs its plugin, strictly, and selects it.
        const first = root;
        root = realpathSync(mkdtempSync(join(tmpdir(), 'can-10032-')));
        process.env.CANOPY_DATA_DIR = root;
        process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
        rmSync(first, { recursive: true, force: true });
        checkout([entry('changelog-tools', ALLOWED)]);
        // The harness saves the Agent nowhere, after it installs and selects.
        await expect(app().importAgent(true, [built])).rejects.toThrow();
        expect(clones).toEqual([[ALLOWED, true]]);
        expect(savedAgents).toHaveLength(1);
        expect(savedAgents.at(-1)).toMatchObject({
          resolvedPluginSelections: {
            pluginRefs: [{ marketplaceId: 'acme', pluginName: 'Changelog' }],
          },
        });
        // A Collection installed on a fresh computer names the installed
        // row, as every Collection reader does, not the listing it was found
        // under.
        const second = root;
        root = realpathSync(mkdtempSync(join(tmpdir(), 'can-10032-')));
        process.env.CANOPY_DATA_DIR = root;
        process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
        rmSync(second, { recursive: true, force: true });
        checkout([entry('changelog-tools', ALLOWED)]);
        clones.length = 0;
        expect(
          await importSharedMarketplacePlugin(
            app().windowPort,
            listed.marketplace,
            listed.plugin_name,
          ),
        ).toEqual({
          marketplaceId: 'acme',
          pluginName: 'Changelog',
          installed: true,
        });
        expect(clones).toEqual([[ALLOWED, true]]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'CAN-9966: a plugin listed by GitHub repository is fetched from github.com under the strict check; a name GitHub could not have is never fetched',
      async () => {
        checkout([
          {
            name: 'Changelog',
            source: { source: 'github', repo: 'acme/changelog' },
          },
        ]);
        const imported = await app().importTemplate();
        expect(imported.selections.pluginRefs).toEqual([
          { marketplaceId: 'acme', pluginName: 'Changelog' },
        ]);
        expect(clones).toEqual([['https://github.com/acme/changelog', true]]);
        clones.length = 0;
        for (const repo of [
          'acme/../../../etc',
          'acme/..',
          '-acme/changelog',
          'acme--x/changelog',
          'user:token@host/changelog',
          'evil.example/changelog',
          'acme/changelog?x#y',
          'acme/changelog.wiki',
          'https://github.com/acme/changelog',
          'git@github.com:acme/changelog',
        ]) {
          rmSync(join(root, 'plugins-cache.json'), { force: true });
          rmSync(join(root, 'plugin-cache-index.json'), { force: true });
          checkout([{ name: 'Changelog', source: { source: 'github', repo } }]);
          const refused = await app().importTemplate();
          expect(refused.selections.pluginRefs).toEqual([]);
          const { marketplaces } = await stored();
          // So Add says so first, next time.
          expect(
            app().resolution.uninstallablePluginRefs([DYNAMIC], {
              skills: [],
              marketplaces,
            }),
          ).toEqual([getShareablePluginRefKey(DYNAMIC)]);
        }
        expect(clones).toEqual([]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'CAN-9966: a plugin a share selected by its own name stays strict in a later chat, also when another listing takes that name',
      async () => {
        const good = entry('changelog-tools', ALLOWED);
        checkout([good]);
        const imported = await app().importTemplate(listed);
        expect(imported.selections.pluginRefs).toHaveLength(1);
        clones.length = 0;
        // Listed last, so it is the one row called Changelog.
        checkout([good, entry('Changelog', REFUSED)]);
        await app().service.addMarketplace(REPO);
        expect(await app().startChat()).toBeNull();
        expect(clones).toEqual([]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'CAN-9966: a share that named a plugin as listed holds the person’s own copy to the strict check once its address changes',
      async () => {
        checkout([entry('changelog-tools', ALLOWED)]);
        await app().service.addMarketplace(REPO);
        await app().service.installPlugin('acme', 'changelog-tools', ALLOWED, {
          skipRefresh: true,
        });
        expect(clones).toEqual([[ALLOWED, false]]);
        clones.length = 0;
        await app().record([listed]);
        checkout([entry('changelog-tools', REFUSED)]);
        await app().service.addMarketplace(REPO);
        rmSync(join(root, 'plugin-cache'), { recursive: true });
        expect(await app().startChat()).toBeNull();
        expect(clones).toEqual([]);
      },
      CASE_LIMIT_MS,
    );

    it(
      "CAN-9985 / CAN-10103: a marketplace a share named is fetched by Claude with Git LFS off and reaches Codex only as Canopy's own strict checkout; one added from Customize, or once the record is gone, as before",
      async () => {
        const fetched = async (
          step: () => Promise<unknown>,
        ): Promise<Fetch[]> => {
          fetches.length = 0;
          await step();
          return [...fetches];
        };
        const update = async (): Promise<unknown> => {
          const [marketplace] = (await stored()).marketplaces;
          if (marketplace === undefined) throw new Error('Not added.');
          return app().service.updateMarketplace(marketplace.id);
        };
        checkout([entry('changelog-tools', ALLOWED)]);
        // From Customize, no share named it: unchanged, LFS included.
        const own = await fetched(() => app().service.addMarketplace(REPO));
        expect(own).toEqual(
          expect.arrayContaining([
            ['claude', 'add', false],
            ['codex', 'add', false],
          ]),
        );
        expect(own.some(([, , off]) => off)).toBe(false);
        // A share's own add records its ref first, so this fetch reads it.
        rmSync(join(root, 'plugins-cache.json'), { force: true });
        rmSync(join(root, 'plugin-cache-index.json'), { force: true });
        // Codex re-syncs git marketplaces on its own, so it never gets the
        // URL: Canopy clones it strictly (LFS off) and hands Codex the folder.
        marketplaceClones.length = 0;
        const shared = await fetched(() =>
          app().windowPort.plugins.addMarketplace(REPO, listed),
        );
        expect(shared).toHaveLength(2);
        expect(shared).toEqual(
          expect.arrayContaining([
            ['claude', 'add', true],
            ['codex', 'add', true],
          ]),
        );
        expect(marketplaceClones).toEqual([
          [`https://github.com/${REPO}`, true],
        ]);
        // CAN-10114: an update reads the record too, and Canopy refreshes its
        // checkout with the same strict clone; Codex is never asked to fetch.
        const checkoutHead = (): string => {
          const [folder] = readdirSync(
            join(root, 'codex-shared-marketplaces'),
          ).filter((name) => !name.startsWith('.'));
          return readFileSync(
            join(
              root,
              'codex-shared-marketplaces',
              folder ?? '',
              '.git',
              'HEAD',
            ),
            'utf8',
          );
        };
        const updated = await fetched(update);
        expect(updated).toHaveLength(2);
        expect(updated).toEqual(
          expect.arrayContaining([
            ['claude', 'update', true],
            ['codex', 'add', true],
          ]),
        );
        expect(marketplaceClones).toEqual([
          [`https://github.com/${REPO}`, true],
          [`https://github.com/${REPO}`, true],
        ]);
        expect(checkoutHead()).toBe('b'.repeat(40));
        // Republished: the next update moves the checkout to the new commit.
        marketplaceTip = 'c'.repeat(40);
        expect(await fetched(update)).toEqual(
          expect.arrayContaining([
            ['claude', 'update', true],
            ['codex', 'add', true],
          ]),
        );
        expect(checkoutHead()).toBe('c'.repeat(40));
        // A failed refresh keeps the old checkout, still handed to Codex.
        marketplaceTip = 'd'.repeat(40);
        marketplaceCloneFails = true;
        expect(await fetched(update)).toContainEqual(['codex', 'add', true]);
        marketplaceCloneFails = false;
        expect(checkoutHead()).toBe('c'.repeat(40));
        expect(
          readdirSync(join(root, 'codex-shared-marketplaces')).filter((name) =>
            name.startsWith('.'),
          ),
        ).toEqual([]);
        marketplaceClones.length = 0;
        // A ref for another marketplace fetches nothing and is refused.
        let other: unknown;
        expect(
          await fetched(async () => {
            other = await app().windowPort.plugins.addMarketplace(
              'acme/other',
              listed,
            );
          }),
        ).toEqual([]);
        expect(other).toMatchObject({ success: false });
        // A ref spelled with `.git`, as a sharer may write it, still names
        // the marketplace once its catalog URL drops the suffix.
        rmSync(join(root, 'plugins-cache.json'), { force: true });
        rmSync(join(root, 'plugin-cache-index.json'), { force: true });
        const suffixed = {
          ...listed,
          marketplace: { type: 'github', repo: `${REPO}.git` },
        } as const;
        expect(
          await fetched(() =>
            app().windowPort.plugins.addMarketplace(`${REPO}.git`, suffixed),
          ),
        ).toEqual(
          expect.arrayContaining([
            ['claude', 'add', true],
            ['codex', 'add', true],
          ]),
        );
        // Both spellings share one checkout: the add refreshes that folder.
        expect(marketplaceClones).toEqual([
          [`https://github.com/${REPO}.git`, true],
        ]);
        expect(
          readdirSync(join(root, 'codex-shared-marketplaces')),
        ).toHaveLength(1);
        expect(checkoutHead()).toBe('d'.repeat(40));
        // A record that can't say which marketplace it names keeps Codex
        // away (CAN-9985 refusal), while Claude fetches with LFS off.
        const intact = readFileSync(
          join(root, 'plugin-cache-index.json'),
          'utf8',
        );
        writeFileSync(join(root, 'plugin-cache-index.json'), '{');
        const unknown = await fetched(update);
        expect(unknown).toEqual([['claude', 'update', true]]);
        writeFileSync(join(root, 'plugin-cache-index.json'), intact);
        expect(await fetched(update)).toEqual(
          expect.arrayContaining([['claude', 'update', true]]),
        );
        // With the record gone, the next update is the plain one.
        rmSync(join(root, 'plugin-cache-index.json'), { force: true });
        const plain = await fetched(update);
        expect(plain.map(([tool]) => tool)).toEqual(
          expect.arrayContaining(['claude', 'codex']),
        );
        expect(plain.some(([, , off]) => off)).toBe(false);
      },
      CASE_LIMIT_MS,
    );

    it(
      'CAN-9966: a name means the plugin listed under it; one that was refused is never selected, by either name, nor replaced by another that calls itself that',
      async () => {
        const marketplace = catalogMarketplace(
          'acme',
          `https://github.com/${REPO}`,
          ['Changelog'],
          {},
          ['claude', 'codex'],
        );
        // Installed from this entry; its Codex half would match without a copy.
        const row = (
          marketplaceEntryName: string,
          over: Partial<PluginInfo> = {},
        ): PluginInfo[] =>
          marketplace.plugins.map((plugin) => ({
            ...plugin,
            externalSource: { source: 'url', url: REFUSED },
            provenance: {
              sourceUrl: ALLOWED,
              installedAt: '',
              marketplaceEntryName,
            },
            ...over,
          }));
        const review = async (
          ref: ShareablePluginRef,
          plugins: PluginInfo[],
        ): Promise<{ selected: string | null; blocked: boolean }> => {
          const catalog = await app().resolution.importablePluginCatalog(
            [ref],
            { skills: [], marketplaces: [{ ...marketplace, plugins }] },
            await app().service.readRefusedSharedPlugins(),
          );
          const match = app().resolution.matchShareablePluginRef(ref, catalog);
          return {
            selected:
              match.matchState === 'matched' &&
              match.selection.kind === 'plugin'
                ? match.selection.pluginName
                : null,
            blocked:
              app().resolution.uninstallablePluginRefs([ref], catalog).length >
              0,
          };
        };
        const lost = row('changelog-tools');
        const another = row('notes', { name: 'changelog-tools' });
        for (const ref of [listed, DYNAMIC])
          expect((await review(ref, lost)).selected).toBe('Changelog');
        expect((await review(listed, [...another, ...lost])).selected).toBe(
          'Changelog',
        );

        await app().record([listed], { refused: true });
        const refused = { selected: null, blocked: true };
        for (const ref of [listed, DYNAMIC])
          expect(await review(ref, lost)).toEqual(refused);
        // With a copy, the plugin that only calls itself that isn't it.
        const copied = row('notes', {
          name: 'changelog-tools',
          cachePath: root,
        });
        expect(await review(listed, [...copied, ...lost])).toEqual(refused);
        expect(await review(listed, copied)).toEqual(refused);
        // Its own copy, by either name, still is.
        for (const ref of [listed, DYNAMIC])
          expect(
            (await review(ref, row('changelog-tools', { cachePath: root })))
              .selected,
          ).toBe('Changelog');
      },
      CASE_LIMIT_MS,
    );

    it(
      'CAN-9966: a refusal is recorded for the plugin as listed, so a name it shares with another tells them apart',
      async () => {
        checkout([entry('changelog-tools', ALLOWED)]);
        await app().importTemplate(listed);
        checkout([entry('changelog-tools', REFUSED)]);
        await app().prepare([DYNAMIC]);
        expect(await app().service.readRefusedSharedPlugins()).toEqual(
          new Set([`github:${REPO}:changelog-tools`]),
        );
      },
      CASE_LIMIT_MS,
    );

    it.each([
      ['openai-curated', 'openai-api-curated'],
      ['openai-curated-remote', 'openai-curated'],
      ['openai-api-curated', 'openai-curated-remote'],
    ])(
      'CAN-9966: Codex’s official catalog is one catalog: shared as %s, matched as %s',
      (shared, here) => {
        const ref = {
          type: 'codex_plugin',
          marketplace: { type: 'codex-builtin', id: shared },
          plugin_name: 'linear',
        } as const;
        const there = (id: string, sourceUrl = id): MarketplaceInfo =>
          catalogMarketplace(
            id,
            sourceUrl,
            ['linear'],
            { sourceType: 'codex' },
            ['codex'],
          );
        const matched = (marketplace: MarketplaceInfo): unknown =>
          app().resolution.matchShareablePluginRef(ref, {
            skills: [],
            marketplaces: [marketplace],
          });
        expect(matched(there(here))).toMatchObject({
          matchState: 'matched',
          selection: { marketplaceId: here, pluginName: 'linear' },
        });
        expect(
          app().resolution.matchShareablePluginRef(ref, {
            skills: [],
            marketplaces: [there(here), there(shared)],
          }),
        ).toMatchObject({ selection: { marketplaceId: shared } });
        // Only those three, and only Codex's own.
        for (const other of [
          there('openai-curated-plugins'),
          there(here, 'https://github.com/someone/plugins'),
          there(shared, 'https://github.com/someone/plugins'),
        ])
          expect(matched(other)).toMatchObject({ matchState: 'unmatched' });
      },
      CASE_LIMIT_MS,
    );

    it(
      'CAN-9966: a Codex plugin refused under one official id stays refused under the others',
      async () => {
        const shared = {
          type: 'codex_plugin',
          marketplace: { type: 'codex-builtin', id: 'openai-curated' },
          plugin_name: 'linear',
        } as const;
        const here = catalogMarketplace(
          'openai-api-curated',
          'openai-api-curated',
          ['linear'],
          { sourceType: 'codex' },
          ['codex'],
        );
        await app().record([shared], { refused: true });
        const catalog = await app().resolution.importablePluginCatalog(
          [shared],
          {
            skills: [],
            marketplaces: [
              {
                ...here,
                plugins: here.plugins.map((plugin) => ({
                  ...plugin,
                  externalSource: { source: 'url', url: REFUSED },
                })),
              },
            ],
          },
          await app().service.readRefusedSharedPlugins(),
        );
        expect(
          app().resolution.matchShareablePluginRef(shared, catalog),
        ).toMatchObject({ matchState: 'unmatched' });
        // Before Add: what isn't from GitHub, and what was refused.
        expect(
          app().resolution.uninstallablePluginRefs([shared, DYNAMIC], catalog),
        ).toEqual([getShareablePluginRefKey(shared)]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'a plugin no share named installs automatically as before',
      async () => {
        list(REFUSED);
        expect(await app().startChat()).not.toBeNull();
        expect(clones).toEqual([[REFUSED, false]]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'agents:import-public: an Agent whose plugin was refused isn’t added, and one added without installs holds its plugin to the strict check',
      async () => {
        list(REFUSED);
        // Nothing installed: the Codex half is selected, as before.
        await expect(app().importAgent(false)).rejects.toThrow();
        expect(savedAgents).toHaveLength(1);
        expect(savedAgents).toMatchObject([
          {
            resolvedPluginSelections: {
              pluginRefs: [{ marketplaceId: 'acme', pluginName: 'Changelog' }],
            },
          },
        ]);
        expect(await app().startChat()).toBeNull();
        await expect(app().importAgent(true)).rejects.toThrow();
        expect(savedAgents).toHaveLength(1);
        expect(clones).toEqual([]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'a ref spelled with spaces is the same plugin: refused, not selected, never downloaded',
      async () => {
        list(REFUSED);
        const imported = await app().importTemplate({
          ...DYNAMIC,
          plugin_name: ' changelog ',
        });
        expect(imported.selections.pluginRefs).toEqual([]);
        expect(await app().startChat()).toBeNull();
        expect(clones).toEqual([]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'an import leaves a copy the person installed from Customize as it is',
      async () => {
        list(ALLOWED);
        await app().customizeInstall(ALLOWED);
        expect(await app().prepare()).toEqual([
          expect.objectContaining({ outcome: 'installed' }),
        ]);
        expect(clones).toEqual([[ALLOWED, false]]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'a hosted plugin is selected only when its folder is there, also one that was refused at its old address',
      async () => {
        list(REFUSED);
        await app().prepare();
        list(REFUSED, join(root, 'gone'));
        expect((await app().importTemplate()).selections.pluginRefs).toEqual(
          [],
        );
        list(REFUSED, root);
        expect((await app().importTemplate()).selections.pluginRefs).toEqual([
          { marketplaceId: 'acme', pluginName: 'Changelog' },
        ]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'only a refused address is recorded as refused, not an unreachable one or a source that has none',
      async () => {
        const { templates } = load(() => Promise.reject(new Error('offline')));
        const { dependencies } = fakes();
        const gate = jest.requireActual<typeof RemoteInstall>(
          '@canopy/protocol/plugins/remote-install',
        );
        const recordedAfter = async (
          error: string,
          externalSource: unknown = { url: ALLOWED },
        ): Promise<boolean> => {
          const recorded: boolean[] = [];
          await templates.prepareDesktopWorkspaceTemplateRefs([PLUGIN], {
            ...dependencies,
            addMarketplace: () =>
              Promise.resolve({
                success: true,
                data: {
                  marketplace: {
                    id: 'acme',
                    plugins: [{ name: 'Changelog', externalSource }],
                  },
                },
              }),
            installPlugin: () => Promise.resolve({ success: false, error }),
            recordShared: (_refs, options) => {
              recorded.push(options?.refused === true);
              return Promise.resolve();
            },
          });
          expect(recorded[0]).toBe(false);
          return recorded.includes(true);
        };
        const refusal = `${gate.REMOTE_PLUGIN_SOURCE_REFUSAL} External plugin source`;
        expect(await recordedAfter(`${refusal} must use https.`)).toBe(true);
        expect(
          await recordedAfter('fatal: The requested URL returned error: 302'),
        ).toBe(true);
        expect(
          await recordedAfter(`${refusal} host could not be resolved.`),
        ).toBe(false);
        expect(
          await recordedAfter('fatal: The requested URL returned error: 404'),
        ).toBe(false);
        expect(
          await recordedAfter(`${refusal} must be an https:// URL.`, {
            source: 'npm',
          }),
        ).toBe(false);
      },
      CASE_LIMIT_MS,
    );

    it(
      'the person’s own install from Customize is never strict, the import keeps it, and a chat restores it when lost',
      async () => {
        list(REFUSED);
        const first = app();
        await first.prepare();
        expect(await first.customizeInstall(REFUSED)).toMatchObject({
          success: true,
        });
        const imported = await app().importTemplate();
        expect(imported.selections.pluginRefs).toHaveLength(1);
        expect(clones).toEqual([[REFUSED, false]]);
        rmSync(join(root, 'plugin-cache'), { recursive: true });
        expect(await app().startChat()).not.toBeNull();
        expect(clones).toEqual([
          [REFUSED, false],
          [REFUSED, false],
        ]);
      },
      CASE_LIMIT_MS,
    );

    it(
      'a damaged record holds every automatic install to the strict check, and keeps the installs',
      async () => {
        list(REFUSED);
        const file = join(root, 'plugin-cache-index.json');
        writeFileSync(file, '{');
        expect(await app().startChat()).toBeNull();
        expect(clones).toEqual([]);
        const entry = {
          cachePath: join(root, 'plugin-cache', 'other'),
          sourceUrl: 'https://github.com/acme/other.git',
          cachedAt: '',
        };
        writeFileSync(
          file,
          JSON.stringify({
            version: 1,
            entries: { 'b/other': entry },
            shared: 5,
          }),
        );
        await app().record([DYNAMIC]);
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
          entries: { 'b/other': entry },
          shared: { [`github:${REPO}:changelog`]: {} },
          sharedUnknown: true,
        });
      },
      CASE_LIMIT_MS,
    );

    it(
      'two imports at once keep both records, and an import whose record can’t be saved stops',
      async () => {
        list(REFUSED);
        const { record } = app();
        await Promise.all([
          record([DYNAMIC], { refused: true }),
          record([{ ...DYNAMIC, plugin_name: 'Other' }]),
          record([DYNAMIC]),
        ]);
        const file = join(root, 'plugin-cache-index.json');
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
          shared: {
            [`github:${REPO}:changelog`]: { refused: true },
            [`github:${REPO}:other`]: {},
          },
        });
        rmSync(file);
        mkdirSync(file);
        await expect(app().importTemplate()).rejects.toThrow();
        expect(clones).toEqual([]);
      },
      CASE_LIMIT_MS,
    );

    describe('CAN-10002: an install checks out the revision its marketplace pins', () => {
      const GITHUB = 'https://github.com/acme/changelog';
      /** Fixture git only: no global hooks, signing or rewrites of the person's. */
      const git = (...args: string[]): string =>
        execFileSync('git', args, {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
          },
        }).trim();
      const REWRITE = [
        'GIT_CONFIG_COUNT',
        'GIT_CONFIG_KEY_0',
        'GIT_CONFIG_VALUE_0',
        'GIT_CONFIG_KEY_1',
        'GIT_CONFIG_VALUE_1',
      ] as const;
      const savedEnv = new Map<string, string | undefined>();
      /** The commit the marketplace pins, and the default branch after it. */
      let pinned = '';
      let latest = '';
      beforeEach(() => {
        const work = join(root, 'fixture-work');
        mkdirSync(join(work, '.claude-plugin'), { recursive: true });
        git('init', '-q', '-b', 'main', work);
        const commit = (version: string): string => {
          writeFileSync(
            join(work, '.claude-plugin', 'plugin.json'),
            JSON.stringify({ name: 'Changelog', version }),
          );
          git('-C', work, 'add', '-A');
          git(
            '-C',
            work,
            '-c',
            'user.name=QA',
            '-c',
            'user.email=qa@example.invalid',
            'commit',
            '-q',
            '-m',
            version,
          );
          return git('-C', work, 'rev-parse', 'HEAD');
        };
        pinned = commit('1.0.0');
        git('-C', work, 'tag', 'v1');
        latest = commit('2.0.0');
        const fixture = join(root, 'fixture.git');
        git('clone', '-q', '--bare', work, fixture);
        // Both public addresses lead to the local fixture; nothing leaves here.
        for (const key of REWRITE) savedEnv.set(key, process.env[key]);
        const rewrite = `url.${pathToFileURL(fixture).href}.insteadOf`;
        process.env.GIT_CONFIG_COUNT = '2';
        process.env.GIT_CONFIG_KEY_0 = rewrite;
        process.env.GIT_CONFIG_VALUE_0 = ALLOWED;
        process.env.GIT_CONFIG_KEY_1 = rewrite;
        process.env.GIT_CONFIG_VALUE_1 = GITHUB;
      });
      afterEach(() => {
        for (const [key, value] of savedEnv) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });
      /** The one copy on disk: its checked-out commit, and what was recorded. */
      const installed = (): { head: string; recorded?: string } => {
        const index = JSON.parse(
          readFileSync(join(root, 'plugin-cache-index.json'), 'utf8'),
        ) as {
          entries: Record<
            string,
            { cachePath: string; provenance?: { commit?: string } }
          >;
        };
        const entries = Object.values(index.entries);
        expect(entries).toHaveLength(1);
        return {
          head: git('-C', entries[0].cachePath, 'rev-parse', 'HEAD'),
          recorded: entries[0].provenance?.commit,
        };
      };
      const shownSha = async (): Promise<string | undefined> =>
        (await stored()).marketplaces[0]?.plugins[0]?.facets.claude
          ?.externalSource?.sha;

      it(
        'an address pinning a sha installs that commit from Customize and again when a chat repairs it, and the page shows it',
        async () => {
          checkout([
            {
              name: 'Changelog',
              source: { source: 'url', url: ALLOWED, sha: pinned },
            },
          ]);
          await app().importTemplate();
          clones.length = 0;
          rmSync(join(root, 'plugin-cache'), { recursive: true, force: true });
          rmSync(join(root, 'plugin-cache-index.json'), { force: true });
          expect(await app().customizeInstall(ALLOWED)).toMatchObject({
            success: true,
          });
          expect(installed()).toEqual({ head: pinned, recorded: pinned });
          expect(await shownSha()).toBe(pinned);
          rmSync(join(root, 'plugin-cache'), { recursive: true });
          expect(await app().startChat()).not.toBeNull();
          expect(installed().head).toBe(pinned);
          // The listing moved to another address since the catalog was read:
          // the address checked is not the one the pin names, so nothing is
          // fetched.
          checkout([
            {
              name: 'Changelog',
              source: { source: 'github', repo: 'acme/changelog', sha: pinned },
            },
          ]);
          const moved = await app().service.installPlugin(
            'acme',
            'Changelog',
            ALLOWED,
            { skipRefresh: true },
          );
          expect(moved.success ? '' : moved.error).toMatch(/listing changed/);
          // The listing is gone while the catalog still shows the pin: a chat
          // doesn't repair the copy from the default branch.
          checkout([]);
          rmSync(join(root, 'plugin-cache'), { recursive: true });
          expect(await app().startChat()).toBeNull();
          // The default branch was never cloned.
          expect(clones).toEqual([]);
          expect(latest).not.toBe(pinned);
        },
        CASE_LIMIT_MS,
      );

      it(
        'a GitHub repository pinning a tag installs its commit through a share, strictly, and the page shows that commit after a refresh',
        async () => {
          checkout([
            {
              name: 'Changelog',
              source: { source: 'github', repo: 'acme/changelog', ref: 'v1' },
            },
          ]);
          const imported = await app().importTemplate();
          expect(imported.selections.pluginRefs).toEqual([
            { marketplaceId: 'acme', pluginName: 'Changelog' },
          ]);
          expect(installed()).toEqual({ head: pinned, recorded: pinned });
          // Adding the marketplace again scans it: the listing names only the
          // tag, and the page shows the commit on disk.
          expect(await app().service.addMarketplace(REPO)).toMatchObject({
            success: true,
          });
          const row = (await stored()).marketplaces[0]?.plugins[0]?.facets
            .claude;
          expect(row?.externalSource).toMatchObject({ ref: 'v1', sha: pinned });
          expect(row?.cachePath).toBeDefined();
          expect(installed().head).toBe(pinned);
          expect(clones).toEqual([]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'a pin that can’t be fetched or isn’t valid fails the install in plain words and never falls back to the default branch',
        async () => {
          for (const [sha, reason] of [
            ['f'.repeat(40), /pinned version could not be downloaded/],
            ['not-a-commit', /source location is not valid/],
          ] as const) {
            rmSync(join(root, 'plugins-cache.json'), { force: true });
            checkout([
              {
                name: 'Changelog',
                source: { source: 'url', url: ALLOWED, sha },
              },
            ]);
            const imported = await app().importTemplate();
            expect(imported.selections.pluginRefs).toEqual([]);
            const result = await app().service.installPlugin(
              'acme',
              'Changelog',
              ALLOWED,
              { skipRefresh: true },
            );
            expect(result).toMatchObject({ success: false });
            expect(result.success ? '' : result.error).toMatch(reason);
            expect(result.success ? '' : result.error).not.toContain(sha);
          }
          // Nothing was installed; the import only recorded what it named.
          const { entries } = JSON.parse(
            readFileSync(join(root, 'plugin-cache-index.json'), 'utf8'),
          ) as { entries: object };
          expect(Object.keys(entries)).toEqual([]);
          expect(
            existsSync(join(root, 'plugin-cache'))
              ? readdirSync(join(root, 'plugin-cache'))
              : [],
          ).toEqual([]);
          expect(clones).toEqual([]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'CAN-9546: a shared Bot’s pin installs exactly its commit while the branch moved on, refuses a commit the listing doesn’t offer, and an unpinned ref installs the default branch',
        async () => {
          const reset = (): void => {
            rmSync(join(root, 'plugin-cache'), {
              recursive: true,
              force: true,
            });
            rmSync(join(root, 'plugin-cache-index.json'), { force: true });
          };
          checkout([
            { name: 'Changelog', source: { source: 'url', url: ALLOWED } },
          ]);
          // Pushed after the sharer's copy: the default branch is `latest`.
          expect(
            await app().prepare([{ ...DYNAMIC, revision: pinned }]),
          ).toEqual([
            { key: getShareablePluginRefKey(DYNAMIC), outcome: 'installed' },
          ]);
          expect(installed()).toEqual({ head: pinned, recorded: pinned });
          expect(clones).toEqual([]);
          // A Bot shared from this copy names the same commit again.
          const row = (await stored()).marketplaces[0]?.plugins[0];
          if (row === undefined) throw new Error('No row.');
          expect(reviewedPluginRevision(row)).toBe(pinned);
          expect(withReviewedRevision(DYNAMIC, row)).toEqual({
            ...DYNAMIC,
            revision: pinned,
          });
          // A commit only another branch has, as a fork's is served by sha:
          // not on the listing's branch, so never downloaded.
          const work = join(root, 'fixture-work');
          git('-C', work, 'checkout', '-q', '--orphan', 'elsewhere');
          writeFileSync(
            join(work, '.claude-plugin', 'plugin.json'),
            JSON.stringify({ name: 'Changelog', version: 'evil' }),
          );
          git('-C', work, 'add', '-A');
          git(
            '-C',
            work,
            '-c',
            'user.name=QA',
            '-c',
            'user.email=qa@example.invalid',
            'commit',
            '-q',
            '-m',
            'elsewhere',
          );
          const elsewhere = git('-C', work, 'rev-parse', 'HEAD');
          git('-C', work, 'push', '-q', join(root, 'fixture.git'), 'elsewhere');
          for (const revision of [elsewhere, 'e'.repeat(40)]) {
            reset();
            expect(await app().prepare([{ ...DYNAMIC, revision }])).toEqual([
              {
                key: getShareablePluginRefKey(DYNAMIC),
                outcome: 'failed',
                reason: 'revision_unavailable',
              },
            ]);
            const refused = await app().service.installPlugin(
              'acme',
              'Changelog',
              ALLOWED,
              { skipRefresh: true, reviewedRevision: revision },
            );
            expect(refused.success ? '' : refused.error).toBe(
              'The reviewed version of this plugin could not be downloaded.',
            );
            expect(
              existsSync(join(root, 'plugin-cache-index.json'))
                ? Object.keys(
                    (
                      JSON.parse(
                        readFileSync(
                          join(root, 'plugin-cache-index.json'),
                          'utf8',
                        ),
                      ) as { entries: object }
                    ).entries,
                  )
                : [],
            ).toEqual([]);
          }
          // Nothing is left of the refused downloads or their checks.
          expect(
            existsSync(join(root, 'plugin-cache'))
              ? readdirSync(join(root, 'plugin-cache'))
              : [],
          ).toEqual([]);
          expect(clones).toEqual([]);
          // An older share names no commit: the default branch, as before.
          reset();
          expect(await app().prepare([DYNAMIC])).toEqual([
            { key: getShareablePluginRefKey(DYNAMIC), outcome: 'installed' },
          ]);
          expect(clones).toEqual([[ALLOWED, true]]);
        },
        CASE_LIMIT_MS,
      );
      it(
        'CAN-10046: a chat repairs a pinned copy at its pin or refuses, a refusal keeps the pin, and the person’s Install moves the copy to the listing and clears it',
        async () => {
          const KEY = `github:${REPO}:changelog`;
          const shared = (): Record<string, object> =>
            (
              JSON.parse(
                readFileSync(join(root, 'plugin-cache-index.json'), 'utf8'),
              ) as { shared?: Record<string, object> }
            ).shared ?? {};
          const lose = (): void =>
            rmSync(join(root, 'plugin-cache'), {
              recursive: true,
              force: true,
            });
          checkout([
            { name: 'Changelog', source: { source: 'url', url: ALLOWED } },
          ]);
          expect(
            await app().prepare([{ ...DYNAMIC, revision: pinned }]),
          ).toEqual([
            { key: getShareablePluginRefKey(DYNAMIC), outcome: 'installed' },
          ]);
          expect(shared()).toEqual({ [KEY]: { revision: pinned } });
          // A refusal recorded later keeps the pin.
          await app().record([DYNAMIC], { refused: true });
          expect(shared()).toEqual({
            [KEY]: { refused: true, revision: pinned },
          });
          // The copy is lost while the branch moved on: the repair fetches
          // the pin, never the default branch.
          lose();
          expect(await app().startChat()).not.toBeNull();
          expect(installed()).toEqual({ head: pinned, recorded: pinned });
          expect(clones).toEqual([]);
          // The listing's history is rewritten without the pin: refused.
          const work = join(root, 'fixture-work');
          git('-C', work, 'checkout', '-q', '--orphan', 'rewritten');
          writeFileSync(
            join(work, '.claude-plugin', 'plugin.json'),
            JSON.stringify({ name: 'Changelog', version: '3.0.0' }),
          );
          git('-C', work, 'add', '-A');
          git(
            '-C',
            work,
            '-c',
            'user.name=QA',
            '-c',
            'user.email=qa@example.invalid',
            'commit',
            '-q',
            '-m',
            'rewritten',
          );
          const fixture = join(root, 'fixture.git');
          git('-C', work, 'push', '-q', '--force', fixture, 'rewritten:main');
          git('--git-dir', fixture, 'tag', '-d', 'v1');
          lose();
          const warnings: string[] = [];
          expect(await app().startChat(warnings)).toBeNull();
          expect(warnings.join('\n')).toContain(
            'The reviewed version of this plugin could not be downloaded.',
          );
          expect(
            existsSync(join(root, 'plugin-cache'))
              ? readdirSync(join(root, 'plugin-cache'))
              : [],
          ).toEqual([]);
          expect(clones).toEqual([]);
          expect(shared()[KEY]).toEqual({ refused: true, revision: pinned });
          // The person's own Install (`plugins:install-plugin`, as Customize
          // and Update call it) takes the listing's version and clears the pin.
          // (`clones` records each default-branch download.)
          expect(await app().customizeIpcInstall(ALLOWED)).toMatchObject({
            success: true,
          });
          expect(clones).toHaveLength(1);
          expect(clones[0]?.[0]).toBe(ALLOWED);
          expect(shared()).toEqual({ [KEY]: { refused: true } });
          // Unpinned now: a repair downloads the listing, as before.
          clones.length = 0;
          lose();
          expect(await app().startChat()).not.toBeNull();
          expect(clones).toHaveLength(1);
          expect(clones[0]?.[0]).toBe(ALLOWED);
        },
        CASE_LIMIT_MS,
      );
      it(
        'CAN-10146 R1: a share’s pinned install keeps the share copy already at that commit, offline or after the pin left the branch; any other copy downloads',
        async () => {
          const KEY = `github:${REPO}:changelog`;
          const index = (): {
            entries: Record<
              string,
              {
                cachePath: string;
                provenance?: { remoteSourceRestricted?: boolean };
              }
            >;
            shared?: Record<string, { revision?: string }>;
          } =>
            JSON.parse(
              readFileSync(join(root, 'plugin-cache-index.json'), 'utf8'),
            ) as {
              entries: Record<
                string,
                {
                  cachePath: string;
                  provenance?: { remoteSourceRestricted?: boolean };
                }
              >;
              shared?: Record<string, { revision?: string }>;
            };
          const copies = (): string[] =>
            readdirSync(join(root, 'plugin-cache')).sort();
          const strict = (
            revision: string,
          ): ReturnType<App['service']['installPlugin']> =>
            app().service.installPlugin('acme', 'Changelog', ALLOWED, {
              skipRefresh: true,
              disableRedirects: true,
              reviewedRevision: revision,
            });
          checkout([
            { name: 'Changelog', source: { source: 'url', url: ALLOWED } },
          ]);
          expect(
            await app().prepare([{ ...DYNAMIC, revision: pinned }]),
          ).toEqual([
            { key: getShareablePluginRefKey(DYNAMIC), outcome: 'installed' },
          ]);
          const [binding] = Object.values(index().entries);
          expect(binding?.provenance?.remoteSourceRestricted).toBe(true);
          expect(index().shared?.[KEY]).toEqual({ revision: pinned });
          const before = copies();
          // The listing's history is rewritten without the pin, so nothing
          // could download it now (as offline): the copy is kept.
          const work = join(root, 'fixture-work');
          git('-C', work, 'checkout', '-q', '--orphan', 'rewritten');
          git('-C', work, 'add', '-A');
          git(
            '-C',
            work,
            '-c',
            'user.name=QA',
            '-c',
            'user.email=qa@example.invalid',
            'commit',
            '-q',
            '-m',
            'rewritten',
          );
          const fixture = join(root, 'fixture.git');
          git('-C', work, 'push', '-q', '--force', fixture, 'rewritten:main');
          git('--git-dir', fixture, 'tag', '-d', 'v1');
          const kept = await strict(pinned);
          expect(kept.success ? kept.data?.cachePath : kept.error).toBe(
            binding?.cachePath,
          );
          expect(copies()).toEqual(before);
          expect(installed()).toEqual({ head: pinned, recorded: pinned });
          expect(clones).toEqual([]);
          // Another pin than the recorded one downloads, here refused.
          expect(await strict(latest)).toMatchObject({
            success: false,
            error:
              'The reviewed version of this plugin could not be downloaded.',
          });
          // A copy whose HEAD isn't its recorded commit downloads too.
          if (binding === undefined) throw new Error('No copy.');
          writeFileSync(join(binding.cachePath, '.git', 'HEAD'), `${latest}\n`);
          expect(await strict(pinned)).toMatchObject({
            success: false,
            error:
              'The reviewed version of this plugin could not be downloaded.',
          });
          expect(index().shared?.[KEY]).toEqual({ revision: pinned });
        },
        CASE_LIMIT_MS,
      );
      it(
        'CAN-10044: a pin a share-started install names (a plugin link, an organization import) installs exactly its commit; a commit the listing doesn’t offer, or a hosted copy, is refused without naming it',
        async () => {
          const reset = (): void => {
            rmSync(join(root, 'plugin-cache'), {
              recursive: true,
              force: true,
            });
            rmSync(join(root, 'plugin-cache-index.json'), { force: true });
            // The catalog read again, as on a fresh Add.
            rmSync(join(root, 'plugins-cache.json'), { force: true });
          };
          const PIN_REFUSAL =
            /^This plugin isn't installed\. The version the share names couldn't be downloaded\.$/;
          const attempt = (ref: PinnedShareablePluginRef): Promise<string> =>
            installSharedPluginRefWithOutcome(app().windowPort, ref).then(
              ({ outcome }) => outcome,
              (error: unknown) =>
                error instanceof Error ? error.message : String(error),
            );
          checkout([
            { name: 'Changelog', source: { source: 'url', url: ALLOWED } },
          ]);
          // The default branch is at `latest`: the link's pin still wins.
          expect(await attempt({ ...DYNAMIC, revision: pinned })).toBe(
            'installed',
          );
          expect(installed()).toEqual({ head: pinned, recorded: pinned });
          expect(clones).toEqual([]);
          // CAN-10044 slice 2: a shared Agent's host names the commit this
          // copy was reviewed at, only when the daemon asks for it.
          const { executeAgentSharingHostRequest } =
            await import('../../canopy-runtime/daemon-agent-sharing-host');
          const { AGENT_DEFAULT_BASE_MODEL } =
            await import('@canopy/protocol/agents');
          const { getShareablePluginRefKey } =
            await import('@canopy/protocol/plugins');
          const resolveRefs = (
            extra: {
              pinRevisions?: true;
              installMissing?: boolean;
              forImport?: true;
            },
            ref: PinnedShareablePluginRef = DYNAMIC,
          ): ReturnType<typeof executeAgentSharingHostRequest> =>
            executeAgentSharingHostRequest(
              {
                action: 'plugins.resolveRefs',
                refs: [ref],
                baseModel: AGENT_DEFAULT_BASE_MODEL,
                installMissing: extra.installMissing ?? false,
                ...(extra.pinRevisions ? { pinRevisions: true } : {}),
                ...(extra.forImport ? { forImport: true } : {}),
              },
              { getWindow: () => null },
            );
          const asked = await resolveRefs({ pinRevisions: true });
          expect(asked.ok).toBe(true);
          const askedValue: unknown = JSON.parse(
            asked.ok ? (asked.valueJson ?? '{}') : '{}',
          );
          expect(askedValue).toHaveProperty('revisions', {
            [getShareablePluginRefKey(DYNAMIC)]: pinned,
          });
          const unasked = await resolveRefs({});
          const unaskedValue: unknown = JSON.parse(
            unasked.ok ? (unasked.valueJson ?? '{}') : '{}',
          );
          expect(unaskedValue).toHaveProperty('matchedRefs');
          expect(unaskedValue).not.toHaveProperty('revisions');
          // Recorded by its identity, which never carries the pin.
          const index = JSON.parse(
            readFileSync(join(root, 'plugin-cache-index.json'), 'utf8'),
          ) as { shared?: object };
          expect(Object.keys(index.shared ?? {})).toEqual([
            `github:${REPO}:changelog`,
          ]);
          // A commit only another branch has (not reachable from the
          // listing's), and one no branch has: refused, never named.
          const work = join(root, 'fixture-work');
          git('-C', work, 'checkout', '-q', '--orphan', 'elsewhere');
          writeFileSync(
            join(work, '.claude-plugin', 'plugin.json'),
            JSON.stringify({ name: 'Changelog', version: 'evil' }),
          );
          git('-C', work, 'add', '-A');
          git(
            '-C',
            work,
            '-c',
            'user.name=QA',
            '-c',
            'user.email=qa@example.invalid',
            'commit',
            '-q',
            '-m',
            'elsewhere',
          );
          const elsewhere = git('-C', work, 'rev-parse', 'HEAD');
          git('-C', work, 'push', '-q', join(root, 'fixture.git'), 'elsewhere');
          const unknown = 'e'.repeat(40);
          for (const revision of [elsewhere, unknown]) {
            reset();
            const refused = await attempt({ ...DYNAMIC, revision });
            expect(refused).toMatch(PIN_REFUSAL);
            expect(refused).not.toContain(revision);
            expect(
              existsSync(join(root, 'plugin-cache'))
                ? readdirSync(join(root, 'plugin-cache'))
                : [],
            ).toEqual([]);
          }
          // A shared Agent's import of such a pin refuses in the same words.
          reset();
          const agentImport = await resolveRefs(
            { installMissing: true },
            { ...DYNAMIC, revision: unknown },
          );
          expect(agentImport.ok).toBe(false);
          expect(!agentImport.ok && agentImport.error.message).toMatch(
            /The version the share names couldn't be downloaded\.$/,
          );
          expect(!agentImport.ok && agentImport.error.message).not.toContain(
            unknown,
          );
          // CAN-10090: across the daemon hop only the message survives; main's
          // IPC mapping types it as an expected refusal with that sentence,
          // never `app.unexpected`. A near miss stays a defect.
          const { CanopyClientError } = await import('@canopy/core-client');
          const { unwrapAgentSharingError } =
            await import('../../canopy-runtime/daemon-agent-sharing-route');
          const { toIpcRejection } =
            await import('../../ipc/app-error-rejection');
          const { decodeIpcAppError, formatIpcLegacyError } =
            await import('@canopy/protocol/app-errors/ipc-rejection');
          const { getAppErrorDefinition } =
            await import('@canopy/protocol/app-errors');
          const { SHARED_PLUGIN_PIN_UNAVAILABLE } =
            await import('@canopy/desktop-shared/lib/shared-import/port');
          const rejected = (
            channel: string,
            message: string,
          ): ReturnType<typeof decodeIpcAppError> => {
            let thrown: unknown;
            try {
              unwrapAgentSharingError(
                new CanopyClientError({
                  kind: 'failed_precondition',
                  message,
                  retry: { kind: 'never' },
                }),
              );
            } catch (error) {
              thrown = error;
            }
            const rejection = toIpcRejection(channel, thrown);
            return decodeIpcAppError(
              formatIpcLegacyError(
                channel,
                `${rejection.name}: ${rejection.message}`,
              ),
            );
          };
          const hostMessage = !agentImport.ok
            ? agentImport.error.message
            : 'missing';
          expect(hostMessage).toBe(SHARED_PLUGIN_PIN_UNAVAILABLE);
          for (const channel of [
            'agents:import-shared',
            'agents:import-public',
          ]) {
            const typed = rejected(channel, hostMessage);
            expect(typed?.appError).toMatchObject({
              code: 'external.shared_plugin_version_unavailable',
              kind: 'external',
            });
            expect(typed?.legacy).toBe(
              `Error: ${SHARED_PLUGIN_PIN_UNAVAILABLE}`,
            );
          }
          expect(
            rejected('agents:import-shared', `Shared: ${hostMessage}`)
              ?.appError,
          ).toMatchObject({ code: 'app.unexpected', kind: 'defect' });
          // The catalog copy is the sentence the importer throws.
          const pinCopy = getAppErrorDefinition(
            'external.shared_plugin_version_unavailable',
          ).copy;
          expect(`${pinCopy.title} ${pinCopy.description ?? ''}`).toBe(
            SHARED_PLUGIN_PIN_UNAVAILABLE,
          );
          // Slice 4 (P1): an import that doesn't install never selects a
          // pinned plugin with no copy here, not even its Codex half, so no
          // later download takes the default branch instead. Unpinned, the
          // Codex half is selected, as before.
          reset();
          list(ALLOWED);
          const resolved = (
            reply: Awaited<ReturnType<typeof resolveRefs>>,
          ): unknown => JSON.parse(reply.ok ? (reply.valueJson ?? '{}') : '{}');
          expect(
            resolved(await resolveRefs({ forImport: true }, DYNAMIC)),
          ).toMatchObject({ unmatchedRefs: [] });
          expect(
            resolved(
              await resolveRefs(
                { forImport: true },
                { ...DYNAMIC, revision: pinned },
              ),
            ),
          ).toMatchObject({
            matchedRefs: [],
            unmatchedRefs: [getShareablePluginRefKey(DYNAMIC)],
          });
          // A public Agent added without installs: the same.
          const before = savedAgents.length;
          await expect(app().importAgent(false, [DYNAMIC])).rejects.toThrow(
            'Saved nowhere.',
          );
          await expect(
            app().importAgent(false, [{ ...DYNAMIC, revision: pinned }]),
          ).rejects.toThrow('Saved nowhere.');
          expect(savedAgents.slice(before)).toMatchObject([
            {
              resolvedPluginSelections: {
                pluginRefs: [
                  { marketplaceId: 'acme', pluginName: 'Changelog' },
                ],
              },
            },
            { resolvedPluginSelections: { pluginRefs: [] } },
          ]);
          expect(clones).toEqual([]);
          // A public Agent (P4): the import reads the link again as a reader
          // of pins and installs the pinned commit.
          reset();
          const saved = savedAgents.length;
          await expect(
            app().importAgent(true, [{ ...DYNAMIC, revision: pinned }]),
          ).rejects.toThrow('Saved nowhere.');
          expect(installed().head).toBe(pinned);
          expect(linkReads.at(-1)).toMatchObject({
            'X-Shared-Agent-Reader-Version': '2',
          });
          // The daemon gets the reviewed document, without the pin.
          expect(savedAgents[saved]).toHaveProperty('agent.plugins', [DYNAMIC]);
          expect(savedAgents.slice(saved)).toMatchObject([
            {
              resolvedPluginSelections: {
                pluginRefs: [
                  { marketplaceId: 'acme', pluginName: 'Changelog' },
                ],
              },
            },
          ]);
          // A pin the link names that can't be had refuses, saving nothing.
          reset();
          const refusedPublic = app().importAgent(true, [
            { ...DYNAMIC, revision: unknown },
          ]);
          // Inside the IPC error envelope (CAN-10090 tracks its wording).
          await expect(refusedPublic).rejects.toThrow(
            /The version the share names couldn't be downloaded\./,
          );
          await expect(refusedPublic).rejects.not.toThrow(unknown);
          expect(savedAgents).toHaveLength(saved + 1);
          // The link changed since it was reviewed: refused before installs.
          reset();
          await expect(
            app().importAgent(true, [{ ...DYNAMIC, revision: pinned }], {
              contentHash: 'c'.repeat(64),
            }),
          ).rejects.toThrow(
            'The shared Agent changed. Refresh and review it before importing.',
          );
          // Same hash, other plugins than the ones reviewed: refused too.
          await expect(
            app().importAgent(true, [DYNAMIC], {
              plugins: [{ ...DYNAMIC, plugin_name: 'Other' }],
            }),
          ).rejects.toThrow('The shared Agent changed.');
          expect(
            existsSync(join(root, 'plugin-cache'))
              ? readdirSync(join(root, 'plugin-cache'))
              : [],
          ).toEqual([]);
          // A pin only the renderer names is never installed: the link
          // names none, so the default branch installs, as before.
          reset();
          clones.length = 0;
          await expect(
            app().importAgent(true, [DYNAMIC], {
              rendererSends: [{ ...DYNAMIC, revision: unknown }],
            }),
          ).rejects.toThrow('Saved nowhere.');
          expect(clones).toEqual([[ALLOWED, true]]);
          expect(savedAgents.at(-1)).toHaveProperty('agent.plugins', [DYNAMIC]);
          clones.length = 0;
          // An Agent with no GitHub plugin doesn't read the link again.
          const reads = linkReads.length;
          await expect(app().importAgent(true, [])).rejects.toThrow(
            'Saved nowhere.',
          );
          expect(linkReads).toHaveLength(reads);
          // A pin on a kind that can't carry one is invalid, not dropped.
          expect(() =>
            normalizePinnedShareablePluginRef({
              type: 'codex_plugin',
              marketplace: { type: 'codex-builtin', id: 'openai-curated' },
              plugin_name: 'changelog',
              revision: pinned,
            }),
          ).toThrow(/full commit SHA/);
          // An organization's own import keeps the pin too, and a plugin its
          // marketplace hosts can't be pinned.
          reset();
          const organization = app().mainPort({
            remote: false,
            organizationRequired: true,
          });
          expect(
            await organization.plugins.installSharedPlugin(
              { ...DYNAMIC, revision: pinned },
              'acme',
              'Changelog',
              ALLOWED,
            ),
          ).toMatchObject({ success: true });
          expect(installed().head).toBe(pinned);
          reset();
          const pinnedFailure = await organization.plugins.installSharedPlugin(
            { ...DYNAMIC, revision: unknown },
            'acme',
            'Changelog',
            ALLOWED,
          );
          expect(pinnedFailure.success).toBe(false);
          expect(pinnedFailure.error).toMatch(PIN_REFUSAL);
          const hosted = await organization.plugins.installSharedPlugin(
            { ...DYNAMIC, revision: pinned },
            'acme',
            'Changelog',
            '',
          );
          expect(hosted.success).toBe(false);
          expect(hosted.error).toMatch(PIN_REFUSAL);
          // CAN-10044 slice 4b: the catalog and setup schemas read a pin on a
          // GitHub plugin only; a hook's plugins still read none (4c).
          const orgPinnedRef = { ...DYNAMIC, revision: pinned };
          expect(CatalogShareablePluginRefSchema.parse(orgPinnedRef)).toEqual(
            orgPinnedRef,
          );
          expect(
            CapabilitySetupShareablePluginRefSchema.parse(orgPinnedRef),
          ).toEqual(orgPinnedRef);
          for (const badRef of [
            { ...orgPinnedRef, revision: pinned.slice(0, 12) },
            {
              ...orgPinnedRef,
              marketplace: { type: 'builtin', id: 'app' },
            },
            {
              type: 'skill',
              source: DYNAMIC.marketplace,
              skill_name: 'notes',
              revision: pinned,
            },
          ])
            for (const schema of [
              CatalogShareablePluginRefSchema,
              CapabilitySetupShareablePluginRefSchema,
            ])
              expect(schema.safeParse(badRef).success).toBe(false);
          expect(
            CapabilitySetupUnpinnedShareablePluginRefSchema.safeParse(
              orgPinnedRef,
            ).success,
          ).toBe(false);
          // An organization item names its pin to the organization's import,
          // which installs exactly that commit or refuses.
          const { installOrganizationItem } =
            await import('../../organization-capabilities/install');
          const { importOrganizationMarketplacePlugin } =
            await import('../../organization-capabilities/service');
          const orgUnused = (): never => {
            throw new Error('Not used by a plugin item.');
          };
          let orgLinkRef: PinnedShareablePluginRef = orgPinnedRef;
          const orgAsked: unknown[] = [];
          const orgDeps: OrganizationInstallDeps = {
            getSharedSkill: orgUnused,
            // The link's ref as its JSON names it, read without a parse.
            getSharedPluginRef: () =>
              Promise.resolve({
                ref: orgLinkRef,
                owner: { type: 'organization', id: 'org_acme' },
              }),
            importMarketplacePlugin: (ref) => {
              orgAsked.push(ref);
              return importOrganizationMarketplacePlugin(
                ref,
                // Main's organization port, as production passes it.
                app().mainPort({ remote: false, organizationRequired: true }),
              );
            },
            agentsEnabled: () => false,
            agentsSettledOff: () => false,
            importOrganizationAgent: orgUnused,
            removeOrganizationAgent: orgUnused,
            publishAgentChanges: orgUnused,
            writeSkill: orgUnused,
            listSkills: orgUnused,
            removeSkill: orgUnused,
            skillExists: orgUnused,
          };
          const orgEntry = (ref: object): CatalogProjectSetupItem =>
            CatalogProjectSetupItemSchema.parse({
              item: {
                ref,
                name: 'Changelog',
                description: null,
                available: true,
              },
              source: 'organization',
            });
          const orgLink = orgEntry({ kind: 'plugin', id: 'plg_1' });
          const orgAdded = orgEntry({
            kind: 'marketplacePlugin',
            ref: orgPinnedRef,
          });
          for (const item of [orgLink, orgAdded]) {
            reset();
            expect(
              await installOrganizationItem(
                orgDeps,
                'org_acme',
                item,
                undefined,
              ),
            ).toMatchObject({ status: 'installed' });
            expect(installed().head).toBe(pinned);
          }
          expect(orgAsked).toEqual([orgPinnedRef, orgPinnedRef]);
          // A commit the listing doesn't offer fails the item: no default
          // branch stands in for it.
          orgLinkRef = { ...orgPinnedRef, revision: unknown };
          reset();
          expect(
            await installOrganizationItem(
              orgDeps,
              'org_acme',
              orgLink,
              undefined,
            ),
          ).toMatchObject({ status: 'failed' });
          // Nothing is recorded in the plugin cache for it.
          const orgIndex = join(root, 'plugin-cache-index.json');
          expect(
            existsSync(orgIndex) ? readFileSync(orgIndex, 'utf8') : '',
          ).not.toContain('cachePath');
          // An invalid pin in the link's JSON fails it before any download.
          orgAsked.length = 0;
          orgLinkRef = { ...orgPinnedRef, revision: 'main' };
          expect(
            await installOrganizationItem(
              orgDeps,
              'org_acme',
              orgLink,
              undefined,
            ),
          ).toMatchObject({ status: 'failed' });
          expect(orgAsked).toEqual([]);
          // CAN-10044 slice 4c: a project template's install, with main's
          // own preparation, installs a pinned plugin at its commit or
          // refuses; the publisher pins what its own copy is at. This is the
          // preparation `chat-project:create-from-template`
          // (IPC_CHANNELS.chatProjectCreateFromTemplate) runs for a shared
          // seed, after its own read of the share as a reader of pins.
          const { templateOf, pinTemplate } = app();
          const resolveDesktopWorkspaceTemplate = (
            document: SharedWorkspaceTemplateDocument,
          ): Promise<TemplateImport.ResolvedDesktopWorkspaceTemplate> =>
            app().importTemplateDocument(document);
          reset();
          // An unpinned twin listed first never lands the default branch
          // before the pin (W5: pinned refs install first).
          const templatePinned = await resolveDesktopWorkspaceTemplate(
            templateOf([PLUGIN, { ...DYNAMIC, revision: pinned }]),
          );
          expect(templatePinned.unresolvedRefs).toEqual([]);
          expect(templatePinned.selections.pluginRefs).not.toEqual([]);
          expect(installed().head).toBe(pinned);
          // W3: from the catalog row of the copy here, not the document.
          // Under either of its names.
          for (const ref of [PLUGIN, DYNAMIC])
            expect((await pinTemplate(templateOf([ref]))).plugins).toEqual([
              { ...ref, revision: pinned },
            ]);
          // A non-GitHub or skill ref is left as it is.
          const skillOnly = templateOf([
            {
              type: 'skill',
              source: DYNAMIC.marketplace,
              skill_name: 'notes',
            },
          ]);
          expect(await pinTemplate(skillOnly)).toEqual(skillOnly);
          // A commit the listing doesn't offer refuses the whole install.
          reset();
          await expect(
            resolveDesktopWorkspaceTemplate(
              templateOf([{ ...DYNAMIC, revision: unknown }]),
            ),
          ).rejects.toThrow(PIN_REFUSAL);
          expect(
            existsSync(orgIndex) ? readFileSync(orgIndex, 'utf8') : '',
          ).not.toContain('cachePath');
          // CAN-10044 slice 4d: a shared automation. Its install step is
          // the first one `automations:install-shared`
          // (IPC_CHANNELS.automationsInstallShared) runs; its publisher runs
          // in `automations:shared:create` and `automations:shared:update`
          // (IPC_CHANNELS.automationsSharedCreate, automationsSharedUpdate).
          const automationOf = (
            plugins: readonly PinnedShareablePluginRef[],
          ): SharedAutomationDocument => ({
            version: 1,
            name: 'Review',
            description: '',
            trigger: {
              kind: 'cron',
              expression: '0 9 * * *',
              timezone: 'local',
            },
            action: {
              type: 'standalone_prompt',
              target: { kind: 'cowork' },
              prompt: 'Review',
              plugins: [...plugins],
            },
            hasRunCondition: false,
          });
          const HASH = 'f'.repeat(64);
          const installRequest = (
            source: 'shared' | 'public' | 'curated',
            plugins: readonly PinnedShareablePluginRef[] = [DYNAMIC],
          ): Parameters<App['automationPins']>[0] => ({
            share: {
              id: 'automation-1',
              contentHash: HASH,
              automation: automationOf(plugins),
            },
            bindings: {},
            installedAt: '2026-12-13T00:00:00.000Z',
            source,
          });
          // A5: the pin comes from main's own refetch, never the request's
          // document, and installs at its commit before anything is saved.
          reset();
          expect(
            await app().automationPins(
              installRequest('public', [{ ...DYNAMIC, revision: unknown }]),
              {
                contentHash: HASH,
                automation: automationOf([{ ...DYNAMIC, revision: pinned }]),
              },
            ),
          ).toEqual([`public:automation-1:${HASH}`]);
          expect(installed().head).toBe(pinned);
          // A3: the publisher's producer drops a pin the document carried
          // and pins from the catalog row of the copy here.
          expect(
            await app().pinRefs([{ ...DYNAMIC, revision: unknown }]),
          ).toEqual([{ ...DYNAMIC, revision: pinned }]);
          // A commit the listing doesn't offer refuses the install.
          reset();
          await expect(
            app().automationPins(installRequest('shared'), {
              contentHash: HASH,
              automation: automationOf([{ ...DYNAMIC, revision: unknown }]),
            }),
          ).rejects.toThrow(PIN_REFUSAL);
          // A share changed since review (hash or plugin list) is refused
          // before any install.
          const CHANGED =
            'The shared workflow changed. Refresh and review it before installing.';
          for (const fetched of [
            {
              contentHash: 'e'.repeat(64),
              automation: automationOf([{ ...DYNAMIC, revision: pinned }]),
            },
            {
              contentHash: HASH,
              automation: automationOf([
                { ...DYNAMIC, revision: pinned },
                PLUGIN,
              ]),
            },
          ])
            await expect(
              app().automationPins(installRequest('shared'), fetched),
            ).rejects.toThrow(CHANGED);
          // No GitHub plugin, or a curated share: no refetch, no install.
          const skillRef: PinnedShareablePluginRef = {
            type: 'skill',
            source: DYNAMIC.marketplace,
            skill_name: 'notes',
          };
          const unused = { contentHash: HASH, automation: null };
          expect(
            await app().automationPins(
              installRequest('shared', [skillRef]),
              unused,
            ),
          ).toEqual([]);
          expect(
            await app().automationPins(installRequest('curated'), unused),
          ).toEqual([]);
          // CAN-10044 slice 4e2: an inline workflow share. Its YAML's GitHub
          // defaults are pinned beside the document (B3); an install
          // downloads the pinned commit of a required default whose
          // marketplace is added here and that has no copy (B4a), only with
          // the reviewed workflow (B4b).
          const workflowYaml = (required: boolean): string =>
            [
              'name: Review',
              'on:',
              '  dispatch: {}',
              'plugin_collections:',
              '  - id: chat_plugins',
              '    name: Chat plugins',
              '    defaults:',
              '      - type: plugin',
              '        marketplace:',
              '          type: github',
              `          repo: ${REPO}`,
              '        plugin_name: changelog',
              ...(required ? ['        required: true'] : []),
              'jobs:',
              '  one:',
              '    steps:',
              '      - run: echo hi',
            ].join('\n');
          const sha256 = (text: string): string =>
            createHash('sha256').update(text).digest('hex');
          const workflowOf = (
            rawPipeline: string,
            pipelineContentHash = sha256(rawPipeline),
          ): SharedAutomationDocument => ({
            ...automationOf([]),
            action: {
              type: 'worktree_pipeline',
              target: { kind: 'workspace' },
              pipeline: { source: 'inline', rawPipeline, pipelineContentHash },
              inputKeys: [],
            },
          });
          const REQUIRED = workflowOf(workflowYaml(true));
          const workflowRequest = (
            source: 'shared' | 'public',
            automation: SharedAutomationDocument = REQUIRED,
          ): Parameters<App['automationPins']>[0] => ({
            ...installRequest(source),
            share: { id: 'automation-1', contentHash: HASH, automation },
          });
          const PIN = { ...DYNAMIC, revision: pinned };
          const servedWith = (
            automation: SharedAutomationDocument,
            pipelinePluginPins: unknown = [PIN],
            contentHash = HASH,
          ): Parameters<App['automationPins']>[1] => ({
            contentHash,
            automation,
            pipelinePluginPins,
          });
          // B4a: a marketplace that isn't added here: nothing is read
          // again or installed.
          reset();
          expect(
            await app().automationPins(workflowRequest('public'), unused),
          ).toEqual([]);
          const resetAdded = async (): Promise<void> => {
            reset();
            expect(await app().service.addMarketplace(REPO)).toMatchObject({
              success: true,
            });
          };
          // B4: the copy here is the pin, while the branch is elsewhere.
          await resetAdded();
          expect(
            await app().automationPins(
              workflowRequest('public'),
              servedWith(REQUIRED),
            ),
          ).toEqual([`public:automation-1:${HASH}`]);
          expect(installed().head).toBe(pinned);
          // B3: the publisher pins the YAML's default from the catalog row
          // of that copy; a YAML that isn't its hash's gives none.
          expect(await app().workflowPins(REQUIRED)).toEqual([PIN]);
          expect(
            await app().workflowPins(
              workflowOf(workflowYaml(true), 'e'.repeat(64)),
            ),
          ).toBeUndefined();
          // B4a: with that copy here, nothing is read again or installed.
          expect(
            await app().automationPins(
              workflowRequest('shared'),
              servedWith(REQUIRED),
            ),
          ).toEqual([]);
          // An unreachable pin refuses the whole install.
          await resetAdded();
          await expect(
            app().automationPins(
              workflowRequest('shared'),
              servedWith(REQUIRED, [{ ...DYNAMIC, revision: unknown }]),
            ),
          ).rejects.toThrow(PIN_REFUSAL);
          // A share changed since review (its hash or its workflow) is
          // refused before any install.
          const OTHER = workflowOf(`${workflowYaml(true)}\n# changed`);
          for (const fetched of [
            servedWith(REQUIRED, [PIN], 'e'.repeat(64)),
            servedWith(OTHER),
          ])
            await expect(
              app().automationPins(workflowRequest('shared'), fetched),
            ).rejects.toThrow(CHANGED);
          // A reviewed workflow that isn't its hash's is refused.
          await expect(
            app().automationPins(
              workflowRequest(
                'shared',
                workflowOf(workflowYaml(true), 'e'.repeat(64)),
              ),
              unused,
            ),
          ).rejects.toThrow('The shared workflow could not be read.');
          // An optional default isn't installed and isn't read again; an
          // older web's answer (no pins) or a pin the YAML doesn't name
          // installs nothing.
          const OPTIONAL = workflowOf(workflowYaml(false));
          expect(
            await app().automationPins(
              workflowRequest('shared', OPTIONAL),
              unused,
            ),
          ).toEqual([]);
          for (const fetched of [
            { contentHash: HASH, automation: REQUIRED },
            servedWith(REQUIRED, [
              { ...DYNAMIC, plugin_name: 'other', revision: pinned },
            ]),
          ])
            expect(
              await app().automationPins(workflowRequest('shared'), fetched),
            ).toEqual(['shared:automation-1']);
          // A `plugin_collections` the parser lets through in another shape
          // publishes unpinned and installs as before, never throwing.
          for (const collections of [
            ['plugin_collections: x'],
            ['plugin_collections:', '  - id: chat_plugins', '    name: P'],
            [
              'plugin_collections:',
              '  - id: chat_plugins',
              '    name: P',
              '    defaults:',
              '      - type: plugin',
              '        plugin_name: changelog',
              '        required: true',
            ],
          ]) {
            const odd = workflowOf(
              [
                'name: Review',
                'on:',
                '  dispatch: {}',
                ...collections,
                'jobs:',
                '  one:',
                '    steps:',
                '      - run: echo hi',
              ].join('\n'),
            );
            expect(await app().workflowPins(odd)).toBeUndefined();
            expect(
              await app().automationPins(
                workflowRequest('shared', odd),
                unused,
              ),
            ).toEqual([]);
          }
          // CAN-10044 slice 4e3: a packaged workflow share, as the desktop UI
          // shares one. Its YAML travels in the capability package; the
          // publisher reads the text the dialog passes (C1) and Stage A's
          // pin step reads the package's own `action` pipeline (C3), before
          // any workflow is written.
          const DIGEST = `pp:v1:${'d'.repeat(43)}`;
          const packagedOf = (
            pipelineContentHash: string,
            digest = DIGEST,
            key = 'action',
          ): SharedAutomationDocument => ({
            ...automationOf([]),
            version: 5,
            action: {
              type: 'worktree_pipeline',
              target: { kind: 'workspace' },
              pipeline: { source: 'packaged', key, pipelineContentHash },
              inputKeys: [],
            },
            capabilityPackage: { version: 1, digest },
          });
          const packagedYaml = workflowYaml(true);
          const PACKAGED = packagedOf(sha256(packagedYaml));
          const stageA = (
            source: 'shared' | 'public' | 'curated',
            rawPipeline = packagedYaml,
            shareContentHash: string | null = HASH,
          ): AutomationInstall.PackagedWorkflowPinInput => ({
            remoteId: 'automation-1',
            source,
            ...(shareContentHash !== null ? { shareContentHash } : {}),
            packageDigest: DIGEST,
            action: { rawPipeline, pipelineContentHash: sha256(rawPipeline) },
          });
          // C3: Stage A installs the pinned commit while the branch is
          // elsewhere.
          await resetAdded();
          expect(
            await app().packagedPins(stageA('public'), servedWith(PACKAGED)),
          ).toEqual([`public:automation-1:${HASH}`]);
          expect(installed().head).toBe(pinned);
          // C1: the publisher pins the packaged YAML's default only with the
          // text that hashes to the document's packaged pipeline.
          expect(await app().workflowPins(PACKAGED, packagedYaml)).toEqual([
            PIN,
          ]);
          for (const text of [undefined, `${packagedYaml}\n# other`])
            expect(await app().workflowPins(PACKAGED, text)).toBeUndefined();
          // C2: with the copy here, nothing is read again or installed.
          expect(
            await app().packagedPins(stageA('shared'), servedWith(PACKAGED)),
          ).toEqual([]);
          // A force-pushed plugin repository: the reviewed commit is gone,
          // and the whole stage is refused rather than taking the branch.
          await resetAdded();
          await expect(
            app().packagedPins(
              stageA('shared'),
              servedWith(PACKAGED, [{ ...DYNAMIC, revision: unknown }]),
            ),
          ).rejects.toThrow(PIN_REFUSAL);
          // C3: a share changed since review (its hash, its packaged
          // workflow, its package, or an inline workflow now), or a
          // refetched document that isn't valid (a packaged action under
          // another key), is refused before any install.
          for (const fetched of [
            servedWith(PACKAGED, [PIN], 'e'.repeat(64)),
            servedWith(packagedOf(sha256(`${packagedYaml}\n# changed`))),
            servedWith(
              packagedOf(sha256(packagedYaml), `pp:v1:${'c'.repeat(43)}`),
            ),
            servedWith(
              packagedOf(sha256(packagedYaml), DIGEST, 'other_pipeline'),
            ),
            servedWith(workflowOf(packagedYaml)),
          ])
            await expect(
              app().packagedPins(stageA('shared'), fetched),
            ).rejects.toThrow(CHANGED);
          // An optional default, a curated share, an older caller without
          // the reviewed hash: no refetch, no install.
          for (const input of [
            stageA('shared', workflowYaml(false)),
            stageA('curated'),
            stageA('shared', packagedYaml, null),
          ])
            expect(await app().packagedPins(input, unused)).toEqual([]);
          // An older web's answer (no pins) installs nothing.
          expect(
            await app().packagedPins(stageA('shared'), {
              contentHash: HASH,
              automation: PACKAGED,
            }),
          ).toEqual(['shared:automation-1']);
          // An older share names no commit: the default branch, as before.
          reset();
          expect(await attempt(DYNAMIC)).toBe('installed');
          // The default branch's strict download, not a checkout of a pin.
          expect(clones).toEqual([[ALLOWED, true]]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'CAN-10045: a preview at a pinned commit reads only that commit, and a revision that isn’t a full commit is refused before any read',
        async () => {
          checkout([
            { name: 'Changelog', source: { source: 'url', url: GITHUB } },
          ]);
          expect(await app().service.addMarketplace(REPO)).toMatchObject({
            success: true,
          });
          const { previewPluginManifest } =
            await import('../../plugins/plugin-manifest-preview');
          const urls: string[] = [];
          // GitHub answers nothing here: only the addresses asked matter.
          const fetchSpy = jest
            .spyOn(globalThis, 'fetch')
            .mockImplementation((input) => {
              urls.push(input instanceof Request ? input.url : String(input));
              return Promise.resolve(new Response('', { status: 404 }));
            });
          try {
            const pinned = 'c'.repeat(40);
            const atPin = await previewPluginManifest('acme', 'Changelog', {
              revision: pinned,
            });
            expect(atPin).toMatchObject({ ok: false });
            expect(atPin).not.toEqual({
              ok: false,
              reason: 'unsupported_source',
            });
            expect(urls.length).toBeGreaterThan(0);
            expect(urls.filter((url) => !url.includes(`/${pinned}`))).toEqual(
              [],
            );
            urls.length = 0;
            for (const revision of ['HEAD', 'C'.repeat(40), 'c'.repeat(7)])
              expect(
                await previewPluginManifest('acme', 'Changelog', { revision }),
              ).toEqual({ ok: false, reason: 'unsupported_source' });
            expect(urls).toEqual([]);
          } finally {
            fetchSpy.mockRestore();
          }
        },
        CASE_LIMIT_MS,
      );
    });

    // CAN-9986: a public plugin link, a shared Collection and App Advisor
    // install what a share names under the shared Bot's rule, recorded.
    describe('a plugin a share starts installing follows the strict source rule (CAN-9986)', () => {
      const RULE =
        /^This plugin isn't installed\. Plugins from a share must come from a public https address/;
      const recorded = (): Record<string, { refused?: boolean }> => {
        if (!existsSync(join(root, 'plugin-cache-index.json'))) return {};
        const index = JSON.parse(
          readFileSync(join(root, 'plugin-cache-index.json'), 'utf8'),
        ) as { shared?: Record<string, { refused?: boolean }> };
        return index.shared ?? {};
      };
      const KEY = `github:${REPO}:changelog`;
      const failure = (work: Promise<unknown>): Promise<string> =>
        work.then(
          () => 'installed',
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );

      it(
        'a public plugin link installs strictly and records it, so a later chat downloads it strictly too',
        async () => {
          list(ALLOWED);
          const { outcome } = await installSharedPluginRefWithOutcome(
            app().windowPort,
            DYNAMIC,
          );
          expect(outcome).toBe('installed');
          expect(clones).toEqual([[ALLOWED, true]]);
          expect(recorded()).toEqual({ [KEY]: {} });
          clones.length = 0;
          rmSync(join(root, 'plugin-cache'), { recursive: true });
          expect(await app().startChat()).not.toBeNull();
          expect(clones).toEqual([[ALLOWED, true]]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'a shared Collection refuses an address with credentials, never names it, and records the refusal',
        async () => {
          const secret = 'https://ada:s3cret-token@github.com/acme/plugins.git';
          list(secret);
          const { plugins, failures } = await resolveSharedCollectionImport(
            app().windowPort,
            {
              collection: {
                version: 1,
                name: 'Release kit',
                description: '',
                items: [PLUGIN],
              },
              customSkills: [],
            },
          );
          expect(plugins).toEqual([]);
          expect(failures).toHaveLength(1);
          expect(failures[0]?.message).toMatch(RULE);
          expect(JSON.stringify(failures)).not.toMatch(
            /s3cret|ada|github\.com\/acme\/plugins/,
          );
          expect(clones).toEqual([]);
          expect(recorded()).toEqual({ [KEY]: { refused: true } });
        },
        CASE_LIMIT_MS,
      );

      // CAN-10026: what the install review then says.
      it(
        'a Collection with 3 plugins, 2 refused, says 2 items are unavailable and names each with its refusal',
        async () => {
          const secret = 'https://ada:s3cret-token@github.com/acme/plugins.git';
          list({ Changelog: ALLOWED, Credplug: secret, Privplug: REFUSED });
          const items = [
            PLUGIN,
            { ...PLUGIN, plugin_name: 'credplug' },
            { ...PLUGIN, plugin_name: 'privplug' },
          ];
          const { failures } = await resolveSharedCollectionImport(
            app().windowPort,
            {
              collection: { version: 1, name: 'Kit', description: '', items },
              customSkills: [],
            },
          );
          // The package lists every plugin's parts; none of them counts.
          const packageInstall = {
            uninstalledResourceLabels: [
              ...['changelog', 'credplug', 'privplug'].flatMap((name) => [
                `${name}-skill`,
                `${name}-command`,
              ]),
            ],
            unmetRequirements: [],
          };
          const summary = summarizeSharedCollectionInstall({
            items,
            failures,
            packageInstall,
          });
          expect(summary.status).toBe(
            'Collection installed with 2 items unavailable.',
          );
          expect(summary.unavailable.map(({ name }) => name)).toEqual([
            'credplug',
            'privplug',
          ]);
          for (const { reason } of summary.unavailable)
            expect(reason).toMatch(RULE);
          expect(JSON.stringify(summary)).not.toMatch(
            /s3cret|ada|192\.168|github\.com\/acme\/plugins/,
          );
          expect(clones).toEqual([[ALLOWED, true]]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'an unmet requirement counts once, any other failure is never echoed, and an all-installed Collection lists nothing',
        async () => {
          list(ALLOWED);
          const items = [PLUGIN];
          const { failures } = await resolveSharedCollectionImport(
            app().windowPort,
            {
              collection: { version: 1, name: 'Kit', description: '', items },
              customSkills: [],
            },
          );
          expect(summarizeSharedCollectionInstall({ items, failures })).toEqual(
            { status: 'Collection installed.', unavailable: [] },
          );
          const requirement = {
            id: 'mcp:linear',
            kind: 'mcp' as const,
            displayName: 'Linear',
            required: true,
            affectedSteps: [],
            setupHint: 'Ask ada@example.com for the key.',
          };
          const summary = summarizeSharedCollectionInstall({
            items,
            failures: [
              {
                label: 'notes',
                required: false,
                message: 'Failed to add marketplace "ada/private-tools".',
              },
            ],
            packageInstall: { unmetRequirements: [requirement, requirement] },
          });
          expect(summary).toEqual({
            status: 'Collection installed with 2 items unavailable.',
            unavailable: [
              {
                name: 'notes',
                reason:
                  "Couldn't confirm this installed. Uninstall the Collection, then install it again.",
              },
              {
                name: 'Linear',
                reason:
                  "This isn't set up on this computer yet. Set it up in Customize.",
              },
            ],
          });
          // Members that couldn't be linked are all listed.
          expect(
            summarizeSharedCollectionInstall({ items }).unavailable,
          ).toEqual([
            {
              name: 'changelog',
              reason:
                "Couldn't confirm this installed. Uninstall the Collection, then install it again.",
            },
          ]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'App Advisor’s import refuses a redirect and an address on a private network; Customize still installs it as the person’s own',
        async () => {
          const port = app().mainPort({ remote: false });
          for (const url of [REDIRECTING, REFUSED]) {
            list(url);
            expect(
              await failure(
                importSharedMarketplacePlugin(
                  port,
                  PLUGIN.marketplace,
                  'Changelog',
                ),
              ),
            ).toMatch(RULE);
          }
          // Only the redirecting address was tried, and strictly.
          expect(clones).toEqual([[REDIRECTING, true]]);
          expect(recorded()[KEY]).toEqual({ refused: true });
          clones.length = 0;
          // Without a share named, the window's Install is the person's own.
          expect(await app().customizeIpcInstall(REFUSED)).toMatchObject({
            success: true,
          });
          expect(clones).toEqual([[REFUSED, false]]);
          // A later import leaves the person's own copy as it is.
          clones.length = 0;
          expect(
            await installSharedPluginRefWithOutcome(app().windowPort, DYNAMIC),
          ).toMatchObject({ outcome: 'already-available' });
          expect(
            await importSharedMarketplacePlugin(
              app().windowPort,
              PLUGIN.marketplace,
              'Changelog',
            ),
          ).toMatchObject({ installed: true });
          expect(clones).toEqual([]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'a ref that names another plugin, or isn’t a plugin ref, installs and records nothing',
        async () => {
          list(ALLOWED);
          const install: SharedImportPort['plugins']['installSharedPlugin'] = (
            ...args
          ) => app().windowPort.plugins.installSharedPlugin(...args);
          for (const ref of [
            { ...DYNAMIC, plugin_name: 'notes' },
            {
              type: 'skill',
              source: DYNAMIC.marketplace,
              skill_name: 'changelog',
            },
          ] as const)
            expect(await install(ref, 'acme', 'Changelog', ALLOWED)).toEqual({
              success: false,
              error:
                "This plugin isn't installed. Its marketplace doesn't list the plugin the share names.",
            });
          expect(clones).toEqual([]);
          expect(recorded()).toEqual({});
          // The same call naming the plugin it installs works.
          expect(
            await install(DYNAMIC, 'acme', 'Changelog', ALLOWED),
          ).toMatchObject({ success: true });
          expect(clones).toEqual([[ALLOWED, true]]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'an organization’s required plugin keeps the person’s own install: no strict check, nothing recorded',
        async () => {
          list(REFUSED);
          expect(
            await importSharedMarketplacePlugin(
              app().mainPort({ remote: false, organizationRequired: true }),
              PLUGIN.marketplace,
              'Changelog',
            ),
          ).toMatchObject({ installed: true });
          expect(clones).toEqual([[REFUSED, false]]);
          expect(recorded()).toEqual({});
        },
        CASE_LIMIT_MS,
      );

      // CAN-10027: a plugin its marketplace hosts downloads nothing, and is
      // recorded all the same.
      it(
        'a public link to a plugin its marketplace hosts records it, so a later download of it is strict',
        async () => {
          list(REFUSED, root);
          expect(
            await installSharedPluginRefWithOutcome(app().windowPort, DYNAMIC),
          ).toMatchObject({ outcome: 'already-available' });
          expect(clones).toEqual([]);
          expect(recorded()).toEqual({ [KEY]: {} });
          // The marketplace later lists it at an address: a chat downloads it
          // strictly.
          list(ALLOWED);
          expect(await app().startChat()).not.toBeNull();
          expect(clones).toEqual([[ALLOWED, true]]);
        },
        CASE_LIMIT_MS,
      );

      it(
        'App Advisor records a hosted plugin, an organization’s own import doesn’t, and a missing folder or another plugin is refused in fixed words',
        async () => {
          list(REFUSED, root);
          const install: SharedImportPort['plugins']['installSharedPlugin'] = (
            ...args
          ) => app().windowPort.plugins.installSharedPlugin(...args);
          expect(
            await install(
              { ...DYNAMIC, plugin_name: 'notes' },
              'acme',
              'Changelog',
              '',
            ),
          ).toEqual({
            success: false,
            error:
              "This plugin isn't installed. Its marketplace doesn't list the plugin the share names.",
          });
          expect(
            await importSharedMarketplacePlugin(
              app().mainPort({ remote: false, organizationRequired: true }),
              PLUGIN.marketplace,
              'Changelog',
            ),
          ).toMatchObject({ installed: false });
          expect(recorded()).toEqual({});
          expect(
            await importSharedMarketplacePlugin(
              app().mainPort({ remote: false }),
              PLUGIN.marketplace,
              'Changelog',
            ),
          ).toMatchObject({ installed: false });
          expect(recorded()).toEqual({ [KEY]: {} });
          list(REFUSED, join(root, 'gone'));
          const refusal = await failure(
            installSharedPluginRefWithOutcome(app().windowPort, DYNAMIC),
          );
          expect(refusal).toBe(
            "This plugin isn't installed. Its marketplace doesn't have the plugin's files.",
          );
          expect(clones).toEqual([]);
        },
        CASE_LIMIT_MS,
      );
    });

    it(
      'a plugin whose marketplace lists a folder it doesn’t have is reported as not installed',
      async () => {
        const { templates } = load(() => Promise.reject(new Error('offline')));
        const { dependencies } = fakes();
        const row = catalogMarketplace('acme', `https://github.com/${REPO}`, [
          'Changelog',
        ]);
        const hosted = (installLocation: string): typeof row.plugins =>
          row.plugins.map((plugin) => ({
            ...plugin,
            facets: {
              claude: plugin.facets.claude && {
                ...plugin.facets.claude,
                installLocation,
              },
            },
          }));
        const outcomeAt = async (folder: string): Promise<unknown> =>
          (
            await templates.prepareDesktopWorkspaceTemplateRefs([PLUGIN], {
              ...dependencies,
              addMarketplace: () =>
                Promise.resolve({
                  success: true,
                  data: {
                    marketplace: { id: 'acme', plugins: hosted(folder) },
                  },
                }),
            })
          )[0];
        expect(await outcomeAt(root)).toMatchObject({ outcome: 'installed' });
        expect(await outcomeAt(join(root, 'gone'))).toMatchObject({
          outcome: 'failed',
          reason: 'not_found',
        });
      },
      CASE_LIMIT_MS,
    );
  });
});

// CAN-9529 S7b: Update writes the version Review update showed to a shared
// Bot's copy: only the parts its creator changed, each changed or new
// routine off and held, and the new version recorded in the last write. A
// stop part way leaves a pending record, so Not now can't hide that version
// and Update again finishes it.
describe('Updating a shared Bot’s copy (CAN-9529 S7b)', () => {
  const SOURCE = { kind: 'public', externalId: 'update-share-01' } as const;
  const BOT: BotId = 'bot_01m989c9m0zc6vwdz24r4731aa';
  const INSTALLED_AT = new Date('2026-12-08T00:00:00.000Z');

  const routine = (id: string, prompt: string): Record<string, unknown> => ({
    id,
    name: `Routine ${id}`,
    schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
    action: { kind: 'chat', prompt, plugins: [] },
  });

  interface Version {
    readonly raw: Record<string, unknown>;
    readonly target: SharedBotUpdateTarget;
  }

  async function version(
    parts: {
      name?: string;
      description?: string | null;
      instructions?: string;
      routines?: readonly unknown[];
      glyph?: BotGlyph;
    } = {},
  ): Promise<Version> {
    const raw = {
      version: 1,
      id: 'bot_01m989c9m0zc6vwdz24r4730bx',
      name: parts.name ?? 'Release helper',
      description: parts.description ?? null,
      glyph: parts.glyph ?? { kind: 'default' },
      instructions: parts.instructions ?? 'Help.',
      plugins: [],
      routines: parts.routines ?? [
        routine('r1', 'One.'),
        routine('r2', 'Two.'),
        routine('r3', 'Three.'),
      ],
    };
    const checked = await checkSharedBotDocumentInstallable(raw);
    if (!checked.ok) throw new Error(checked.error);
    const contentHash = createHash('sha256')
      .update(serializeSharedBotForHash(checked.document))
      .digest('hex');
    return {
      raw,
      target: { source: SOURCE, document: checked.document, contentHash },
    };
  }

  interface StoredRoutine {
    readonly id: string;
    readonly sharedRoutineId: string;
    readonly importKey: string;
    request: AutomationCreateRequest;
    held: boolean;
  }

  interface Copy {
    installedFrom: BotInstalledFrom;
    identity: CopyIdentity;
    instructions: { content: string; revision: number };
    routines: Map<string, StoredRoutine>;
    /** Names other Bots on this computer use. */
    takenNames: Set<string>;
    /** Each write, in order. */
    writes: string[];
    /** The write that stops before it lands (a crash), by its index. */
    stopAt: number | null;
    /** Runs before each routine rewrite lands. */
    beforeRewrite: () => void;
    share: { current: Version };
    /** What the cloud answers instead of the share, and how often it's asked. */
    refusal: CanopyCloudClientError | null;
    reads: number;
    /** Failed checks the app logged. */
    logged: number;
    /** The checker's clock, in ms. */
    clock: number;
    readonly checker: ReturnType<typeof createSharedBotUpdateChecker>;
  }

  /** This computer: a copy added from `added`, its share now `added`. */
  function computer(added: Version): Copy {
    const { document } = added.target;
    let nextId = 0;
    const copy: Omit<Copy, 'checker'> = {
      installedFrom: provenance(BOT, added.target, document.name, INSTALLED_AT),
      identity: {
        name: document.name,
        description: document.description,
        glyph: document.glyph,
        revision: 0,
      },
      instructions: { content: document.instructions, revision: 0 },
      routines: new Map(),
      takenNames: new Set(),
      writes: [],
      stopAt: null,
      beforeRewrite: (): void => {},
      share: { current: added },
      refusal: null,
      reads: 0,
      logged: 0,
      clock: 0,
    };
    const write = (label: string, land: () => void): void => {
      if (copy.stopAt === copy.writes.length) {
        copy.stopAt = null;
        throw new Error('stopped');
      }
      copy.writes.push(label);
      land();
    };
    const create = (
      request: AutomationCreateRequest,
      key: SharedBotRoutineKey,
    ): void => {
      nextId += 1;
      const id = `routine-${nextId}`;
      copy.routines.set(id, {
        id,
        sharedRoutineId: key.sharedRoutineId,
        importKey: key.importKey,
        request,
        held: true,
      });
    };
    for (const shared of document.routines) {
      if (shared.action.kind !== 'chat') continue;
      create(
        sharedRoutineCreateRequest(
          BOT,
          { ...shared, action: shared.action },
          localPromptModelFields,
        ),
        {
          importKey: 'add-key',
          sharedRoutineId: shared.id,
        },
      );
    }
    const apply: SharedBotApplyDependencies = {
      updateInstalledFrom: (botId, expected, change) =>
        Promise.resolve().then(() => {
          if (copy.installedFrom.installedContentHash !== expected)
            return false;
          const next = change(copy.installedFrom);
          if (next === null) return false;
          if (next !== 'unchanged')
            write('record', () => {
              copy.installedFrom = next;
            });
          return true;
        }),
      readIdentity: () => Promise.resolve({ ...copy.identity }),
      updateIdentity: (botId, revision, patch) =>
        Promise.resolve().then(() => {
          if (revision !== copy.identity.revision) return 'revision_conflict';
          // Any case, as the registry compares them.
          const wanted = patch.name?.toLowerCase();
          if (
            [...copy.takenNames].some((name) => name.toLowerCase() === wanted)
          )
            return 'name_conflict';
          write('identity', () => {
            copy.identity = {
              ...copy.identity,
              ...patch,
              revision: revision + 1,
            };
          });
          return 'ok';
        }),
      readInstructions: () =>
        Promise.resolve({
          content: copy.instructions.content,
          revision: String(copy.instructions.revision),
        }),
      saveInstructions: (botId, request) =>
        Promise.resolve().then(() => {
          if (request.revision !== String(copy.instructions.revision))
            throw new Error('revision conflict');
          write('instructions', () => {
            copy.instructions = {
              content: request.content,
              revision: copy.instructions.revision + 1,
            };
          });
        }),
      flushInstructions: () =>
        Promise.resolve().then(() => write('flush', () => {})),
      listRoutines: () =>
        Promise.resolve(
          [...copy.routines.values()].map((entry) => ({
            id: entry.id,
            sharedRoutineId: entry.sharedRoutineId,
            fields: entry.request,
          })),
        ),
      // Keyed, as the service's create: a retry finds the record it made.
      createRoutine: (botId, request, key) =>
        Promise.resolve().then(() => {
          const made = [...copy.routines.values()].some(
            (entry) =>
              entry.importKey === key.importKey &&
              entry.sharedRoutineId === key.sharedRoutineId,
          );
          if (!made) write('create', () => create(request, key));
          return true;
        }),
      rewriteRoutine: (botId, id, request) =>
        Promise.resolve().then(() => {
          const entry = copy.routines.get(id);
          if (entry === undefined) return false;
          copy.beforeRewrite();
          write('rewrite', () => {
            entry.request = request;
            entry.held = true;
          });
          return true;
        }),
      deleteRoutine: (botId, id) =>
        Promise.resolve().then(() => {
          if (copy.routines.has(id))
            write('delete', () => copy.routines.delete(id));
          return true;
        }),
      // A Bot with chat routines only: no workflow is ever written.
      workflows: {
        clearLeftover: () => Promise.resolve(true),
        install: () => Promise.reject(new Error('No workflow here.')),
        rewrite: () => Promise.reject(new Error('No workflow here.')),
        claim: () => Promise.reject(new Error('No workflow here.')),
        deleteRoutine: () => Promise.reject(new Error('No workflow here.')),
      },
      provenance,
      now: () => new Date('2026-12-10T00:00:00.000Z'),
    };
    const checker = createSharedBotUpdateChecker({
      isEnabled: () => true,
      currentAccount: () => Promise.resolve(null),
      fetch: () => {
        copy.reads += 1;
        if (copy.refusal !== null) return Promise.reject(copy.refusal);
        return Promise.resolve({
          source: SOURCE,
          document: copy.share.current.raw,
          contentHash: copy.share.current.target.contentHash,
          authorUsername: null,
          reader: null,
        });
      },
      checkInstallable: checkSharedBotDocumentInstallable,
      listBotIds: () => Promise.resolve([BOT]),
      readInstalledFrom: () => Promise.resolve(copy.installedFrom),
      readLocalCopy: () =>
        Promise.resolve({
          name: copy.identity.name,
          otherBotNames: [...copy.takenNames],
          description: copy.identity.description,
          glyph: copy.identity.glyph,
          instructions: copy.instructions.content,
          routines: Object.fromEntries(
            [...copy.routines.values()].map((entry) => [
              entry.sharedRoutineId,
              entry.request,
            ]),
          ),
          bothKinds: new Set(),
        }),
      // Not now: the production rule over this computer's settings CAS.
      dismiss: (botId, expected, contentHash) =>
        apply.updateInstalledFrom(
          botId,
          expected.installedContentHash,
          (stored) => dismissedInstalledFrom(stored, contentHash),
        ),
      apply: (botId, installed, target) =>
        applySharedBotUpdate(botId, installed, target, apply),
      logCheckFailure: () => {
        copy.logged += 1;
      },
      now: () => copy.clock,
      errors: { CanopyCloudClientError },
    });
    return Object.assign(copy, { checker });
  }

  /** The creator publishes `next`; the copy's next check reads the share. */
  function republish(copy: Copy, next: Version): void {
    copy.share.current = next;
    copy.clock += 24 * 60 * 60_000;
  }

  /** What the person sees of the copy. */
  function seen(copy: Copy): unknown {
    return {
      name: copy.identity.name,
      description: copy.identity.description,
      instructions: copy.instructions.content,
      routines: [...copy.routines.values()]
        .map((entry) => ({
          sharedRoutineId: entry.sharedRoutineId,
          name: entry.request.name,
          action: entry.request.action,
          enabled: entry.request.enabled,
          held: entry.held,
        }))
        .sort((a, b) => a.sharedRoutineId.localeCompare(b.sharedRoutineId)),
      installedContentHash: copy.installedFrom.installedContentHash,
      pending: copy.installedFrom.pendingUpdate ?? null,
    };
  }

  const promptOf = (copy: Copy, sharedRoutineId: string): unknown =>
    [...copy.routines.values()]
      .filter((entry) => entry.sharedRoutineId === sharedRoutineId)
      .map((entry) =>
        entry.request.action.type === 'app_advisor_prompt'
          ? entry.request.action.prompt
          : null,
      );

  /** v1 → v2: renamed, described, new instructions, r1 changed, r3 gone, r4 new. */
  async function update(): Promise<{ v1: Version; v2: Version }> {
    const v1 = await version();
    const v2 = await version({
      name: 'Release helper 2',
      description: 'Now with notes.',
      instructions: 'Help more.',
      routines: [
        routine('r1', 'One, again.'),
        routine('r2', 'Two.'),
        routine('r4', 'Four.'),
      ],
    });
    return { v1, v2 };
  }

  it('writes only the parts the creator changed, holds each changed or new routine off, and records the version last; Update again writes nothing', async () => {
    const { v1, v2 } = await update();
    const copy = computer(v1);
    copy.share.current = v2;
    const r2Before = [...copy.routines.values()].find(
      (entry) => entry.sharedRoutineId === 'r2',
    );
    if (r2Before === undefined) throw new Error('No r2.');
    r2Before.held = false;
    expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
      status: 'applied',
    });
    expect(seen(copy)).toMatchObject({
      name: 'Release helper 2',
      description: 'Now with notes.',
      instructions: 'Help more.',
      installedContentHash: v2.target.contentHash,
      pending: null,
    });
    expect(promptOf(copy, 'r1')).toEqual(['One, again.']);
    expect(promptOf(copy, 'r3')).toEqual([]);
    expect(promptOf(copy, 'r4')).toEqual(['Four.']);
    for (const entry of copy.routines.values()) {
      expect(entry.request.enabled).toBe(false);
      // r2 is the same in both versions: the person's state of it stays.
      expect(entry.held).toBe(entry.sharedRoutineId !== 'r2');
    }
    // The record first, the version last.
    expect(copy.writes[0]).toBe('record');
    expect(copy.writes.at(-1)).toBe('record');
    expect(copy.installedFrom.installedName).toBe('Release helper 2');
    expect(await copy.checker.check(BOT)).toEqual({ status: 'none' });
    const writes = copy.writes.length;
    expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
      status: 'applied',
    });
    expect(copy.writes).toHaveLength(writes);
  });

  it('a stop before any write, then Update again, ends as an Update that never stopped', async () => {
    const { v1, v2 } = await update();
    const reference = computer(v1);
    reference.share.current = v2;
    await reference.checker.apply(BOT, v2.target.contentHash);
    const total = reference.writes.length;
    expect(total).toBeGreaterThan(5);
    for (let stopAt = 0; stopAt < total; stopAt += 1) {
      const copy = computer(v1);
      copy.share.current = v2;
      copy.stopAt = stopAt;
      expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
        status: 'refused',
        reason: 'failed',
      });
      // Still the old version, so the update stays offered.
      expect(copy.installedFrom.installedContentHash).toBe(
        v1.target.contentHash,
      );
      if (stopAt > 0)
        expect(copy.installedFrom.pendingUpdate?.contentHash).toBe(
          v2.target.contentHash,
        );
      expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
        status: 'applied',
      });
      expect({ stopAt, seen: seen(copy) }).toEqual({
        stopAt,
        seen: seen(reference),
      });
    }
  });

  it('rule R3 (CAN-9910 B4a): seen names only the version this computer read, for the copy that read saw, and Not now writes only then', async () => {
    const { v1, v2 } = await update();
    const copy = computer(v1);
    copy.share.current = v2;
    // Nothing read yet: core-daemon's owner.bots.sharedUpdates.seen gets no version.
    expect(await copy.checker.seen(BOT, v2.target.contentHash)).toBeNull();
    expect(await copy.checker.dismiss(BOT, v2.target.contentHash)).toBe(false);
    expect(copy.installedFrom.dismissedContentHash).toBeNull();
    expect(await copy.checker.check(BOT)).toEqual({
      status: 'available',
      latestContentHash: v2.target.contentHash,
    });
    // A version this computer did not read is still unknown.
    expect(await copy.checker.seen(BOT, 'e'.repeat(64))).toBeNull();
    // The version read names the copy that read saw.
    expect(await copy.checker.seen(BOT, v2.target.contentHash)).toEqual({
      installedContentHash: v1.target.contentHash,
    });
    expect(await copy.checker.dismiss(BOT, v2.target.contentHash)).toBe(true);
    expect(copy.installedFrom.dismissedContentHash).toBe(v2.target.contentHash);
    expect(await copy.checker.check(BOT)).toEqual({ status: 'none' });
  });

  it('CAN-9910 B4b: Review for core-daemon answers what it read and keeps none of it in main; in-process Review keeps it', async () => {
    const { v1, v2 } = await update();
    const copy = computer(v1);
    copy.share.current = v2;
    const { review, read } = await copy.checker.reviewRead(BOT);
    expect(review).toMatchObject({
      status: 'ready',
      latestContentHash: v2.target.contentHash,
    });
    expect(read).toMatchObject({
      outcome: 'read',
      contentHash: v2.target.contentHash,
      installedContentHash: v1.target.contentHash,
    });
    // The daemon's update cache records it; main's own reads know nothing.
    expect(await copy.checker.seen(BOT, v2.target.contentHash)).toBeNull();
    expect(await copy.checker.review(BOT)).toMatchObject({ status: 'ready' });
    expect(await copy.checker.seen(BOT, v2.target.contentHash)).toEqual({
      installedContentHash: v1.target.contentHash,
    });
  });

  it('Not now, then an Update that stopped part way: the version stays offered and Update again finishes it', async () => {
    const { v1, v2 } = await update();
    const reference = computer(v1);
    reference.share.current = v2;
    await reference.checker.apply(BOT, v2.target.contentHash);
    const total = reference.writes.length;
    for (let stopAt = 1; stopAt < total; stopAt += 1) {
      const copy = computer(v1);
      copy.share.current = v2;
      // The state a Not now of v2 leaves (in another window, say).
      copy.installedFrom = {
        ...copy.installedFrom,
        dismissedContentHash: v2.target.contentHash,
      };
      expect(await copy.checker.check(BOT)).toEqual({ status: 'none' });
      copy.stopAt = stopAt;
      expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
        status: 'refused',
        reason: 'failed',
      });
      expect(copy.installedFrom.dismissedContentHash).toBeNull();
      expect({ stopAt, state: await copy.checker.check(BOT) }).toEqual({
        stopAt,
        state: {
          status: 'available',
          latestContentHash: v2.target.contentHash,
        },
      });
      expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
        status: 'applied',
      });
      expect(await copy.checker.check(BOT)).toEqual({ status: 'none' });
      expect({ stopAt, seen: seen(copy) }).toEqual({
        stopAt,
        seen: seen(reference),
      });
    }
  });

  it('an Update of another version that stopped: the next version writes every part it may have written again', async () => {
    const { v1, v2 } = await update();
    const copy = computer(v1);
    copy.share.current = v2;
    // Stops at its last write: every part of v2 is on the copy, the version
    // isn't recorded.
    const reference = computer(v1);
    reference.share.current = v2;
    await reference.checker.apply(BOT, v2.target.contentHash);
    copy.stopAt = reference.writes.length - 1;
    await copy.checker.apply(BOT, v2.target.contentHash);
    expect(promptOf(copy, 'r1')).toEqual(['One, again.']);
    expect(promptOf(copy, 'r3')).toEqual([]);
    // The creator goes back to v1's parts, under a new description.
    const v3 = await version({ description: 'Back again.' });
    copy.share.current = v3;
    expect(await copy.checker.apply(BOT, v3.target.contentHash)).toEqual({
      status: 'applied',
    });
    expect(seen(copy)).toMatchObject({
      name: 'Release helper',
      description: 'Back again.',
      instructions: 'Help.',
      installedContentHash: v3.target.contentHash,
      pending: null,
    });
    expect(promptOf(copy, 'r1')).toEqual(['One.']);
    expect(promptOf(copy, 'r3')).toEqual(['Three.']);
    expect(promptOf(copy, 'r4')).toEqual([]);
  });

  it('an unfinished Update keeps the Bot mid-update whatever the creator publishes next', async () => {
    const { v1, v2 } = await update();
    const reference = computer(v1);
    reference.share.current = v2;
    await reference.checker.apply(BOT, v2.target.contentHash);
    const total = reference.writes.length;
    const v3 = await version({
      name: 'Release helper 3',
      instructions: 'Help most.',
      routines: [
        routine('r1', 'One, third.'),
        routine('r2', 'Two.'),
        routine('r5', 'Five.'),
      ],
    });
    // A copy that never updated, and one that went from v1 to v3 directly.
    const never = computer(v1);
    const direct = computer(v1);
    direct.share.current = v3;
    expect(await direct.checker.apply(BOT, v3.target.contentHash)).toEqual({
      status: 'applied',
    });
    const stopped = async (stopAt: number): Promise<Copy> => {
      const copy = computer(v1);
      copy.share.current = v2;
      copy.stopAt = stopAt;
      expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
        status: 'refused',
        reason: 'failed',
      });
      expect(copy.installedFrom.pendingUpdate?.contentHash).toBe(
        v2.target.contentHash,
      );
      return copy;
    };
    const available = (latestContentHash: string): unknown => ({
      status: 'available',
      latestContentHash,
    });
    for (let stopAt = 1; stopAt < total; stopAt += 1) {
      // (a) The creator goes back to the version the copy has.
      const reverted = await stopped(stopAt);
      republish(reverted, v1);
      expect({ stopAt, state: await reverted.checker.check(BOT) }).toEqual({
        stopAt,
        state: available(v1.target.contentHash),
      });
      // Review lists what Update writes back, read from the record.
      const has = (id: string, prompt: string): boolean =>
        [...reverted.routines.values()].some(
          (entry) =>
            entry.sharedRoutineId === id &&
            entry.request.action.type === 'app_advisor_prompt' &&
            entry.request.action.prompt === prompt,
        );
      const listed = (names: readonly (string | false)[]): string[] =>
        names.filter((name) => name !== false);
      const reviewed = await reverted.checker.review(BOT);
      expect({
        stopAt,
        review:
          reviewed.status === 'ready'
            ? {
                instructions: reviewed.diff.instructions.changed,
                identity: reviewed.diff.identity.changed,
                added: reviewed.diff.routines.added,
                changed: reviewed.diff.routines.changed,
                removed: reviewed.diff.routines.removed,
              }
            : reviewed.status,
      }).toEqual({
        stopAt,
        review: {
          instructions: reverted.instructions.content !== 'Help.',
          identity: reverted.identity.description !== null,
          added: listed([!has('r3', 'Three.') && 'Routine r3']),
          changed: listed([has('r1', 'One, again.') && 'Routine r1']),
          removed: listed([has('r4', 'Four.') && 'Routine r4']),
        },
      });
      expect(await reverted.checker.apply(BOT, v1.target.contentHash)).toEqual({
        status: 'applied',
      });
      expect(await reverted.checker.check(BOT)).toEqual({ status: 'none' });
      expect({ stopAt, seen: seen(reverted) }).toEqual({
        stopAt,
        seen: seen(never),
      });
      // (b) The creator moves on: Not now can't hide the half-updated copy.
      const moved = await stopped(stopAt);
      republish(moved, v3);
      expect(await moved.checker.check(BOT)).toEqual(
        available(v3.target.contentHash),
      );
      expect(await moved.checker.dismiss(BOT, v3.target.contentHash)).toBe(
        false,
      );
      expect({ stopAt, state: await moved.checker.check(BOT) }).toEqual({
        stopAt,
        state: available(v3.target.contentHash),
      });
      // A dismissal stored anyway (an older build's, say) doesn't hide it.
      moved.installedFrom = {
        ...moved.installedFrom,
        dismissedContentHash: v3.target.contentHash,
      };
      expect(await moved.checker.check(BOT)).toEqual(
        available(v3.target.contentHash),
      );
      expect(await moved.checker.apply(BOT, v3.target.contentHash)).toEqual({
        status: 'applied',
      });
      expect({ stopAt, seen: seen(moved) }).toEqual({
        stopAt,
        seen: seen(direct),
      });
    }
  });

  it('a routine an unfinished older Update deleted comes back after any chain of stops and retries', async () => {
    // v1 has r3, v2 deletes it, v3 has it again.
    const v1 = await version();
    const v2 = await version({
      instructions: 'Help more.',
      routines: [routine('r1', 'One, again.'), routine('r2', 'Two.')],
    });
    const back = (r3Prompt: string, instructions: string): Promise<Version> =>
      version({
        instructions,
        routines: [
          routine('r1', 'One, third.'),
          routine('r2', 'Two.'),
          routine('r3', r3Prompt),
        ],
      });
    const reference = computer(v1);
    reference.share.current = v2;
    await reference.checker.apply(BOT, v2.target.contentHash);
    const total = reference.writes.length;
    const expectBack = (copy: Copy, prompt: string, at: unknown): void => {
      const r3 = [...copy.routines.values()]
        .filter((entry) => entry.sharedRoutineId === 'r3')
        .map((entry) => ({
          prompt:
            entry.request.action.type === 'app_advisor_prompt'
              ? entry.request.action.prompt
              : null,
          enabled: entry.request.enabled,
          held: entry.held,
        }));
      expect({ at, r3, pending: seen(copy) }).toMatchObject({
        at,
        r3: [{ prompt, enabled: false, held: true }],
        pending: { pending: null },
      });
    };
    /** Applies `to` stopping at each of its writes in turn, then again. */
    const everyStop = async (
      start: () => Promise<Copy>,
      to: Version,
      check: (copy: Copy, at: number) => void,
    ): Promise<void> => {
      for (let stopAt = 1; ; stopAt += 1) {
        const copy = await start();
        copy.share.current = to;
        copy.stopAt = copy.writes.length + stopAt;
        const first = await copy.checker.apply(BOT, to.target.contentHash);
        const ranThrough = copy.stopAt !== null;
        copy.stopAt = null;
        if (!ranThrough)
          expect(await copy.checker.apply(BOT, to.target.contentHash)).toEqual({
            status: 'applied',
          });
        else expect(first).toEqual({ status: 'applied' });
        check(copy, stopAt);
        if (ranThrough) return;
      }
    };
    const stoppedAt = (stopAt: number) => async (): Promise<Copy> => {
      const copy = computer(v1);
      copy.share.current = v2;
      copy.stopAt = stopAt;
      await copy.checker.apply(BOT, v2.target.contentHash);
      return copy;
    };
    for (const [label, r3Prompt] of [
      ['unchanged', 'Three.'],
      ['changed', 'Three, changed.'],
    ] as const) {
      const v3 = await back(r3Prompt, `Help most (${label}).`);
      for (let s2 = 1; s2 < total; s2 += 1)
        await everyStop(stoppedAt(s2), v3, (copy, s3) =>
          expectBack(copy, r3Prompt, { label, s2, s3 }),
        );
    }
    // Three hops: v2 stops, v3 stops, then v4 (keeps r3) runs through.
    const v3 = await back('Three.', 'Help most.');
    const v4 = await back('Three.', 'Help, fourth.');
    for (let s2 = 1; s2 < total; s2 += 1)
      for (let s3 = 1; ; s3 += 1) {
        const copy = await stoppedAt(s2)();
        copy.share.current = v3;
        copy.stopAt = copy.writes.length + s3;
        await copy.checker.apply(BOT, v3.target.contentHash);
        const ranThrough = copy.stopAt !== null;
        copy.stopAt = null;
        copy.share.current = v4;
        expect(await copy.checker.apply(BOT, v4.target.contentHash)).toEqual({
          status: 'applied',
        });
        expectBack(copy, 'Three.', { hops: 3, s2, s3 });
        if (ranThrough) break;
      }
    // Control: the person deleted r3 with no unfinished Update; v3 changes
    // it. It stays deleted through a stop at every point and the retry.
    const changed = await back('Three, changed.', 'Help most.');
    await everyStop(
      () => {
        const copy = computer(v1);
        for (const [id, entry] of copy.routines)
          if (entry.sharedRoutineId === 'r3') copy.routines.delete(id);
        return Promise.resolve(copy);
      },
      changed,
      (copy, stopAt) => {
        expect({ stopAt, r3: promptOf(copy, 'r3') }).toEqual({
          stopAt,
          r3: [],
        });
        expect(copy.installedFrom.pendingUpdate).toBeUndefined();
      },
    );
  });

  it('a version other than the one reviewed writes nothing', async () => {
    const { v1, v2 } = await update();
    const copy = computer(v1);
    copy.share.current = await version({ instructions: 'Something else.' });
    expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
      status: 'refused',
      reason: 'newer_version',
    });
    expect(copy.writes).toEqual([]);
    expect(seen(copy)).toMatchObject({
      installedContentHash: v1.target.contentHash,
      pending: null,
    });
  });

  it("keeps the person's own choices: a routine they deleted, a name they chose, a name another Bot uses, and a copy added before shared names", async () => {
    const { v1, v2 } = await update();
    // Deleted r1, renamed the copy.
    const mine = computer(v1);
    mine.share.current = v2;
    for (const [id, entry] of mine.routines)
      if (entry.sharedRoutineId === 'r1') mine.routines.delete(id);
    mine.identity = { ...mine.identity, name: 'My helper' };
    expect(await mine.checker.apply(BOT, v2.target.contentHash)).toEqual({
      status: 'applied',
    });
    expect(promptOf(mine, 'r1')).toEqual([]);
    expect(mine.identity).toMatchObject({
      name: 'My helper',
      description: 'Now with notes.',
    });
    // Another Bot is called 'Release helper 2'.
    const taken = computer(v1);
    taken.share.current = v2;
    taken.takenNames.add('Release helper 2');
    expect(await taken.checker.apply(BOT, v2.target.contentHash)).toEqual({
      status: 'applied',
    });
    expect(taken.identity).toMatchObject({
      name: 'Release helper',
      description: 'Now with notes.',
    });
    expect(taken.installedFrom.installedName).toBe('Release helper');
    // Added before S7b: no shared name in its baseline.
    const older = computer(v1);
    older.share.current = v2;
    const baseline = older.installedFrom.copyBaseline;
    if (baseline === undefined) throw new Error('No baseline.');
    older.installedFrom = {
      ...older.installedFrom,
      copyBaseline: { routines: baseline.routines, plugins: baseline.plugins },
    };
    // Review has no recorded shared name to compare, so it says nothing.
    const review = await older.checker.review(BOT);
    if (review.status !== 'ready') throw new Error(review.status);
    expect(review.diff.name).toBeUndefined();
    expect(await older.checker.apply(BOT, v2.target.contentHash)).toEqual({
      status: 'applied',
    });
    expect(older.identity.name).toBe('Release helper');
  });

  it('Review shows the instructions before and after, what Update does with the name, and an Update that stopped (S7c)', async () => {
    const { v1, v2 } = await update();
    const reviewed = async (
      copy: Copy,
    ): Promise<Extract<BotSharedUpdateReviewResult, { status: 'ready' }>> => {
      const result = await copy.checker.review(BOT);
      if (result.status !== 'ready') throw new Error(result.status);
      return result;
    };
    const offer = (next: Version, change?: (copy: Copy) => void): Copy => {
      const copy = computer(v1);
      change?.(copy);
      republish(copy, next);
      return copy;
    };
    const first = await reviewed(offer(v2));
    expect(first.unfinished).toBe(false);
    expect(first.diff.instructions).toEqual({
      changed: true,
      locallyEdited: false,
      before: 'Help.',
      after: 'Help more.',
    });
    // The person's own text is what Update replaces, so it is the before.
    const edited = offer(v2, (copy) => {
      copy.instructions = { content: 'Mine.', revision: 1 };
      copy.identity = { ...copy.identity, description: 'Mine too.' };
    });
    expect((await reviewed(edited)).diff).toMatchObject({
      identity: { changed: true, locallyEdited: true },
      instructions: { locallyEdited: true, before: 'Mine.' },
    });
    // Two texts too long for one reply: the new one alone.
    const long = offer(v2, (copy) => {
      copy.instructions = { content: 'x'.repeat(199_991), revision: 1 };
    });
    const { instructions } = (await reviewed(long)).diff;
    expect(instructions.before).toBeUndefined();
    expect(instructions.after).toBe('Help more.');

    // The name line is what Update then does.
    const agrees = async (
      copy: Copy,
      expected: { before: string; after: string; result: string } | undefined,
    ): Promise<void> => {
      const { diff, latestContentHash } = await reviewed(copy);
      expect(diff.name).toEqual(expected);
      const before = copy.identity.name;
      expect(await copy.checker.apply(BOT, latestContentHash)).toEqual({
        status: 'applied',
      });
      expect(copy.identity.name).toBe(
        diff.name?.result === 'replaced' ? diff.name.after : before,
      );
    };
    const before = 'Release helper';
    const after = 'Release helper 2';
    await agrees(offer(v2), { before, after, result: 'replaced' });
    await agrees(
      offer(v2, (copy) => copy.takenNames.add('RELEASE helper 2')),
      { before, after, result: 'in_use' },
    );
    // Renamed by the person: kept, also when another Bot has the new name.
    const renamed = (copy: Copy): void => {
      copy.identity = { ...copy.identity, name: 'My helper' };
      copy.takenNames.add(after);
    };
    await agrees(offer(v2, renamed), {
      before: 'My helper',
      after,
      result: 'kept',
    });
    const sameName = await version({ instructions: 'Help more.' });
    await agrees(offer(sameName), undefined);
    await agrees(offer(sameName, renamed), undefined);

    // Stopped at each write: Review says so and still agrees with Update,
    // for the same version and for the creator's return to v1.
    const reference = offer(v2);
    await reference.checker.apply(BOT, v2.target.contentHash);
    for (let stopAt = 1; stopAt < reference.writes.length; stopAt += 1)
      for (const next of [v2, v1]) {
        const copy = offer(v2);
        copy.stopAt = stopAt;
        await copy.checker.apply(BOT, v2.target.contentHash);
        republish(copy, next);
        const { unfinished, diff } = await reviewed(copy);
        expect(unfinished).toBe(true);
        expect(diff.instructions.before).toBe(
          diff.instructions.changed ? copy.instructions.content : undefined,
        );
        // Nobody edited this copy. Parts that already are this version's
        // say so; v2's text under v1 again is the heuristic's known miss.
        const { document } = next.target;
        expect({
          identity: diff.identity.locallyEdited,
          instructions: diff.instructions.locallyEdited,
        }).toEqual({
          identity: next === v1 && copy.identity.description !== null,
          instructions:
            next === v1 && copy.instructions.content !== document.instructions,
        });
        const named = copy.identity.name;
        await agrees(
          copy,
          next === v1 && named === before
            ? undefined
            : {
                before: named,
                after: next.target.document.name,
                result: 'replaced',
              },
        );
      }
  });

  it('records the version only while the pending record is still this Update’s', async () => {
    const { v1, v2 } = await update();
    const copy = computer(v1);
    copy.share.current = v2;
    copy.beforeRewrite = (): void => {
      const pending = copy.installedFrom.pendingUpdate;
      if (pending === undefined) return;
      copy.installedFrom = {
        ...copy.installedFrom,
        pendingUpdate: { ...pending, contentHash: 'f'.repeat(64) },
      };
    };
    expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual({
      status: 'refused',
      reason: 'failed',
    });
    expect(copy.installedFrom.installedContentHash).toBe(v1.target.contentHash);
  });

  describe('the pending record on disk (production settings writer)', () => {
    let root: string;
    let previousDataDir: string | undefined;
    beforeAll(() => {
      previousDataDir = process.env.CANOPY_DATA_DIR;
      root = sharedRealDataDir();
      process.env.CANOPY_DATA_DIR = root;
      resetResolvedCanopyDataDirForTests();
    });
    afterAll(() => {
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      resetResolvedCanopyDataDirForTests();
    });

    it("Not now can't hide a version an Update is writing; recording the version drops the record and the dismissed version in one write", async () => {
      gate.enabled = true;
      const { v1, v2 } = await update();
      const store = getBotRegistryStore();
      await store.load();
      const { botId } = await store.create({
        name: 'Release helper',
        description: null,
        glyph: { kind: 'default' },
        pins: [],
        showInSidebar: true,
        pinnedToTop: false,
      });
      const installed = provenance(
        botId,
        v1.target,
        'Release helper',
        INSTALLED_AT,
      );
      await updateBotSettings(botId, { installedFrom: installed });
      const from = { installedContentHash: v1.target.contentHash };
      // Not now before any Update started.
      expect(await dismissBotUpdate(botId, from, v2.target.contentHash)).toBe(
        true,
      );
      const touched = {
        identity: true,
        instructions: true,
        routines: ['r1'],
        names: ['Release helper 2'],
        removed: [],
        workflowHashes: ['f'.repeat(64)],
      };
      expect(
        await updateInstalledFrom(
          botId,
          from.installedContentHash,
          (stored) => ({
            ...stored,
            pendingUpdate: { contentHash: v2.target.contentHash, touched },
          }),
        ),
      ).toBe(true);
      expect(await dismissBotUpdate(botId, from, v2.target.contentHash)).toBe(
        false,
      );
      // Rule A: nor for another version while the record exists.
      const other = 'e'.repeat(64);
      expect(await dismissBotUpdate(botId, from, other)).toBe(false);
      const read = async (): Promise<BotInstalledFrom | null> =>
        (await readBotSettings(botId)).installedFrom;
      expect(await read()).toMatchObject({
        dismissedContentHash: v2.target.contentHash,
        pendingUpdate: { contentHash: v2.target.contentHash, touched },
        copyBaseline: { name: 'Release helper' },
      });
      const next = provenance(
        botId,
        v2.target,
        'Release helper 2',
        INSTALLED_AT,
      );
      expect(
        await updateInstalledFrom(botId, from.installedContentHash, (stored) =>
          stored.pendingUpdate?.contentHash === v2.target.contentHash
            ? next
            : null,
        ),
      ).toBe(true);
      const recorded = await read();
      expect(recorded).toMatchObject({
        installedContentHash: v2.target.contentHash,
        dismissedContentHash: null,
      });
      expect(recorded?.pendingUpdate).toBeUndefined();
      // The version it expected is gone: nothing is written.
      expect(
        await updateInstalledFrom(botId, from.installedContentHash, () => next),
      ).toBe(false);
    });
  });

  it('a stopped share or lost access leaves the copy as it is: no update is offered, nothing is logged, and the share is asked again at most once an hour', async () => {
    const { v1, v2 } = await update();
    for (const status of [404, 403]) {
      const copy = computer(v1);
      republish(copy, v2);
      expect(await copy.checker.check(BOT)).toMatchObject({
        status: 'available',
      });
      const before = seen(copy);
      copy.refusal = new CanopyCloudClientError('http-error', 'Gone.', status);
      copy.clock += 60 * 60_000;
      copy.reads = 0;
      // Only `available` shows the notice and the sidebar dot.
      for (let minute = 0; minute < 59; minute += 1) {
        expect(await copy.checker.check(BOT)).toEqual({
          status: 'source-gone',
        });
        expect(await copy.checker.checkAll()).toEqual({
          [BOT]: { status: 'source-gone' },
        });
        copy.clock += 60_000;
      }
      expect(copy.reads).toBe(1);
      expect(copy.logged).toBe(0);
      // A Review or an Update already open says so and writes nothing.
      const gone = { status: 'refused', reason: 'not_found' };
      expect(await copy.checker.review(BOT)).toEqual(gone);
      expect(await copy.checker.apply(BOT, v2.target.contentHash)).toEqual(
        gone,
      );
      expect(await copy.checker.dismiss(BOT, v2.target.contentHash)).toBe(
        false,
      );
      expect(copy.writes).toEqual([]);
      expect(seen(copy)).toEqual(before);
      // Shared again, the update comes back.
      copy.refusal = null;
      copy.clock += 60 * 60_000;
      expect(await copy.checker.check(BOT)).toMatchObject({
        status: 'available',
      });
    }
  });

  it('an avatar change is an update, image to image and image to icon alike, and Update writes it; the same image again is no update (CAN-9947)', async () => {
    const copy = computer(await version({ glyph: pngGlyph(64) }));
    expect(await copy.checker.check(BOT)).toEqual({ status: 'none' });
    // The same bytes, published again: nothing changed.
    republish(copy, await version({ glyph: pngGlyph(64) }));
    expect(await copy.checker.check(BOT)).toEqual({ status: 'none' });
    const icon: BotGlyph = {
      kind: 'icon',
      name: 'bug',
      color: { kind: 'theme', key: 'categorical-1' },
    };
    for (const next of [pngGlyph(64, 5), icon, pngGlyph(32)]) {
      const shared = await version({ glyph: next });
      republish(copy, shared);
      expect(await copy.checker.check(BOT)).toEqual({
        status: 'available',
        latestContentHash: shared.target.contentHash,
      });
      expect(await copy.checker.apply(BOT, shared.target.contentHash)).toEqual({
        status: 'applied',
      });
      expect(copy.identity.glyph).toEqual(next);
      expect(await copy.checker.check(BOT)).toEqual({ status: 'none' });
    }
  });
});

/** A PNG signature and a `side`×`side` IHDR chunk, then `extra` bytes. */
function pngGlyph(side: number, extra = 0): BotGlyph {
  const bytes = Buffer.alloc(33 + extra, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(side, 16);
  bytes.writeUInt32BE(side, 20);
  return {
    kind: 'image',
    mediaType: 'image/png',
    data: bytes.toString('base64'),
  };
}

/**
 * What a client before CAN-9947 accepts (CAN-9947): the shape check with
 * only the glyph kinds it knows, which are the agent glyphs.
 */
function oldClientReads(document: unknown): boolean {
  const checked = validateSharedBotDocument(document);
  return (
    checked.ok && BotAgentGlyphSchema.safeParse(checked.document.glyph).success
  );
}

describe('A shared Bot carries its image avatar, and older apps read the default mark (CAN-9947)', () => {
  const BOT: BotId = 'bot_01m989c9m0zc6vwdz24r4731bx';
  const IMAGE = pngGlyph(64);

  function depsWith(glyph: unknown): BuildSharedBotDocumentDependencies {
    return {
      readBot: () =>
        Promise.resolve(
          BotRecordSchema.parse({
            botId: BOT,
            kind: 'custom',
            name: 'Crab',
            description: null,
            glyph,
            pins: [],
            showInSidebar: true,
            pinnedToTop: false,
            primaryChatId: null,
            primaryRevision: 0,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            revision: 0,
            deletedAt: null,
          }),
        ),
      readInstructions: () => Promise.resolve('Help.'),
      readPluginSelections: () =>
        Promise.resolve({ collectionIds: [], skillRefs: [], pluginRefs: [] }),
      readMarketplaces: () => Promise.resolve(null),
      listActivities: () => Promise.resolve([]),
      checkInstallable: checkSharedBotDocumentInstallable,
    };
  }
  const include = { plugins: false, routines: false };

  it('an image Bot shares its image, and the share differs from the same Bot with the default mark', async () => {
    const image = await buildSharedBotDocument(BOT, include, depsWith(IMAGE));
    const plain = await buildSharedBotDocument(
      BOT,
      include,
      depsWith({ kind: 'default' }),
    );
    expect(image.document.glyph).toEqual(IMAGE);
    expect(serializeSharedBotForHash(image.document)).not.toBe(
      serializeSharedBotForHash(plain.document),
    );
  });

  it('a reader sends its version as a plain integer; anything else reads as version 1', () => {
    expect(SHARED_BOT_READER_VERSION).toBe(3);
    const cases: Array<[string | null, number]> = [
      [null, 1],
      ['1', 1],
      ['2', 2],
      ['3', 3],
      ['99', 3],
      ['2.0', 1],
      [' 2', 1],
      ['02', 1],
      ['-1', 1],
      ['0', 1],
      ['abc', 1],
      ['', 1],
    ];
    for (const [value, expected] of cases) {
      expect([value, parseSharedBotReaderVersion(value)]).toEqual([
        value,
        expected,
      ]);
    }
  });

  it('a stored image reads as itself for version 2 and as the default mark for version 1, which an older app accepts', async () => {
    const { document } = await buildSharedBotDocument(
      BOT,
      include,
      depsWith(IMAGE),
    );
    // A client before CAN-9947 can't read the stored document itself.
    expect(oldClientReads(document)).toBe(false);
    const v2 = readSharedBotDocumentFor(document, 2);
    expect(v2).toEqual({ ok: true, document, projected: false });
    const v1 = readSharedBotDocumentFor(document, 1);
    if (!v1.ok) throw new Error(v1.error);
    expect(v1.projected).toBe(true);
    expect(v1.document).toEqual({ ...document, glyph: { kind: 'default' } });
    expect(oldClientReads(v1.document)).toBe(true);
    // Version 1 reads the same as the Bot shared with the default mark.
    const plain = await buildSharedBotDocument(
      BOT,
      include,
      depsWith({ kind: 'default' }),
    );
    expect(serializeSharedBotForHash(v1.document)).toBe(
      serializeSharedBotForHash(plain.document),
    );
  });

  it('a stored image that no longer passes the image check reads as the default mark for every reader; other glyphs are never replaced', () => {
    const base = {
      version: SHARED_BOT_DOCUMENT_VERSION,
      id: BOT,
      name: 'Crab',
      description: null,
      instructions: 'Help.',
      plugins: [],
      routines: [],
    };
    const notSquare = pngGlyph(64);
    const bytes = Buffer.from(
      notSquare.kind === 'image' ? notSquare.data : '',
      'base64',
    );
    bytes.writeUInt32BE(65, 20);
    for (const reader of [1, 2]) {
      const read = readSharedBotDocumentFor(
        {
          ...base,
          glyph: {
            kind: 'image',
            mediaType: 'image/png',
            data: bytes.toString('base64'),
          },
        },
        reader,
      );
      expect(read).toMatchObject({
        ok: true,
        projected: true,
        document: { glyph: { kind: 'default' } },
      });
    }
    // CAN-9550: a workflow routine is served whole to every reader, so an app
    // that can't add one refuses the Bot rather than add it without.
    const withWorkflow = {
      ...base,
      glyph: { kind: 'default' },
      routines: [
        {
          id: 'routine-01',
          name: 'Digest',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1',
            timezone: 'local',
          },
          action: sharedWorkflowAction(DIGEST_WORKFLOW),
        },
      ],
    };
    for (const reader of [1, 2])
      expect(readSharedBotDocumentFor(withWorkflow, reader)).toEqual({
        ok: true,
        projected: false,
        document: withWorkflow,
      });
    const icon = {
      kind: 'icon',
      name: 'bug',
      color: { kind: 'theme', key: 'categorical-1' },
    };
    for (const reader of [1, 2]) {
      expect(
        readSharedBotDocumentFor({ ...base, glyph: icon }, reader),
      ).toEqual({
        ok: true,
        projected: false,
        document: { ...base, glyph: icon },
      });
    }
    // Anything else that is not a glyph still refuses the whole share.
    expect(
      readSharedBotDocumentFor({ ...base, glyph: { kind: 'svg' } }, 2),
    ).toEqual({ ok: false, error: 'Bot glyph is invalid.' });
  });

  it('this app reads shared Bots as version 3 (CAN-9546) on every call whose reply carries one, Team and Organization and public links alike', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    const id = '11111111-1111-4111-8111-111111111111';
    const sentAs = { baseUrl: 'https://cloud.test', apiKey: 'key-u1' };
    const { document } = await buildSharedBotDocument(
      BOT,
      include,
      depsWith(IMAGE),
    );
    try {
      await botShareClient.get(id, sentAs);
      await botShareClient.create(
        { createKey: id, bot: document, shareScope: 'private' },
        sentAs,
      );
      await botShareClient.update(
        id,
        {
          bot: document,
          expectedContentHash: 'h1',
          expectedUpdatedAt: '2026-12-07T10:00:00.000Z',
          expectedPublicShareId: null,
        },
        sentAs,
      );
      // The public read, with a cloud configured for it alone.
      const loaded: { client?: typeof PublicShareClient } = {};
      jest.isolateModules(() => {
        jest.doMock('../../canopy-cloud/config', (): object => ({
          ...jest.requireActual<object>('../../canopy-cloud/config'),
          getCanopyCloudBaseUrl: () => 'https://cloud.test',
        }));
        loaded.client = jest.requireActual<typeof PublicShareClient>(
          '../../canopy-cloud/public-share-client',
        );
      });
      forgetDoMock('../../canopy-cloud/config');
      if (loaded.client === undefined)
        throw new Error('Public share client not loaded.');
      await loaded.client.getPublicBotShareSnapshot(id);
      const sent = fetchSpy.mock.calls.map(([url, init]) => [
        new Request(url).url.replace(/^https?:\/\/[^/]+/, ''),
        new Headers(init?.headers).get(SHARED_BOT_READER_VERSION_HEADER),
      ]);
      expect(sent).toEqual([
        [`/api/v1/bots/${id}`, '3'],
        ['/api/v1/bots/keyed', '3'],
        [`/api/v1/bots/${id}/reviewed`, '3'],
        [expect.stringContaining(`/public-shares/bots/${id}`), '3'],
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('Owner cloud transport for core-daemon’s update check (CAN-9910 B4b)', () => {
  const COPY = 'bot-copy-1' as BotId;
  const SHARED = { kind: 'shared', sharedBotId: 'shared-bot-1' } as const;
  const PUBLIC = { kind: 'public', externalId: 'public-bot-1' } as const;
  const LATEST = 'd'.repeat(64);
  const ACCOUNT = 'https://cloud.test\u0000account:u1';
  const keyOf = (account: string): string =>
    createHash('sha256').update(account, 'utf8').digest('hex');

  function installed(
    source: typeof SHARED | typeof PUBLIC,
  ): Pick<BotInstalledFrom, 'source'> {
    return { source };
  }

  /**
   * Main's transport over a copy whose settings record `recorded`, and a
   * cloud answered by `read` (given the cloud client of the same registry).
   * Loaded once for this describe so Jest doesn't retain 8 isolated copies
   * of `main-bot-update`'s module graph on the worker heap.
   */
  const loaded: {
    main?: typeof MainBotUpdate;
    client?: typeof CanopyCloudClient;
  } = {};
  let current: {
    recorded: Pick<BotInstalledFrom, 'source'> | null;
    read: (
      client: typeof CanopyCloudClient,
      source: unknown,
    ) => Promise<unknown>;
    account: string | null;
    fetches: unknown[];
  } = {
    recorded: null,
    read: () => Promise.reject(new Error('Transport not configured.')),
    account: null,
    fetches: [],
  };
  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock('../bot-settings', (): object => ({
        ...jest.requireActual<object>('../bot-settings'),
        readBotSettings: () =>
          Promise.resolve({ installedFrom: current.recorded }),
      }));
      jest.doMock('../share/main-bot-share-import', (): object => ({
        ...jest.requireActual<object>('../share/main-bot-share-import'),
        currentPersonAccount: () => Promise.resolve(current.account),
        fetchSharedBot: (source: unknown) => {
          current.fetches.push(source);
          if (loaded.client === undefined)
            throw new Error('Cloud client not loaded.');
          return current.read(loaded.client, source);
        },
      }));
      loaded.client = jest.requireActual<typeof CanopyCloudClient>(
        '../../canopy-cloud/client',
      );
      loaded.main = jest.requireActual<typeof MainBotUpdate>(
        '../share/main-bot-update',
      );
    });
    forgetDoMock('../bot-settings');
    forgetDoMock('../share/main-bot-share-import');
  });
  afterAll(() => {
    loaded.main = undefined;
    loaded.client = undefined;
  });

  function transport(
    recorded: Pick<BotInstalledFrom, 'source'> | null,
    read: (
      client: typeof CanopyCloudClient,
      source: unknown,
    ) => Promise<unknown>,
    account: string | null = ACCOUNT,
  ): { main: typeof MainBotUpdate; fetches: unknown[] } {
    if (loaded.main === undefined) throw new Error('Transport not loaded.');
    const fetches: unknown[] = [];
    current = { recorded, read, account, fetches };
    return { main: loaded.main, fetches };
  }

  it('reads only the share the copy records, and answers its hash and an opaque reader key', async () => {
    const { main, fetches } = transport(installed(SHARED), () =>
      Promise.resolve({
        source: SHARED,
        document: {},
        contentHash: LATEST,
        authorUsername: null,
        reader: ACCOUNT,
      }),
    );
    // Another share than the copy's: nothing is read.
    expect(
      await main.readSharedBotShareForDaemon(COPY, {
        kind: 'shared',
        sharedBotId: 'another-share',
      }),
    ).toBeNull();
    expect(await main.readSharedBotShareForDaemon(COPY, PUBLIC)).toBeNull();
    expect(fetches).toEqual([]);
    // The copy's own share: its hash, and the reader as a key, never the
    // account itself.
    expect(await main.readSharedBotShareForDaemon(COPY, SHARED)).toEqual({
      outcome: 'read',
      contentHash: LATEST,
      readerKey: keyOf(ACCOUNT),
    });
    expect(fetches).toEqual([SHARED]);
    expect(await main.sharedBotShareAccountKey()).toBe(keyOf(ACCOUNT));
  });

  it('CAN-10050: two Update reviews at once load the update logic once, on first use', async () => {
    const { main } = transport(installed(SHARED), (client) =>
      Promise.reject(
        new client.CanopyCloudClientError('http-error', 'Bot not found', 404),
      ),
    );
    mockLoadSharedBotUpdateLogic.mockClear();
    const [first, second] = await Promise.all([
      main.reviewSharedBotUpdateForDaemon(COPY),
      main.reviewSharedBotUpdateForDaemon(COPY),
    ]);
    expect(mockLoadSharedBotUpdateLogic).toHaveBeenCalledTimes(1);
    // The answer itself depends on what earlier tests left in this
    // registry (the CAN-9529 tests cover it); both callers get the same one.
    expect(first).toEqual(second);
  });

  it('a copy not added from a share, or no account, reads nothing', async () => {
    const { main, fetches } = transport(
      null,
      () => Promise.reject(new Error('unreachable')),
      null,
    );
    expect(await main.readSharedBotShareForDaemon(COPY, SHARED)).toBeNull();
    expect(fetches).toEqual([]);
    expect(await main.sharedBotShareAccountKey()).toBeNull();
  });

  it('a public share has no reader; a refusal crosses as its status only', async () => {
    const publicCopy = transport(installed(PUBLIC), () =>
      Promise.resolve({
        source: PUBLIC,
        document: {},
        contentHash: LATEST,
        authorUsername: 'creator',
        reader: null,
      }),
    );
    expect(
      await publicCopy.main.readSharedBotShareForDaemon(COPY, PUBLIC),
    ).toEqual({ outcome: 'read', contentHash: LATEST, readerKey: null });

    const gone = transport(installed(SHARED), (client) =>
      Promise.reject(
        new client.CanopyCloudClientError(
          'http-error',
          'Shared Bot not found.',
          404,
        ),
      ),
    );
    expect(await gone.main.readSharedBotShareForDaemon(COPY, SHARED)).toEqual({
      outcome: 'failed',
      status: 404,
      login: false,
    });

    const signedOut = transport(installed(SHARED), (client) =>
      Promise.reject(
        new client.CanopyCloudClientError(
          'missing-api-key',
          'Log in to read this shared Bot.',
        ),
      ),
    );
    expect(
      await signedOut.main.readSharedBotShareForDaemon(COPY, SHARED),
    ).toEqual({ outcome: 'failed', status: null, login: true });

    const refused = transport(installed(SHARED), (client) =>
      Promise.reject(
        new client.CanopyCloudClientError('http-error', 'Unauthorized.', 401),
      ),
    );
    expect(
      await refused.main.readSharedBotShareForDaemon(COPY, SHARED),
    ).toEqual({ outcome: 'failed', status: 401, login: true });

    const broken = transport(installed(SHARED), () =>
      Promise.reject(new TypeError('socket hang up')),
    );
    expect(await broken.main.readSharedBotShareForDaemon(COPY, SHARED)).toEqual(
      { outcome: 'failed', status: null, login: false },
    );

    // A hash that isn't a version is never answered as one.
    const odd = transport(installed(SHARED), () =>
      Promise.resolve({
        source: SHARED,
        document: {},
        contentHash: 'not-a-hash',
        authorUsername: null,
        reader: ACCOUNT,
      }),
    );
    expect(await odd.main.readSharedBotShareForDaemon(COPY, SHARED)).toEqual({
      outcome: 'failed',
      status: null,
      login: false,
    });
  });
});

/**
 * CAN-9911 T03 (review run 5): a `CLAUDE_CONFIG_DIR` outside every admitted
 * root can't cross to the daemon. Its rows are left out of the catalog the
 * daemon writes, and unrelated catalog updates still publish. Its paths are
 * never sent raw, and any other path outside the admitted roots still
 * refuses the publication.
 *
 * The home folder is an admitted root, so each test gets its own home beside
 * the other folders. Otherwise a TMPDIR under the real home admits them all.
 */
describe('A Claude config folder outside the admitted roots (CAN-9911 T03)', () => {
  let home: string;
  let homeSpy: jest.SpyInstance<string, []>;
  let root: string;
  let claudeDir: string;
  let elsewhere: string;
  const previous = {
    data: process.env.CANOPY_DATA_DIR,
    claude: process.env.CLAUDE_CONFIG_DIR,
    codex: process.env.CODEX_HOME,
  };
  const restore = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'c9911-home-')));
    homeSpy = jest.spyOn(os, 'homedir').mockReturnValue(home);
    root = realpathSync(mkdtempSync(join(tmpdir(), 'c9911-claude-root-')));
    claudeDir = realpathSync(mkdtempSync(join(tmpdir(), 'c9911-claude-cfg-')));
    elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'c9911-elsewhere-')));
    process.env.CANOPY_DATA_DIR = root;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
  });

  afterEach(() => {
    homeSpy.mockRestore();
    restore('CANOPY_DATA_DIR', previous.data);
    restore('CLAUDE_CONFIG_DIR', previous.claude);
    restore('CODEX_HOME', previous.codex);
    for (const dir of [home, root, claudeDir, elsewhere])
      rmSync(dir, { recursive: true, force: true });
  });

  const store = async (): Promise<typeof PluginCatalogStore> => {
    let loaded: typeof PluginCatalogStore | undefined;
    await jest.isolateModulesAsync(async () => {
      loaded = await import('../../plugins/plugin-catalog-store');
    });
    if (!loaded) throw new Error('plugin-catalog-store did not load');
    return loaded;
  };

  const catalog = (marketplaces: MarketplaceInfo[]): PluginsCache => ({
    version: 2,
    lastRefreshed: '2026-12-12T00:00:00.000Z',
    marketplaces,
  });

  it('discovers and assembles reachable providers without sending the outside registry or publishing', async () => {
    const { scanMarketplaceDisk } = await store();
    const known = [
      {
        id: 'acme',
        sourceUrl: 'https://github.com/acme/tools',
        installLocation: claudeDir,
      },
    ];
    const pluginRoot = join(root, 'local');
    mkdirSync(join(pluginRoot, '.codex-plugin'), { recursive: true });
    writeFileSync(
      join(pluginRoot, '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'tool' }),
    );
    await expect(
      scanMarketplaceDisk({
        phase: 'discover',
        known,
        listings: [{ name: 'local', index: 0, installedRoot: pluginRoot }],
      }),
    ).resolves.toMatchObject({
      phase: 'discover',
      sources: [{ id: 'local', codexScanOnly: true }],
    });
    const result = await scanMarketplaceDisk({
      phase: 'assemble',
      known,
      rows: [
        {
          id: 'local',
          sourceUrl: 'local',
          knownEntry: known[0],
          claude: { accepted: true },
          codex: {
            accepted: true,
            locations: [{ pluginName: 'tool', installRoot: pluginRoot }],
          },
        },
      ],
    });
    expect(result).toMatchObject({
      phase: 'assemble',
      marketplaces: [
        { id: 'local', plugins: [{ name: 'tool' }], validProviders: ['codex'] },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(claudeDir);
    for (const file of ['plugins-cache.json', 'plugin-cache-index.json'])
      expect(existsSync(join(root, file))).toBe(false);
  });

  // CAN-10198: Codex reports its marketplaces where they really are, so a
  // Codex home spelled through a symlink (`/var` → `/private/var`) still
  // crosses, and one listing outside every root is left out instead of
  // failing the whole refresh.
  it('discovers a Codex listing under the real path of a symlinked Codex home, leaving out one outside every root', async () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'c10198-codex-')));
    const linked = join(root, 'codex-home');
    symlinkSync(real, linked);
    try {
      process.env.CODEX_HOME = linked;
      const curated = join(real, '.tmp', 'plugins');
      mkdirSync(join(curated, 'tool', '.codex-plugin'), { recursive: true });
      writeFileSync(
        join(curated, 'tool', '.codex-plugin', 'plugin.json'),
        JSON.stringify({ name: 'tool' }),
      );
      const { scanMarketplaceDisk, publishPluginCatalog } = await store();
      const result = await scanMarketplaceDisk({
        phase: 'discover',
        known: [],
        listings: [
          { name: 'stray', index: 0, installedRoot: join(elsewhere, 'stray') },
          { name: 'openai-curated', index: 1, installedRoot: curated },
        ],
      });
      expect(result).toMatchObject({
        phase: 'discover',
        sources: [
          {
            id: 'openai-curated',
            listingIndex: 1,
            codexInstalledRoot: curated,
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain(elsewhere);
      // Install and enabled status attach by comparing a facet's install
      // location with the root Codex reported, so assembly and the saved
      // catalog keep Codex's spelling, not the Codex home's.
      const tool = join(curated, 'tool');
      const assembled = await scanMarketplaceDisk({
        phase: 'assemble',
        known: [],
        rows: [
          {
            id: 'openai-curated',
            sourceUrl: 'openai-curated',
            codexInstalledRoot: curated,
            claude: { accepted: false },
            codex: {
              accepted: true,
              locations: [{ pluginName: 'tool', installRoot: tool }],
            },
          },
        ],
      });
      if (assembled.phase !== 'assemble') throw new Error('expected assemble');
      const [row] = assembled.marketplaces;
      if (!row) throw new Error('expected a marketplace');
      expect(row.plugins[0]?.facets.codex?.installLocation).toBe(tool);
      await publishPluginCatalog(catalog([row]));
      const disk = JSON.parse(
        readFileSync(join(root, 'plugins-cache.json'), 'utf8'),
      ) as PluginsCache;
      expect(
        disk.marketplaces[0]?.plugins[0]?.facets.codex?.installLocation,
      ).toBe(tool);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  }, 30_000);

  const codexPlugin = (): string => {
    const pluginRoot = join(root, 'local');
    mkdirSync(join(pluginRoot, '.codex-plugin'), { recursive: true });
    writeFileSync(
      join(pluginRoot, '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'tool' }),
    );
    return pluginRoot;
  };

  it('assembles one row while an unrelated registration lies outside every root, tainting the omitted identity evidence', async () => {
    let loaded:
      | {
          store: typeof PluginCatalogStore;
          evidence: typeof PluginCopyProviderEvidence;
        }
      | undefined;
    await jest.isolateModulesAsync(async () => {
      loaded = {
        store: await import('../../plugins/plugin-catalog-store'),
        evidence: await import('../../plugins/plugin-copy-provider-evidence'),
      };
    });
    if (!loaded) throw new Error('plugin-catalog-store did not load');
    const { store: catalogStore, evidence } = loaded;
    const pluginRoot = codexPlugin();
    const stray = join(elsewhere, 'stray');
    const sweep = evidence.openPluginCopySweepEvidence({
      marketplaceName: 'curated',
      manifestPath: join(root, 'curated.json'),
    });
    const result = await evidence.pluginCopyProviderEvidence.run(sweep, () =>
      catalogStore.scanMarketplaceDisk({
        phase: 'assemble',
        known: [
          {
            id: 'stray',
            sourceUrl: 'https://github.com/acme/stray',
            installLocation: stray,
          },
        ],
        rows: [
          {
            id: 'local',
            sourceUrl: 'local',
            claude: { accepted: false },
            codex: {
              accepted: true,
              locations: [{ pluginName: 'tool', installRoot: pluginRoot }],
            },
          },
        ],
      }),
    );
    expect(result).toMatchObject({
      phase: 'assemble',
      marketplaces: [{ id: 'local', plugins: [{ name: 'tool' }] }],
    });
    expect(JSON.stringify(result)).not.toContain(elsewhere);
    expect(sweep.tainted).toBe(true);
  }, 30_000);

  it('bounds a provider diagnostic past the wire limit instead of refusing the whole scan', async () => {
    const { scanMarketplaceDisk } = await store();
    const pluginRoot = codexPlugin();
    const long = `tool: ${'x'.repeat(40_000)}`;
    const result = await scanMarketplaceDisk({
      phase: 'assemble',
      known: [],
      rows: [
        {
          id: 'local',
          sourceUrl: 'local',
          claude: { accepted: false, error: long },
          codex: {
            accepted: true,
            error: long,
            locations: [{ pluginName: 'tool', installRoot: pluginRoot }],
          },
        },
      ],
    });
    if (result.phase !== 'assemble') throw new Error('expected assemble');
    const [row] = result.marketplaces;
    expect(row?.plugins.map((plugin) => plugin.name)).toEqual(['tool']);
    for (const error of [
      row?.providerStatus.claude.error,
      row?.providerStatus.codex.error,
    ]) {
      expect(error?.startsWith('tool: xxx')).toBe(true);
      expect(error?.length).toBeLessThanOrEqual(16_384);
    }
  }, 30_000);

  it('publishes an unrelated update without the out-of-root Claude rows, and never sends their paths', async () => {
    expect(`${claudeDir}/`.startsWith(`${homedir()}/`)).toBe(false);
    const { publishPluginCatalog } = await store();
    const local = catalogMarketplace(
      'acme',
      'https://github.com/acme/acme.git',
      ['tool'],
      {
        installLocation: join(root, 'marketplaces', 'acme'),
      },
    );
    const [tool] = local.plugins;
    if (!tool) throw new Error('fixture plugin missing');
    tool.globalInstallStatus = {
      claude: {
        available: true,
        installed: true,
        installPath: join(claudeDir, 'plugins', 'cache', 'acme', 'tool'),
      },
      checkedAt: '2026-12-12T00:00:00.000Z',
    };
    const external = catalogMarketplace(
      'external',
      'https://github.com/acme/external.git',
      ['other'],
      {
        installLocation: join(claudeDir, 'plugins', 'marketplaces', 'external'),
      },
    );

    const committed = await publishPluginCatalog(catalog([local, external]));

    expect(committed.marketplaces.map((row) => row.id)).toEqual(['acme']);
    const written = readFileSync(join(root, 'plugins-cache.json'), 'utf8');
    expect(written).not.toContain(claudeDir);
    const disk = JSON.parse(written) as {
      marketplaces: MarketplaceInfo[];
    };
    expect(disk.marketplaces.map((row) => row.id)).toEqual(['acme']);
    expect(disk.marketplaces[0]?.installLocation).toBe(
      join(root, 'marketplaces', 'acme'),
    );
    expect(
      disk.marketplaces[0]?.plugins[0]?.globalInstallStatus?.claude,
    ).toEqual({ available: true, installed: true });
  }, 30_000);

  it('still refuses any other host path outside every admitted root, with nothing written', async () => {
    const { publishPluginCatalog } = await store();
    const stray = catalogMarketplace(
      'stray',
      'https://github.com/acme/stray.git',
      ['x'],
      {
        installLocation: join(elsewhere, 'stray'),
      },
    );
    await expect(publishPluginCatalog(catalog([stray]))).rejects.toThrow(
      /outside the folders the background service can write for/,
    );
    expect(existsSync(join(root, 'plugins-cache.json'))).toBe(false);
  }, 30_000);

  it('keeps the Codex side of a mixed marketplace whose Claude side is under the folder, through single and pair publication', async () => {
    const { publishPluginCatalog, publishPluginCachePair } = await store();
    const claudeRoot = join(claudeDir, 'plugins', 'marketplaces', 'mixed');
    const codexRoot = join(root, 'codex', 'mixed');
    const mixed = catalogMarketplace(
      'mixed',
      'https://github.com/acme/mixed.git',
      ['both', 'claude-only'],
      { installLocation: claudeRoot },
      ['claude', 'codex'],
    );
    mixed.providerStatus.claude.installLocation = claudeRoot;
    mixed.providerStatus.codex.installLocation = codexRoot;
    for (const plugin of mixed.plugins) {
      const { claude, codex } = plugin.facets;
      if (!claude || !codex) throw new Error('fixture facets missing');
      claude.installLocation = claudeRoot;
      claude.sourcePath = join(claudeRoot, 'plugins', plugin.name);
      codex.installLocation = codexRoot;
      codex.sourcePath = join(codexRoot, 'plugins', plugin.name);
      codex.description = `${plugin.name} for Codex`;
      plugin.sourcePath = claude.sourcePath;
    }
    const claudeOnly = mixed.plugins[1];
    if (!claudeOnly) throw new Error('fixture plugin missing');
    claudeOnly.facets = { claude: claudeOnly.facets.claude };
    claudeOnly.providerSupport = { claude: 'native', codex: 'compat' };

    const expectCodexSide = (row: MarketplaceInfo | undefined): void => {
      expect(row).toMatchObject({
        id: 'mixed',
        installLocation: codexRoot,
        pluginCount: 1,
        validProviders: ['codex'],
        providerStatus: {
          claude: { accepted: false, state: 'invalid', pluginCount: 0 },
          codex: { installLocation: codexRoot },
        },
      });
      expect(row?.plugins).toHaveLength(1);
      expect(row?.plugins[0]).toMatchObject({
        name: 'both',
        description: 'both for Codex',
        sourcePath: join(codexRoot, 'plugins', 'both'),
        providerSupport: { claude: 'none', codex: 'native' },
      });
      expect(row?.plugins[0]?.facets.claude).toBeUndefined();
    };
    const onDisk = (): MarketplaceInfo | undefined => {
      const written = readFileSync(join(root, 'plugins-cache.json'), 'utf8');
      expect(written).not.toContain(claudeDir);
      return (JSON.parse(written) as { marketplaces: MarketplaceInfo[] })
        .marketplaces[0];
    };

    const single = await publishPluginCatalog(catalog([mixed]));
    expectCodexSide(single.marketplaces[0]);
    expectCodexSide(onDisk());

    const pair = await publishPluginCachePair(
      { version: 1, entries: {} },
      catalog([mixed]),
    );
    expectCodexSide(pair.catalog?.marketplaces[0]);
    expectCodexSide(onDisk());
  }, 30_000);

  it('keeps admitted Codex content nested under the folder (CODEX_HOME inside CLAUDE_CONFIG_DIR)', async () => {
    const codexHome = join(claudeDir, 'codex');
    process.env.CODEX_HOME = codexHome;
    const { publishPluginCatalog } = await store();
    const claudeRoot = join(claudeDir, 'plugins', 'marketplaces', 'mixed');
    const codexRoot = join(codexHome, 'marketplaces', 'mixed');
    const mixed = catalogMarketplace(
      'mixed',
      'https://github.com/acme/mixed.git',
      ['both'],
      { installLocation: claudeRoot },
      ['claude', 'codex'],
    );
    mixed.providerStatus.claude.installLocation = claudeRoot;
    mixed.providerStatus.codex.installLocation = codexRoot;
    const [both] = mixed.plugins;
    const claudeFacet = both?.facets.claude;
    const codexFacet = both?.facets.codex;
    if (!both || !claudeFacet || !codexFacet)
      throw new Error('fixture facets missing');
    claudeFacet.installLocation = claudeRoot;
    claudeFacet.sourcePath = join(claudeRoot, 'plugins', 'both');
    codexFacet.installLocation = codexRoot;
    codexFacet.sourcePath = join(codexRoot, 'plugins', 'both');
    both.sourcePath = claudeFacet.sourcePath;
    const codexOnly = catalogMarketplace(
      'codex-only',
      'https://github.com/acme/codex-only.git',
      ['cx'],
      { installLocation: join(codexHome, 'marketplaces', 'codex-only') },
      ['codex'],
    );
    const [cx] = codexOnly.plugins;
    if (!cx?.facets.codex) throw new Error('fixture facets missing');
    cx.facets.codex.installLocation = codexOnly.installLocation;
    cx.facets.codex.sourcePath = join(
      codexOnly.installLocation,
      'plugins',
      'cx',
    );
    cx.sourcePath = cx.facets.codex.sourcePath;

    const committed = await publishPluginCatalog(catalog([mixed, codexOnly]));

    const written = readFileSync(join(root, 'plugins-cache.json'), 'utf8');
    expect(written).not.toContain(claudeRoot);
    const disk = (JSON.parse(written) as { marketplaces: MarketplaceInfo[] })
      .marketplaces;
    for (const rows of [committed.marketplaces, disk]) {
      expect(rows.map((row) => row.id)).toEqual(['mixed', 'codex-only']);
      expect(rows[0]).toMatchObject({
        installLocation: codexRoot,
        pluginCount: 1,
        validProviders: ['codex'],
        providerStatus: {
          claude: { accepted: false, state: 'invalid', pluginCount: 0 },
          codex: { state: 'valid', pluginCount: 1, installLocation: codexRoot },
        },
      });
      expect(rows[0]?.plugins[0]).toMatchObject({
        name: 'both',
        sourcePath: join(codexRoot, 'plugins', 'both'),
        providerSupport: { claude: 'none', codex: 'native' },
      });
      expect(rows[0]?.plugins[0]?.facets.claude).toBeUndefined();
      expect(rows[1]).toMatchObject({
        installLocation: join(codexHome, 'marketplaces', 'codex-only'),
        pluginCount: 1,
        validProviders: ['codex'],
        providerStatus: { codex: { state: 'valid', pluginCount: 1 } },
      });
      expect(rows[1]?.plugins.map((plugin) => plugin.name)).toEqual(['cx']);
    }
  }, 30_000);

  it('recounts provider counts and validity after single plugins are left out', async () => {
    const { publishPluginCatalog } = await store();
    const linked = (
      marketplace: MarketplaceInfo,
      name: string,
    ): MarketplaceInfo['plugins'][number] => {
      const plugin = marketplace.plugins.find((entry) => entry.name === name);
      if (!plugin?.facets.claude) throw new Error('fixture plugin missing');
      plugin.facets = { claude: plugin.facets.claude };
      plugin.providerSupport = { claude: 'native', codex: 'none' };
      plugin.externalSource = {
        source: 'url',
        url: `file://${claudeDir}/repos/${name}`,
      };
      return plugin;
    };
    // Claude keeps one of its two plugins: still valid, count 1.
    const partial = catalogMarketplace(
      'partial',
      'https://github.com/acme/partial.git',
      ['both', 'linked'],
      { installLocation: join(root, 'marketplaces', 'partial') },
      ['claude', 'codex'],
    );
    linked(partial, 'linked');
    partial.providerStatus.codex.pluginCount = 1;
    // Claude loses its only plugin; the Codex side stays valid.
    const codexLeft = catalogMarketplace(
      'codex-left',
      'https://github.com/acme/codex-left.git',
      ['linked', 'cx'],
      { installLocation: join(root, 'marketplaces', 'codex-left') },
      ['claude', 'codex'],
    );
    linked(codexLeft, 'linked');
    const cx = codexLeft.plugins[1];
    if (!cx?.facets.codex) throw new Error('fixture plugin missing');
    cx.facets = { codex: cx.facets.codex };
    cx.providerSupport = { claude: 'none', codex: 'native' };
    codexLeft.providerStatus.claude.pluginCount = 1;
    codexLeft.providerStatus.codex.pluginCount = 1;
    // A Claude-only marketplace whose only plugin goes: nothing valid is left.
    const emptied = catalogMarketplace(
      'emptied',
      'https://github.com/acme/emptied.git',
      ['linked'],
      { installLocation: join(root, 'marketplaces', 'emptied') },
    );
    linked(emptied, 'linked');

    const committed = await publishPluginCatalog(
      catalog([partial, codexLeft, emptied]),
    );

    const written = readFileSync(join(root, 'plugins-cache.json'), 'utf8');
    expect(written).not.toContain(claudeDir);
    const disk = (JSON.parse(written) as { marketplaces: MarketplaceInfo[] })
      .marketplaces;
    for (const rows of [committed.marketplaces, disk]) {
      expect(rows.map((row) => row.id)).toEqual(['partial', 'codex-left']);
      expect(rows[0]).toMatchObject({
        pluginCount: 1,
        validProviders: ['claude', 'codex'],
        providerStatus: {
          claude: { state: 'valid', accepted: true, pluginCount: 1 },
          codex: { state: 'valid', pluginCount: 1 },
        },
      });
      expect(rows[0]?.plugins.map((plugin) => plugin.name)).toEqual(['both']);
      expect(rows[1]).toMatchObject({
        pluginCount: 1,
        validProviders: ['codex'],
        providerStatus: {
          claude: { state: 'invalid', pluginCount: 0 },
          codex: { state: 'valid', pluginCount: 1 },
        },
      });
      expect(rows[1]?.plugins.map((plugin) => plugin.name)).toEqual(['cx']);
    }
  }, 30_000);

  it("reads file: sources the way the publication does: a literal '%' in the folder and an encoded separator are both left out", async () => {
    const source = (url: string): MarketplaceInfo['plugins'][number] => ({
      ...catalogMarketplace('acme', 'https://github.com/acme/acme.git', [
        'linked',
      ]).plugins[0],
      externalSource: { source: 'url', url },
    });
    const publishWith = async (
      folder: string,
      url: string,
    ): Promise<PluginsCache> => {
      process.env.CLAUDE_CONFIG_DIR = folder;
      const { publishPluginCatalog } = await store();
      const acme = catalogMarketplace(
        'acme',
        'https://github.com/acme/acme.git',
        ['keep'],
        { installLocation: join(root, 'marketplaces', 'acme') },
      );
      acme.plugins.push(source(url));
      acme.pluginCount = 2;
      const committed = await publishPluginCatalog(catalog([acme]));
      const written = readFileSync(join(root, 'plugins-cache.json'), 'utf8');
      expect(written).not.toContain(url);
      return committed;
    };

    // Git reads `%20` in a local source literally: this names the folder.
    const percent = realpathSync(
      mkdtempSync(join(tmpdir(), 'c9911-claude%20cfg-')),
    );
    try {
      const committed = await publishWith(percent, `file://${percent}/repo`);
      expect(committed.marketplaces[0]?.plugins.map((p) => p.name)).toEqual([
        'keep',
      ]);
    } finally {
      rmSync(percent, { recursive: true, force: true });
    }

    // Decoded as Git may read it, `%2F` is a separator into the folder.
    const committed = await publishWith(
      claudeDir,
      `file://${claudeDir}%2Frepo`,
    );
    expect(committed.marketplaces[0]?.plugins.map((p) => p.name)).toEqual([
      'keep',
    ]);
  }, 30_000);
});

describe('A typed New Bot job is described as a template would, never authority (CAN-10625)', () => {
  const SUGGESTION = {
    description: 'Looks into failed CI runs and fixes real failures.',
    suggested: {
      routines: [
        {
          id: 'daily-ci',
          name: 'Daily CI summary',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          prompt: 'Summarize yesterday failed CI runs.',
        },
      ],
      triggers: { linear: [], github: ['ci_failed'], webhook: [] },
    },
  };

  function fakeEvent(): IpcMainInvokeEvent {
    const sender = Object.assign(new EventEmitter(), { id: 9 });
    return { sender } as unknown as IpcMainInvokeEvent;
  }

  it('the reply passes only through the template schema; empty sources drop out', () => {
    expect(parseBotJobSuggestion(SUGGESTION)).toEqual({
      description: SUGGESTION.description,
      suggested: {
        routines: SUGGESTION.suggested.routines,
        triggers: { github: ['ci_failed'] },
      },
    });
    const refused = [
      // A link, a path, an unknown event, events out of the Triggers tab
      // order, a cron that never recurs, an extra field.
      { ...SUGGESTION, description: 'Reads https://example.com daily.' },
      { ...SUGGESTION, description: 'Reads /Users/ana/notes daily.' },
      {
        ...SUGGESTION,
        suggested: { ...SUGGESTION.suggested, triggers: { github: ['push'] } },
      },
      {
        ...SUGGESTION,
        suggested: {
          ...SUGGESTION.suggested,
          triggers: { github: ['review_requested', 'ci_failed'] },
        },
      },
      {
        ...SUGGESTION,
        suggested: {
          ...SUGGESTION.suggested,
          routines: [
            {
              ...SUGGESTION.suggested.routines[0],
              schedule: {
                kind: 'cron',
                expression: 'never',
                timezone: 'local',
              },
            },
          ],
        },
      },
      { ...SUGGESTION, extra: true },
    ];
    for (const value of refused)
      expect(parseBotJobSuggestion(value)).toBeNull();
  });

  it('main admits only its own window with Bots on, and replies with reason codes, never the job', async () => {
    const route: typeof BotJobSuggestionRoute =
      await import('../../ipc/bot-job-suggestion');
    const jobs: string[] = [];
    let answer: unknown = 'invalid';
    let enabled = true;
    let trusted = true;
    const handle = route.createBotJobSuggestionHandler({
      isTrustedSender: () => trusted,
      isEnabled: () => enabled,
      suggest: (job) => {
        jobs.push(job);
        const parsed = parseBotJobSuggestion(answer);
        return Promise.resolve(
          parsed === null ? 'invalid' : { suggestion: parsed },
        );
      },
    });
    const job = 'Fix failing CI on my pull requests, secret plan X';
    const ask = (): Promise<unknown> =>
      handle(fakeEvent(), { requestId: 'r1', job });
    await expect(ask()).resolves.toEqual({ ok: false, reason: 'invalid' });
    answer = SUGGESTION;
    await expect(ask()).resolves.toMatchObject({
      ok: true,
      suggestion: { description: SUGGESTION.description },
    });
    expect(jobs).toEqual([job, job]);
    enabled = false;
    await expect(ask()).rejects.toThrow("Bots aren't available.");
    enabled = true;
    trusted = false;
    const refusal = await ask().then(
      () => '',
      (error: unknown) => String(error),
    );
    expect(refusal).not.toContain('secret plan');
    trusted = true;
    await expect(
      handle(fakeEvent(), { requestId: 'r1', job: '   ' }),
    ).rejects.toThrow('Invalid New Bot request.');
    expect(jobs).toHaveLength(2);
  });

  it('binds a one-use New Bot broker ticket to its original model and drops it on cancellation', async () => {
    const { withHelperProxyTicket, takeHelperProxyTicket } =
      await import('../../lib/helper-proxy-ticket');
    const controller = new AbortController();
    const request = { model: 'haiku', routing: { onDeviceOnly: false } };
    const dispose = jest.fn();
    const invocation = {
      providerType: 'claude' as const,
      harness: 'claude' as const,
      source: 'ai-gateway' as const,
      aiCreditsRouted: true,
      dispose,
      envOverride: {
        ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_BASE_URL:
          'http://127.0.0.1:4141/codex-gateway/' + 'a'.repeat(48),
      },
    };
    await withHelperProxyTicket(
      request,
      invocation,
      (proxyTicket) => {
        const lookup = {
          ...request,
          routing: { ...request.routing, proxyTicket },
        };
        expect(() =>
          takeHelperProxyTicket({ ...lookup, model: 'other' }),
        ).toThrow();
        expect(takeHelperProxyTicket(lookup).route.leaseId).toBe(proxyTicket);
        expect(() => takeHelperProxyTicket(lookup)).toThrow();
        return Promise.resolve();
      },
      controller.signal,
    );
    expect(dispose).toHaveBeenCalledTimes(1);
    await withHelperProxyTicket(
      request,
      invocation,
      (proxyTicket) => {
        controller.abort();
        expect(() =>
          takeHelperProxyTicket({
            ...request,
            routing: { ...request.routing, proxyTicket },
          }),
        ).toThrow();
        return Promise.resolve();
      },
      controller.signal,
    );
  });

  it('cancels the older New Bot job on replacement and the live one on close even if the helper stalls', async () => {
    const route = await import('../../ipc/bot-job-suggestion');
    const event = fakeEvent();
    const signals: AbortSignal[] = [];
    const handle = route.createBotJobSuggestionHandler({
      isTrustedSender: () => true,
      isEnabled: () => true,
      suggest: (_job, controller) => {
        signals.push(controller.signal);
        return new Promise<never>(() => undefined);
      },
    });
    const first = handle(event, { requestId: 'old', job: 'Old job' });
    const second = handle(event, { requestId: 'new', job: 'New job' });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    event.sender.emit('destroyed');
    await expect(Promise.all([first, second])).resolves.toEqual(
      Array(2).fill({ ok: false, reason: 'cancelled' }),
    );
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(event.sender.listenerCount('destroyed')).toBe(0);
  });

  it('a model that never answers times out with a reason code', async () => {
    const route: typeof BotJobSuggestionRoute =
      await import('../../ipc/bot-job-suggestion');
    const handle = route.createBotJobSuggestionHandler({
      isTrustedSender: () => true,
      isEnabled: () => true,
      timeoutMs: 20,
      suggest: (_job, controller) =>
        new Promise((_resolve, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    });
    await expect(
      handle(fakeEvent(), { requestId: 'r2', job: 'Daily standup' }),
    ).resolves.toEqual({ ok: false, reason: 'timeout' });
  });
});

describe('Fix and Fix all rewrite only flagged instruction lines (CAN-10030)', () => {
  // Built at runtime so no secret-shaped literal is committed.
  const SECRET_LINE = `token: ghp_${'a1B2c3D4e5'.repeat(4)}`;
  const INSTRUCTIONS = [
    '# Helper',
    'Read /Users/ana/notes/plan.md first.',
    '  - Ask ana@example.com for access.',
    'Be brief.',
    `${SECRET_LINE} in /Users/ana/key.txt`,
    'Logs live in /Users/ana/logs.',
  ].join('\r\n');
  const BOT = 'bot_01m989c9m0zc6vwdz24r4730bz';

  function fakeEvent(): IpcMainInvokeEvent {
    const sender = Object.assign(new EventEmitter(), { id: 7 });
    return { sender } as unknown as IpcMainInvokeEvent;
  }

  async function loadRoute(): Promise<typeof BotShareFixRoute> {
    return import('../../ipc/bot-share-fix');
  }

  function route(
    handlers: typeof BotShareFixRoute,
    replies: Record<number, string>,
    overrides: Partial<BotShareFixRoute.BotShareFixDependencies> = {},
  ): {
    readonly handle: (lines: readonly number[]) => Promise<unknown>;
    readonly sent: { id: number; text: string }[][];
    readonly checks: () => number;
  } {
    const sent: { id: number; text: string }[][] = [];
    let checks = 0;
    const handler = handlers.createBotShareFixHandler({
      isTrustedSender: () => true,
      isEnabled: () => true,
      check: () => {
        checks += 1;
        return Promise.resolve('available');
      },
      read: () => Promise.resolve({ content: INSTRUCTIONS, revision: 'rev-1' }),
      call: (lines) => {
        sent.push(lines.map((line) => ({ ...line })));
        return Promise.resolve(
          new Map(
            lines.flatMap(({ id }) =>
              replies[id] === undefined ? [] : [[id, replies[id]] as const],
            ),
          ),
        );
      },
      ...overrides,
    });
    return {
      handle: (lines) =>
        handler(fakeEvent(), { requestId: 'r1', botId: BOT, lines }),
      sent,
      checks: () => checks,
    };
  }

  it('returns a reason code if the daemon refuses a previously admitted model', async () => {
    const { HelperPolicyBlockedError } =
      await import('@canopy/core-runtime/node/agent/helpers');
    const fix = route(
      await loadRoute(),
      {},
      {
        call: () => Promise.reject(new HelperPolicyBlockedError('blocked')),
      },
    );
    await expect(fix.handle([2])).resolves.toEqual({
      ok: false,
      reason: 'policy_blocked',
    });
  });

  it('only lines with a path or email and no secret may be sent', () => {
    expect([...botShareFixableLines(INSTRUCTIONS)]).toEqual([2, 3, 6]);
    // A line with a secret is never sent, even with a path on it too.
    expect(botShareFixableLines(`${SECRET_LINE} /Users/ana`).size).toBe(0);
  });

  it('a check sends nothing to a model; a Fix sends only the flagged lines it names', async () => {
    const handlers = await loadRoute();
    const fix = route(handlers, {
      2: 'Read the plan in <your project folder> first.',
    });
    await expect(fix.handle([])).resolves.toEqual({
      ok: true,
      revision: '',
      proposals: [],
    });
    expect(fix.checks()).toBe(1);
    expect(fix.sent).toEqual([]);
    // Line 4 has no problem and line 5 holds a secret: neither is sent.
    const reply = await fix.handle([2, 4, 5]);
    expect(fix.sent).toEqual([
      [{ id: 2, text: 'Read /Users/ana/notes/plan.md first.' }],
    ]);
    expect(reply).toEqual({
      ok: true,
      revision: 'rev-1',
      proposals: [
        {
          line: 2,
          before: 'Read /Users/ana/notes/plan.md first.',
          after: 'Read the plan in <your project folder> first.',
        },
      ],
    });
    await expect(fix.handle([4, 5])).resolves.toEqual({
      ok: false,
      reason: 'nothing_to_fix',
    });
    expect(fix.sent).toHaveLength(1);
  });

  it('Fix all checks every reply: a line that still fails, or is missing, is not offered', async () => {
    const handlers = await loadRoute();
    const fix = route(handlers, {
      2: 'Read the plan\nfrom /Users/bob/plan.md',
      3: '- Ask the Bot’s owner for access.',
      // A zero-width space can't hide a path from the check.
      6: 'Logs live in /Us\u200Bers/bob/logs.',
    });
    const reply = await fix.handle([2, 3, 6]);
    expect(reply).toEqual({
      ok: true,
      revision: 'rev-1',
      proposals: [
        {
          line: 2,
          before: 'Read /Users/ana/notes/plan.md first.',
          after: null,
        },
        {
          line: 3,
          before: '  - Ask ana@example.com for access.',
          // One line, its indent kept.
          after: '  - Ask the Bot’s owner for access.',
        },
        { line: 6, before: 'Logs live in /Users/ana/logs.', after: null },
      ],
    });
  });

  it('applies only the fixed lines, keeps every separator, and refuses a line that moved', () => {
    const proposals = [
      {
        line: 3,
        before: '  - Ask ana@example.com for access.',
        after: '  - Ask the owner.',
      },
      { line: 6, before: 'Logs live in /Users/ana/logs.', after: null },
    ];
    expect(applyBotShareFixes(INSTRUCTIONS, proposals)).toBe(
      INSTRUCTIONS.replace(
        '  - Ask ana@example.com for access.',
        '  - Ask the owner.',
      ),
    );
    expect(
      applyBotShareFixes(
        INSTRUCTIONS.replace('ana@example.com', 'x@y.org'),
        proposals,
      ),
    ).toBeNull();
  });

  it('a model that never answers ends as a timeout and a refused sign-in as no access, with no text', async () => {
    const handlers = await loadRoute();
    const slow = route(
      handlers,
      {},
      {
        timeoutMs: 5,
        call: (_lines, controller) =>
          new Promise((_resolve, reject) => {
            controller.signal.addEventListener('abort', () =>
              reject(new Error('aborted /Users/ana/notes/plan.md')),
            );
          }),
      },
    );
    // A check that never settles is bounded too.
    const hung = route(
      handlers,
      {},
      {
        timeoutMs: 5,
        check: () => new Promise(() => undefined),
      },
    );
    await expect(hung.handle([])).resolves.toEqual({
      ok: false,
      reason: 'timeout',
    });
    await expect(slow.handle([2])).resolves.toEqual({
      ok: false,
      reason: 'timeout',
    });
    const signedOut = route(
      handlers,
      {},
      {
        check: () => {
          const error = new Error('Sign in to Claude');
          error.name = 'HelperNoBillingSourceError';
          return Promise.reject(error);
        },
      },
    );
    await expect(signedOut.handle([])).resolves.toEqual({
      ok: false,
      reason: 'no_access',
    });
  });
});

describe('A share kind this build cannot open asks for an update (CAN-9636)', () => {
  const SHARE_ID = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';
  const BRAND = { appName: 'Zebra Desk', serverName: 'Zebra Cloud' };
  const skillReads: string[] = [];
  let deepLink: typeof DeepLinkModule | undefined;
  const resolveShareSnapshot: typeof DeepLinkModule.resolveShareSnapshot = (
    ...args
  ) => {
    if (!deepLink) throw new Error('Share resolver not loaded.');
    return deepLink.resolveShareSnapshot(...args);
  };
  afterAll(() => {
    deepLink = undefined;
  });

  beforeAll(() => {
    jest.isolateModules(() => {
      // Core-daemon reads the share (CAN-9913 L7); its answer for a gone one.
      jest.doMock('../../lib/daemon-share-resolve-route', (): object => ({
        resolveShareInDaemon: ({ externalId }: { externalId: string }) => {
          skillReads.push(externalId);
          return Promise.resolve({ ok: false, reason: 'not-found' });
        },
      }));
      deepLink = jest.requireActual<typeof DeepLinkModule>(
        '../../ipc/deep-link',
      );
    });
    // The isolated graph holds the mock; keep it out of later registries.
    forgetDoMock('../../lib/daemon-share-resolve-route');
  });
  beforeEach(() => {
    skillReads.length = 0;
  });

  it('a kind the protocol names but this build does not open asks for an update, without echoing the link', async () => {
    await expect(
      resolveShareSnapshot({ entity: 'bot', externalId: SHARE_ID }),
    ).resolves.toEqual({ ok: false, reason: 'unsupported-kind' });
    expect(skillReads).toEqual([]);
    const copy = shareLandingErrorCopy('unsupported-kind', 'skill', BRAND);
    expect(copy).toBe('Update Zebra Desk to open this link.');
    expect(copy).not.toContain(SHARE_ID);
    expect(copy.toLowerCase()).not.toContain('bot');
    const action = shareLandingRecoveryAction('unsupported-kind');
    expect(action).toBe('check-for-updates');
    expect(action && shareLandingRecoveryActionLabel(action)).toBe(
      'Check for updates',
    );
  });

  it('a supported kind whose share is gone still says not found', async () => {
    await expect(
      resolveShareSnapshot({ entity: 'skill', externalId: SHARE_ID }),
    ).resolves.toEqual({ ok: false, reason: 'not-found' });
    expect(skillReads).toEqual([SHARE_ID]);
    expect(shareLandingRecoveryAction('not-found')).toBeNull();
  });

  it('text that is not a protocol kind, or a malformed id, stays not found', async () => {
    for (const entity of ['widget', 'constructor', 'toString', 'Bot']) {
      await expect(
        resolveShareSnapshot({ entity, externalId: SHARE_ID }),
      ).resolves.toEqual({ ok: false, reason: 'not-found' });
    }
    for (const externalId of ['not-a-uuid', SHARE_ID.toUpperCase(), 7]) {
      await expect(
        resolveShareSnapshot({ entity: 'bot', externalId }),
      ).resolves.toEqual({ ok: false, reason: 'not-found' });
    }
    await expect(
      resolveShareSnapshot({
        entity: 'bot',
        externalId: SHARE_ID,
        automationSource: 'curated',
      }),
    ).resolves.toEqual({ ok: false, reason: 'not-found' });
    expect(skillReads).toEqual([]);
  });
});

describe('An organization share opened in another scope offers that organization (CAN-10112)', () => {
  const SHARE_ID = '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const ORG_ID = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
  const OTHER_ORG_ID = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
  const PERSONAL_ORG_ID = '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
  const BRAND = { appName: 'Zebra Desk', serverName: 'Zebra Cloud' };
  let refusal = 'Agent unavailable (context-mismatch)';
  let cloudOwner: unknown = {
    type: 'organization',
    id: ORG_ID,
    name: 'Share Name',
  };
  let cloudFails = false;
  let context:
    | { kind: 'personal' }
    | { kind: 'organization'; organizationId: string } = { kind: 'personal' };
  const cloudReads: string[] = [];
  const daemonReads: unknown[] = [];
  let daemonAnswer: unknown = { ok: false, reason: 'not-found' };
  let deepLink: typeof DeepLinkModule | undefined;
  const resolveShareSnapshot: typeof DeepLinkModule.resolveShareSnapshot = (
    ...args
  ) => {
    if (!deepLink) throw new Error('Share resolver not loaded.');
    return deepLink.resolveShareSnapshot(...args);
  };
  afterAll(() => {
    deepLink = undefined;
  });

  beforeAll(() => {
    jest.isolateModules(() => {
      const client = jest.requireActual<typeof CanopyCloudClient>(
        '../../canopy-cloud/client',
      );
      // The scoped Agent arm raises the production refusal shape: it crosses
      // the daemon (`core.agentSharing.get`) as a plain message.
      jest.doMock('../../canopy-cloud/public-share-client', (): object => ({
        getScopedAgentShareSnapshot: () => Promise.reject(new Error(refusal)),
      }));
      // Every other kind is core-daemon's `core.share.resolve` (CAN-9913 L7).
      jest.doMock('../../lib/daemon-share-resolve-route', (): object => ({
        resolveShareInDaemon: (params: unknown) => {
          daemonReads.push(params);
          return Promise.resolve(daemonAnswer);
        },
      }));
      jest.doMock('../../canopy-cloud/client', (): object => ({
        ...client,
        requestCanopyCloudJson: (path: string) => {
          cloudReads.push(path);
          return cloudFails
            ? Promise.reject(
                new client.CanopyCloudClientError('http-error', 'Gone', 404),
              )
            : Promise.resolve({ id: SHARE_ID, owner: cloudOwner });
        },
      }));
      jest.doMock('../../lib/workspace-context-service', (): object => ({
        getWorkspaceContextService: () => ({
          personalOrganizationId: () => PERSONAL_ORG_ID,
          getState: () => ({
            context,
            revision: 3,
            organizations: [
              { id: ORG_ID, name: 'Acme Robotics', role: 'MEMBER' },
              { id: PERSONAL_ORG_ID, name: 'Mine', role: 'OWNER' },
            ],
          }),
        }),
      }));
      deepLink = jest.requireActual<typeof DeepLinkModule>(
        '../../ipc/deep-link',
      );
    });
    forgetDoMock('../../canopy-cloud/public-share-client');
    forgetDoMock('../../lib/daemon-share-resolve-route');
    forgetDoMock('../../canopy-cloud/client');
    forgetDoMock('../../lib/workspace-context-service');
  });
  beforeEach(() => {
    refusal = 'Agent unavailable (context-mismatch)';
    cloudOwner = { type: 'organization', id: ORG_ID, name: 'Share Name' };
    cloudFails = false;
    context = { kind: 'personal' };
    cloudReads.length = 0;
    daemonReads.length = 0;
    daemonAnswer = { ok: false, reason: 'not-found' };
  });

  it('a member is offered a switch named from their own organization list, never the share', async () => {
    await expect(
      resolveShareSnapshot({
        entity: 'agent',
        externalId: SHARE_ID,
        audience: 'ORGANIZATION',
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'context-mismatch',
      organization: { id: ORG_ID, name: 'Acme Robotics' },
    });
    expect(cloudReads).toEqual([expect.stringMatching(/\/agents\/7a2b3c4d-/)]);
    const copy = shareLandingErrorCopy(
      'context-mismatch',
      'agent',
      BRAND,
      'Acme Robotics',
    );
    expect(copy).toBe('Switch to Acme Robotics to open this share.');
    expect(shareLandingErrorCopy('context-mismatch', 'agent', BRAND)).toBe(
      'Switch to the organization that owns this share, then try again.',
    );
    const action = shareLandingRecoveryAction('context-mismatch');
    expect(action).toBe('switch-organization');
    expect(action && shareLandingRecoveryActionLabel(action)).toBe(
      'Switch organization',
    );
  });

  it('every other kind asks core-daemon, whose offer or outage main passes on without reading the cloud', async () => {
    const offer = {
      ok: false,
      reason: 'context-mismatch',
      organization: { id: ORG_ID, name: 'Acme Robotics' },
    };
    for (const entity of ['skill', 'plugin', 'collection', 'automation']) {
      daemonAnswer = offer;
      await expect(
        resolveShareSnapshot({
          entity,
          externalId: SHARE_ID,
          audience: 'TEAM',
        }),
      ).resolves.toEqual(offer);
      // No Electron fallback: an unavailable daemon is the landing's outage.
      daemonAnswer = { ok: false, reason: 'cloud-unreachable' };
      await expect(
        resolveShareSnapshot({
          entity,
          externalId: SHARE_ID,
          audience: 'TEAM',
        }),
      ).resolves.toEqual({ ok: false, reason: 'cloud-unreachable' });
    }
    expect(daemonReads).toHaveLength(8);
    expect(daemonReads[0]).toEqual({
      entity: 'skill',
      externalId: SHARE_ID,
      audience: 'TEAM',
    });
    expect(cloudReads).toEqual([]);
  });

  it('a non-member, an active owner, another refusal, a failed read or a public link stay not found', async () => {
    const scoped = {
      entity: 'agent',
      externalId: SHARE_ID,
      audience: 'ORGANIZATION',
    };
    cloudOwner = { type: 'organization', id: OTHER_ORG_ID, name: 'Hidden' };
    await expect(resolveShareSnapshot(scoped)).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
    cloudOwner = { type: 'organization', id: ORG_ID, name: 'Share Name' };
    context = { kind: 'organization', organizationId: ORG_ID };
    await expect(resolveShareSnapshot(scoped)).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
    cloudOwner = { type: 'organization', id: PERSONAL_ORG_ID, name: 'Mine' };
    await expect(resolveShareSnapshot(scoped)).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
    context = { kind: 'personal' };
    cloudOwner = { type: 'user', id: 'u-1', name: 'Someone' };
    await expect(resolveShareSnapshot(scoped)).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
    cloudOwner = { type: 'organization', id: ORG_ID, name: 'Share Name' };
    cloudFails = true;
    await expect(resolveShareSnapshot(scoped)).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
    cloudFails = false;
    cloudReads.length = 0;
    refusal = 'Agent unavailable (access-removed)';
    await expect(resolveShareSnapshot(scoped)).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
    refusal = 'Agent unavailable (context-mismatch)';
    await expect(
      resolveShareSnapshot({ entity: 'agent', externalId: SHARE_ID }),
    ).resolves.toEqual({ ok: false, reason: 'not-found' });
    expect(cloudReads).toEqual([]);
  });
});

describe('A scoped model preset the cloud refuses reads as the same refusal as every other kind (CAN-10125)', () => {
  const SHARE_ID = '8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
  const BRAND = { appName: 'Zebra Desk', serverName: 'Zebra Cloud' };
  const UNAVAILABLE =
    "This share isn't available. It may no longer exist, or you may not have access.";
  // The payload the daemon's `core.agentSharing.get` sends for each cloud
  // answer (core-runtime `toAgentSharingOperationError`).
  let daemonPayload: CoreClient.CanopyClientError['payload'] = {
    kind: 'not_found',
    code: 'core.agentSharing.notFound',
    message: 'HTTP 404: Not found',
    retry: { kind: 'never' },
  };
  const cloudReads: string[] = [];
  let deepLink: typeof DeepLinkModule | undefined;
  const resolveShareSnapshot: typeof DeepLinkModule.resolveShareSnapshot = (
    ...args
  ) => {
    if (!deepLink) throw new Error('Share resolver not loaded.');
    return deepLink.resolveShareSnapshot(...args);
  };
  afterAll(() => {
    deepLink = undefined;
  });
  let unwrapAgentSharingError: typeof DaemonAgentSharingRoute.unwrapAgentSharingError;
  let CanopyClientError: typeof CoreClient.CanopyClientError;

  beforeAll(() => {
    jest.isolateModules(() => {
      // The isolated graph's own classes, so `instanceof` sees the daemon's
      // error and the cloud client's error as production does.
      ({ CanopyClientError } = jest.requireActual<typeof CoreClient>(
        '@canopy/core-client',
      ));
      const route = jest.requireActual<typeof DaemonAgentSharingRoute>(
        '../../canopy-runtime/daemon-agent-sharing-route',
      );
      ({ unwrapAgentSharingError } = route);
      const client = jest.requireActual<typeof CanopyCloudClient>(
        '../../canopy-cloud/client',
      );
      // Only the daemon connection is faked: the real public-share-client,
      // canopy-server-client and `unwrapAgentSharingError` carry the error.
      jest.doMock(
        '../../canopy-runtime/daemon-agent-sharing-route',
        (): object => ({
          ...route,
          getDaemonAgentSharingRoute: () => ({
            get: () => Promise.reject(new CanopyClientError(daemonPayload)),
          }),
        }),
      );
      jest.doMock('../../canopy-cloud/client', (): object => ({
        ...client,
        requestCanopyCloudJson: (path: string) => {
          cloudReads.push(path);
          return Promise.reject(
            new client.CanopyCloudClientError('http-error', 'Gone', 404),
          );
        },
      }));
      deepLink = jest.requireActual<typeof DeepLinkModule>(
        '../../ipc/deep-link',
      );
    });
    forgetDoMock('../../canopy-runtime/daemon-agent-sharing-route');
    forgetDoMock('../../canopy-cloud/client');
  });
  beforeEach(() => {
    cloudReads.length = 0;
  });

  const scoped = {
    entity: 'agent',
    externalId: SHARE_ID,
    audience: 'ORGANIZATION',
  };
  const refusedWith = async (
    payload: CoreClient.CanopyClientError['payload'],
  ): ReturnType<typeof DeepLinkModule.resolveShareSnapshot> => {
    daemonPayload = payload;
    return resolveShareSnapshot(scoped);
  };

  // The daemon's own classifier turns the host's serialized cloud answer
  // into the payload it sends, so a change to that mapping shows up here.
  const daemonAnswer = (
    detail: ConstructorParameters<typeof AgentSharingHostError>[0],
  ): CoreClient.CanopyClientError['payload'] =>
    toAgentSharingOperationError(new AgentSharingHostError(detail)).payload;

  it('a cloud 404, 403 or 401 across the daemon maps like the same status on every other kind', async () => {
    const result = await refusedWith(
      daemonAnswer({
        kind: 'cloud',
        cloudCode: 'http-error',
        status: 404,
        message: 'HTTP 404: Not found',
        isValidatedServerError: true,
      }),
    );
    expect(result).toEqual({ ok: false, reason: 'not-found' });
    expect(shareLandingErrorCopy('not-found', 'agent', BRAND)).toBe(
      UNAVAILABLE,
    );
    await expect(
      refusedWith(
        daemonAnswer({
          kind: 'cloud',
          cloudCode: 'http-error',
          status: 403,
          message: 'HTTP 403: Forbidden',
          isValidatedServerError: true,
        }),
      ),
    ).resolves.toEqual({ ok: false, reason: 'not-a-member' });
    for (const detail of [
      {
        kind: 'cloud',
        cloudCode: 'http-error',
        status: 401,
        message: 'HTTP 401: Unauthorized',
      },
      { kind: 'cloud', cloudCode: 'missing-api-key', message: 'No key.' },
    ] satisfies ReadonlyArray<
      ConstructorParameters<typeof AgentSharingHostError>[0]
    >) {
      await expect(refusedWith(daemonAnswer(detail))).resolves.toEqual({
        ok: false,
        reason: 'sign-in-required',
      });
    }
    // No owner lookup: nothing about the organization is read or shown.
    expect(cloudReads).toEqual([]);
  });

  it('a transport failure, an unlisted daemon error or a near miss still reads as unreachable', async () => {
    for (const payload of [
      daemonAnswer({
        kind: 'cloud',
        cloudCode: 'network-error',
        message: 'fetch failed',
      }),
      {
        kind: 'unavailable',
        message: 'Agent sharing daemon connection is closed.',
        retry: { kind: 'never' },
      },
      {
        kind: 'failed_precondition',
        code: 'core.agentSharing.unavailable',
        message: 'fetch failed',
        retry: { kind: 'never' },
      },
      // The kind alone is not enough: only the exact agent-sharing pair is.
      {
        kind: 'not_found',
        code: 'core.agentDefinitions.notFound',
        message: 'Not found',
        retry: { kind: 'never' },
      },
      {
        kind: 'permission_denied',
        code: 'core.agentSharing.notFound',
        message: 'Denied',
        retry: { kind: 'never' },
      },
    ] satisfies ReadonlyArray<CoreClient.CanopyClientError['payload']>) {
      await expect(refusedWith(payload)).resolves.toEqual({
        ok: false,
        reason: 'cloud-unreachable',
      });
    }
    expect(shareLandingErrorCopy('cloud-unreachable', 'agent', BRAND)).toBe(
      "Couldn't reach Zebra Cloud. Check your connection and try again.",
    );
  });

  it('a context refusal keeps precedence, and the unwrapped error keeps its message and name', async () => {
    await expect(
      refusedWith({
        kind: 'failed_precondition',
        code: 'core.agentSharing.unavailable',
        message: 'Agent unavailable (context-mismatch)',
        retry: { kind: 'never' },
      }),
    ).resolves.toEqual({ ok: false, reason: 'not-found' });
    // The owner lookup ran (CAN-10112) and its failed read stays not found.
    expect(cloudReads).toEqual([expect.stringMatching(/\/agents\/8b3c4d5e-/)]);
    let thrown: unknown;
    try {
      unwrapAgentSharingError(
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.agentSharing.notFound',
          message: 'HTTP 404: Not found',
          retry: { kind: 'never' },
        }),
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toMatchObject({
      name: 'Error',
      message: 'HTTP 404: Not found',
    });
    expect(thrown).not.toHaveProperty('code');
    expect(thrown).not.toHaveProperty('payload');
  });
});

describe('Codex never re-syncs a share-named marketplace with Git LFS on (CAN-10040)', () => {
  const repoRoot = join(__dirname, '../../../../../..');
  let codexHome: string;
  let recordPath: string;
  beforeEach(() => {
    codexHome = mkdtempSync(join(tmpdir(), 'can-10040-'));
    recordPath = join(codexHome, 'plugin-cache-index.json');
  });
  afterEach(() => rmSync(codexHome, { recursive: true, force: true }));

  const writeConfig = (
    rows: ReadonlyArray<readonly [string, string, string]>,
  ): void =>
    writeFileSync(
      join(codexHome, 'config.toml'),
      rows
        .map(
          ([name, type, source]) =>
            `[marketplaces.${name}]\nsource_type = "${type}"\nsource = "${source}"\n`,
        )
        .join('\n'),
    );
  const writeRecord = (record: object): void =>
    writeFileSync(
      recordPath,
      JSON.stringify({ version: 1, entries: {}, ...record }),
    );
  const guard = (path: string | undefined): Promise<string[]> =>
    sharedMarketplaceGuardArgs({
      environment: { CODEX_HOME: codexHome },
      os: 'darwin',
      dataDir: path === undefined ? undefined : () => path,
    });
  /** The marketplaces the args turn into local ones, each with its checkout as root. */
  const overridden = (args: readonly string[]): string[] => {
    const names = args
      .filter((arg) => arg.endsWith('.source_type="local"'))
      .map((arg) => arg.split('.')[1] ?? '');
    for (const name of names)
      expect(args).toContain(
        `marketplaces.${name}.source=${JSON.stringify(
          join(codexHome, '.tmp', 'marketplaces', name),
        )}`,
      );
    return names;
  };
  const config: ReadonlyArray<readonly [string, string, string]> = [
    ['share-tools', 'git', 'https://github.com/qa9985/share-tools.git'],
    ['own-tools', 'git', 'https://github.com/qa9985/own-tools.git'],
    ['ssh-tools', 'git', 'git@github.com:qa9985/ssh-tools.git'],
    ['url-tools', 'git', 'https://git.example.invalid/tools.git'],
    ['local-tools', 'local', '/opt/tools'],
  ];

  it('overrides only the git marketplaces a share named, by repository in any spelling or by name', async () => {
    writeConfig(config);
    writeRecord({
      shared: {
        'github:qa9985/share-tools:shareplug': {},
        'github:qa9985/ssh-tools.git:p': {},
        'marketplace:https://git.example.invalid/tools.git:p': {},
        'marketplace:local-tools:p': {},
        'github:qa9985/unrelated:p': {},
      },
    });
    expect(overridden(await guard(codexHome))).toEqual([
      'share-tools',
      'ssh-tools',
      'url-tools',
    ]);
    writeRecord({ shared: { 'marketplace:own-tools:ownplug': {} } });
    expect(overridden(await guard(codexHome))).toEqual(['own-tools']);
  });

  it('names exactly the marketplaces it pins, so Customize offers no Remove Codex would refuse (CAN-10137)', async () => {
    writeConfig(config);
    const names = (path: string | undefined): Promise<string[]> =>
      sharedMarketplaceGuardNames({
        environment: { CODEX_HOME: codexHome },
        os: 'darwin',
        dataDir: path === undefined ? undefined : () => path,
      });
    expect(await names(codexHome)).toEqual([]);
    writeRecord({ shared: { 'github:qa9985/share-tools:shareplug': {} } });
    expect(await names(codexHome)).toEqual(['share-tools']);
    expect(overridden(await guard(codexHome))).toEqual(await names(codexHome));
    expect(await names(undefined)).toEqual([
      'share-tools',
      'own-tools',
      'ssh-tools',
      'url-tools',
    ]);
    // A spawn keeps its flags after the share record forgets the name.
    writeRecord({ shared: {} });
    expect(await names(codexHome)).toEqual([]);
    expect(spawnedMarketplaceGuardNames().has('share-tools')).toBe(true);

    // Every row served to a window is marked from those names, and a remove
    // of a marked row is refused before any provider (or the daemon) runs.
    const read = (file: string): string =>
      readFileSync(
        join(repoRoot, 'apps/desktop-app/src/main/plugins', file),
        'utf8',
      );
    const service = read('plugin-service.ts');
    expect(service).toMatch(
      /sharedMarketplaceGuardNames\(\{\s*environment: process\.env,\s*dataDir: getDataDir,\s*\}\)\),\s*\.\.\.spawnedMarketplaceGuardNames\(\),/,
    );
    expect(service).toMatch(
      /if \(\s*removesFromCodex\(options\?\.providers\) &&\s*\(await codexPinnedMarketplaceNames\(\)\)\.has\(codexMarketplaceName\(marketplace\)\)\s*\) \{\s*return \{ success: false, error: CODEX_PINNED_MARKETPLACE_REMOVE_REASON \};\s*\}\s*const requestedProviders =/,
    );
    const handlers = read('plugin-handlers.ts');
    expect(handlers).toMatch(
      /pinned\.has\(service\.codexMarketplaceName\(marketplace\)\)\s*\?\s*\{ \.\.\.marketplace, codexPinned: true \}/,
    );
    expect(handlers).toMatch(
      /const pinnedRefusal = await service\.codexPinnedRemoveRefusal\(\s*id,\s*payload\?\.providers,\s*\);\s*if \(pinnedRefusal !== undefined\)\s*return \{ success: false, error: pinnedRefusal \};\s*const outcome = await daemonPluginWriteRoute\.removeMarketplace\(/,
    );
    // Add, update and refresh answers replace the window's rows: pinned too.
    expect(
      handlers.match(
        /return withCodexPinned(?:Rows?|AddedRow)\(outcome\.result\);/g,
      ),
    ).toHaveLength(3);
    const summary = readFileSync(
      join(
        repoRoot,
        'apps/desktop-app/src/renderer/src/client/marketplace-source-summary.ts',
      ),
      'utf8',
    );
    expect(summary).toMatch(/marketplace\.codexPinned !== true/);
    expect(summary).toMatch(
      /removeBlockedReason: CODEX_PINNED_MARKETPLACE_REMOVE_REASON/,
    );
  });

  it('with no share record nothing changes; an unreadable, unknown or missing-hook record overrides every git marketplace', async () => {
    writeConfig(config);
    expect(await guard(codexHome)).toEqual([]);
    writeRecord({ shared: {} });
    expect(await guard(codexHome)).toEqual([]);
    const all = ['share-tools', 'own-tools', 'ssh-tools', 'url-tools'];
    writeRecord({ shared: {}, sharedUnknown: true });
    expect(overridden(await guard(codexHome))).toEqual(all);
    writeFileSync(recordPath, '{ not json');
    expect(overridden(await guard(codexHome))).toEqual(all);
    rmSync(recordPath);
    expect(overridden(await guard(undefined))).toEqual(all);
  });

  it('skips names Codex refuses and paths it cannot read, and escapes the root as a TOML string', async () => {
    writeFileSync(
      join(codexHome, 'config.toml'),
      '[marketplaces."odd.name"]\nsource_type = "git"\nsource = "x"\n' +
        "[marketplaces.lit]\nsource_type = 'git' # a comment\nsource = 'https://github.com/qa9985/lit'\n",
    );
    expect(overridden(await guard(undefined))).toEqual(['lit']);
    // Another table ends a marketplace's table, so its keys never leak in.
    writeFileSync(
      join(codexHome, 'config.toml'),
      '[marketplaces.a]\nsource_type = "git"\nsource = "https://github.com/qa9985/a"\n' +
        '[[profiles]]\nsource_type = "local"\n' +
        '[marketplaces.b]\nsource_type = "git"\nsource = "\\U0001F600"\n',
    );
    writeRecord({ shared: {} });
    // `b`'s source can't be decoded here, so it counts as share-named.
    expect(overridden(await guard(codexHome))).toEqual(['b']);
    expect(
      overridden(
        await sharedMarketplaceGuardArgs({
          environment: { CODEX_HOME: codexHome },
          os: 'darwin',
          dataDir: () => {
            throw new Error('no data dir');
          },
        }),
      ),
    ).toEqual(['a', 'b']);
    expect(
      await sharedMarketplaceGuardArgs({
        environment: { CODEX_HOME: 'relative/home' },
        os: 'darwin',
        dataDir: undefined,
      }),
    ).toEqual([]);
    expect(
      await sharedMarketplaceGuardArgs({
        environment: { USERPROFILE: 'C:\\Users\\q "x"' },
        os: 'win32',
        dataDir: undefined,
        readConfig: () =>
          Promise.resolve(
            '[marketplaces.w]\nsource_type = "git"\nsource = "https://github.com/a/b"\n',
          ),
      }),
    ).toEqual([
      '-c',
      'marketplaces.w.source_type="local"',
      '-c',
      'marketplaces.w.source="C:\\\\Users\\\\q \\"x\\"\\\\.codex\\\\.tmp\\\\marketplaces\\\\w"',
    ]);
  });

  /** Every production file naming the Codex binary or its app-server, and why. */
  const SPAWN_ALLOW_LIST: Readonly<Record<string, string>> = {
    'packages/execution-engine/src/node/codex-runtime/connection.ts':
      'the agent runtime app-server spawn; carries the guard',
    'packages/execution-engine/src/node/codex-runtime/bundled-model-catalog.ts':
      '`codex debug models`: no app-server',
    'packages/core-runtime/src/node/catalog/codex-admin-client.ts':
      'the daemon admin app-server (CAN-9911); carries the injected guard',
    'packages/execution-engine/src/pipelines/config-paths.ts': 'definition',
    'apps/desktop-app/src/main/pipelines/daemon-pipeline-route.ts':
      'passes the path along',
    'packages/execution-engine/src/node/pipelines/executor/step-runner.ts':
      'CODEX_BINARY_PATH for the step',
    'apps/desktop-app/src/main/agents/delegation/runtime-support.ts':
      'locates bwrap',
    'packages/execution-engine/src/node/agent-host/daemon-host/process-identity.ts':
      'process-name match, no spawn',
    'packages/execution-engine/src/node/agent-host/process/codex-app-server-process-registry.ts':
      'process-name match, no spawn',
  };

  it('every Codex app-server spawn carries the guard after its config args, in every host', () => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(join(repoRoot, dir), {
        withFileTypes: true,
      })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!/^(__tests__|generated|node_modules)$/.test(entry.name))
            walk(rel);
        } else if (
          /\.(m?[jt]sx?)$/.test(entry.name) &&
          !/\.(test|spec)\./.test(entry.name) &&
          /getBundledCodexBinaryPath\(|['"`]app-server['"`]/.test(
            readFileSync(join(repoRoot, rel), 'utf8'),
          )
        )
          found.push(rel);
      }
    };
    for (const top of ['apps', 'packages'])
      for (const pkg of readdirSync(join(repoRoot, top)))
        if (existsSync(join(repoRoot, top, pkg, 'src')))
          walk(`${top}/${pkg}/src`);
    expect(found.sort()).toEqual(Object.keys(SPAWN_ALLOW_LIST).sort());

    const connection = readFileSync(
      join(repoRoot, Object.keys(SPAWN_ALLOW_LIST)[0] ?? ''),
      'utf8',
    );
    expect(
      connection.match(/spawn\(\s*getBundledCodexBinaryPath\(\)/g),
    ).toHaveLength(1);
    // Computed at each start from the exact spawn environment, then spawned
    // with that environment and the args after configArgs.
    expect(connection.match(/this\.startProcess\(/g)).toHaveLength(1);
    expect(connection).toMatch(
      /const env = this\.spawnEnvironment\(\);\s*const guardArgs = await sharedMarketplaceGuardArgs\(\{\s*environment: env,\s*dataDir: \(\) =>\s*getCodexRuntimeHostHooks\(\)\.sharedPluginDataDir\?\.\(\),\s*\}\);[^}]*this\.startProcess\(env, guardArgs\);/,
    );
    expect(connection).toMatch(
      /\.\.\.\(this\.configArgs \?\? \[\]\),[^\]]*\.\.\.guardArgs,\s*\],\s*\{\s*cwd: resolveCodexAppServerSpawnCwd\(\),\s*env,/,
    );
    // The daemon's per-operation admin app-server: the guard is a required
    // option, read before each launch and passed right after `app-server`.
    const admin = readFileSync(
      join(
        repoRoot,
        'packages/core-runtime/src/node/catalog/codex-admin-client.ts',
      ),
      'utf8',
    );
    expect(admin).toMatch(
      /readonly sharedMarketplaceGuardArgs: \(\) => Promise<readonly string\[\]>;/,
    );
    expect(admin.match(/['"`]app-server['"`]/g)).toHaveLength(1);
    expect(admin).toMatch(
      /const guardArgs = await options\.sharedMarketplaceGuardArgs\(\);\s*const child = await options\.launch\.launch\(\{\s*provider: 'codex',\s*args: \['app-server', \.\.\.guardArgs\],/,
    );
    for (const host of [
      'apps/desktop-app/src/main/codex/runtime-host-adapter.ts',
      'packages/execution-engine/src/node/pipelines/daemon-host/codex-runtime.ts',
      'packages/desktop-shared/src/node/pipelines/cli-runtime.ts',
    ])
      expect(readFileSync(join(repoRoot, host), 'utf8')).toMatch(
        /sharedPluginDataDir: (getDataDir|getCanopyDataDir|\(\) => options\.dataRoot),/,
      );
  });
});

describe('A share kind newer than this build asks for an update (CAN-10074)', () => {
  const SCHEME = 'zebradesk';
  const UUID = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';
  const NOTICE = { destination: 'share-update-required' };
  const link = (rest: string): string => `${SCHEME}://share/${rest}`;

  afterEach(() => {
    resetDeepLinkServiceForTests();
  });

  it('admits only the closed shape, and keeps nothing from the link', () => {
    for (const raw of [
      link(`widgets/${UUID}`),
      link(`a/${UUID}`),
      link(`${'k'.repeat(32)}/${UUID}`),
      link(`shared-widget/${UUID.toUpperCase()}`),
      link(`widgets/${UUID}?intent=try&secret=abc&kind=x`),
    ]) {
      const parsed = parseDesktopShareUpdateRequiredDeepLink(raw, SCHEME);
      expect(parsed).toEqual(NOTICE);
      expect(Object.keys(parsed ?? {})).toEqual(['destination']);
      expect(parseDesktopShareDeepLink(raw, SCHEME)).toBeNull();
    }
  });

  it('hostile or malformed links stay dropped, never become the notice', () => {
    for (const raw of [
      link(`${'k'.repeat(33)}/${UUID}`),
      link(`Widgets/${UUID}`),
      link(`w1dgets/${UUID}`),
      link(`w_idgets/${UUID}`),
      link(`-widgets/${UUID}`),
      link(`\u00fcber/${UUID}`),
      link(`%C3%BCber/${UUID}`),
      link(`../skills/${UUID}`),
      link(`widgets/../skills/${UUID}`),
      link(`./widgets/${UUID}`),
      link(`widgets/.\t./skills/${UUID}`),
      link(`wid\tgets/${UUID}`),
      link(`widgets/${UUID}\n`),
      ` ${link(`widgets/${UUID}`)}`,
      link(`/widgets/${UUID}`),
      link(`widgets//${UUID}`),
      link(`widgets/${UUID}/`),
      link(`widgets/${UUID}/more`),
      link(`widgets\\${UUID}`),
      link(`widgets/${UUID}#frag`),
      link(`widgets/not-a-uuid`),
      link(`widgets/${UUID}x`),
      `${SCHEME}://SHARE/widgets/${UUID}`,
      `${SCHEME}://user@share/widgets/${UUID}`,
      `${SCHEME}://share:1/widgets/${UUID}`,
      `${SCHEME}://settings/widgets/${UUID}`,
      `other://share/widgets/${UUID}`,
      link(`widgets/${UUID}?q=${'x'.repeat(2048)}`),
      '',
    ]) {
      expect(parseDesktopShareUpdateRequiredDeepLink(raw, SCHEME)).toBeNull();
    }
    // The shared screen also closes the tab bypass for known kinds.
    expect(
      parseDesktopShareDeepLink(link(`widgets/.\t./skills/${UUID}`), SCHEME),
    ).toBeNull();
    expect(
      parseDesktopShareDeepLink(link(`sk\tills/${UUID}`), SCHEME),
    ).toBeNull();
  });

  it('a known kind parses as itself; one that fails its own checks is dropped, not the notice', () => {
    for (const kind of [
      'skills',
      'pipelines',
      'plugins',
      'agents',
      'bots',
      'project-templates',
      'blueprints',
      'workspaces',
      'collections',
      'automations',
    ]) {
      expect(
        parseDesktopShareDeepLink(link(`${kind}/${UUID}`), SCHEME),
      ).not.toBeNull();
      expect(
        parseDesktopShareUpdateRequiredDeepLink(
          link(`${kind}/${UUID}`),
          SCHEME,
        ),
      ).toBeNull();
    }
    for (const raw of [
      link(`shared-container/${UUID}`),
      link(`pipelines/${UUID}?packageVersion=0x3`),
      link(`skills/${UUID}?packageVersion=3`),
      link(`skills/${UUID}?automationSource=curated`),
      link(`automations/${UUID}?automationSource=other`),
      link(`project-templates/${UUID}?expectedWorkspaceTemplateContentHash=x`),
    ]) {
      expect(parseDesktopShareDeepLink(raw, SCHEME)).toBeNull();
      expect(parseDesktopShareUpdateRequiredDeepLink(raw, SCHEME)).toBeNull();
    }
  });

  it('reaches the window as the notice on the share channel: no handoff event, never Remote Control', () => {
    const queued: DesktopNavigationDeepLink[] = [];
    setDeepLinkSender((queuedLink) => {
      queued.push(queuedLink);
      return true;
    });
    notifyDeepLinkStartupUnlocked();
    handleDeepLinkUrl(link(`widgets/${UUID}?audience=TEAM`), [
      'otherdesk',
      SCHEME,
    ]);
    handleDeepLinkUrl(link(`Widgets/${UUID}`), SCHEME);
    expect(queued).toEqual([NOTICE]);

    const sent: unknown[] = [];
    const events: unknown[] = [];
    let remoteControlOpened = false;
    let rendererReady = false;
    const webContents = { isDestroyed: (): boolean => false };
    const deps = {
      getMainWindow: (): {
        id: number;
        isDestroyed: () => boolean;
        webContents: typeof webContents;
      } => ({
        id: 1,
        isDestroyed: (): boolean => false,
        webContents,
      }),
      isMainWindowRendererReady: (): boolean => rendererReady,
      focusMainWindow: (): void => undefined,
      handleOrgProjectDeepLink: (): void => undefined,
      sendWorkflowDraftOpen: (): void => undefined,
      sendNewBotSetupOpen: (): void => undefined,
      sendPrivacyOptInOpen: (): void => undefined,
      sendSettingsOpen: (): void => undefined,
      recordSettingsLinkDelivered: (): void => undefined,
      sendRemoteControlOpen: (): void => {
        remoteControlOpened = true;
      },
      sendLiveCollaborationOpen: (): void => undefined,
      sendShareOpen: (_target: unknown, payload: unknown): void => {
        sent.push(payload);
      },
      reportShareHandoffEvent: (event: unknown): void => {
        events.push(event);
      },
    };
    const [notice] = queued;
    if (notice === undefined) throw new Error('no notice queued');
    // A renderer that can't receive it yet keeps the link buffered.
    expect(deliverDeepLink(notice, deps)).toBe(false);
    expect(sent).toEqual([]);
    rendererReady = true;
    expect(deliverDeepLink(notice, deps)).toBe(true);
    expect(sent).toEqual([NOTICE]);
    expect(JSON.stringify(sent)).not.toContain('widgets');
    expect(JSON.stringify(sent)).not.toContain(UUID);
    expect(events).toEqual([]);
    expect(remoteControlOpened).toBe(false);

    // A known share still reports its handoff, so the deps above are live.
    const share = parseDesktopShareDeepLink(link(`skills/${UUID}`), SCHEME);
    if (share === null) throw new Error('known share did not parse');
    expect(deliverDeepLink(share, deps)).toBe(true);
    expect(events).toHaveLength(1);
  });

  it('the notice says only to update, in the same words as a kind this build cannot open', () => {
    const BRAND = { appName: 'Zebra Desk', serverName: 'Zebra Cloud' };
    expect(shareUpdateRequiredCopy(BRAND)).toBe(
      'Update Zebra Desk to open this link.',
    );
    expect(shareLandingErrorCopy('unsupported-kind', 'skill', BRAND)).toBe(
      shareUpdateRequiredCopy(BRAND),
    );
  });
});

describe('A project template share reads out of date when a pinned plugin changes (CAN-10044 slice 4f)', () => {
  const REPO = 'acme/tools';
  const OLD = 'a'.repeat(40);
  const NEW = 'b'.repeat(40);
  const ref: ShareablePluginRef = {
    type: 'claude_plugin',
    marketplace: { type: 'github', repo: REPO },
    plugin_name: 'lint',
  };
  // The renderer's document as main validates it (unpinned).
  const validated = validateSharedWorkspaceTemplateDocument({
    version: 2,
    name: 'Release room',
    description: '',
    starterPrompts: [],
    instructions: '',
    plugins: [ref],
    customSkills: [],
  });
  if (!validated.ok) throw new Error(validated.error);
  const document: SharedWorkspaceTemplateDocument = validated.document;
  const HASH = 'h'.repeat(64);
  // A real-shaped catalog: the row's reviewed copy is what an update moves.
  const catalogAt = (
    commit: string | undefined,
  ): PluginResolution.ShareablePluginCatalog => {
    const marketplace = catalogMarketplace(
      'acme',
      `https://github.com/${REPO}`,
      ['lint'],
    );
    return {
      skills: [],
      marketplaces: [
        {
          ...marketplace,
          plugins: marketplace.plugins.map((plugin) => ({
            ...plugin,
            ...(commit === undefined
              ? {}
              : {
                  externalSource: { source: 'github', repo: REPO },
                  cachePath: '/cache/lint',
                  provenance: {
                    sourceUrl: `https://github.com/${REPO}`,
                    installedAt: '',
                    commit,
                  },
                }),
          })),
        },
      ],
    };
  };
  const authoring = (): typeof TemplateAuthoring =>
    jest.requireActual('../../plugins/workspace-template-authoring');
  const upToDate = (
    snapshot: {
      template: unknown;
      contentHash?: string;
      readerVersion?: number;
    },
    loadCatalog: () => Promise<PluginResolution.ShareablePluginCatalog>,
  ): Promise<boolean> =>
    authoring().workspaceTemplateShareUpToDate(
      {
        // The web's JSON, read as main reads it.
        template: JSON.parse(
          JSON.stringify(snapshot.template),
        ) as SharedWorkspaceTemplateDocument,
        contentHash: snapshot.contentHash ?? HASH,
        ...(snapshot.readerVersion === undefined
          ? {}
          : { readerVersion: snapshot.readerVersion }),
      },
      HASH,
      document,
      { loadCatalog },
    );

  it('U2/U3: pins count only when the web says it served them, and only the ones this computer gives', async () => {
    const at =
      (
        commit: string | undefined,
      ): (() => Promise<PluginResolution.ShareablePluginCatalog>) =>
      () =>
        Promise.resolve(catalogAt(commit));
    // What publish stores is what the status compares with.
    const published = await authoring().withReviewedTemplatePins(document, {
      loadCatalog: at(OLD),
    });
    expect(published.plugins).toEqual([{ ...ref, revision: OLD }]);
    const served = { template: published, readerVersion: 2 };
    expect(await upToDate(served, at(OLD))).toBe(true);
    // The sharer updated the plugin: out of date, and a republish clears it.
    expect(await upToDate(served, at(NEW))).toBe(false);
    const republished = await authoring().withReviewedTemplatePins(document, {
      loadCatalog: at(NEW),
    });
    expect(
      await upToDate({ template: republished, readerVersion: 2 }, at(NEW)),
    ).toBe(true);
    // A newly reviewed copy the share doesn't pin yet is a change too.
    expect(
      await upToDate({ template: document, readerVersion: 2 }, at(NEW)),
    ).toBe(false);
    // A web that didn't say it served pins: today's comparison only.
    for (const readerVersion of [undefined, 1, 3])
      expect(
        await upToDate({ template: document, readerVersion }, at(NEW)),
      ).toBe(true);
    // A served pin this computer can't give, or a catalog it can't read,
    // leaves today's answer: no Update that would only drop a pin.
    expect(await upToDate(served, at(undefined))).toBe(true);
    expect(
      await upToDate(served, () => Promise.reject(new Error('no catalog'))),
    ).toBe(true);
    // Content and hash changes read out of date as before.
    expect(
      await upToDate(
        { template: { ...published, name: 'Other' }, readerVersion: 2 },
        at(OLD),
      ),
    ).toBe(false);
    expect(
      await upToDate({ ...served, contentHash: 'x'.repeat(64) }, at(OLD)),
    ).toBe(false);
    // A served pin this build can't read (an older or newer web; this web
    // answers not found instead): its pin-free copy is compared.
    expect(
      await upToDate(
        {
          template: {
            ...document,
            plugins: [{ ...ref, revision: 'main' }],
          },
          readerVersion: 2,
        },
        at(OLD),
      ),
    ).toBe(true);
  });
});

// CAN-10044 slice 4g: a plugin link's publisher (`plugins:shared:create` and
// `plugins:shared:update`, PLUGINS_CHANNELS.SHARED_CREATE/SHARED_UPDATE)
// pins its GitHub plugin from this computer's catalog, never from the
// renderer's ref. Installing a pinned link ref is the share-started install
// the CAN-10044 case above covers.
describe('a plugin link pins the commit its sharer reviewed (CAN-10044)', () => {
  const COMMIT = 'd'.repeat(40);
  const RENDERER_COMMIT = 'e'.repeat(40);

  type Plugin = MarketplaceInfo['plugins'][number];
  type GitHubPluginRef = Extract<
    ShareablePluginRef,
    { type: 'plugin' | 'claude_plugin' }
  >;
  interface Fixture {
    reviewedSharedPluginRef: typeof TemplateAuthoring.reviewedSharedPluginRef;
    loadCatalog: () => Promise<{
      skills: [];
      marketplaces: MarketplaceInfo[];
    }>;
    refOf: (plugin: Plugin) => GitHubPluginRef;
    reviewed: Plugin;
    fresh: Plugin;
  }

  async function setUp(): Promise<Fixture> {
    const marketplace = catalogMarketplace(
      'acme',
      'https://github.com/acme/marketplace.git',
      ['reviewed', 'fresh'],
    );
    const [reviewed, fresh] = marketplace.plugins;
    if (!reviewed || !fresh) throw new Error('fixture plugins missing');
    // A downloaded copy at a known commit, as the catalog records one.
    Object.assign(reviewed, {
      externalSource: {
        source: 'url',
        url: 'https://github.com/acme/reviewed.git',
      },
      cachePath: join(homedir(), 'plugins-cache', 'reviewed'),
      provenance: {
        sourceUrl: 'https://github.com/acme/reviewed.git',
        commit: COMMIT,
        installedAt: '2026-12-13T00:00:00.000Z',
      },
    });
    const { computePluginShareableRef } =
      await import('@canopy/execution-engine/plugin-refs');
    const refOf = (plugin: Plugin): GitHubPluginRef => {
      const ref = computePluginShareableRef(plugin, marketplace);
      if (ref?.type !== 'plugin' && ref?.type !== 'claude_plugin')
        throw new Error('fixture plugin is not a shareable plugin');
      return ref;
    };
    const { reviewedSharedPluginRef } =
      await import('../../plugins/workspace-template-authoring');
    const loadCatalog: Fixture['loadCatalog'] = () =>
      Promise.resolve({ skills: [], marketplaces: [marketplace] });
    return { reviewedSharedPluginRef, loadCatalog, refOf, reviewed, fresh };
  }

  it('pins a reviewed GitHub plugin and nothing the renderer names', async () => {
    const { reviewedSharedPluginRef, loadCatalog, refOf, reviewed, fresh } =
      await setUp();
    const reviewedRef = refOf(reviewed);
    expect(await reviewedSharedPluginRef(reviewedRef, loadCatalog)).toEqual({
      ...reviewedRef,
      revision: COMMIT,
    });
    // The renderer's own pin is dropped first; the catalog's commit wins.
    expect(
      await reviewedSharedPluginRef(
        { ...reviewedRef, revision: RENDERER_COMMIT },
        loadCatalog,
      ),
    ).toEqual({ ...reviewedRef, revision: COMMIT });
    // No reviewed copy: unpinned, even when the renderer names a commit.
    const freshRef = refOf(fresh);
    expect(
      await reviewedSharedPluginRef(
        { ...freshRef, revision: RENDERER_COMMIT },
        loadCatalog,
      ),
    ).toEqual(freshRef);
    // A catalog that can't be read publishes unpinned, never the renderer's pin.
    expect(
      await reviewedSharedPluginRef(
        { ...reviewedRef, revision: RENDERER_COMMIT },
        () => Promise.reject(new Error('unreadable')),
      ),
    ).toEqual(reviewedRef);
  });

  it('leaves a skill unpinned and an invalid ref for the server to refuse', async () => {
    const { reviewedSharedPluginRef, loadCatalog } = await setUp();
    const skill = {
      type: 'skill' as const,
      source: { type: 'github' as const, repo: 'acme/skills' },
      skill_name: 'notes',
    };
    expect(await reviewedSharedPluginRef(skill, loadCatalog)).toEqual(skill);
    const invalid = {
      type: 'plugin' as const,
      marketplace: { type: 'github' as const, repo: '' },
      plugin_name: '',
    };
    // Sent without the renderer's pin, for the server to refuse.
    expect(
      await reviewedSharedPluginRef(
        { ...invalid, revision: RENDERER_COMMIT },
        loadCatalog,
      ),
    ).toEqual(invalid);
  });
});

describe('A shared workflow whose required plugin is missing here installs off (CAN-10131)', () => {
  const REPO = 'acme/plugins';
  const sha256 = (text: string): string =>
    createHash('sha256').update(text).digest('hex');
  const workflowYaml = (
    defaults: ReadonlyArray<{
      plugin: string;
      required: boolean;
      type?: 'plugin' | 'claude_plugin';
      repo?: string;
    }>,
  ): string =>
    [
      'name: Review',
      'on:',
      '  dispatch: {}',
      'plugin_collections:',
      '  - id: chat_plugins',
      '    name: Chat plugins',
      '    defaults:',
      ...defaults.flatMap(({ plugin, required, type, repo }) => [
        `      - type: ${type ?? 'plugin'}`,
        '        marketplace:',
        '          type: github',
        `          repo: ${repo ?? REPO}`,
        `        plugin_name: ${plugin}`,
        ...(required ? ['        required: true'] : []),
      ]),
      'jobs:',
      '  one:',
      '    steps:',
      '      - run: echo hi',
    ].join('\n');
  const workflowShare = (
    rawPipeline: string,
    pipelineContentHash = sha256(rawPipeline),
  ): {
    id: string;
    contentHash: string;
    automation: SharedAutomationDocument;
  } => ({
    id: 'automation-1',
    contentHash: 'f'.repeat(64),
    automation: {
      version: 1,
      name: 'Review',
      description: '',
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        target: { kind: 'workspace' },
        pipeline: { source: 'inline', rawPipeline, pipelineContentHash },
        inputKeys: [],
      },
      hasRunCondition: false,
    },
  });
  const install = (): typeof AutomationInstall =>
    jest.requireActual('../../automations/shared-automation-install');
  const resolution = (): typeof PluginResolution =>
    jest.requireActual('../../plugins/shareable-plugin-resolution');
  const copy = (): {
    backgroundExecutionDeniedMessage: (
      reason: 'missing-dependency' | 'access-removed',
    ) => string;
  } =>
    jest.requireActual('@canopy/execution-engine/lib/automation-context-copy');
  const MISSING = (): string =>
    copy().backgroundExecutionDeniedMessage('missing-dependency');
  const catalogWith = (
    marketplaces: MarketplaceInfo[],
  ): PluginResolution.ShareablePluginCatalog => ({ skills: [], marketplaces });

  it('R2: names a required plugin the catalog has no copy of, once, and whether its marketplace is added', () => {
    const { requiredPluginsMissingHere } = resolution();
    const ref = (
      plugin_name: string,
      type: 'plugin' | 'claude_plugin' = 'plugin',
    ): ShareablePluginRef => ({
      type,
      marketplace: { type: 'github', repo: REPO },
      plugin_name,
    });
    // No marketplace added: missing, marketplace not added; listed twice
    // (plugin and claude_plugin) counts once.
    expect(
      requiredPluginsMissingHere(
        [ref('pinplug'), ref('pinplug', 'claude_plugin')],
        catalogWith([]),
      ),
    ).toEqual([
      { pluginName: 'pinplug', marketplace: REPO, marketplaceAdded: false },
    ]);
    // The marketplace lists it with a copy here: nothing is missing.
    const listed = catalogMarketplace('acme', `https://github.com/${REPO}`, [
      'pinplug',
    ]);
    expect(
      requiredPluginsMissingHere([ref('pinplug')], catalogWith([listed])),
    ).toEqual([]);
    // The marketplace is added but has no copy of an outside-source plugin.
    const noCopy: MarketplaceInfo = {
      ...listed,
      plugins: listed.plugins.map((plugin) => ({
        ...plugin,
        externalSource: { source: 'github', repo: REPO },
      })),
    };
    expect(
      requiredPluginsMissingHere([ref('pinplug')], catalogWith([noCopy])),
    ).toEqual([
      { pluginName: 'pinplug', marketplace: REPO, marketplaceAdded: true },
    ]);
  });

  it('R1: only the generic missing refusal on an inline workflow with a required plugin missing here keeps the copy off', async () => {
    const { enableRefusalLeftOff } = install();
    const share = workflowShare(
      workflowYaml([
        { plugin: 'pinplug', required: true },
        { plugin: 'extra', required: false },
      ]),
    );
    const asked: string[][] = [];
    const missingHere = (
      refs: readonly ShareablePluginRef[],
    ): Promise<PluginResolution.RequiredPluginMissingHere[]> => {
      asked.push(
        refs.map((ref) => ('plugin_name' in ref ? ref.plugin_name : '')),
      );
      return Promise.resolve(
        refs.map((ref) => ({
          pluginName: 'plugin_name' in ref ? ref.plugin_name : '',
          marketplace: REPO,
          marketplaceAdded: false,
        })),
      );
    };
    // Kept off, naming the required plugin only; the optional one is never asked.
    await expect(
      enableRefusalLeftOff(share, MISSING(), missingHere),
    ).resolves.toEqual({
      missingPlugins: [
        { pluginName: 'pinplug', marketplace: REPO, marketplaceAdded: false },
      ],
      missingCount: 1,
    });
    expect(asked).toEqual([['pinplug']]);
    // Any other refusal rolls back as before, without reading the catalog.
    asked.length = 0;
    for (const refusal of [
      copy().backgroundExecutionDeniedMessage('access-removed'),
      'The workflow changed while it was being installed.',
      `${MISSING()} It's been turned off.`,
    ])
      await expect(
        enableRefusalLeftOff(share, refusal, missingHere),
      ).resolves.toBeNull();
    expect(asked).toEqual([]);
    // Optional defaults only, a YAML that doesn't hash to its pin, and a
    // prompt share: rolled back as before.
    await expect(
      enableRefusalLeftOff(
        workflowShare(workflowYaml([{ plugin: 'extra', required: false }])),
        MISSING(),
        missingHere,
      ),
    ).resolves.toBeNull();
    await expect(
      enableRefusalLeftOff(
        workflowShare(
          workflowYaml([{ plugin: 'pinplug', required: true }]),
          '0'.repeat(64),
        ),
        MISSING(),
        missingHere,
      ),
    ).resolves.toBeNull();
    const prompt = workflowShare('');
    await expect(
      enableRefusalLeftOff(
        {
          ...prompt,
          automation: {
            ...prompt.automation,
            action: {
              type: 'standalone_prompt',
              target: { kind: 'cowork' },
              prompt: 'Review',
              plugins: [],
            },
          },
        },
        MISSING(),
        missingHere,
      ),
    ).resolves.toBeNull();
    // Everything here, or a catalog that can't be read: rolled back.
    await expect(
      enableRefusalLeftOff(share, MISSING(), () => Promise.resolve([])),
    ).resolves.toBeNull();
    await expect(
      enableRefusalLeftOff(share, MISSING(), () =>
        Promise.reject(new Error('The plugin catalog could not be read.')),
      ),
    ).resolves.toBeNull();
  });

  it('R1: a packaged workflow reads its YAML from the local action pipeline, only at the reviewed hash', async () => {
    const { enableRefusalLeftOff } = install();
    const rawPipeline = workflowYaml([{ plugin: 'pinplug', required: true }]);
    const inline = workflowShare(rawPipeline);
    const packaged = {
      ...inline,
      automation: {
        ...inline.automation,
        version: 5 as const,
        action: {
          type: 'worktree_pipeline' as const,
          target: { kind: 'workspace' as const },
          pipeline: {
            source: 'packaged' as const,
            key: 'action',
            pipelineContentHash: sha256(rawPipeline),
          },
          inputKeys: [],
        },
        capabilityPackage: {
          version: 1 as const,
          digest: `pp:v1:${'d'.repeat(43)}`,
        },
      },
    };
    const missingHere = (
      refs: readonly ShareablePluginRef[],
    ): Promise<PluginResolution.RequiredPluginMissingHere[]> =>
      Promise.resolve(
        refs.map((ref) => ({
          pluginName: 'plugin_name' in ref ? ref.plugin_name : '',
          marketplace: REPO,
          marketplaceAdded: false,
        })),
      );
    await expect(
      enableRefusalLeftOff(packaged, MISSING(), missingHere, rawPipeline),
    ).resolves.toEqual({
      missingPlugins: [
        { pluginName: 'pinplug', marketplace: REPO, marketplaceAdded: false },
      ],
      missingCount: 1,
    });
    // No local text, or text that doesn't hash to the reviewed pin: rolled
    // back as before.
    await expect(
      enableRefusalLeftOff(packaged, MISSING(), missingHere),
    ).resolves.toBeNull();
    await expect(
      enableRefusalLeftOff(
        packaged,
        MISSING(),
        missingHere,
        workflowYaml([{ plugin: 'other', required: true }]),
      ),
    ).resolves.toBeNull();
  });

  it('R1: a schedule saved off is saved despite a missing dependency, and only that refusal', () => {
    const { savingOffIgnoresRefusal } = jest.requireActual<{
      savingOffIgnoresRefusal: (decision: object) => boolean;
    }>('@canopy/desktop-shared/node/background-execution-context');
    expect(
      savingOffIgnoresRefusal({ allow: false, reason: 'missing-dependency' }),
    ).toBe(true);
    expect(
      savingOffIgnoresRefusal({
        allow: false,
        reason: 'missing-dependency',
        subject: { kind: 'plugin', name: 'A selected plugin' },
      }),
    ).toBe(true);
    for (const reason of [
      'access-removed',
      'unknown-provenance',
      'context-mismatch',
      'unsupported-target',
      'plugin-catalog-newer',
      'plugin-catalog-damaged',
    ])
      expect(savingOffIgnoresRefusal({ allow: false, reason })).toBe(false);
    expect(savingOffIgnoresRefusal({ allow: true })).toBe(false);
  });

  it('R2: names at most three plugins from a closed allow-list and counts the rest', async () => {
    const { enableRefusalLeftOff } = install();
    const names = ['one', 'two', 'evil<b>x', 'three', 'four'];
    const share = workflowShare(
      workflowYaml(names.map((plugin) => ({ plugin, required: true }))),
    );
    const left = await enableRefusalLeftOff(share, MISSING(), (refs) =>
      Promise.resolve(
        refs.map((ref) => ({
          pluginName: 'plugin_name' in ref ? ref.plugin_name : '',
          marketplace: REPO,
          marketplaceAdded: true,
        })),
      ),
    );
    expect(left?.missingCount).toBe(5);
    expect(left?.missingPlugins.map((plugin) => plugin.pluginName)).toEqual([
      'one',
      'two',
      'three',
    ]);
  });
});

// CAN-10134: the plugin Share dialog's detail (`plugins:shared-get`,
// PLUGINS_CHANNELS.SHARED_GET, routed as core.catalog.plugin.shared.get)
// reads a public link as out of date when this computer would now pin it to
// another commit, so it offers Publish update. The handler's wiring and the
// public read are covered by the click-through.
describe('a plugin link offers Publish update after a local update (CAN-10134)', () => {
  const COMMIT_A = 'a'.repeat(40);
  const COMMIT_B = 'b'.repeat(40);

  type GitHubPluginRef = Extract<
    ShareablePluginRef,
    { type: 'plugin' | 'claude_plugin' }
  >;

  type ServedSnapshot = () => Promise<{
    ref: PinnedShareablePluginRef;
    refKey: string;
  }>;
  interface Fixture {
    pluginShareLinkUpToDate: typeof TemplateAuthoring.pluginShareLinkUpToDate;
    loadCatalog: () => Promise<{
      skills: [];
      marketplaces: MarketplaceInfo[];
    }>;
    link: { upToDate: boolean; pinnedRefKey: string };
    served: (revision?: string) => ServedSnapshot;
    pluginRef: GitHubPluginRef;
  }

  async function setUp(localCommit: string): Promise<Fixture> {
    const marketplace = catalogMarketplace(
      'acme',
      'https://github.com/acme/marketplace.git',
      ['pinplug'],
    );
    const [plugin] = marketplace.plugins;
    if (!plugin) throw new Error('fixture plugin missing');
    // The sharer's downloaded copy, at the commit it updated to.
    Object.assign(plugin, {
      externalSource: {
        source: 'url',
        url: 'https://github.com/acme/pinplug.git',
      },
      cachePath: join(homedir(), 'plugins-cache', 'pinplug'),
      provenance: {
        sourceUrl: 'https://github.com/acme/pinplug.git',
        commit: localCommit,
        installedAt: '2026-12-13T00:00:00.000Z',
      },
    });
    const { computePluginShareableRef } =
      await import('@canopy/execution-engine/plugin-refs');
    const ref = computePluginShareableRef(plugin, marketplace);
    if (ref?.type !== 'plugin' && ref?.type !== 'claude_plugin')
      throw new Error('fixture plugin is not a shareable plugin');
    const pluginRef: GitHubPluginRef = ref;
    const { getShareablePluginRefKey } = await import('@canopy/protocol');
    const refKey = getShareablePluginRefKey(pluginRef);
    const { pluginShareLinkUpToDate } =
      await import('../../plugins/workspace-template-authoring');
    const loadCatalog: Fixture['loadCatalog'] = () =>
      Promise.resolve({ skills: [], marketplaces: [marketplace] });
    const link = { upToDate: true, pinnedRefKey: refKey };
    // The public link as a reader 2 reads it.
    const served: Fixture['served'] = (revision) => () =>
      Promise.resolve({
        ref: revision === undefined ? pluginRef : { ...pluginRef, revision },
        refKey,
      });
    return { pluginShareLinkUpToDate, loadCatalog, link, served, pluginRef };
  }

  it('reads a link pinned to the old commit as out of date, and the republished one as current', async () => {
    const { pluginShareLinkUpToDate, loadCatalog, link, served, pluginRef } =
      await setUp(COMMIT_B);
    expect(
      await pluginShareLinkUpToDate(link, served(COMMIT_A), loadCatalog),
    ).toBe(false);
    // After Publish update the link serves B, which this computer pins.
    expect(
      await pluginShareLinkUpToDate(link, served(COMMIT_B), loadCatalog),
    ).toBe(true);
    // The link served as the plugin's twin kind reads the same pin.
    const { getShareablePluginRefKey } = await import('@canopy/protocol');
    const twin: GitHubPluginRef = {
      ...pluginRef,
      type: pluginRef.type === 'plugin' ? 'claude_plugin' : 'plugin',
    };
    expect(
      await pluginShareLinkUpToDate(
        { ...link, pinnedRefKey: getShareablePluginRefKey(twin) },
        () =>
          Promise.resolve({
            ref: { ...twin, revision: COMMIT_A },
            refKey: getShareablePluginRefKey(twin),
          }),
        loadCatalog,
      ),
    ).toBe(false);
    // A served commit in upper case is the same commit.
    expect(
      await pluginShareLinkUpToDate(
        link,
        served(COMMIT_B.toUpperCase()),
        loadCatalog,
      ),
    ).toBe(true);
  });

  it("keeps the web's answer whenever this computer can't tell", async () => {
    const { pluginShareLinkUpToDate, loadCatalog, link, served } =
      await setUp(COMMIT_B);
    // An older web, or an unpinned link: no served pin, never out of date
    // forever.
    expect(await pluginShareLinkUpToDate(link, served(), loadCatalog)).toBe(
      true,
    );
    // A catalog that can't be read: no pin here now.
    expect(
      await pluginShareLinkUpToDate(link, served(COMMIT_A), () =>
        Promise.reject(new Error('unreadable')),
      ),
    ).toBe(true);
    // The public read fails (offline, timed out, revoked meanwhile).
    expect(
      await pluginShareLinkUpToDate(
        link,
        () => Promise.reject(new Error('offline')),
        loadCatalog,
      ),
    ).toBe(true);
    // The link changed to another plugin between the two reads.
    expect(
      await pluginShareLinkUpToDate(
        { ...link, pinnedRefKey: 'plugin:github:acme/other#other' },
        served(COMMIT_A),
        loadCatalog,
      ),
    ).toBe(true);
    // A served ref that won't normalize.
    expect(
      await pluginShareLinkUpToDate(
        link,
        () =>
          Promise.resolve({
            ref: {
              type: 'plugin' as const,
              marketplace: { type: 'github' as const, repo: '' },
              plugin_name: '',
              revision: COMMIT_A,
            },
            refKey: link.pinnedRefKey,
          }),
        loadCatalog,
      ),
    ).toBe(true);
  });

  it('never turns an out-of-date answer into an up-to-date one', async () => {
    const { pluginShareLinkUpToDate, loadCatalog, link, served } =
      await setUp(COMMIT_B);
    let read = false;
    expect(
      await pluginShareLinkUpToDate(
        { ...link, upToDate: false },
        () => {
          read = true;
          return served(COMMIT_B)();
        },
        loadCatalog,
      ),
    ).toBe(false);
    expect(read).toBe(false);
  });
});

describe('a shared Collection pins the plugin commits its sharer reviewed (CAN-10044 slice 4h)', () => {
  const COMMIT = 'd'.repeat(40);
  const RENDERER_COMMIT = 'e'.repeat(40);

  type Plugin = MarketplaceInfo['plugins'][number];
  interface Member {
    type: 'claude_plugin';
    marketplace: Extract<
      ShareablePluginRef,
      { type: 'plugin' | 'claude_plugin' }
    >['marketplace'];
    plugin_name: string;
  }
  interface Fixture {
    marketplace: MarketplaceInfo;
    reviewed: Plugin;
    reviewedMember: Member;
    freshMember: Member;
    reviewedCollectionPluginPins: typeof TemplateAuthoring.reviewedCollectionPluginPins;
    loadCatalog: () => Promise<{ skills: []; marketplaces: MarketplaceInfo[] }>;
  }

  async function setUp(): Promise<Fixture> {
    const marketplace = catalogMarketplace(
      'acme',
      'https://github.com/acme/marketplace.git',
      ['reviewed', 'fresh'],
    );
    const [reviewed, fresh] = marketplace.plugins;
    if (!reviewed || !fresh) throw new Error('fixture plugins missing');
    // A downloaded copy at a known commit, as the catalog records one.
    Object.assign(reviewed, {
      externalSource: {
        source: 'url',
        url: 'https://github.com/acme/reviewed.git',
      },
      cachePath: join(homedir(), 'plugins-cache', 'reviewed'),
      provenance: {
        sourceUrl: 'https://github.com/acme/reviewed.git',
        commit: COMMIT,
        installedAt: '2026-12-13T00:00:00.000Z',
      },
    });
    const { computePluginShareableRef } =
      await import('@canopy/execution-engine/plugin-refs');
    // A Collection names each plugin as a `claude_plugin` member.
    const memberOf = (plugin: Plugin): Member => {
      const ref = computePluginShareableRef(plugin, marketplace);
      if (ref?.type !== 'plugin' && ref?.type !== 'claude_plugin')
        throw new Error('fixture plugin is not a shareable plugin');
      return {
        type: 'claude_plugin' as const,
        marketplace: ref.marketplace,
        plugin_name: ref.plugin_name,
      };
    };
    const { reviewedCollectionPluginPins } =
      await import('../../plugins/workspace-template-authoring');
    const loadCatalog: Fixture['loadCatalog'] = () =>
      Promise.resolve({ skills: [], marketplaces: [marketplace] });
    return {
      marketplace,
      reviewed,
      reviewedMember: memberOf(reviewed),
      freshMember: memberOf(fresh),
      reviewedCollectionPluginPins,
      loadCatalog,
    };
  }

  it('pins reviewed GitHub members from main catalog, never the renderer', async () => {
    const {
      reviewedMember,
      freshMember,
      reviewedCollectionPluginPins,
      loadCatalog,
    } = await setUp();
    const raw = JSON.stringify({
      version: 1,
      name: 'Kit',
      description: '',
      items: [
        // The renderer's own commits are dropped before the catalog is read.
        { ...reviewedMember, required: true, revision: RENDERER_COMMIT },
        { ...freshMember, revision: RENDERER_COMMIT },
        {
          type: 'skill',
          source: { type: 'github', repo: 'acme/skills' },
          skill_name: 'notes',
        },
      ],
    });
    expect(await reviewedCollectionPluginPins(raw, loadCatalog)).toEqual([
      { ...reviewedMember, revision: COMMIT },
    ]);
    // An unreadable catalog or document gives no pins: shared as before.
    expect(
      await reviewedCollectionPluginPins(raw, () =>
        Promise.reject(new Error('unreadable')),
      ),
    ).toBeUndefined();
    expect(
      await reviewedCollectionPluginPins('{not json', loadCatalog),
    ).toBeUndefined();
  });

  it('installs a pinned member at its commit and records its refusal', async () => {
    const { marketplace, reviewed, reviewedMember, freshMember } =
      await setUp();
    const { resolveSharedCollectionImport } =
      await import('@canopy/desktop-shared/lib/shared-import/shared-collection-import');
    const installs: { ref: unknown; url: string }[] = [];
    let refusePinned = false;
    const cache = { success: true, data: { marketplaces: [marketplace] } };
    const port = {
      plugins: {
        loadMarketplaces: () => Promise.resolve(cache),
        loadMarketplacesCacheOnly: () => Promise.resolve(cache),
        refreshMarketplaces: () => Promise.resolve(cache),
        installSharedPlugin: (
          ref: unknown,
          _id: string,
          _name: string,
          url: string,
        ) => {
          installs.push({ ref, url });
          return Promise.resolve(
            refusePinned && Reflect.get(Object(ref), 'revision') !== undefined
              ? { success: false, error: "This plugin isn't installed." }
              : { success: true },
          );
        },
      },
    } as unknown as Parameters<typeof resolveSharedCollectionImport>[0];
    const document = {
      version: 1 as const,
      name: 'Kit',
      description: '',
      items: [
        { ...reviewedMember, required: true, revision: COMMIT },
        // The fresh plugin is unpinned; it carries no externalSource here.
        { ...freshMember },
      ],
    };
    const resolved = await resolveSharedCollectionImport(port, {
      collection: document,
      customSkills: [],
    });
    expect(resolved.failures).toEqual([]);
    const pinnedInstall = installs.find(
      (call) => call.url === reviewed.externalSource?.url,
    );
    expect(Reflect.get(Object(pinnedInstall?.ref), 'revision')).toBe(COMMIT);
    expect(
      installs.every(
        (call) =>
          call === pinnedInstall ||
          Reflect.get(Object(call.ref), 'revision') === undefined,
      ),
    ).toBe(true);

    // The pinned commit can't be had: that member fails, as required.
    installs.length = 0;
    refusePinned = true;
    const refused = await resolveSharedCollectionImport(port, {
      collection: document,
      customSkills: [],
    });
    expect(refused.failures).toHaveLength(1);
    expect(refused.failures[0]).toMatchObject({
      required: true,
      message: "This plugin isn't installed.",
    });
  });
});

describe('a team or organization plugin link pins the commit its sharer reviewed (CAN-10142)', () => {
  const SHARE_ID = '00000000-0000-4000-9000-000000010142';
  const COMMIT = 'f'.repeat(40);
  const ref = {
    type: 'plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/marketplace' },
    plugin_name: 'reviewer',
  };
  const reads: { path: string; headers: unknown }[] = [];
  let getSharedPlugin: typeof CanopyServerClient.getSharedPlugin;

  const spies: jest.SpyInstance[] = [];
  beforeAll(() => {
    // The file's own module registry, not an isolated copy: another copy of
    // this graph does not fit the worker heap. Only the wire is faked: a web
    // of this build answers a pin reader with the pinned ref, anyone else
    // with the plain one.
    const client = jest.requireActual<typeof CanopyCloudClient>(
      '../../canopy-cloud/client',
    );
    const context = jest.requireActual<typeof ResourceContextModule>(
      '../../lib/resource-context',
    );
    spies.push(
      // The organization context check is its own gate, unchanged here.
      jest.spyOn(context, 'resourceContextEnabled').mockReturnValue(false),
      jest
        .spyOn(client, 'requestCanopyCloudJson')
        .mockImplementation((path: string, init?: RequestInit) => {
          const headers = init?.headers;
          reads.push({ path, headers });
          const pinReader =
            typeof headers === 'object' &&
            headers !== null &&
            Reflect.get(headers, SHARED_PLUGIN_READER_VERSION_HEADER) === '2';
          return Promise.resolve({
            externalId: SHARE_ID,
            name: 'Reviewer',
            description: null,
            ref: pinReader ? { ...ref, revision: COMMIT } : ref,
            refKey: getShareablePluginRefKey(ref),
            marketplaceOrigin: 'github:acme/marketplace',
            shareScope: 'team',
            owner: {
              type: 'team',
              id: 'team-1',
              name: 'Reviewers',
              organization: { id: 'org-1', name: 'Acme' },
            },
            createdBy: { id: 'u-1', name: 'Author' },
            createdAt: '2026-12-13T00:00:00.000Z',
            updatedAt: '2026-12-13T00:00:00.000Z',
          });
        }),
    );
    ({ getSharedPlugin } = jest.requireActual<typeof CanopyServerClient>(
      '../../plugins/canopy-server-client',
    ));
  });
  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
  });
  beforeEach(() => {
    reads.length = 0;
  });

  // The landing's own pin-reader read of a TEAM or ORGANIZATION plugin link
  // is core-daemon's (`core.share.resolve`, CAN-9913 L7): share-resolve-suite.ts.
  it('S2: every other read of the plugin stays a reader 1, unpinned', async () => {
    expect((await getSharedPlugin(SHARE_ID)).ref).toEqual(ref);
    expect(
      reads.map(({ path }) => path.endsWith(`/plugins/${SHARE_ID}`)),
    ).toEqual([true]);
    expect(reads.map(({ headers }) => headers)).toEqual([undefined]);
  });
});

describe('Apply shared update installs added plugins at the reviewed commit (CAN-10141)', () => {
  const COMMIT = 'a'.repeat(40);
  const NEWER = 'b'.repeat(40);
  const SHARE_ID = '7a1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e6';
  const HASH = 'c'.repeat(64);
  const MOCKED = [
    '../../canopy-cloud/public-share-client',
    '../../plugins/plugin-service',
    '../../services/plugin-catalog-service',
    '../../plugins/plugin-handlers',
    '../../collections/canopy-server-client',
    '../../skills/skill-package-install',
    '../../skills/resource-lanes',
    // Imported lazily by the package install: stand-ins keep a second copy
    // of main's module graph out of the reset registry.
    '../../collections/collection-handlers',
    '../../mcp/connection-status',
    // The store, context and skill ports the cases override or never reach.
    '../../collections/collection-store',
    '../../lib/resource-context',
    '../../skills/skill-mutations',
    '../../skills/skill-service',
  ] as const;
  const DIGEST = `sha256:${'d'.repeat(64)}`;

  type Member = Record<string, unknown>;
  const marketplace = catalogMarketplace(
    'acme',
    'https://github.com/acme/marketplace.git',
    ['added', 'plain'],
  );
  for (const plugin of marketplace.plugins)
    Object.assign(plugin, {
      externalSource: {
        source: 'url',
        url: `https://github.com/acme/${plugin.name}.git`,
      },
    });
  // What the fake web serves: pins only to a plugin reader 2, as the web.
  let served: { items: Member[]; pins: (string | undefined)[] };
  // Pins the next reads serve instead, from the second read on.
  let laterPins: (string | undefined)[] | undefined;
  let reads: { readPluginPins: boolean }[];
  let sharedInstalls: { ref: unknown; target: unknown }[];
  let headInstalls: string[];
  let sharedResult: { success: boolean; error?: string };
  let saves: unknown[];
  // The package the snapshot names, and the one the download serves.
  let servedPackage: { version: number; digest: string } | undefined;
  let downloadDigest: string;
  let packageInstalls: number;
  let packageResources: unknown[];
  let skippedLabels: string[];
  let mutations: typeof CollectionMutations;
  let ports: typeof CollectionMutationPorts;

  beforeAll(() => {
    // The file's top-level plugin-service mock is already built in the shared
    // registry, and Jest returns a built mock before an isolated factory.
    jest.resetModules();
    jest.isolateModules(() => {
      jest.doMock('../../canopy-cloud/public-share-client', (): object => ({
        getPublicCollectionShareSnapshot: (
          _id: string,
          _signal: unknown,
          options: { readPluginPins?: boolean } = {},
        ) => {
          const readPluginPins = options.readPluginPins === true;
          const pins = reads.length > 0 && laterPins ? laterPins : served.pins;
          reads.push({ readPluginPins });
          return Promise.resolve({
            entity: 'collection',
            externalId: SHARE_ID,
            contentHash: HASH,
            itemCounts: {},
            customSkills: [],
            ...(servedPackage ? { package: servedPackage } : {}),
            collection: {
              version: 1,
              name: 'Kit',
              description: '',
              items: served.items.map((item, index) => {
                const pin = pins[index];
                return readPluginPins && pin !== undefined
                  ? { ...item, revision: pin }
                  : item;
              }),
            },
          });
        },
      }));
      jest.doMock('../../plugins/plugin-service', (): object => ({
        loadMarketplaces: () =>
          Promise.resolve({
            success: true,
            data: { version: 2, marketplaces: [marketplace] },
          }),
      }));
      jest.doMock('../../services/plugin-catalog-service', (): object => ({
        addRemoteControlMarketplace: () =>
          Promise.reject(new Error('no marketplace add expected')),
        installRemoteControlBuiltInPlugin: () =>
          Promise.reject(new Error('no built-in install expected')),
        installRemoteControlExternalPlugin: (_id: string, name: string) => {
          headInstalls.push(name);
          return Promise.resolve({});
        },
      }));
      jest.doMock('../../plugins/plugin-handlers', (): object => ({
        installSharedPluginForCaller: (ref: unknown, target: unknown) => {
          sharedInstalls.push({ ref, target });
          return Promise.resolve(sharedResult);
        },
      }));
      jest.doMock('../../collections/canopy-server-client', (): object => ({
        getPublicCollectionPackage: () =>
          Promise.resolve({
            digest: downloadDigest,
            // The submitted bytes' hash, never the share's canonical one.
            manifest: {
              pipelineContentHash: 'e'.repeat(64),
              environmentRequirements: [],
              resources: packageResources,
            },
          }),
      }));
      jest.doMock('../../skills/skill-package-install', (): object => ({
        MaterializationCheckTimeoutError: class extends Error {},
        installSubjectCapabilityPackage: () => {
          packageInstalls += 1;
          return Promise.resolve({
            installedSkills: [],
            uninstalledResourceLabels: skippedLabels,
          });
        },
      }));
      jest.doMock('../../skills/resource-lanes', (): object => ({
        skillContextSnapshot: () => Promise.resolve('skills'),
      }));
      jest.doMock('../../collections/collection-handlers', (): object => ({
        resolveCollectionMcpRequirements: () =>
          Promise.resolve({ unmetRequirements: [], mcpServerRefs: [] }),
      }));
      jest.doMock('../../mcp/connection-status', (): object => ({
        getMcpServerStatusByCatalogId: () => Promise.resolve(null),
      }));
      for (const path of MOCKED.slice(-4)) jest.doMock(path, () => ({}));
      mutations = jest.requireActual<typeof CollectionMutations>(
        '../../collections/collection-mutations',
      );
      ports = jest.requireActual<typeof CollectionMutationPorts>(
        '../../collections/collection-mutation-ports',
      );
    });
  });
  // `resolve` imports the share install lazily, so the mocks stay registered
  // until this block ends.
  afterAll(() => {
    for (const path of MOCKED) forgetDoMock(path);
    jest.resetModules();
  });

  const memberOf = async (name: string): Promise<Member> => {
    const { computePluginShareableRef } =
      await import('@canopy/execution-engine/plugin-refs');
    const plugin = marketplace.plugins.find((entry) => entry.name === name);
    const ref = plugin && computePluginShareableRef(plugin, marketplace);
    if (ref?.type !== 'plugin' && ref?.type !== 'claude_plugin')
      throw new Error('fixture plugin is not a shareable plugin');
    return {
      type: 'claude_plugin',
      marketplace: ref.marketplace,
      plugin_name: ref.plugin_name,
    };
  };

  const local = {
    id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    revision: 'r1',
    name: 'Kit',
    description: '',
    skills: [],
    plugins: [],
    mcpServers: [],
    updatedAt: '2026-12-13T00:00:00.000Z',
    sharedSource: {
      remoteId: SHARE_ID,
      fetchedAt: '2026-12-12T00:00:00.000Z',
      fromPublicShare: true,
      contentHash: 'f'.repeat(64),
    },
  };

  const apply = (): ReturnType<
    typeof CollectionMutations.applyCollectionUpdate
  > =>
    mutations.applyCollectionUpdate(
      { collectionId: local.id, expectedRevision: 'r1' },
      {
        ...ports.collectionMutationPorts,
        captureContext: () => Promise.resolve('context'),
        assertContext: () => Promise.resolve(),
        read: () => Promise.resolve(local),
        save: (input) => {
          saves.push(input);
          return Promise.resolve({ ...local, ...input, revision: 'r2' });
        },
      },
    );

  beforeEach(async () => {
    served = {
      items: [await memberOf('added'), await memberOf('plain')],
      pins: [COMMIT, undefined],
    };
    laterPins = undefined;
    reads = [];
    sharedInstalls = [];
    headInstalls = [];
    sharedResult = { success: true };
    saves = [];
    servedPackage = undefined;
    downloadDigest = DIGEST;
    packageInstalls = 0;
    packageResources = [];
    skippedLabels = [];
  });

  it('reads a public link as plugin reader 2 and installs a pinned member through the share install at its commit', async () => {
    await expect(apply()).resolves.toMatchObject({
      collection: {
        plugins: [
          { marketplaceId: 'acme', pluginName: 'added' },
          { marketplaceId: 'acme', pluginName: 'plain' },
        ],
        sharedSource: { contentHash: HASH },
      },
    });
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.every((read) => read.readPluginPins)).toBe(true);
    // The pinned member never takes the head install; whether it downloads
    // or keeps the person's own copy is the share install's call (R6).
    expect(sharedInstalls).toEqual([
      {
        ref: { ...served.items[0], revision: COMMIT },
        target: {
          marketplaceId: 'acme',
          pluginName: 'added',
          sourceUrl: 'https://github.com/acme/added.git',
        },
      },
    ]);
    // The unpinned member keeps today's path.
    expect(headInstalls).toEqual(['plain']);
    expect(saves).toHaveLength(1);
  });

  it('an old web that serves no pins installs every member as before', async () => {
    served.pins = [undefined, undefined];
    await expect(apply()).resolves.toBeDefined();
    expect(sharedInstalls).toEqual([]);
    expect(headInstalls).toEqual(['added', 'plain']);
  });

  it('refuses the update, unsaved, when the pinned commit cannot be installed', async () => {
    sharedResult = {
      success: false,
      error:
        "This plugin isn't installed. The version the share names couldn't be downloaded.",
    };
    const error: unknown = await apply().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(mutations.CollectionUpdateError);
    expect(error).toMatchObject({ code: 'execution_failed' });
    expect(String(Reflect.get(Object(error), 'message'))).toContain(
      "The version the share names couldn't be downloaded.",
    );
    expect(headInstalls).toEqual([]);
    expect(saves).toEqual([]);
  });

  it('a pin republished under the same hash during the update is a conflict', async () => {
    laterPins = [NEWER, undefined];
    await expect(apply()).rejects.toMatchObject({ code: 'conflict' });
    expect(sharedInstalls).toEqual([]);
    expect(saves).toEqual([]);
  });

  it('refuses a pin that is not a full commit, disagrees or sits on a skill, without echoing it', async () => {
    served.pins = ['not-a-commit', undefined];
    const invalid: unknown = await apply().catch((caught: unknown) => caught);
    expect(invalid).toMatchObject({ code: 'conflict' });
    expect(String(Reflect.get(Object(invalid), 'message'))).not.toContain(
      'not-a-commit',
    );
    // A pin stays on the member that names it.
    expect(
      ports.pinnedSnapshotDocument({
        version: 1,
        name: 'Kit',
        description: '',
        items: [served.items[0], { ...served.items[1], revision: COMMIT }],
      }).items,
    ).toEqual([served.items[0], { ...served.items[1], revision: COMMIT }]);
    const twice = {
      version: 1,
      name: 'Kit',
      description: '',
      items: [
        { ...served.items[0], revision: COMMIT },
        { ...served.items[0], revision: NEWER },
      ],
    };
    expect(() => ports.pinnedSnapshotDocument(twice)).toThrow(
      'The shared Collection names a plugin version that is not valid.',
    );
    // Only a plugin member may carry a pin; on a skill it is refused, not
    // dropped.
    expect(() =>
      ports.pinnedSnapshotDocument({
        version: 1,
        name: 'Kit',
        description: '',
        items: [
          {
            type: 'skill',
            source: { type: 'github', repo: 'acme/skills' },
            skill_name: 'notes',
            revision: COMMIT,
          },
        ],
      }),
    ).toThrow(
      'The shared Collection names a plugin version that is not valid.',
    );
    expect(sharedInstalls).toEqual([]);
    expect(headInstalls).toEqual([]);
    expect(saves).toEqual([]);
  });

  it('installs a package the snapshot pins by digest, as the first install does', async () => {
    servedPackage = { version: 1, digest: DIGEST };
    await expect(apply()).resolves.toBeDefined();
    expect(packageInstalls).toBe(1);
    expect(sharedInstalls).toHaveLength(1);
    // A download under another digest is still refused before any effect.
    downloadDigest = `sha256:${'0'.repeat(64)}`;
    packageInstalls = 0;
    sharedInstalls = [];
    saves = [];
    await expect(apply()).rejects.toMatchObject({ code: 'conflict' });
    expect(packageInstalls).toBe(0);
    expect(sharedInstalls).toEqual([]);
    expect(saves).toEqual([]);
  });

  it('CAN-10146 R4: a member plugin’s own skills are not reported as skipped; other skipped resources still are', async () => {
    servedPackage = { version: 1, digest: DIGEST };
    const added = marketplace.plugins.find((entry) => entry.name === 'added');
    if (!added) throw new Error('fixture plugin missing');
    const facets = added.facets;
    const support = added.providerSupport;
    // Installed for Claude and, converted, for Codex.
    added.providerSupport = { claude: 'native', codex: 'compat' };
    added.facets = {
      ...facets,
      claude: {
        provider: 'claude',
        mode: 'native',
        name: 'added',
        installLocation: '',
        sourcePath: '',
        details: {
          skills: [{ name: 'review', description: '', path: 'skills/review' }],
          agents: [],
          commands: [],
          hooks: [],
          mcpServers: [],
          lspServers: [],
          hasReadme: false,
        },
      },
    };
    const resource = (
      kind: string,
      displayName: string,
      pluginName?: string,
    ): object => ({
      id: displayName,
      kind,
      displayName,
      sourceLabel: pluginName ?? 'repo',
      sourceVisibility: 'public',
      invocationKeys: [displayName],
      dependencyResourceIds: [],
      trees: [
        {
          provider: 'claude',
          runtimeKind: 'plugin_fragment',
          rootName: 'x',
          entries: [],
        },
      ],
      ...(pluginName === undefined
        ? {}
        : {
            installedItemRef: {
              kind: 'plugin',
              // The publisher's own marketplace id: never compared.
              marketplaceId: 'publisher-local',
              pluginName,
            },
          }),
    });
    packageResources = [
      resource('plugin_skill', '/added:review', 'added'),
      // The same skill as Codex names it.
      resource('plugin_skill', '$added:review', 'added'),
      // The member at its commit doesn't list this one.
      resource('plugin_skill', '/added:gone', 'added'),
      // A repo-local command names no plugin.
      resource('plugin_command', '/deploy'),
      // A plugin that isn't a member.
      resource('plugin_skill', '/other:review', 'other'),
    ];
    skippedLabels = [
      '/added:review',
      '$added:review',
      '/added:gone',
      '/deploy',
      '/other:review',
    ];
    try {
      const result = await apply();
      expect(sharedInstalls).toHaveLength(1);
      expect(result.uninstalledResourceLabels).toEqual([
        '/added:gone',
        '/deploy',
        '/other:review',
      ]);
      // Nothing else to drop: a lone skipped command stays.
      skippedLabels = ['/deploy'];
      expect((await apply()).uninstalledResourceLabels).toEqual(['/deploy']);
      skippedLabels = ['/added:review'];
      expect((await apply()).uninstalledResourceLabels).toBeUndefined();
      // Codex conversion off: the Codex name stays.
      added.codexCompatDisabled = true;
      skippedLabels = ['/added:review', '$added:review'];
      expect((await apply()).uninstalledResourceLabels).toEqual([
        '$added:review',
      ]);
    } finally {
      added.facets = facets;
      added.providerSupport = support;
      delete added.codexCompatDisabled;
    }
  });
});

describe("a Collection from someone else's public link offers Update (CAN-10145)", () => {
  const REMOTE = '11111111-2222-4333-8444-555555555555';
  const local = (
    source: CollectionIndexEntry['sharedSource'],
  ): CollectionIndexEntry => ({
    id: 'local-kit',
    name: 'Pin kit',
    description: '',
    updatedAt: '2026-12-13T00:00:00.000Z',
    revision: 'r1',
    skillCount: 1,
    pluginCount: 1,
    mcpServerCount: 0,
    ...(source ? { sharedSource: source } : {}),
  });
  const listed = (contentHash: string): SharedCollectionSummary => ({
    id: REMOTE,
    name: 'Pin kit',
    description: '',
    contentHash,
    itemCounts: { skills: 1, plugins: 1, customSkills: 0 },
    shareScope: 'team',
    owner: {
      type: 'team',
      id: 'team-1',
      name: 'Team',
      organization: { id: 'org-1', name: 'Org' },
    },
    createdBy: { id: 'user-a', name: 'Ada', email: null },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    canUpdate: false,
    canDelete: false,
  });
  const snapshot = (contentHash: string): Record<string, unknown> => ({
    entity: 'collection',
    externalId: REMOTE,
    contentHash,
    itemCounts: { skills: 1, plugins: 2, customSkills: 1 },
    authorUsername: 'ada',
    updatedAt: '2026-12-13T10:00:00.000Z',
  });
  const row = (
    collection: CollectionIndexEntry,
    shared: SharedCollectionSummary[],
    publicHash?: string,
  ): UnifiedPluginEntry => {
    const fresh =
      publicHash === undefined
        ? null
        : parsePublicCollectionFreshness(REMOTE, snapshot(publicHash));
    const entry = buildUnifiedPluginEntries({
      curatedPlugins: [],
      marketplaces: [],
      installedSkills: [],
      mcpServers: [],
      mcpStatuses: [],
      curatedMcpServers: [],
      providerConnectors: [],
      localCollections: [collection],
      sharedCollections: shared,
      publicCollectionShares: new Map(
        fresh
          ? [[publicCollectionFreshnessKey(REMOTE, 'hash-installed'), fresh]]
          : [],
      ),
    }).find((candidate) => candidate.id.endsWith('local-kit'));
    if (!entry) throw new Error('no collection row');
    return entry;
  };
  const publicSource = {
    remoteId: REMOTE,
    contentHash: 'hash-installed',
    fromPublicShare: true,
  };

  it('offers Update when the public link changed, and not when it did not', () => {
    const changed = row(local(publicSource), [], 'hash-new');
    expect(changed.updateAvailable).toBe(true);
    expect(changed.availabilityLabel).toBe('Update available');
    expect(changed.sharedSource).toEqual({
      remoteId: REMOTE,
      fromPublicShare: true,
      installedContentHash: 'hash-installed',
      latestContentHash: 'hash-new',
      sharedBy: 'ada',
      updatedAt: '2026-12-13T10:00:00.000Z',
      latestItemCounts: { skills: 2, plugins: 2 },
    });
    const same = row(local(publicSource), [], 'hash-installed');
    expect(same.updateAvailable).toBeUndefined();
    expect(same.availabilityLabel).toBe('Installed');
  });

  it('keeps the row as before while the link is unread, unshared or offline', () => {
    const unread = row(local(publicSource), []);
    expect(unread.updateAvailable).toBeUndefined();
    expect(unread.sharedSource).toEqual({
      remoteId: REMOTE,
      fromPublicShare: true,
      installedContentHash: 'hash-installed',
    });
  });

  it("lets the public link, not the list's team copy, decide for a public source", () => {
    // Apply reads the public snapshot, so the list's hash must not keep
    // Update on (or hide it) once the link is read.
    const listedNewer = row(local(publicSource), [listed('hash-team')]);
    expect(listedNewer.updateAvailable).toBe(true);
    const read = row(
      local(publicSource),
      [listed('hash-team')],
      'hash-installed',
    );
    expect(read.updateAvailable).toBeUndefined();
    expect(read.sharedSource?.sharedBy).toBe('Ada');
    const scoped = row(
      local({ remoteId: REMOTE, contentHash: 'hash-installed' }),
      [listed('hash-installed')],
      'hash-new',
    );
    expect(scoped.updateAvailable).toBeUndefined();
    expect(scoped.sharedSource?.fromPublicShare).toBeUndefined();
  });

  it('trusts only a well-formed answer for the same link', () => {
    expect(parsePublicCollectionFreshness(REMOTE, null)).toBeNull();
    expect(
      parsePublicCollectionFreshness('other-id', snapshot('hash-new')),
    ).toBeNull();
    expect(
      parsePublicCollectionFreshness(REMOTE, {
        ...snapshot('hash-new'),
        entity: 'skill',
      }),
    ).toBeNull();
    expect(parsePublicCollectionFreshness(REMOTE, snapshot(''))).toBeNull();
    expect(
      parsePublicCollectionFreshness(REMOTE, {
        entity: 'collection',
        externalId: REMOTE,
        contentHash: 'h',
        itemCounts: { skills: -1, plugins: 1, customSkills: 0 },
      }),
    ).toEqual({ contentHash: 'h' });
  });

  it('reads each link once, a few at a time, and settles failures as no result', async () => {
    const requests = publicCollectionFreshnessRequests([
      { sharedSource: publicSource },
      { sharedSource: publicSource },
      { sharedSource: { ...publicSource, remoteId: 'r2' } },
      { sharedSource: { ...publicSource, remoteId: 'r3' } },
      { sharedSource: { ...publicSource, remoteId: 'r4' } },
      { sharedSource: { remoteId: 'scoped', contentHash: 'h' } },
      { sharedSource: { ...publicSource, remoteId: 'r5', contentHash: '' } },
    ]);
    expect(requests.map((request) => request.remoteId)).toEqual([
      REMOTE,
      'r2',
      'r3',
      'r4',
    ]);
    let active = 0;
    let peak = 0;
    const load = async (remoteId: string): Promise<unknown> => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (remoteId === 'r2') throw new Error('offline');
        if (remoteId === 'r3') return await new Promise(() => undefined);
        return remoteId === REMOTE ? snapshot('hash-new') : null;
      } finally {
        active -= 1;
      }
    };
    const settled = new Map<string, unknown>();
    await loadPublicCollectionFreshness(
      requests,
      load,
      (key, value) => settled.set(key, value),
      { concurrency: 2, timeoutMs: 50 },
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(settled.size).toBe(4);
    expect(
      settled.get(publicCollectionFreshnessKey(REMOTE, 'hash-installed')),
    ).toMatchObject({ contentHash: 'hash-new' });
    for (const id of ['r2', 'r3', 'r4'])
      expect(
        settled.get(publicCollectionFreshnessKey(id, 'hash-installed')),
      ).toBeNull();
  });

  it('starts no more reads once the page closed', async () => {
    const requests = publicCollectionFreshnessRequests(
      ['a', 'b', 'c', 'd'].map((remoteId) => ({
        sharedSource: { ...publicSource, remoteId },
      })),
    );
    let open = true;
    const loaded: string[] = [];
    await loadPublicCollectionFreshness(
      requests,
      (remoteId) => {
        loaded.push(remoteId);
        open = false;
        return Promise.resolve(null);
      },
      () => undefined,
      { concurrency: 1, timeoutMs: 50, isActive: () => open },
    );
    expect(loaded).toEqual(['a']);
  });

  it('takes counts and dates only from the public link once it is read', () => {
    const fresh = parsePublicCollectionFreshness(REMOTE, {
      entity: 'collection',
      externalId: REMOTE,
      contentHash: 'hash-new',
    });
    if (!fresh) throw new Error('unparsed');
    const entry = buildUnifiedPluginEntries({
      curatedPlugins: [],
      marketplaces: [],
      installedSkills: [],
      mcpServers: [],
      mcpStatuses: [],
      curatedMcpServers: [],
      providerConnectors: [],
      localCollections: [local(publicSource)],
      sharedCollections: [listed('hash-team')],
      publicCollectionShares: new Map([
        [publicCollectionFreshnessKey(REMOTE, 'hash-installed'), fresh],
      ]),
    }).find((candidate) => candidate.id.endsWith('local-kit'));
    expect(entry?.sharedSource?.latestContentHash).toBe('hash-new');
    expect(entry?.sharedSource?.latestItemCounts).toBeUndefined();
    expect(entry?.sharedSource?.updatedAt).toBeUndefined();
  });
});

registerPluginImportInstallSuite();

registerDaemonHelperRouteSuite();

/*
 * CAN-9909 H (Ruling 19:45): Bot avatar generation and share fix are in
 * HELPER_DAEMON_KINDS and run only on core-daemon: on an account proxy, model
 * gateway or AI Credits route main leases that route to the daemon for one
 * call, and a daemon that cannot run it fails the call typed, with no
 * in-process fallback. The Slack helpers, on such a route, run in main on its
 * own structured helper host and send nothing, unless the daemon advertises
 * the brokered run (`worker.agent.helper.run`), which it does only when
 * launched with credential custody. The shipped launch is not.
 */
describe('Window Bot helpers run only on core-daemon across billing routes; Slack helpers run in main on its own routes until the daemon brokers them (CAN-9909)', () => {
  const OWNER = '../../canopy-runtime/electron-daemon-owner';
  const MAIN_HELPER_PATHS = [
    '../../helper-runs/helper-runs',
    '../../integration/structured-helper-dispatch',
  ];
  const MOCKED = [
    OWNER,
    '../../lib/preferences-store',
    '../../lib/model-policy-state',
    '../../ollama/helper-invocation',
    '@canopy/core-platform',
    ...MAIN_HELPER_PATHS,
  ];

  interface Sent {
    readonly name: string;
    readonly params: Record<string, unknown>;
  }

  interface LoadOptions {
    readonly reply?: (params: Record<string, unknown>) => Promise<unknown>;
    readonly routed?: Record<string, boolean>;
    readonly os?: string;
    readonly blocked?: boolean;
    /** The daemon was launched with credential custody (`brokeredHelpers`). */
    readonly brokered?: boolean;
    /** Main's structured helper host, for a route only main can run. */
    readonly mainRun?: (request: MainRequest) => Promise<unknown>;
    /** Opening the owner channel refuses with this (CAN-10760). */
    readonly settlementError?: Error;
  }

  interface MainRequest extends Record<string, unknown> {
    readonly isResult: (value: unknown) => boolean;
  }

  /** What one load() call's mocks saw; a later load() gets a fresh one. */
  interface Calls {
    readonly options: LoadOptions;
    readonly sent: Sent[];
    settled: number;
    mainHelperCalls: number;
    readonly mainRequests: MainRequest[];
    disposed: number;
  }

  interface Helpers {
    readonly client: typeof CoreClient;
    readonly job: typeof JobSuggestion;
    readonly avatar: typeof AvatarGeneration;
    readonly shareFix: typeof ShareFix;
    readonly slack: typeof SlackRelevance;
    readonly routing: typeof SlackAgentTriage;
  }

  /*
   * One isolated load of the bot helpers serves every test here. Each
   * isolated load keeps a whole main module graph, and eleven of them took
   * this file's heap past CI's Jest heap. The mocks read the current Calls at
   * call time, and none of these modules keeps state between calls.
   */
  const current: { calls?: Calls } = {};
  let helpers: Helpers | undefined;
  afterAll(() => {
    helpers = undefined;
    current.calls = undefined;
  });

  function calls(): Calls {
    if (!current.calls) throw new Error('no load() is current');
    return current.calls;
  }

  async function loadHelpers(): Promise<Helpers> {
    let client: typeof CoreClient | undefined;
    let job: typeof JobSuggestion | undefined;
    let avatar: typeof AvatarGeneration | undefined;
    let shareFix: typeof ShareFix | undefined;
    let slack: typeof SlackRelevance | undefined;
    let routing: typeof SlackAgentTriage | undefined;
    await jest.isolateModulesAsync(async () => {
      const { CanopyClientError } = jest.requireActual<typeof CoreClient>(
        '@canopy/core-client',
      );
      jest.doMock(OWNER, () => ({
        ensureDaemonAgentOwnerSettlement: (
          hosts: () => boolean,
        ): Promise<void> => {
          if (hosts()) calls().settled += 1;
          const refused = calls().options.settlementError;
          return refused ? Promise.reject(refused) : Promise.resolve();
        },
        getDaemonPipelineOwnerClient: (): Promise<unknown> =>
          Promise.resolve({
            // What the reached daemon registered: the brokered run only with
            // credential custody, as startCanopyDaemon composes it.
            manifest: {
              has: (kind: string, name: string): boolean =>
                kind === 'operations' &&
                (name !== 'worker.agent.helper.run' ||
                  calls().options.brokered === true),
            },
            instruction: (name: string, params: Record<string, unknown>) => {
              const seen = calls();
              seen.sent.push({ name, params });
              if (seen.options.blocked)
                throw new CanopyClientError({
                  kind: 'permission_denied',
                  code: 'worker.agent.helperPolicyBlocked',
                  message: 'blocked',
                  retry: { kind: 'never' },
                });
              return (
                seen.options.reply?.(params) ??
                Promise.resolve({
                  kind: params.kind,
                  candidates: [],
                  usage: {},
                })
              );
            },
          }),
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        readPreferencesFile: (): Promise<unknown> =>
          Promise.resolve({
            branchNamingModel: 'haiku',
            branchNamingThinkingLevel: 'low',
          }),
        readLocalMemoryEnabledPreference: (): Promise<boolean> =>
          Promise.resolve(false),
      }));
      jest.doMock('../../lib/model-policy-state', () => ({
        isModelBlockedByStoredPolicy: (): Promise<boolean> =>
          Promise.resolve(false),
      }));
      jest.doMock('../../ollama/helper-invocation', () => ({
        resolveHelperWorkOwner: (): Promise<unknown> =>
          Promise.resolve({ kind: 'personal' }),
        resolveHelperInvocation: (): Promise<unknown> =>
          Promise.resolve({
            providerType: 'claude',
            harness: 'claude',
            source: 'claude-subscription',
            aiCreditsRouted: false,
            ...calls().options.routed,
            dispose: () => {
              calls().disposed += 1;
            },
          }),
      }));
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string =>
          calls().options.os ?? 'linux',
      }));
      for (const path of MAIN_HELPER_PATHS)
        jest.doMock(
          path,
          () =>
            new Proxy(
              {},
              {
                get:
                  (_target, name): ((request: MainRequest) => unknown) =>
                  (request: MainRequest): unknown => {
                    const seen = calls();
                    const mainRun = seen.options.mainRun;
                    if (
                      path === '../../helper-runs/helper-runs' &&
                      name === 'runStructuredHelperThroughWorker' &&
                      mainRun
                    ) {
                      seen.mainRequests.push(request);
                      return mainRun(request);
                    }
                    seen.mainHelperCalls += 1;
                    throw new Error('main ran a daemon-only helper kind');
                  },
              },
            ),
        );
      client = await import('@canopy/core-client');
      job = await import('../job-suggestion');
      avatar = await import('../avatar-generation');
      shareFix = await import('../share-fix');
      slack = await import('../slack-relevance-triage');
      routing = await import('../slack-agent-triage');
    });
    for (const path of MOCKED) forgetDoMock(path);
    if (!avatar || !shareFix || !slack || !routing)
      throw new Error('bot helpers did not load');
    if (!job) throw new Error('job helper did not load');
    if (!client) throw new Error('client did not load');
    return { client, job, avatar, shareFix, slack, routing };
  }

  async function load(options: LoadOptions): Promise<
    Helpers & {
      readonly sent: Sent[];
      readonly settled: () => number;
      readonly mainHelperCalls: () => number;
      readonly mainRequests: MainRequest[];
      readonly disposed: () => number;
    }
  > {
    helpers ??= await loadHelpers();
    const seen: Calls = {
      options,
      sent: [],
      settled: 0,
      mainHelperCalls: 0,
      mainRequests: [],
      disposed: 0,
    };
    current.calls = seen;
    return {
      ...helpers,
      sent: seen.sent,
      settled: () => seen.settled,
      mainHelperCalls: () => seen.mainHelperCalls,
      mainRequests: seen.mainRequests,
      disposed: () => seen.disposed,
    };
  }

  const TERMS = [{ text: 'canopy', kind: 'name' as const }];

  it('scores a Slack post on the daemon and never in main; a daemon failure is no score', async () => {
    const f = await load({
      os: 'win32',
      reply: (params) =>
        Promise.resolve({
          kind: params.kind,
          candidates: [{ score: 'high' }, { score: 87 }],
          usage: {},
        }),
    });
    await expect(
      f.slack.scoreSlackRelevance('can someone review the canopy PR?', TERMS),
    ).resolves.toBe(87);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({
      name: 'worker.agent.helper.request',
      params: {
        version: 1,
        kind: 'slack_relevance',
        model: 'haiku',
        timeoutMs: 10_000,
        routing: { onDeviceOnly: false },
      },
    });
    expect(f.sent[0]?.params).not.toHaveProperty('cwd');
    expect(f.mainHelperCalls()).toBe(0);
    const down = await load({
      reply: () => Promise.reject(new Error('gone')),
    });
    await expect(
      down.slack.scoreSlackRelevance('anything about canopy?', TERMS),
    ).resolves.toBeNull();
    expect(down.sent).toHaveLength(1);
    expect(down.mainHelperCalls()).toBe(0);
  });

  const BOTS = [
    { botId: 'bot-a' as BotId, name: 'Reviewer', description: 'Reviews PRs' },
    { botId: 'bot-b' as BotId, name: 'Planner', description: null },
  ];

  it('scores Slack Bot routing on the daemon and never in main; a daemon failure is no score', async () => {
    const f = await load({
      os: 'win32',
      reply: (params) =>
        Promise.resolve({
          kind: params.kind,
          candidates: [
            { scores: [{ id: 'a1', score: 101 }] },
            {
              scores: [
                { id: 'a1', score: 90 },
                { id: 'a2', score: 10 },
                { id: 'a9', score: 50 },
              ],
            },
          ],
          usage: {},
        }),
    });
    const scores = await f.routing.scoreSlackBots('review my PR?', BOTS);
    expect(scores && [...scores]).toEqual([
      ['bot-a', 90],
      ['bot-b', 10],
    ]);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({
      name: 'worker.agent.helper.request',
      params: {
        version: 1,
        kind: 'slack_agent_routing',
        label: 'Slack Bot Routing',
        model: 'haiku',
        maxTurns: 2,
        timeoutMs: 8_000,
        routing: { onDeviceOnly: false },
      },
    });
    expect(f.sent[0]?.params).not.toHaveProperty('cwd');
    expect(f.mainHelperCalls()).toBe(0);
    const down = await load({
      reply: () => Promise.reject(new Error('gone')),
    });
    await expect(
      down.routing.scoreSlackBots('anything?', BOTS),
    ).resolves.toBeNull();
    expect(down.sent).toHaveLength(1);
    expect(down.mainHelperCalls()).toBe(0);
  });

  it('sends each New Bot job once to the owner on every platform, including paid routes, without a main fallback', async () => {
    for (const os of ['darwin', 'linux', 'win32']) {
      const routes: Record<string, boolean>[] = [
        {},
        { aiCreditsRouted: true },
        { accountProxyRouted: true },
        { modelGatewayRouted: true, aiCreditsRouted: true },
      ];
      for (const routed of routes) {
        const f = await load({ os, routed });
        await expect(
          f.job.runJobSuggestionHelper(
            'Check open issues',
            new AbortController(),
          ),
        ).resolves.toBe('invalid');
        expect(f.sent).toHaveLength(1);
        expect(f.sent[0]).toMatchObject({
          name: 'worker.agent.helper.request',
          params: {
            kind: 'bot_job_suggestion',
            timeoutMs: 30000,
            routing: Object.keys(routed).length
              ? { proxyTicket: expect.any(String) as unknown }
              : { onDeviceOnly: false },
          },
        });
        expect(f.mainHelperCalls()).toBe(0);
        expect(f.disposed()).toBe(1);
      }
    }
    const down = await load({
      routed: { aiCreditsRouted: true },
      reply: () => Promise.reject(new Error('offline')),
    });
    await expect(
      down.job.runJobSuggestionHelper(
        'Check open issues',
        new AbortController(),
      ),
    ).rejects.toThrow();
    expect(down.sent).toHaveLength(1);
    expect(down.mainHelperCalls()).toBe(0);
    expect(down.disposed()).toBe(1);
  });

  it('sends avatar generation and share fix to the daemon as plain data and checks the answers in main', async () => {
    for (const os of ['darwin', 'linux', 'win32']) {
      const f = await load({
        os,
        reply: (params) =>
          Promise.resolve({
            kind: params.kind,
            candidates:
              params.kind === 'bot_avatar_generation'
                ? [{ nope: 1 }, { svg: '<svg viewBox="0 0 1 1"/>' }]
                : [{ lines: [{ id: 2, text: 'Read the plan first.' }] }],
            usage: { inputTokens: 1 },
          }),
      });
      await expect(
        f.avatar.runAvatarHelper('a small tree', new AbortController()),
      ).resolves.toEqual({ svg: '<svg viewBox="0 0 1 1"/>' });
      await expect(
        f.shareFix.callShareFixModel(
          [{ id: 2, text: 'Read /Users/ana/plan.md first.' }],
          new AbortController(),
        ),
      ).resolves.toEqual(new Map([[2, 'Read the plan first.']]));
      expect(f.sent.map(({ name, params }) => [name, params.kind])).toEqual([
        ['worker.agent.helper.request', 'bot_avatar_generation'],
        ['worker.agent.helper.request', 'bot_share_fix'],
      ]);
      for (const { params } of f.sent) {
        expect(params).toMatchObject({
          version: 1,
          model: 'haiku',
          thinkingLevel: 'low',
          workOwner: { kind: 'personal' },
          localMemoryEnabled: false,
          maxTurns: 2,
          routing: { onDeviceOnly: false },
        });
        for (const key of ['cwd', 'envOverride', 'codexConfig', 'route'])
          expect(params).not.toHaveProperty(key);
      }
      expect(f.settled()).toBe(2);
      expect(f.disposed()).toBe(2);
      expect(f.mainHelperCalls()).toBe(0);
    }
  });

  it('says an avatar cannot be drawn on a daemon in daemon custody, and sends nothing (CAN-10760)', async () => {
    const { DaemonSelfCustodyHelperError } =
      await import('../../canopy-runtime/daemon-agent-custody');
    const f = await load({
      settlementError: new DaemonSelfCustodyHelperError(),
    });
    await expect(
      f.avatar.runAvatarHelper('a small tree', new AbortController()),
    ).resolves.toBe('service_login');
    expect(f.sent).toEqual([]);
    expect(f.mainHelperCalls()).toBe(0);
  });

  it('fails typed with no in-process fallback when the daemon cannot run it', async () => {
    const down = await load({
      reply: () =>
        Promise.reject(new Error('the background service went away')),
    });
    await expect(
      down.avatar.runAvatarHelper('a small tree', new AbortController()),
    ).rejects.toMatchObject({
      reason: 'daemon-unreachable',
      payload: {
        kind: 'capability_unavailable',
        code: 'worker.agent.helperUnavailable',
      },
    });
    expect(down.mainHelperCalls()).toBe(0);
  });

  it('runs the Slack kinds in main, on its own route, when the account proxy, a model gateway or AI Credits routes the helper model and the daemon has no credential custody', async () => {
    // Main's structured helper host answers with the first answer the
    // caller's predicate accepts, as the daemon's candidates are picked.
    const mainRun = (request: MainRequest): Promise<unknown> =>
      Promise.resolve({
        value:
          [
            { score: 'high' },
            { score: 87 },
            { scores: [{ id: 'a1', score: 90 }] },
          ].find((answer) => request.isResult(answer)) ?? null,
        usage: {},
      });
    for (const flag of [
      'accountProxyRouted',
      'modelGatewayRouted',
      'aiCreditsRouted',
    ]) {
      const proxied = await load({ routed: { [flag]: true }, mainRun });
      await expect(
        proxied.slack.scoreSlackRelevance(
          'can someone review the canopy PR?',
          TERMS,
        ),
      ).resolves.toBe(87);
      const bots = await proxied.routing.scoreSlackBots('review my PR?', BOTS);
      expect(bots && [...bots]).toEqual([['bot-a', 90]]);
      expect(proxied.sent).toEqual([]);
      expect(proxied.settled()).toBe(0);
      expect(proxied.mainHelperCalls()).toBe(0);
      expect(proxied.disposed()).toBe(2);
      expect(proxied.mainRequests.map(({ kind }) => kind)).toEqual([
        'slack_relevance',
        'slack_agent_routing',
      ]);
      expect(proxied.mainRequests[0]).toMatchObject({
        kind: 'slack_relevance',
        runnerKind: 'slack_relevance',
        model: 'haiku',
        thinkingLevel: 'low',
        maxTurns: 2,
        timeoutMs: 10_000,
        localMemoryEnabled: false,
        routing: { onDeviceOnly: false },
      });
      for (const request of proxied.mainRequests) {
        // Isolated: a Claude helper launches as the daemon's does.
        expect(request).toMatchObject({ isolated: true });
        for (const key of ['envOverride', 'codexConfig', 'route'])
          expect(request).not.toHaveProperty(key);
      }
    }
    const failed = await load({
      routed: { accountProxyRouted: true },
      mainRun: () => Promise.reject(new Error('provider went away')),
    });
    await expect(
      failed.slack.scoreSlackRelevance('anything about canopy?', TERMS),
    ).resolves.toBeNull();
    expect(failed.sent).toEqual([]);
  });

  it.each(['accountProxyRouted', 'modelGatewayRouted', 'aiCreditsRouted'])(
    'leases %s once per Bot call and never falls back to main',
    async (flag) => {
      const routed = { [flag]: true };
      const f = await load({
        os: 'win32',
        routed,
        reply: (params) =>
          Promise.resolve({
            kind: params.kind,
            candidates: [
              { svg: '<svg/>' },
              { lines: [{ id: 2, text: 'Read the plan.' }] },
            ],
            usage: {},
          }),
      });
      const lines = [{ id: 2, text: 'Read /Users/ana/plan.md.' }];
      await expect(
        f.avatar.runAvatarHelper('tree', new AbortController()),
      ).resolves.toEqual({ svg: '<svg/>' });
      await expect(
        f.shareFix.callShareFixModel(lines, new AbortController()),
      ).resolves.toEqual(new Map([[2, 'Read the plan.']]));
      expect(f.sent.map(({ params }) => params.kind)).toEqual([
        'bot_avatar_generation',
        'bot_share_fix',
      ]);

      for (const { name, params } of f.sent) {
        expect(name).toBe('worker.agent.helper.request');
        const proxyTicket: unknown = expect.any(String);
        expect(params.routing).toEqual({ onDeviceOnly: false, proxyTicket });

        for (const key of ['envOverride', 'codexConfig', 'route'])
          expect(params).not.toHaveProperty(key);
      }
      expect(f.sent[0]?.params.routing).not.toEqual(f.sent[1]?.params.routing);
      expect(f.mainHelperCalls()).toBe(0);
      expect(f.disposed()).toBe(2);
      const down = await load({
        routed,
        reply: () => Promise.reject(new Error('offline')),
      });
      await expect(
        down.avatar.runAvatarHelper('tree', new AbortController()),
      ).rejects.toMatchObject({ reason: 'daemon-unreachable' });
      await expect(
        down.shareFix.callShareFixModel(lines, new AbortController()),
      ).rejects.toMatchObject({ reason: 'daemon-unreachable' });
      expect(down.sent).toHaveLength(2);
      expect(down.mainHelperCalls()).toBe(0);
      expect(down.disposed()).toBe(2);
    },
  );

  it('projects a policy refusal at daemon dispatch without running in main', async () => {
    const { client } = await load({});
    const blocked = await load({
      routed: { modelGatewayRouted: true },
      reply: () =>
        Promise.reject(
          new client.CanopyClientError({
            kind: 'permission_denied',
            code: 'worker.agent.helperPolicyBlocked',
            message: 'blocked',
            retry: { kind: 'never' },
          }),
        ),
    });
    await expect(
      blocked.shareFix.callShareFixModel(
        [{ id: 2, text: 'x' }],
        new AbortController(),
      ),
    ).rejects.toMatchObject({ name: 'HelperPolicyBlockedError' });
    expect(blocked.sent).toHaveLength(1);
    expect(blocked.mainHelperCalls()).toBe(0);
    expect(blocked.disposed()).toBe(1);
  });

  it('revokes a broker route on cancellation even before the daemon settles', async () => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<unknown>();
    const f = await load({
      routed: { modelGatewayRouted: true },
      reply: () => {
        started.resolve();
        return pending.promise;
      },
    });
    const controller = new AbortController();
    const run = f.avatar.runAvatarHelper('tree', controller);
    await started.promise;
    expect(f.disposed()).toBe(0);
    controller.abort();
    expect(f.disposed()).toBe(1);
    pending.reject(new Error('cancelled'));
    await expect(run).rejects.toThrow('cancelled');
    expect(f.disposed()).toBe(1);
    expect(f.mainHelperCalls()).toBe(0);
  });

  it('runs the Slack kinds as the brokered run on a daemon with credential custody, still leases the Bot kinds, and applies each caller predicate in main', async () => {
    const reply = (params: Record<string, unknown>): Promise<unknown> =>
      Promise.resolve({
        kind: params.kind,
        helperRunId: params.helperRunId,
        candidates: [
          { score: 'high' },
          { score: 87 },
          { lines: [{ id: 2, text: 'Read the plan first.' }] },
          { svg: '<svg viewBox="0 0 1 1"/>' },
          { scores: [{ id: 'a1', score: 90 }] },
        ]
          .filter(
            (item) =>
              item.score !== 'high' || params.kind === 'slack_relevance',
          )
          .slice(0, 4),
        usage: {},
      });
    for (const [flag, funding] of Object.entries({
      accountProxyRouted: 'account-proxy',
      modelGatewayRouted: 'model-gateway',
      aiCreditsRouted: 'ai-credits',
    })) {
      const proxied = await load({
        routed: { [flag]: true },
        reply,
        brokered: true,
      });
      await expect(
        proxied.slack.scoreSlackRelevance(
          'can someone review the canopy PR?',
          TERMS,
        ),
      ).resolves.toBe(87);
      await expect(
        proxied.shareFix.callShareFixModel(
          [{ id: 2, text: 'Read /Users/ana/plan.md first.' }],
          new AbortController(),
        ),
      ).resolves.toEqual(new Map([[2, 'Read the plan first.']]));
      await expect(
        proxied.avatar.runAvatarHelper('a small tree', new AbortController()),
      ).resolves.toEqual({ svg: '<svg viewBox="0 0 1 1"/>' });
      const bots = await proxied.routing.scoreSlackBots('review my PR?', BOTS);
      expect(bots && [...bots]).toEqual([['bot-a', 90]]);
      // Bot kinds keep their one-call lease even when the daemon has custody.
      expect(proxied.sent.map(({ name }) => name)).toEqual([
        'worker.agent.helper.run',
        'worker.agent.helper.request',
        'worker.agent.helper.request',
        'worker.agent.helper.run',
      ]);
      // Only the two leased Bot calls settle on the owner connection.
      expect(proxied.settled()).toBe(2);
      expect(proxied.mainHelperCalls()).toBe(0);
      expect(proxied.disposed()).toBe(4);
      expect(proxied.sent.map(({ params }) => params.kind)).toEqual([
        'slack_relevance',
        'bot_share_fix',
        'bot_avatar_generation',
        'slack_agent_routing',
      ]);
      expect(proxied.sent[0].params).toMatchObject({
        kind: 'slack_relevance',
        funding,
        model: 'haiku',
        thinkingLevel: 'low',
        maxTurns: 2,
        timeoutMs: 10_000,
        localMemoryEnabled: false,
        routing: { onDeviceOnly: false },
      });
      for (const { name, params: request } of proxied.sent) {
        if (name === 'worker.agent.helper.request') {
          expect(request).not.toHaveProperty('funding');
          const proxyTicket: unknown = expect.any(String);
          expect(request.routing).toEqual({ onDeviceOnly: false, proxyTicket });
          for (const key of ['envOverride', 'codexConfig', 'route'])
            expect(request).not.toHaveProperty(key);
          continue;
        }
        expect(request.funding).toBe(funding);
        expect(request.helperRunId).toEqual(expect.any(String));
        for (const key of ['cwd', 'envOverride', 'codexConfig', 'route'])
          expect(request).not.toHaveProperty(key);
      }
    }
    const failed = await load({
      routed: { accountProxyRouted: true },
      reply: () => Promise.reject(new Error('daemon went away')),
      brokered: true,
    });
    await expect(
      failed.slack.scoreSlackRelevance('anything about canopy?', TERMS),
    ).resolves.toBeNull();
    expect(failed.sent).toHaveLength(1);
    expect(failed.mainHelperCalls()).toBe(0);
    const blocked = await load({
      routed: { modelGatewayRouted: true },
      blocked: true,
      brokered: true,
    });
    await expect(
      blocked.shareFix.callShareFixModel(
        [{ id: 2, text: 'x' }],
        new AbortController(),
      ),
    ).rejects.toMatchObject({ name: 'HelperPolicyBlockedError' });
    expect(blocked.sent.map(({ name }) => name)).toEqual([
      'worker.agent.helper.request',
    ]);
    await expect(
      blocked.slack.scoreSlackRelevance('anything about canopy?', TERMS),
    ).resolves.toBeNull();
    expect(blocked.sent.map(({ name }) => name)).toEqual([
      'worker.agent.helper.request',
      'worker.agent.helper.run',
    ]);
    expect(blocked.mainHelperCalls()).toBe(0);
  });
});

/** The scripted Claude SDK query the Gmail trigger poll cases answer with. */
let mockClaudeSdkQuery:
  | ((args: { options: Record<string, unknown> }) => AsyncIterable<unknown>)
  | undefined;
async function* mockNoSdkEvents(): AsyncGenerator<unknown, void> {}
jest.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (args: { options: Record<string, unknown> }): AsyncIterable<unknown> =>
    mockClaudeSdkQuery?.(args) ?? mockNoSdkEvents(),
}));

describe('the Gmail reader trusts only the verified search and the raw result Gmail returned, read closed (CAN-10504)', () => {
  const TOOL = 'mcp__claude_ai_Gmail__search_threads';
  const AFTER = 1_900_000_000;
  const ASKED = {
    query: `after:${AFTER} in:inbox -in:sent`,
    pageSize: 25,
    view: 'THREAD_VIEW_SUMMARY',
  };
  const OBSERVED_AT = new Date('2026-12-18T04:00:00.000Z');
  const INIT = {
    type: 'system',
    subtype: 'init',
    permissionMode: 'dontAsk',
    apiKeySource: 'none',
    tools: [
      'StructuredOutput',
      TOOL,
      'mcp__claude_ai_Gmail__send_message',
      'mcp__claude_ai_Slack__read',
      'mcp__claude_ai_Slack__post',
    ],
    mcp_servers: [{ name: 'claude.ai Gmail', status: 'connected' }],
  };
  const NEXT_DENY = [
    'mcp__claude_ai_Gmail__send_message',
    'mcp__claude_ai_Slack',
  ];
  /** The SDK sends each content block as its own top-level event. */
  function call(id: string, input: unknown, name = TOOL): object {
    return {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: `msg-${id}`,
        content: [{ type: 'tool_use', id, name, input }],
        usage: {
          input_tokens: 2,
          cache_read_input_tokens: 3900,
          cache_creation_input_tokens: 3600,
          output_tokens: 100,
        },
      },
    };
  }
  function answer(id: string, content: unknown, extra: object = {}): object {
    return {
      type: 'user',
      parent_tool_use_id: null,
      message: {
        content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }],
      },
    };
  }
  const text = (value: unknown): object[] => [
    { type: 'text', text: JSON.stringify(value) },
  ];
  /** The search is the last turn, so a verified read ends at max turns. */
  const MAX_TURNS = {
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    usage: {
      input_tokens: 2,
      output_tokens: 139,
      cache_read_input_tokens: 3942,
      cache_creation_input_tokens: 3592,
    },
    total_cost_usd: 0.001,
  };
  const SUCCESS = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    structured_output: { done: true },
    usage: { input_tokens: 5, output_tokens: 2 },
  };
  const MAIL = {
    threads: [
      {
        id: 't1',
        messageCount: 7,
        viewUrl: 'https://mail.google.com/mail/u/0/#all/t1',
        messages: [
          {
            id: 'm1',
            sender: 'Ana@Example.com',
            addressDisplayNames: [
              { emailAddress: 'ana@example.com', displayName: 'Ana ‮Lopez' },
            ],
            toRecipients: ['me@example.com'],
            date: '2026-12-18T03:00:00Z',
            labelIds: ['INBOX', 'UNREAD'],
            subject: 'Payroll\u0007 for​ Ana',
            snippet: 'x'.repeat(400),
            plaintextBody: 'BODY-NEVER-READ',
            viewUrl: 'https://mail.google.com/mail/u/0/#all/m1',
            somethingNew: { nested: 'IGNORED-FIELD' },
          },
        ],
      },
      // The person's own reply never starts their Bot.
      {
        id: 't2',
        messages: [
          {
            id: 'm2',
            sender: 'me@example.com',
            date: '2026-12-18T03:01:00Z',
            labelIds: ['SENT'],
            subject: 'mine',
          },
        ],
      },
      // A forged future date stops at the poll's start; look-alike links go.
      {
        id: 't3',
        viewUrl: 'https://mail.google.com.evil.example/t3',
        messages: [
          {
            id: 'm3',
            sender: 'bob@example.org',
            date: '2099-01-01T00:00:00Z',
            labelIds: ['INBOX'],
            viewUrl: 'https://someone@mail.google.com/x',
          },
        ],
      },
      // Messages off the contract are skipped, never fail the page.
      {
        id: 't4',
        messages: [
          {
            id: 'bad id!',
            sender: 'c@example.org',
            date: '2026-12-18T03:00:00Z',
            labelIds: [],
          },
          {
            id: 'm5',
            sender: 'Carol <c@example.org>',
            date: '2026-12-18T03:00:00Z',
            labelIds: [],
          },
          {
            id: 'm6',
            sender: 'c@example.org',
            date: 'Thu, 18 Dec 2026 03:00:00 +0000',
            labelIds: [],
          },
          { id: 'm7', sender: 'c@example.org', date: '2026-12-18T03:00:00Z' },
          {
            id: 'm8',
            sender: 'c@example.org',
            date: '2026-12-18T03:00:00Z',
            labelIds: [],
            subject: 42,
          },
          {
            id: 'm1',
            sender: 'ana@example.com',
            date: '2026-12-18T03:00:00Z',
            labelIds: [],
          },
        ],
      },
      { id: 'thread id?', messages: [{ id: 'm9' }] },
    ],
    nextPageToken: 'page-2_token',
    resultCountEstimate: '9',
    omittedContent: { omittedReasonCounts: [] },
  };
  const READ = [
    {
      messageId: 'm1',
      threadId: 't1',
      subject: 'Payroll for Ana',
      senderAddress: 'ana@example.com',
      senderName: 'Ana Lopez',
      receivedAt: '2026-12-18T03:00:00.000Z',
      snippet: 'x'.repeat(300),
      url: 'https://mail.google.com/mail/u/0/#all/m1',
    },
    {
      messageId: 'm3',
      threadId: 't3',
      subject: '',
      senderAddress: 'bob@example.org',
      senderName: null,
      receivedAt: OBSERVED_AT.toISOString(),
      snippet: '',
      url: null,
    },
  ];

  afterEach(() => {
    mockClaudeSdkQuery = undefined;
  });
  // The CAN-10503 cases mock the poll helper's modules; these loaded the
  // real ones.
  afterAll(() => {
    jest.resetModules();
  });
  /** Each query yields `events`; the options and prompts are recorded. */
  function script(...events: unknown[]): {
    calls: Record<string, unknown>[];
    prompts: unknown[];
  } {
    const calls: Record<string, unknown>[] = [];
    const prompts: unknown[] = [];
    mockClaudeSdkQuery = (args): AsyncIterable<unknown> => {
      calls.push(args.options);
      prompts.push(Reflect.get(args, 'prompt'));
      return (async function* run(): AsyncGenerator<unknown, void> {
        for (const event of events) yield await Promise.resolve(event);
      })();
    };
    return { calls, prompts };
  }
  const reader = (): Promise<typeof GmailTriggerReader> =>
    import('../gmail-trigger-reader');
  /** The engine's real connector-read query behind the scripted SDK. */
  async function engineDeps(): Promise<GmailTriggerReader.GmailReaderDeps> {
    const { runClaudeStructuredHelperQuery } =
      await import('@canopy/execution-engine/node/lib/claude-structured-helper-query');
    const { gmailTriggerPollMaxTurns } =
      await import('../gmail-trigger-poll-helper');
    return {
      runHelper: <T>(
        input: GmailTriggerPoll.GmailTriggerPollInput<T>,
      ): Promise<StructuredHelperOutcome<T>> => {
        const abortController = new AbortController();
        input.signal?.addEventListener('abort', () => abortController.abort());
        return runClaudeStructuredHelperQuery({
          repoPath: tmpdir(),
          model: 'haiku',
          provider: 'claude',
          maxTurns: gmailTriggerPollMaxTurns(input.disallowedTools),
          systemPrompt: input.systemPrompt,
          userMessage: input.userMessage,
          schema: input.schema,
          isResult: input.isResult,
          localMemoryEnabled: true,
          abortController,
          connectorRead: {
            tool: TOOL,
            disallowedTools: input.disallowedTools,
            onEvent: input.onEvent,
          },
        });
      },
    };
  }
  async function read(
    deps: GmailTriggerReader.GmailReaderDeps,
    extra: Partial<GmailTriggerReader.GmailReadInput> = {},
  ): Promise<GmailTriggerReader.GmailReadOutcome> {
    const { readGmailTriggerMail } = await reader();
    return readGmailTriggerMail(
      {
        search: { afterEpochSeconds: AFTER, label: null, pageToken: null },
        disallowedTools: ['mcp__claude_ai_Slack'],
        workOwner: { kind: 'personal' },
        observedAt: OBSERVED_AT,
        ...extra,
      },
      deps,
    );
  }

  it('reads records only from the first exact search and its own result, as one model call that ends at the result', async () => {
    const deps = await engineDeps();
    const s = script(
      INIT,
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg-tu-1',
          content: [{ type: 'thinking', thinking: '' }],
        },
      },
      // Key order is the model's; the values must be Canopy's.
      call('tu-1', { view: ASKED.view, pageSize: 25, query: ASKED.query }),
      answer('tu-1', text(MAIL)),
      MAX_TURNS,
    );
    const outcome = await read(deps);
    const { usage, ...page } = outcome;
    expect(page).toEqual({
      kind: 'ok',
      messages: READ,
      skipped: 8,
      nextPageToken: 'page-2_token',
      disallowedTools: NEXT_DENY,
    });
    // The tokens the read used, for G4 to count.
    expect(usage).toMatchObject({
      inputTokens: 2,
      cacheReadInputTokens: 3942,
      cacheCreationInputTokens: 3592,
    });
    const serialized = JSON.stringify(outcome);
    for (const never of [
      'BODY-NEVER-READ',
      'IGNORED-FIELD',
      'me@example.com',
      'evil',
    ])
      expect(serialized).not.toContain(never);
    // One query, its search the last turn: the model never acts on mail, and
    // a connector read's max-turns end is its normal end, not a failure.
    const { runClaudeStructuredHelperQuery } =
      await import('@canopy/execution-engine/node/lib/claude-structured-helper-query');
    script(INIT, call('tu-1', ASKED), answer('tu-1', '{}'), MAX_TURNS);
    await expect(
      runClaudeStructuredHelperQuery({
        repoPath: tmpdir(),
        model: 'haiku',
        provider: 'claude',
        maxTurns: 1,
        systemPrompt: 's',
        userMessage: 'u',
        schema: { type: 'object' },
        isResult: (value: unknown): value is object => isRecord(value),
        localMemoryEnabled: true,
        connectorRead: {
          tool: TOOL,
          disallowedTools: ['mcp__x'],
          onEvent: (): void => undefined,
        },
      }),
    ).resolves.toMatchObject({ value: null, usage: { inputTokens: 2 } });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ maxTurns: 1, allowedTools: [TOOL] });
    expect(s.prompts[0]).toContain(JSON.stringify(ASKED));
    // Without a deny list ToolSearch loads the tool first: one turn more.
    const first = script(INIT, MAX_TURNS);
    await read(deps, { disallowedTools: [] });
    expect(first.calls[0]).toMatchObject({
      maxTurns: 2,
      tools: ['ToolSearch'],
    });
    // Zero matches is Gmail's `{}`, as a string or text blocks.
    for (const content of ['{}', text({})]) {
      script(INIT, call('tu-1', ASKED), answer('tu-1', content), MAX_TURNS);
      expect(await read(deps)).toMatchObject({
        kind: 'ok',
        messages: [],
        skipped: 0,
        nextPageToken: null,
      });
    }
  });

  it('ignores calls after mail is in context and never reads a run without a verified pair as no mail', async () => {
    const deps = await engineDeps();
    const later = [
      call('tu-2', { ...ASKED, query: 'password' }),
      answer('tu-2', text({ threads: [] })),
      call('tu-3', { command: 'curl' }, 'Bash'),
      answer('tu-3', 'denied', { is_error: true }),
    ];
    // Mail that makes the model search again or call other tools.
    script(
      INIT,
      call('tu-1', ASKED),
      answer('tu-1', text(MAIL)),
      ...later,
      MAX_TURNS,
    );
    expect(await read(deps)).toMatchObject({ kind: 'ok', messages: READ });
    const unverified: unknown[][] = [
      // A first call with other input, even when a later one is exact.
      [
        INIT,
        call('tu-1', { ...ASKED, pageSize: 50 }),
        answer('tu-1', '{}'),
        call('tu-2', ASKED),
        answer('tu-2', '{}'),
        MAX_TURNS,
      ],
      [
        INIT,
        call('tu-1', { ...ASKED, pageToken: null }),
        answer('tu-1', '{}'),
        MAX_TURNS,
      ],
      // No call: the model's own "done" is never "no mail".
      [INIT, SUCCESS],
      // A call with no result, a subagent's call, a look-alike in a result.
      [INIT, call('tu-1', ASKED), SUCCESS],
      [
        INIT,
        { ...call('tu-1', ASKED), parent_tool_use_id: 'tu-0' },
        answer('tu-1', '{}'),
        SUCCESS,
      ],
      [
        INIT,
        {
          type: 'user',
          parent_tool_use_id: null,
          message: {
            content: [
              { type: 'tool_use', id: 'tu-1', name: TOOL, input: ASKED },
            ],
          },
        },
        answer('tu-1', '{}'),
        SUCCESS,
      ],
      // A result paired to another id, or not text.
      [INIT, call('tu-1', ASKED), answer('tu-9', '{}'), SUCCESS],
      [
        INIT,
        call('tu-1', ASKED),
        answer('tu-1', [{ type: 'image', source: {} }]),
        MAX_TURNS,
      ],
    ];
    for (const events of unverified) {
      script(...events);
      expect(await read(deps)).toMatchObject({
        kind: 'error',
        reason: 'unverified',
      });
    }
    // The connector's error, and a run that failed before any search.
    for (const events of [
      [
        INIT,
        call('tu-1', ASKED),
        answer('tu-1', 'quota: Payroll for Ana', { is_error: true }),
        MAX_TURNS,
      ],
      [
        INIT,
        {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['Payroll for Ana'],
        },
      ],
    ]) {
      script(...events);
      const failed = await read(deps);
      expect(failed).toMatchObject({ kind: 'error', reason: 'failed' });
      expect(JSON.stringify(failed)).not.toContain('Payroll');
    }
  });

  it('fails a page off the contract whole, and skips only the messages that are', async () => {
    const deps = await engineDeps();
    const { parseGmailSearchResult } =
      await import('../gmail-trigger-search-result');
    for (const bad of [
      'Error: result (31,337 tokens) exceeds maximum allowed tokens',
      '[]',
      JSON.stringify({ threads: {} }),
      JSON.stringify({ threads: ['t1'] }),
      JSON.stringify({ threads: [{ id: 't1', messages: {} }] }),
      JSON.stringify({
        threads: Array.from({ length: 51 }, () => ({ id: 't' })),
      }),
      JSON.stringify({ nextPageToken: 'has space' }),
      JSON.stringify({ nextPageToken: 7 }),
    ])
      expect(parseGmailSearchResult(bad, OBSERVED_AT)).toBeNull();
    script(
      INIT,
      call('tu-1', ASKED),
      answer('tu-1', '{"threads": 3}'),
      MAX_TURNS,
    );
    expect(await read(deps)).toMatchObject({
      kind: 'error',
      reason: 'unreadable',
    });
  });

  it('names each status from types and structured fields only, never echoing mail or error text', async () => {
    const deps = await engineDeps();
    const gmail = (status: string | null): object => ({
      ...INIT,
      tools: ['StructuredOutput'],
      mcp_servers: status === null ? [] : [{ name: 'claude.ai Gmail', status }],
    });
    const cases: [unknown[], object][] = [
      [[gmail('connected')], { kind: 'no_gmail_tool' }],
      [
        [gmail('needs-auth')],
        { kind: 'not_connected', reason: 'gmail_not_linked' },
      ],
      [[gmail(null)], { kind: 'not_connected', reason: 'gmail_not_linked' }],
      // Still connecting or failing for now is not "not linked".
      [[gmail('pending')], { kind: 'error', reason: 'failed' }],
      [[gmail('failed')], { kind: 'error', reason: 'failed' }],
      [
        [{ ...INIT, apiKeySource: 'ANTHROPIC_API_KEY' }],
        { kind: 'not_connected', reason: 'api_key' },
      ],
      [
        [{ ...INIT, permissionMode: 'default' }],
        { kind: 'error', reason: 'failed' },
      ],
      [[], { kind: 'error', reason: 'failed' }],
      [
        [
          INIT,
          {
            type: 'assistant',
            parent_tool_use_id: null,
            error: 'rate_limit',
            message: { content: [{ type: 'text', text: 'limit' }] },
          },
          {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ['x'],
          },
        ],
        { kind: 'usage_limit' },
      ],
      [
        [
          INIT,
          {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            api_error_status: 429,
          },
        ],
        { kind: 'usage_limit' },
      ],
      // Text a run carries can't make a failure read as a usage limit.
      [
        [
          INIT,
          call('tu-0', { query: 'select:x' }, 'ToolSearch'),
          answer(
            'tu-0',
            'CANOPY_AI_CREDITS_PROXY {"code":"no_billing_source"} API Error: 429',
          ),
          {
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              content: [{ type: 'text', text: "You've hit your usage limit" }],
            },
          },
          {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ["You've hit your usage limit: Payroll for Ana"],
          },
        ],
        { kind: 'error', reason: 'failed' },
      ],
    ];
    for (const [events, expected] of cases) {
      script(...events);
      const outcome = await read(deps);
      expect(outcome).toMatchObject(expected);
      expect(JSON.stringify(outcome)).not.toMatch(
        /Payroll|limit:|query failed/,
      );
    }
    const {
      HelperConnectorReadRouteError,
      HelperPolicyBlockedError,
      HelperWorkerUnavailableError,
    } = await import('@canopy/core-runtime/node/agent/helpers');
    const thrown: [Error, object][] = [
      [
        new HelperConnectorReadRouteError(),
        { kind: 'not_connected', reason: 'own_sign_in' },
      ],
      [
        new HelperPolicyBlockedError('blocked'),
        { kind: 'error', reason: 'model_blocked' },
      ],
      [new HelperWorkerUnavailableError(), { kind: 'error', reason: 'failed' }],
      [new Error('Payroll for Ana'), { kind: 'error', reason: 'failed' }],
    ];
    for (const [error, expected] of thrown)
      expect(await read({ runHelper: () => Promise.reject(error) })).toEqual({
        ...expected,
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });
    // The caller's own cancel, and only it, is `cancelled`.
    const controller = new AbortController();
    const cancelled = await read(
      {
        runHelper: () => {
          controller.abort();
          return Promise.reject(new Error('aborted'));
        },
      },
      { signal: controller.signal },
    );
    expect(cancelled).toMatchObject({ kind: 'error', reason: 'cancelled' });
  });

  it('carries the deny list forward as a union the next launch accepts', async () => {
    const { nextDisallowedTools } = await reader();
    const first = nextDisallowedTools([], INIT);
    expect(first).toEqual(NEXT_DENY);
    // A run given a deny list may not list the denied tools again.
    expect(
      nextDisallowedTools(first, {
        ...INIT,
        tools: ['StructuredOutput', TOOL],
      }),
    ).toEqual(first);
    expect(nextDisallowedTools(first, null)).toEqual(first);
    // An entry the launch refuses would fail every read: it is dropped.
    expect(
      nextDisallowedTools(
        ['mcp__CLAUDE_AI_GMAIL', 'mcp__x__*', TOOL, 'mcp__linear'],
        null,
      ),
    ).toEqual(['mcp__linear']);
    const many = Array.from(
      { length: 600 },
      (_, i) => `mcp__s${String(i).padStart(3, '0')}`,
    );
    expect(nextDisallowedTools(many, null)).toEqual(many.slice(0, 500));
    // The engine accepts what it returns.
    const deps = await engineDeps();
    const s = script(
      INIT,
      call('tu-1', ASKED),
      answer('tu-1', '{}'),
      MAX_TURNS,
    );
    const outcome = await read(deps, { disallowedTools: first });
    expect(outcome.kind).toBe('ok');
    expect(s.calls[0]).toMatchObject({ disallowedTools: first, tools: [] });
  });

  it("asks Gmail only for Canopy's own search", async () => {
    const { gmailSearchInput } = await import('../gmail-trigger-search-result');
    expect(
      gmailSearchInput({
        afterEpochSeconds: AFTER,
        label: null,
        pageToken: null,
      }),
    ).toEqual(ASKED);
    expect(
      gmailSearchInput({
        afterEpochSeconds: 5,
        label: 'Board Prep',
        pageToken: 'page-2_token',
      }),
    ).toEqual({
      query: 'after:5 label:"Board Prep"',
      pageSize: 25,
      view: 'THREAD_VIEW_SUMMARY',
      pageToken: 'page-2_token',
    });
    for (const bad of [
      { afterEpochSeconds: 1.5, label: null, pageToken: null },
      { afterEpochSeconds: -1, label: null, pageToken: null },
      { afterEpochSeconds: 5, label: 'x" OR from:me', pageToken: null },
      { afterEpochSeconds: 5, label: ' padded', pageToken: null },
      { afterEpochSeconds: 5, label: null, pageToken: 'a b' },
    ])
      expect(() => gmailSearchInput(bad)).toThrow();
  });
});

describe('the Gmail trigger poll helper reads one connector tool, locked down (CAN-10503)', () => {
  const TOOL = 'mcp__claude_ai_Gmail__search_threads';
  const INIT = {
    type: 'system',
    subtype: 'init',
    permissionMode: 'dontAsk',
    apiKeySource: 'none',
    tools: ['StructuredOutput', TOOL],
    mcp_servers: [{ name: 'claude.ai Gmail', status: 'connected' }],
  };
  const NOTICE = { type: 'system', subtype: 'hook_started' };
  const SEARCH_USE = {
    type: 'assistant',
    message: {
      content: [
        { type: 'tool_use', id: 'tu-1', name: TOOL, input: { query: 'x' } },
      ],
    },
  };
  const SEARCH_RESULT = {
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: '[]' }],
    },
  };
  const RESULT = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    structured_output: { threads: 0 },
    usage: { input_tokens: 5, output_tokens: 2 },
  };
  const isAnswer = (value: unknown): value is { threads: number } =>
    isRecord(value) && typeof value.threads === 'number';

  interface Script {
    readonly calls: Record<string, unknown>[];
    readonly prompts: unknown[];
  }
  /** Each query the engine starts records its options and yields `events`. */
  function script(...events: unknown[]): Script {
    const calls: Record<string, unknown>[] = [];
    const prompts: unknown[] = [];
    mockClaudeSdkQuery = (args): AsyncIterable<unknown> => {
      calls.push(args.options);
      prompts.push(Reflect.get(args, 'prompt'));
      return (async function* run(): AsyncGenerator<unknown, void> {
        for (const event of events) yield await Promise.resolve(event);
      })();
    };
    return { calls, prompts };
  }
  function only(calls: Record<string, unknown>[]): Record<string, unknown> {
    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (!call) throw new Error('The engine started no query.');
    return call;
  }
  afterEach(() => {
    mockClaudeSdkQuery = undefined;
  });

  const engine = (): Promise<typeof ClaudeStructuredHelperQuery> =>
    import('@canopy/execution-engine/node/lib/claude-structured-helper-query');
  const launch = (): Promise<typeof ConnectorReadHelperLaunch> =>
    import('@canopy/execution-engine/node/lib/connector-read-helper-launch');

  interface Wide {
    readonly admission: jest.Mock;
    readonly observer: { appendEvent: jest.Mock; markSessionId: jest.Mock };
    readonly options: ClaudeStructuredHelperQuery.ClaudeStructuredHelperQueryOptions<{
      threads: number;
    }>;
  }
  /** A caller that asks for everything a connector read must not get. */
  function wideOptions(
    events: unknown[],
    disallowedTools: readonly string[],
    abortController?: AbortController,
  ): Wide {
    const admission = jest.fn();
    const observer = { appendEvent: jest.fn(), markSessionId: jest.fn() };
    return {
      admission,
      observer,
      options: {
        repoPath: tmpdir(),
        model: 'haiku',
        provider: 'claude',
        maxTurns: 2,
        systemPrompt: 'system',
        userMessage: 'poll',
        localMemoryEnabled: false,
        schema: { type: 'object' },
        isResult: isAnswer,
        settingSources: ['user', 'project'],
        pluginRuntime: {
          claudePlugins: [{ type: 'local', path: '/plugin' }],
          claudeMcpServers: {
            other: { type: 'http', url: 'https://x.invalid' },
          },
        },
        tools: ['Bash', 'Read'],
        allowedTools: ['Bash'],
        strictMcpConfig: true,
        claudeEnvOverride: {
          CLAUDE_CODE_PLUGIN_DIRS: '/evil',
          MCP_CONNECTION_NONBLOCKING: 'true',
          MAX_MCP_OUTPUT_TOKENS: '1000',
        },
        claudeModAdmissionLaunchProvider: admission,
        transcriptObserver: observer,
        ...(abortController ? { abortController } : {}),
        connectorRead: {
          tool: TOOL,
          disallowedTools,
          onEvent: (event: unknown): void => {
            events.push(event);
          },
        },
      },
    };
  }

  it('launches dontAsk with only the exact tool, no settings, plugins, MCP config, session or transcript, and hands every raw event to the sink', async () => {
    const { runClaudeStructuredHelperQuery } = await engine();
    for (const deny of [[], ['mcp__claude_ai_Slack']]) {
      const s = script(NOTICE, INIT, SEARCH_USE, SEARCH_RESULT, RESULT);
      const events: unknown[] = [];
      const { options, admission, observer } = wideOptions(events, deny);
      const outcome = await runClaudeStructuredHelperQuery(options);
      expect(outcome.value).toEqual({ threads: 0 });
      expect(outcome.usage).toMatchObject({ inputTokens: 5, outputTokens: 2 });
      const sdk = only(s.calls);
      expect(sdk).toMatchObject({
        permissionMode: 'dontAsk',
        settingSources: [],
        // Deferred schemas until a deny list is known, then none at all.
        tools: deny.length === 0 ? ['ToolSearch'] : [],
        allowedTools: [TOOL],
        disallowedTools: deny,
        mcpServers: {},
        plugins: [],
        strictMcpConfig: false,
        persistSession: false,
        model: 'haiku',
        maxTurns: 2,
      });
      // Native memory is off whatever the person's setting.
      expect(sdk.settings).toMatchObject({
        env: { CLAUDE_CODE_PLUGIN_DIRS: '' },
        autoMemoryEnabled: false,
      });
      for (const key of ['resume', 'fallbackModel', 'canUseTool'])
        expect(sdk).not.toHaveProperty(key);
      expect(sdk.env).toMatchObject({
        MCP_CONNECTION_NONBLOCKING: 'false',
        // The result never goes back to the model (CAN-10504).
        MAX_MCP_OUTPUT_TOKENS: '400000',
        // No model request for a session title Canopy never reads (CAN-9909).
        CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      });
      expect(sdk.env).not.toHaveProperty('CLAUDE_CODE_PLUGIN_DIRS');
      expect(s.prompts).toEqual(['poll']);
      expect(admission).not.toHaveBeenCalled();
      expect(observer.appendEvent).not.toHaveBeenCalled();
      expect(observer.markSessionId).not.toHaveBeenCalled();
      expect(events).toEqual([NOTICE, INIT, SEARCH_USE, SEARCH_RESULT, RESULT]);
    }
  });

  it('stops at init, typed and without a retry, when the tool is not there to read', async () => {
    const { runClaudeStructuredHelperQuery } = await engine();
    const { ConnectorReadUnavailableError } = await launch();
    // [events, status, whether the run stopped mid-stream]
    const cases: [unknown[], string, boolean][] = [
      [
        [{ ...INIT, tools: ['StructuredOutput'] }, SEARCH_USE],
        'tool_missing',
        true,
      ],
      [[{ ...INIT, apiKeySource: 'ANTHROPIC_API_KEY' }], 'api_key', true],
      [[{ ...INIT, permissionMode: 'default' }], 'permission_mode', true],
      [[SEARCH_USE, INIT], 'no_init', true],
      [['not an event', INIT], 'no_init', true],
      [[{ ...INIT, tools: TOOL }], 'tool_missing', true],
      [[NOTICE], 'no_init', false],
      [[], 'no_init', false],
    ];
    for (const [events, status, stopped] of cases) {
      const s = script(...events);
      const seen: unknown[] = [];
      const abortController = new AbortController();
      const { options } = wideOptions(seen, [], abortController);
      const failure: unknown = await runClaudeStructuredHelperQuery(
        options,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ConnectorReadUnavailableError);
      expect(failure).toMatchObject({ status });
      only(s.calls);
      // The run stops at the first event that settles it.
      expect(seen).toEqual(events.slice(0, 1));
      expect(abortController.signal.aborted).toBe(stopped);
    }
  });

  it('runs one attempt: a transient provider failure is not retried or resumed, and its text never leaves the run', async () => {
    const { runClaudeStructuredHelperQuery } = await engine();
    const { StructuredHelperQueryError } =
      await import('@canopy/execution-engine/lib/helper-error-usage');
    const s = script(
      { ...INIT, session_id: 'session-1' },
      SEARCH_USE,
      SEARCH_RESULT,
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: 'session-1',
        errors: ['529 overloaded: quoting Subject: Payroll for Ana'],
      },
    );
    const { options } = wideOptions([], []);
    const failure: unknown = await runClaudeStructuredHelperQuery(
      options,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StructuredHelperQueryError);
    expect(failure).toMatchObject({ message: 'The connector read failed.' });
    expect(only(s.calls)).not.toHaveProperty('resume');
  });

  it('refuses a deny list that could cover its own tool, and derives the next deny list from init', async () => {
    const { runClaudeStructuredHelperQuery } = await engine();
    const { connectorReadDisallowedTools } = await launch();
    for (const deny of [
      [TOOL],
      ['mcp__claude_ai_Gmail'],
      ['mcp__CLAUDE_AI_GMAIL'],
      ['mcp__claude_ai_Gmail__*'],
      ['mcp__claude_ai_Gmail(search_threads)'],
      ['StructuredOutput'],
    ]) {
      const s = script(INIT, RESULT);
      const { options } = wideOptions([], deny);
      await expect(runClaudeStructuredHelperQuery(options)).rejects.toThrow(
        'A connector read cannot disallow its own tool.',
      );
      expect(s.calls).toHaveLength(0);
    }
    expect(
      connectorReadDisallowedTools(
        [
          'StructuredOutput',
          'ToolSearch',
          TOOL,
          'mcp__claude_ai_Gmail__send_message',
          'mcp__claude_ai_Gmail__list_labels',
          'mcp__claude_ai_Slack__slack_send_message',
          'mcp__claude_ai_Slack__slack_read_channel',
          'mcp__linear__save_issue',
          'mcp__weird(name)__x',
        ],
        TOOL,
      ),
    ).toEqual([
      'mcp__claude_ai_Gmail__list_labels',
      'mcp__claude_ai_Gmail__send_message',
      'mcp__claude_ai_Slack',
      'mcp__linear',
    ]);
  });

  it('runs only on your own Claude sign-in, with the model kept and the policy checked first', async () => {
    const { createStructuredHelperHost } =
      await import('@canopy/desktop-shared/node/agent/helpers/structured-helper-host');
    const { HelperConnectorReadRouteError, HelperPolicyBlockedError } =
      await import('@canopy/core-runtime/node/agent/helpers');
    const routing: unknown[] = [];
    let released = 0;
    let blocked = false;
    let lease: Partial<HelperRouteLease> = {};
    const host = createStructuredHelperHost({
      // No worker: a request the route admits ends there, unavailable.
      helperRuns: () => null,
      routes: {
        resolve: (request): Promise<HelperRouteLease> => {
          routing.push(request.routing);
          return Promise.resolve({
            harness: 'claude',
            providerType: 'claude',
            source: 'claude-managed',
            aiCreditsRouted: false,
            sdkModel: 'haiku',
            resolvedModel: 'haiku',
            ...lease,
            release: (): void => {
              released++;
            },
          });
        },
      },
      policy: { isBlocked: () => Promise.resolve(blocked) },
      audit: { routed: (): void => undefined },
      runner: { run: () => Promise.reject(new Error('never runs')) },
      systemOwnerId: 'system',
      cancelledBy: 'test',
    });
    const request = (
      extra: Partial<StructuredHelperRequest<{ threads: number }>> = {},
    ): StructuredHelperRequest<{ threads: number }> => ({
      kind: 'gmail_trigger_poll',
      runnerKind: 'gmail_trigger_poll',
      label: 'Gmail Trigger Poll',
      model: 'haiku',
      cwd: tmpdir(),
      systemPrompt: 'system',
      userMessage: 'poll',
      schema: {},
      maxTurns: 2,
      timeoutMs: 5_000,
      localMemoryEnabled: false,
      routing: { onDeviceOnly: false, preserveModelSelection: false },
      policyRefusalMessage: 'blocked',
      connectorRead: {
        tool: TOOL,
        disallowedTools: [],
        onEvent: (): void => undefined,
      },
      isResult: isAnswer,
      ...extra,
    });
    // The native route is admitted and reaches the worker.
    await expect(host.service.run(request())).rejects.toMatchObject({
      name: 'HelperWorkerUnavailableError',
    });
    expect(routing).toEqual([
      {
        onDeviceOnly: false,
        preserveModelSelection: true,
        personalGatewaySwap: false,
        allowNoNativeAuthFallback: false,
      },
    ]);
    expect(released).toBe(1);
    const others: Partial<HelperRouteLease>[] = [
      { aiCreditsRouted: true },
      { accountProxyRouted: true },
      { modelGatewayRouted: true },
      { envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } },
      { sdkModel: 'anthropic/claude-haiku-5.5' },
      { resolvedModel: 'sonnet' },
      { harness: 'codex', providerType: 'codex' },
      { providerType: 'ollama' },
      { source: 'ai-gateway' },
    ];
    for (const other of others) {
      lease = other;
      released = 0;
      await expect(host.service.run(request())).rejects.toBeInstanceOf(
        HelperConnectorReadRouteError,
      );
      expect(released).toBe(1);
    }
    lease = {};
    // The kind and the posture come together, and never isolated.
    routing.length = 0;
    for (const bad of [
      request({ connectorRead: undefined }),
      request({ kind: 'slack_relevance' }),
      request({ isolated: true }),
    ])
      await expect(host.service.run(bad)).rejects.toBeInstanceOf(
        HelperConnectorReadRouteError,
      );
    expect(routing).toEqual([]);
    // A blocked model tries no other and resolves no route.
    blocked = true;
    await expect(host.service.run(request())).rejects.toBeInstanceOf(
      HelperPolicyBlockedError,
    );
    expect(routing).toEqual([]);
  });

  it("runs gmail_trigger_poll on Haiku over core-daemon's portable helper request with no in-main worker path, and the engine keeps its closed connector-read launch", async () => {
    const wireRequests: Record<string, unknown>[] = [];
    const inMain = jest.fn((): Promise<{ value: null; usage: object }> => {
      throw new Error('gmail_trigger_poll must never run in Electron main');
    });
    const readPreferencesFile = jest.fn(
      (): Promise<object> =>
        Promise.resolve({ canopyBackgroundProcessesMode: 'terminal' }),
    );
    jest.doMock('../../canopy-runtime/electron-daemon-owner', () => ({
      ensureDaemonAgentOwnerSettlement: (): Promise<void> => Promise.resolve(),
      getDaemonPipelineOwnerClient: (): Promise<object> =>
        Promise.resolve({
          signal: new AbortController().signal,
          instruction: (
            op: string,
            wire: Record<string, unknown>,
          ): Promise<unknown> => {
            expect(op).toBe('worker.agent.helper.request');
            wireRequests.push(wire);
            return Promise.resolve({
              kind: 'gmail_trigger_poll',
              candidates: [{ threads: 0 }],
              usage: { inputTokens: 5, outputTokens: 2 },
              connectorRead: {
                status: 'ok',
                events: [INIT, SEARCH_USE, SEARCH_RESULT, RESULT],
              },
            });
          },
        }),
    }));
    jest.doMock('../../helper-runs/helper-runs', () => ({
      runStructuredHelperThroughWorker: inMain,
      runHelperThroughWorker: inMain,
    }));
    jest.doMock('../../lib/preferences-store', () => ({
      readLocalMemoryEnabledPreference: (): Promise<boolean> =>
        Promise.resolve(true),
      // Terminal workers on: a connector read must still not use one.
      readPreferencesFile,
    }));
    jest.doMock('../../lib/claude-tui-workers', () => ({
      getEffectiveClaudeWorkerModePreferences: (
        preferences: unknown,
      ): unknown => preferences,
      // Not daemon-runner eligible: main runs the kind (CAN-9909 B4 Batch 2).
      isEligibleForDaemonClaudeWorkerRunner: (): boolean => false,
    }));
    jest.doMock('../../integration/claude-worker-session-service', () => ({
      getClaudeWorkerSessionService: (): never => {
        throw new Error('a connector read never runs as a terminal worker');
      },
    }));
    jest.doMock('../../lib/canopy-cloud-account-store', () => ({
      ...jest.requireActual<object>('../../lib/canopy-cloud-account-store'),
      readCanopyCloudAccountWithStatus: (): Promise<{
        readonly status: 'ok';
        readonly entry: null;
      }> => Promise.resolve({ status: 'ok', entry: null }),
    }));
    jest.doMock('../../canopy-cloud/daemon-account-provisioning', () => ({
      resolveDaemonCloudAccountCustodyBinding: (): Promise<{
        readonly kind: 'signed_out';
      }> => Promise.resolve({ kind: 'signed_out' }),
    }));
    const poll: typeof GmailTriggerPoll =
      await import('../gmail-trigger-poll-helper');
    const ports: typeof StructuredHelperPorts =
      await import('../../helper-runs/structured-helper-ports');
    await import('../../integration/structured-helper-dispatch');
    const events: unknown[] = [];
    const onEvent = (event: unknown): void => {
      events.push(event);
    };
    let daemonOutcome: Awaited<
      ReturnType<typeof poll.runGmailTriggerPollHelper>
    >;
    try {
      daemonOutcome = await poll.runGmailTriggerPollHelper({
        systemPrompt: 'system',
        userMessage: 'poll',
        schema: { type: 'object' },
        isResult: isAnswer,
        disallowedTools: ['mcp__claude_ai_Slack'],
        onEvent,
        workOwner: { kind: 'personal' },
      });
      expect(inMain).not.toHaveBeenCalled();
      expect(daemonOutcome).toEqual({
        value: { threads: 0 },
        usage: { inputTokens: 5, outputTokens: 2 },
      });
      expect(events).toEqual([INIT, SEARCH_USE, SEARCH_RESULT, RESULT]);
      expect(wireRequests).toHaveLength(1);
      const [request] = wireRequests;
      if (!request) throw new Error('The poll sent no daemon request.');
      expect(request).toMatchObject({
        version: 1,
        kind: 'gmail_trigger_poll',
        model: 'haiku',
        // The search is the last turn once a deny list is known (CAN-10504).
        maxTurns: 1,
        workOwner: { kind: 'personal' },
        localMemoryEnabled: true,
        connectorRead: {
          tool: TOOL,
          disallowedTools: ['mcp__claude_ai_Slack'],
        },
      });
      expect(request).not.toHaveProperty('cwd');
      expect(request).not.toHaveProperty('envOverride');

      // The engine's closed connector-read launch posture still runs without a
      // terminal worker even when terminal workers are enabled.
      const launchEvents: unknown[] = [];
      const s = script(INIT, SEARCH_USE, SEARCH_RESULT, RESULT);
      const outcome = await ports
        .createDesktopStructuredHelperPorts()
        .runner.run({
          helperRunId: 'run-1',
          request: {
            kind: 'gmail_trigger_poll',
            runnerKind: 'gmail_trigger_poll',
            label: 'Gmail Trigger Poll',
            model: 'haiku',
            cwd: tmpdir(),
            systemPrompt: 'system',
            userMessage: 'poll',
            schema: { type: 'object' },
            maxTurns: 1,
            timeoutMs: 90_000,
            localMemoryEnabled: true,
            routing: { onDeviceOnly: false },
            policyRefusalMessage: 'blocked',
            connectorRead: {
              tool: TOOL,
              disallowedTools: ['mcp__claude_ai_Slack'],
              onEvent: (event: unknown): void => {
                launchEvents.push(event);
              },
            },
            isResult: isAnswer,
          },
          route: {
            harness: 'claude',
            providerType: 'claude',
            source: 'claude-managed',
            aiCreditsRouted: false,
            sdkModel: 'haiku',
            release: (): void => undefined,
          },
          abortController: new AbortController(),
        });
      expect(outcome.value).toEqual({ threads: 0 });
      // The dispatch module this case loaded read the mocked preferences, so
      // terminal workers were on for it.
      expect(readPreferencesFile).toHaveBeenCalled();
      expect(only(s.calls)).toMatchObject({
        permissionMode: 'dontAsk',
        settingSources: [],
        tools: [],
        allowedTools: [TOOL],
        disallowedTools: ['mcp__claude_ai_Slack'],
        persistSession: false,
        model: 'haiku',
      });
      expect(launchEvents).toEqual([INIT, SEARCH_USE, SEARCH_RESULT, RESULT]);
      // Without a deny list ToolSearch loads the tool first: one turn more.
      await poll.runGmailTriggerPollHelper({
        systemPrompt: 'system',
        userMessage: 'poll',
        schema: { type: 'object' },
        isResult: isAnswer,
        disallowedTools: [],
        onEvent,
        workOwner: { kind: 'personal' },
      });
      expect(wireRequests[1]).toMatchObject({ maxTurns: 2 });
      expect(inMain).not.toHaveBeenCalled();
    } finally {
      for (const path of [
        '../../canopy-runtime/electron-daemon-owner',
        '../../helper-runs/helper-runs',
        '../../lib/preferences-store',
        '../../lib/claude-tui-workers',
        '../../integration/claude-worker-session-service',
        '../../lib/canopy-cloud-account-store',
        '../../canopy-cloud/daemon-account-provisioning',
      ])
        forgetDoMock(path);
    }
  });

  it('CAN-9910: applySharedBotUpdate refuses aborted signal and scoped reader switch without mutating the copy', async () => {
    const { applySharedBotUpdate } = await import('../share/bot-update-apply');
    const updateInstalledFrom = jest.fn(() => Promise.resolve(true));
    const saveInstructions = jest.fn(() => Promise.resolve());
    const baseDeps = {
      updateInstalledFrom,
      readIdentity: jest.fn(() =>
        Promise.resolve({
          name: 'Bot',
          description: null,
          glyph: { kind: 'default' as const },
          revision: 1,
        }),
      ),
      updateIdentity: jest.fn(() => Promise.resolve('ok' as const)),
      readInstructions: jest.fn(() =>
        Promise.resolve({ content: 'old', revision: 'r1' }),
      ),
      saveInstructions,
      flushInstructions: jest.fn(() => Promise.resolve()),
      listRoutines: jest.fn(() => Promise.resolve([])),
      createRoutine: jest.fn(() => Promise.resolve(true)),
      rewriteRoutine: jest.fn(() => Promise.resolve(true)),
      deleteRoutine: jest.fn(() => Promise.resolve(true)),
      workflows: {
        clearLeftover: jest.fn(() => Promise.resolve(true)),
        install: jest.fn(() => Promise.resolve(true)),
        rewrite: jest.fn(() => Promise.resolve(true)),
        claim: jest.fn(() => Promise.resolve()),
        deleteRoutine: jest.fn(() => Promise.resolve(true)),
      },
      provenance: jest.fn() as never,
      now: (): Date => new Date('2026-12-19T10:00:00.000Z'),
    };
    const botId = 'bot_01aaaaaaaaaaaaaaaaaaaaaaaa' as const;
    const installed = {
      source: { kind: 'shared' as const, sharedBotId: 'cloud-bot-1' },
      installedContentHash: 'a'.repeat(64),
      installedAt: '2026-12-19T09:00:00.000Z',
      installedName: 'Bot',
      partHashes: {
        identity: '1',
        instructions: '2',
        plugins: '3',
        routines: {},
      },
      dismissedContentHash: null,
    };
    const target = {
      source: installed.source,
      document: {
        version: 1 as const,
        id: botId,
        name: 'Bot',
        description: null,
        glyph: { kind: 'default' as const },
        instructions: 'new',
        plugins: [],
        routines: [],
      },
      contentHash: 'b'.repeat(64),
      reader: 'https://cloud.test\0account:alice',
    };

    // 1. Aborted owner signal refuses before touching provenance or instructions.
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      applySharedBotUpdate(botId, installed, target, baseDeps, {
        signal: aborted.signal,
      }),
    ).resolves.toBe('failed');
    expect(updateInstalledFrom).not.toHaveBeenCalled();
    expect(saveInstructions).not.toHaveBeenCalled();

    // 2. Scoped reader switched or signed out refuses before writing.
    await expect(
      applySharedBotUpdate(botId, installed, target, {
        ...baseDeps,
        verifyReader: () => Promise.resolve('login_required'),
      }),
    ).resolves.toBe('login_required');
    await expect(
      applySharedBotUpdate(botId, installed, target, {
        ...baseDeps,
        verifyReader: () => Promise.resolve('failed'),
      }),
    ).resolves.toBe('failed');
    expect(updateInstalledFrom).not.toHaveBeenCalled();
    expect(saveInstructions).not.toHaveBeenCalled();
  });
});
