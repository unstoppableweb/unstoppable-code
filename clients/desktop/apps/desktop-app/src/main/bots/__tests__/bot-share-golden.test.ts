/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { standIn } from '@canopy/core-runtime/platform/testing';
import type * as MutationPeer from '../../plugins/__tests__/plugin-mutation-peer';
jest.mock('../../lib/daemon-plugin-mutation-route', () =>
  jest
    .requireActual<typeof MutationPeer>(
      '../../plugins/__tests__/plugin-mutation-peer',
    )
    .pluginMutationPeer(),
);
import { registerDaemonHelperRouteSuite } from '../../helper-runs/__tests__/daemon-helper-run-suite';
import { registerPluginImportInstallSuite } from './plugin-import-install-golden-suite';
import { registerServicePluginFolderSuite } from './service-plugin-folder-suite';
import {
  daemonBotsOver,
  DIGEST_WORKFLOW,
  botSettingsRead,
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
import { createHash, randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { z } from 'zod';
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
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import { BotHomeUnavailableError, getBotHomeService } from '../bot-home';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import {
  getBotImportsPendingFilePath,
  getCustomBotSettingsFilePath,
} from '../../lib/paths';
import { projectIdForBotId, type BotId } from '@canopy/protocol/chat-targets';
import { createFilePendingImportStore } from '@canopy/core-runtime/node/bots/registry-store';
import {
  CapabilitySetupShareablePluginRefSchema,
  CapabilitySetupUnpinnedShareablePluginRefSchema,
  CatalogProjectSetupItemSchema,
  CatalogShareablePluginRefSchema,
  type BotRecord,
  type BotSharedUpdateReviewResult,
} from '@canopy/protocol/canopy-core';
import type { OrganizationInstallDeps } from '../../organization-capabilities/install';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  IPC_CHANNELS,
  type ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { getBotRegistryStore } from '../store-runtime';
import type * as CollectionMutations from '../../collections/collection-mutations';
import type * as CollectionMutationPorts from '../../collections/collection-mutation-ports';
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import {
  BotShareContents,
  botShareCanShare,
  botShareIncludedSummary,
  botShareProblems,
  BotSharePreviewBody,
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
import type * as BotJobSuggestionRoute from '../../ipc/bot-job-suggestion';
import type {
  HelperRouteLease,
  StructuredHelperOutcome,
  StructuredHelperRequest,
} from '@canopy/core-runtime/node/agent/helpers';
import type * as ClaudeStructuredHelperQuery from '@canopy/execution-engine/node/lib/claude-structured-helper-query';
import type * as GmailTriggerPoll from '../gmail-trigger-poll-helper';
import type * as GmailTriggerReader from '../gmail-trigger-reader';
import { isRecord } from '../../lib/type-guards';
import type * as DeepLinkModule from '../../ipc/deep-link';
import type * as DaemonAgentSharingRoute from '../../canopy-runtime/daemon-agent-sharing-route';
import type * as CoreClient from '@canopy/core-client';
import {
  AgentSharingHostError,
  createCoreAgentSharingModule,
  createStoredAgentAccess,
  toAgentSharingOperationError,
} from '@canopy/core-runtime/node/agent/sharing';
import { createAgentDefinitionsStore } from '@canopy/core-runtime/node/agent/definitions';
import {
  projectAdvisorSettings,
  readAdvisorAgents,
} from '@canopy/core-runtime/node/app-advisor';
import { createProviderAuthStateMachine } from '@canopy/core-runtime/node/agent/provider-auth';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain';
import type { ResourceContextBasis } from '@canopy/core-runtime/node/workspace/resource-context-guard';
import { relayAllows } from '../../canopy-runtime/renderer-relay/surface-allowlist';
import {
  SHARED_BOT_WORKFLOW_HASH_MESSAGE,
  SHARED_BOT_WORKFLOW_INPUT_NAME_MESSAGE,
  SHARED_BOT_WORKFLOW_STEPS,
  SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE,
} from '@canopy/pipeline-interop/shared-bot-workflow-routine';
import {
  type CoreAgentDefinition,
  type CoreAgentSharingDetail,
  type CoreAgentSharingHostRequestPayload,
  CORE_COWORK_CHAT_PROJECT_QUERY_DEFINITIONS,
  CatalogPluginsCacheSchema,
  type CatalogPluginsCache,
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR } from '@canopy/pipeline-interop/automation-target';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import type { ShareListedActivity } from '../share/bot-routines-share';
import type { BotCreateResponse } from '@canopy/desktop-shared/lib/bot-proposals';
import {
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  withReviewedRevision,
  type PinnedShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import {
  validateSharedWorkspaceTemplateDocument,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol/workspace-templates';
import type { SharedAutomationDocument } from '@canopy/protocol/automations';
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
import type * as AgentModels from '../../ipc/agent-models';
import type * as AgentSharingHost from '../../canopy-runtime/daemon-agent-sharing-host';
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
import type * as SkillInstaller from '@canopy/core-runtime/node/catalog/skill-store/installer';
import type * as RemoteInstall from '@canopy/protocol/plugins/remote-install';
import type * as TemplateImport from '../../plugins/workspace-template-import';
import type * as TemplateAuthoring from '../../plugins/workspace-template-authoring';
import type * as AutomationInstall from '../../automations/shared-automation-install';
import type {
  FetchedSharedBot,
  SharedBotPluginSelection,
} from '@canopy/core-runtime/node/bots/share/inspect-import';
import { createSharedBotImporter } from './shared-bot-importer-test-helpers';
import type * as MainSharedBotImporter from './main-shared-bot-importer-test-helpers';
import { localPromptModelFields } from '@canopy/desktop-shared/lib/automation-install';
import {
  type SharedBotRoutineCreate,
  sharedRoutineCreateRequest,
} from '@canopy/core-runtime/node/bots/share/routine-install';
import {
  applySharedBotUpdate,
  type SharedBotApplyDependencies,
  type SharedBotUpdateTarget,
} from '../share/bot-update-apply';
import { createSharedBotUpdateChecker } from '../share/bot-update';
import { provenance } from '../share/import-shared-bot';
import type * as SharedBotUpdateLogic from '../share/shared-bot-update-logic';

jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordSessionDiagnostic: (): void => undefined,
  }),
  peekObservabilityService: (): null => null,
}));

jest.mock('../share/shared-bot-update-logic-lazy', () => ({
  sharedBotUpdateLogic: (): typeof SharedBotUpdateLogic =>
    jest.requireActual<typeof SharedBotUpdateLogic>(
      '../share/shared-bot-update-logic',
    ),
}));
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
  SHARED_BOT_SECRET_DETECTED_CODE,
  SHARED_BOT_TOO_LARGE_ERROR,
  type SharedBotDetail,
  type SharedBotDocument,
  validateSharedBotDocument,
} from '@canopy/protocol/bots';
import {
  sharedBotAddChoice,
  type BotShareImportRequest,
  type BotShareImportResponse,
  type BotShareInspectImportResponse,
  type BotSharePublishResponse,
  type BotShareStopResponse,
  type SharedBotPluginOutcome,
  type SharedBotSource,
} from '@canopy/desktop-shared/lib/bot-share';
import {
  createBotShareHandlers as createCoreBotShareHandlers,
  type BotShareHandlerDependencies as CoreBotShareHandlerDependencies,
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
import { createBotDeletionService, type BotDeletionService } from '../deletion';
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
import { updateUserPipelineMetadata } from '../../pipelines/pipeline-local-metadata-client';
import {
  chatPluginDefaultsPatch,
  recordUserPipelineMarkerUnconfirmed,
  setUserPipelineOwnerAutomation,
} from '../../pipelines/pipeline-local-metadata-store';
import { botShareClient } from '../share/bot-share-client';
import {
  botSettingsForWrite,
  BotSettingsUnreadableError,
  normalizeBotSettings,
  readBotSettings,
  getBotSettingsStore,
  dismissedInstalledFrom,
  updateInstalledFrom,
  type BotInstalledFrom,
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
import type {
  SharedBotPublicShareInfo,
  BotJobSuggestionResponse,
  BotShareFixResponse,
} from '@canopy/protocol/bots';
import type { JobSuggestionOutcome } from '../job-suggestion';
import type { AvatarHelperOutcome } from '../avatar-generation';

const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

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

const mockPinsResolveDef =
  CORE_COWORK_CHAT_PROJECT_QUERY_DEFINITIONS[
    'core.workspace.templateShare.pins.resolve'
  ];
type CachedMarketplaces = CatalogPluginsCache['marketplaces'];
let mockPinsMarketplaces: (() => Promise<CachedMarketplaces>) | undefined;
const mockCachedMarketplaces = async (): Promise<CachedMarketplaces> => {
  const read = await readDaemonPluginsCache(getCanopyDataDir());
  return read.state === 'valid' ? read.cache.marketplaces : [];
};
const mockResolveReviewedTemplatePinsInDaemon = async (
  refs: readonly PinnedShareablePluginRef[],
): Promise<PinnedShareablePluginRef[]> => {
  const asked = mockPinsResolveDef.params.parse({ refs: [...refs] });
  const answer = mockPinsResolveDef.result.parse({
    refs: resolveReviewedTemplatePluginPins(
      asked.refs,
      await (mockPinsMarketplaces ?? mockCachedMarketplaces)(),
    ),
  });
  return answer.refs.map(normalizePinnedShareablePluginRef);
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

let realDataDir: string | undefined;
function sharedRealDataDir(): string {
  realDataDir ??= mkdtempSync(join(tmpdir(), 'bot-proposals-real-'));
  return realDataDir;
}
afterAll(() => {
  if (realDataDir !== undefined)
    rmSync(realDataDir, { recursive: true, force: true });
});

jest.setTimeout(30_000);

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
type BotShareHandlerDependencies = CoreBotShareHandlerDependencies<
  IpcMainInvokeEvent,
  CanopyCloudCredentialContext
>;
const RELEASE_HELPER: BotRecord = {
  botId: 'bot_01m989c9m0zc6vwdz24r4730bx',
  kind: 'custom',
  name: 'Release helper',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: null,
  primaryRevision: 0,
  createdAt: '2026-12-07T10:00:00.000Z',
  updatedAt: '2026-12-07T10:00:00.000Z',
  revision: 1,
  deletedAt: null,
};
async function buildMainSharedBotDocument(
  botId: BotId,
  include: SharedBotInclude,
): Promise<BuiltSharedBotDocument> {
  const [only] = await buildMainSharedBotDocuments(botId, [include]);
  if (only === undefined) throw new Error('No copy was built.');
  if (only.built.status === 'rejected') throw only.built.reason;
  return only.built.value;
}

const windowEvent = (sender: string): IpcMainInvokeEvent =>
  standIn<IpcMainInvokeEvent>({ sender });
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

const signedInAs = (id: string): CanopyCloudCredentialContext => ({
  baseUrl: 'https://cloud.test',
  apiKey: `key-${id}`,
  account: { id, name: id, email: `${id}@example.test`, role: 'ADMIN' },
});
const ADA = signedInAs('ada');
const BEA = signedInAs('bea');

const cloudError = (
  status: number,
  words?: string,
  code?: string,
): CanopyCloudClientError =>
  new CanopyCloudClientError(
    'http-error',
    words ?? 'Error',
    status,
    code,
    undefined,
    words !== undefined,
  );
const noAnswer = (): CanopyCloudClientError =>
  new CanopyCloudClientError('network-error', 'socket hang up');
const sharedBotHash = (bot: SharedBotDocument): string =>
  createHash('sha256').update(serializeSharedBotForHash(bot)).digest('hex');

type CloudCall = 'create' | 'read' | 'update' | 'link' | 'stop' | 'cancel';
type CloudFault =
  | 'lost'
  | 'late'
  | 'unsent'
  | Error
  | (() => void | Promise<void>);

interface FakeSharedBotCloud {
  client: BotShareHandlerDependencies['client'];
  rows: Map<string, SharedBotDetail>;
  writes: () => CloudCall[];
  calls: () => number;
  only: () => SharedBotDetail;
  next: (name: CloudCall, ...what: CloudFault[]) => void;
  change: (id: string, over: Partial<SharedBotDetail>) => void;
  deliver: () => void;
}
const anything: unknown = expect.anything();
const saying = (text: string): unknown => expect.stringContaining(text);
const having = (value: object): unknown => expect.objectContaining(value);

function fakeSharedBotCloud(): FakeSharedBotCloud {
  const rows = new Map<string, SharedBotDetail>();
  const usedKeys = new Set<string>();
  const sent: CloudCall[] = [];
  const faults = new Map<CloudCall, CloudFault[]>();
  const late: (() => unknown)[] = [];
  let minutes = 0;
  const now = (): string =>
    new Date(Date.UTC(2026, 11, 7, 10, (minutes += 1))).toISOString();
  const call = async <T>(name: CloudCall, land: () => T): Promise<T> => {
    sent.push(name);
    const fault = faults.get(name)?.shift();
    if (fault instanceof Error) throw fault;
    if (fault === 'late') late.push(land);
    if (fault === 'late' || fault === 'unsent') throw noAnswer();
    if (typeof fault === 'function') await fault();
    const answer = land();
    if (fault === 'lost') throw noAnswer();
    return answer;
  };
  const visible = (
    id: string,
    sentAs: CanopyCloudCredentialContext,
  ): SharedBotDetail => {
    const row = rows.get(id);
    if (row === undefined || row.createdBy.id !== sentAs.account?.id)
      throw cloudError(404, 'Bot not found');
    return row;
  };
  const reviewed = (
    id: string,
    seen: { hash: string; updatedAt: string; link: string | null },
    sentAs: CanopyCloudCredentialContext,
  ): SharedBotDetail => {
    const row = visible(id, sentAs);
    if (
      row.contentHash !== seen.hash ||
      row.updatedAt !== seen.updatedAt ||
      (row.publicShare?.externalId ?? null) !== seen.link
    )
      throw cloudError(409, 'This Bot changed.');
    return row;
  };
  const put = (row: SharedBotDetail): SharedBotDetail => {
    rows.set(row.id, row);
    return row;
  };
  const keyId = (key: string, sentAs: CanopyCloudCredentialContext): string =>
    sharedBotIdForCreateKey(sentAs.account?.id ?? '', key, (data) =>
      createHash('sha1').update(data).digest(),
    );
  const get = (
    id: string,
    sentAs: CanopyCloudCredentialContext,
  ): Promise<SharedBotDetail> => call('read', () => visible(id, sentAs));
  const client: FakeSharedBotCloud['client'] = {
    get,
    readState: get,
    create: (body, sentAs) =>
      call('create', () => {
        const id = keyId(body.createKey, sentAs);
        const made = rows.get(id);
        if (made !== undefined) return made;
        if (usedKeys.has(body.createKey))
          throw cloudError(409, 'Stopped.', SHARED_BOT_CREATE_STOPPED_CODE);
        usedKeys.add(body.createKey);
        const at = now();
        return put({
          id,
          name: body.bot.name,
          description: body.bot.description,
          contentHash: sharedBotHash(body.bot),
          shareScope: body.shareScope ?? 'private',
          owner: { type: 'user', id: sentAs.account?.id ?? '', name: null },
          createdAt: at,
          updatedAt: at,
          createdBy: {
            id: sentAs.account?.id ?? '',
            name: null,
            email: null,
          },
          canUpdate: true,
          canDelete: true,
          publicShare: null,
          bot: body.bot,
        });
      }),
    update: (id, body, sentAs) =>
      call('update', () => {
        const row = reviewed(
          id,
          {
            hash: body.expectedContentHash,
            updatedAt: body.expectedUpdatedAt,
            link: body.expectedPublicShareId,
          },
          sentAs,
        );
        const link =
          body.revokePublicShare?.externalId === row.publicShare?.externalId
            ? null
            : row.publicShare;
        if (link !== null && body.shareScope !== 'private')
          throw cloudError(400, 'Turn off the public link first.');
        const contentHash = sharedBotHash(body.bot);
        return put({
          ...row,
          bot: body.bot,
          contentHash,
          shareScope: body.shareScope ?? row.shareScope,
          updatedAt: now(),
          publicShare:
            link === null
              ? null
              : { ...link, upToDate: link.pinnedContentHash === contentHash },
        });
      }),
    publishPublic: (id, seen, sentAs) =>
      call('link', () => {
        const row = reviewed(
          id,
          {
            hash: seen.contentHash,
            updatedAt: seen.updatedAt,
            link: seen.publicShareId,
          },
          sentAs,
        );
        const updatedAt = now();
        const externalId = row.publicShare?.externalId ?? randomUUID();
        const publicShare = {
          externalId,
          pinnedContentHash: row.contentHash,
          upToDate: true,
          sharePath: botSharePath(externalId),
          createdAt: updatedAt,
          updatedAt,
        };
        put({ ...row, updatedAt, publicShare });
        return { publicShare, revision: updatedAt };
      }),
    remove: (id, sentAs) =>
      call('stop', () => {
        rows.delete(visible(id, sentAs).id);
      }),
    fence: (key, sentAs) =>
      call('cancel', () => {
        usedKeys.add(key);
        rows.delete(keyId(key, sentAs));
      }),
  };
  return {
    client,
    rows,
    writes: () => sent.filter((name) => name !== 'read'),
    calls: () => sent.length,
    only: () => {
      const [row, ...more] = rows.values();
      if (row === undefined || more.length > 0)
        throw new Error(`${String(rows.size)} shared Bots`);
      return row;
    },
    next: (name, ...what) => {
      faults.set(name, [...(faults.get(name) ?? []), ...what]);
    },
    change: (id, over) => {
      const row = rows.get(id);
      if (row !== undefined) put({ ...row, updatedAt: now(), ...over });
    },
    deliver: () => {
      for (const land of late.splice(0)) expect(land).toThrow();
    },
  };
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const workflowYaml = (...collections: string[]): string =>
  [
    'name: Review',
    'on:',
    '  dispatch: {}',
    ...collections,
    'jobs:',
    '  one:',
    '    steps:',
    '      - run: echo hi',
  ].join('\n');
const workflowNeeding = (
  repo: string,
  required: readonly string[],
  optional: readonly string[] = [],
): string =>
  workflowYaml(
    'plugin_collections:',
    '  - id: chat_plugins',
    '    name: Chat plugins',
    '    defaults:',
    ...[...required, ...optional].flatMap((name) => [
      '      - type: plugin',
      '        marketplace:',
      '          type: github',
      `          repo: ${repo}`,
      `        plugin_name: ${name}`,
      ...(required.includes(name) ? ['        required: true'] : []),
    ]),
  );
const PACKAGE_DIGEST = `pp:v1:${'d'.repeat(43)}`;
const automationOf = (
  plugins: readonly PinnedShareablePluginRef[],
): SharedAutomationDocument => ({
  version: 1,
  name: 'Review',
  description: '',
  trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
  action: {
    type: 'standalone_prompt',
    target: { kind: 'cowork' },
    prompt: 'Review',
    plugins: [...plugins],
  },
  hasRunCondition: false,
});
const inlineAutomation = (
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
const packagedAutomation = (
  rawPipeline: string,
  digest = PACKAGE_DIGEST,
  key = 'action',
): SharedAutomationDocument => ({
  ...automationOf([]),
  version: 5,
  action: {
    type: 'worktree_pipeline',
    target: { kind: 'workspace' },
    pipeline: {
      source: 'packaged',
      key,
      pipelineContentHash: sha256(rawPipeline),
    },
    inputKeys: [],
  },
  capabilityPackage: { version: 1, digest },
});
const templateOf = (
  plugins: readonly PinnedShareablePluginRef[],
): SharedWorkspaceTemplateDocument => ({
  version: 2,
  name: 'Release room',
  description: '',
  starterPrompts: [],
  instructions: '',
  plugins: [...plugins],
  customSkills: [],
});

type ShareReply = BotSharePublishResponse | BotShareStopResponse;
const reasonOf = (reply: ShareReply): string =>
  reply.ok ? 'ok' : reply.reason;
const registeredBot = (botId: BotId): BotRecord => {
  const found = getBotRegistryStore()
    .snapshot()
    .find((candidate) => candidate.botId === botId);
  if (found === undefined) throw new Error('The Bot is gone.');
  return found;
};

async function newBot(name: string): Promise<BotId> {
  const store = getBotRegistryStore();
  await store.load();
  const bot = await store.create({
    name,
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
  });
  return bot.botId;
}

function useRealBots(): void {
  let previousDataDir: string | undefined;
  beforeAll(() => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = sharedRealDataDir();
    resetResolvedCanopyDataDirForTests();
  });
  beforeEach(() => {
    gate.enabled = true;
  });
  afterAll(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
  });
}

type SharingHandlers = ReturnType<
  typeof createCoreBotShareHandlers<
    'app window' | 'stranger',
    CanopyCloudCredentialContext
  >
>;
type SharedWith = 'public' | 'team' | 'organization';
interface ShareDialog {
  state: Awaited<ReturnType<SharingHandlers['getState']>>;
  publish: (
    audience: SharedWith,
    over?: object,
  ) => Promise<BotSharePublishResponse>;
  retryLink: () => Promise<BotSharePublishResponse>;
  stop: (over?: object) => Promise<BotShareStopResponse>;
}
interface SharingBot {
  botId: BotId;
  cloud: FakeSharedBotCloud;
  person: {
    account: CanopyCloudCredentialContext | null;
    instructions: string;
    diskFull: boolean[];
  };
  handlers: SharingHandlers;
  record: () => Promise<BotShareRecord | null | string>;
  open: (include?: SharedBotInclude) => Promise<ShareDialog>;
  shareWith: (audience: SharedWith) => Promise<void>;
  shareWithoutLink: () => Promise<void>;
  duringAccountRead: (left: number, run: () => unknown) => void;
}
let sharingBots = 0;
async function sharingBot(withRoutine = false): Promise<SharingBot> {
  const botId = await newBot(`Shared ${String((sharingBots += 1))}`);
  const cloud = fakeSharedBotCloud();
  const person: SharingBot['person'] = {
    account: ADA,
    instructions: 'Be helpful.',
    diskFull: [],
  };
  let atAccountRead: { left: number; run: () => unknown } | null = null;
  const save = <T>(write: () => Promise<T>): Promise<T> =>
    person.diskFull.shift() === true
      ? Promise.reject(new Error('The disk is full.'))
      : write();
  const store = getBotSettingsStore();
  const handlers = createCoreBotShareHandlers<
    'app window' | 'stranger',
    CanopyCloudCredentialContext
  >({
    isTrustedSender: (sender) => sender === 'app window',
    isEnabled: () => gate.enabled,
    build: (id, include) =>
      buildSharedBotDocument(id, include, {
        readBot: () => Promise.resolve(registeredBot(botId)),
        readInstructions: () => Promise.resolve(person.instructions),
        readPluginSelections: () =>
          Promise.resolve({
            ...normalizeBotSettings(undefined).definition.pluginSelections,
            skillRefs: [{ sourceId: 'github:acme:tools', skillName: 'review' }],
          }),
        readMarketplaces: () => Promise.resolve(null),
        listActivities: (): Promise<ShareListedActivity[]> =>
          Promise.resolve(
            withRoutine
              ? [
                  {
                    version: 1,
                    id: 'chat',
                    name: 'Chat',
                    enabled: true,
                    schedule: {
                      kind: 'cron',
                      expression: '0 9 * * 1',
                      timezone: 'local',
                    },
                    action: {
                      type: 'app_advisor_prompt',
                      botId,
                      prompt: 'Check progress.',
                    },
                    createdAt: '2026-12-01T00:00:00.000Z',
                    updatedAt: '2026-12-01T00:00:00.000Z',
                    failureCount: 0,
                  },
                ]
              : [],
          ),
        checkInstallable: checkSharedBotDocumentInstallable,
      }),
    readSettings: readBotSettings,
    lifecycleProbe: () => getBotHomeService().customBotLifecycleProbe(),
    readShareForCleanup: (id) => store.readShareForCleanup(id),
    updateSettings: (...args) =>
      save(() => getBotSettingsStore().update(...args)),
    recordShare: (...args) => save(() => store.recordShare(...args)),
    resolveCredential: async () => {
      if (atAccountRead !== null && (atAccountRead.left -= 1) === 0)
        await atAccountRead.run();
      return person.account;
    },
    client: cloud.client,
    webUrl: (path) => `https://cloud.test${path}`,
    errors: {
      BotHomeUnavailableError,
      BotShareNotAllowedError,
      BotShareSettingsUnreadableError,
      CanopyCloudClientError,
    },
  });
  const record: SharingBot['record'] = async () => {
    const read = await store.readShareForCleanup(botId);
    return read.status === 'read' ? read.share : read.status;
  };
  const open: SharingBot['open'] = async (include) => {
    const state = await handlers.getState('app window', {
      botId,
      ...(include === undefined ? {} : { include }),
    });
    const summary = state.remote.status === 'ok' ? state.remote.summary : null;
    const sharedBotId = state.share?.sharedBotId ?? null;
    const seen = {
      expectedAccountId: person.account?.account?.id ?? 'signed out',
      ...(sharedBotId === null ? {} : { expectedSharedBotId: sharedBotId }),
      ...(summary === null
        ? {}
        : {
            expectedContentHash: summary.contentHash,
            expectedUpdatedAt: summary.updatedAt,
            expectedPublicShareId: summary.publicShare?.externalId ?? null,
          }),
    };
    return {
      state,
      publish: (audience, over = {}) =>
        handlers.publish('app window', {
          botId,
          audience,
          ...(audience === 'team' ? { teamId: 'team-1' } : {}),
          ...(audience === 'organization' ? { organizationId: 'org-1' } : {}),
          include: state.include,
          previewContentHash: state.currentContentHash,
          ...seen,
          ...over,
        }),
      retryLink: () =>
        handlers.publish('app window', {
          botId,
          retryPublicLink: true,
          ...seen,
        }),
      stop: (over = {}) =>
        handlers.stop('app window', {
          botId,
          expectedSharedBotId: sharedBotId,
          ...over,
        }),
    };
  };
  const shareWith: SharingBot['shareWith'] = async (audience) => {
    expect(reasonOf(await (await open()).publish(audience))).toBe('ok');
  };
  return {
    botId,
    cloud,
    person,
    handlers,
    record,
    open,
    shareWith,
    shareWithoutLink: async () => {
      cloud.next('link', 'unsent');
      await shareWith('public');
    },
    duringAccountRead: (left, run) => {
      atAccountRead = { left, run };
    },
  };
}

describe('Sharing a Bot from its Share dialog', () => {
  useRealBots();

  it('gives people exactly the version last reviewed, from first link to Stop sharing', async () => {
    const bot = await sharingBot();
    const first = await bot.open();
    expect(first.state).toMatchObject({
      share: null,
      remote: { status: 'none' },
      changedSinceShared: false,
    });
    const shared = await first.publish('public');
    const link = bot.cloud.only().publicShare?.externalId ?? '';
    expect(shared).toMatchObject({
      ok: true,
      publicLinkFailed: false,
      share: {
        audience: 'public',
        link: `https://cloud.test/portal/bots/${link}`,
      },
    });
    expect(bot.cloud.only().bot).toEqual(first.state.document);

    bot.person.instructions = 'Be brief.';
    const edited = await bot.open({ plugins: false, routines: false });
    expect(edited.state).toMatchObject({
      changedSinceShared: true,
      published: { instructions: 'Be helpful.' },
      document: { instructions: 'Be brief.', plugins: [] },
    });
    expect(reasonOf(await edited.publish('public', { update: true }))).toBe(
      'ok',
    );
    expect(bot.cloud.only()).toMatchObject({
      bot: { instructions: 'Be brief.', plugins: [] },
      publicShare: { externalId: link, upToDate: true },
    });
    const current = await bot.open();
    expect(current.state).toMatchObject({
      changedSinceShared: false,
      include: { plugins: false, routines: false },
      share: { link: `https://cloud.test/portal/bots/${link}` },
    });

    expect(await current.publish('team')).toMatchObject({
      ok: true,
      share: {
        audience: 'team',
        link: `https://cloud.test/portal/bots/${bot.cloud.only().id}`,
      },
    });
    expect(bot.cloud.only()).toMatchObject({
      shareScope: 'team',
      publicShare: null,
    });
    await bot.shareWith('organization');
    expect(bot.cloud.only().shareScope).toBe('organization');

    expect(await (await bot.open()).stop()).toEqual({ ok: true });
    expect(bot.cloud.rows.size).toBe(0);
    expect(await bot.record()).toBeNull();
    bot.person.account = null;
    const calls = bot.cloud.calls();
    expect(await (await bot.open()).stop()).toEqual({ ok: true });
    expect(bot.cloud.calls()).toBe(calls);
  });

  it('sends nothing that the person did not review or that holds a secret', async () => {
    const bot = await sharingBot();
    const dialog = await bot.open();
    bot.person.instructions = 'Edited after the preview.';
    expect(reasonOf(await dialog.publish('team'))).toBe('content_changed');
    const token = `ghp_${'a1B2'.repeat(9)}`;
    bot.person.instructions = `Use ${token} to log in.`;
    const leaking = await bot.open();
    expect(leaking.state.screening.blocked).toHaveLength(1);
    const refused = await leaking.publish('team');
    expect(refused).toMatchObject({
      reason: 'secret_detected',
      findings: leaking.state.screening.blocked,
    });
    expect(JSON.stringify(refused)).not.toContain(token);
    bot.person.instructions = 'Be helpful.';
    const ready = await bot.open();
    expect(await ready.publish('team', { teamId: undefined })).toMatchObject({
      message: 'Choose a team to share with.',
    });
    expect(
      await ready.publish('organization', { organizationId: undefined }),
    ).toMatchObject({ message: 'Choose an organization to share with.' });
    bot.person.account = null;
    expect(await ready.publish('team')).toMatchObject({
      message: 'Log in to share Bots.',
    });
    expect(bot.cloud.calls()).toBe(0);
    expect(await bot.record()).toBeNull();

    bot.person.account = ADA;
    await bot.shareWith('team');
    bot.person.instructions = 'x'.repeat(200_001);
    await expect(bot.open()).rejects.toThrow();
    const { sharedBotId } = await bot.handlers.getRecord('app window', {
      botId: bot.botId,
      recordOnly: true,
    });
    expect(sharedBotId).toBe(bot.cloud.only().id);
    await bot.handlers.stop('app window', {
      botId: bot.botId,
      expectedSharedBotId: sharedBotId,
    });
    expect(bot.cloud.rows.size).toBe(0);
  });

  it('refuses to write over a copy another device changed: its content, its audience or its link', async () => {
    const changes: ((row: SharedBotDetail) => Partial<SharedBotDetail>)[] = [
      () => ({ contentHash: 'f'.repeat(64) }),
      () => ({ shareScope: 'team', publicShare: null }),
      ({ updatedAt }) => ({ publicShare: null, updatedAt }),
    ];
    const bot = await sharingBot();
    for (const change of changes)
      for (const comparedBy of ['this computer', 'the cloud'])
        for (const write of ['update', 'link'] as const) {
          if (write === 'link' && change === changes[2]) continue;
          bot.person.instructions = 'Be helpful.';
          if (write === 'link') await bot.shareWithoutLink();
          else await bot.shareWith('public');
          bot.person.instructions = 'Edited here.';
          const dialog = await bot.open();
          const elsewhere = (): void => {
            const row = bot.cloud.only();
            bot.cloud.change(row.id, change(row));
          };
          if (comparedBy === 'the cloud') bot.cloud.next(write, elsewhere);
          else elsewhere();
          const recorded = await bot.record();
          const reply = await (write === 'link'
            ? dialog.retryLink()
            : dialog.publish('public'));
          expect(reasonOf(reply)).toBe('changed_elsewhere');
          const row = bot.cloud.only();
          expect(row).toMatchObject(change(row));
          expect(row.bot.instructions).toBe('Be helpful.');
          expect(await bot.record()).toEqual(recorded);
          await bot.shareWith('public');
          expect(bot.cloud.only().bot.instructions).toBe('Edited here.');
          await (await bot.open()).stop();
        }
  });

  it('refuses every button of a dialog whose share another window stopped or replaced', async () => {
    const bot = await sharingBot();
    const beforeAnyShare = await bot.open();
    await bot.shareWithoutLink();
    expect(reasonOf(await beforeAnyShare.publish('team'))).toBe(
      'changed_elsewhere',
    );
    const stale = await bot.open();
    await (await bot.open()).stop();
    const stopped = bot.cloud.writes().length;
    expect(reasonOf(await stale.publish('public', { update: true }))).toBe(
      'changed_elsewhere',
    );
    expect(reasonOf(await stale.publish('public'))).toBe('changed_elsewhere');
    expect(reasonOf(await stale.retryLink())).toBe('failed');
    expect(bot.cloud.writes()).toHaveLength(stopped);

    await bot.shareWith('team');
    const replaced = bot.cloud.only();
    for (const press of [
      (): Promise<BotSharePublishResponse> =>
        stale.publish('public', { update: true }),
      (): Promise<BotSharePublishResponse> => stale.retryLink(),
      (): Promise<BotShareStopResponse> => stale.stop(),
      (): Promise<BotShareStopResponse> => stale.stop({ forget: true }),
    ])
      expect(reasonOf(await press())).toBe('changed_elsewhere');
    expect(bot.cloud.only()).toEqual(replaced);
    expect(await bot.record()).toMatchObject({ sharedBotId: replaced.id });

    bot.cloud.next('read', 'unsent');
    const blind = await bot.open();
    expect(blind.state.remote).toEqual({ status: 'unavailable' });
    expect(reasonOf(await blind.publish('team'))).toBe('changed_elsewhere');
    expect(bot.cloud.only()).toEqual(replaced);
    expect(await blind.stop()).toEqual({ ok: true });
  });

  it.each<[string, (bot: SharingBot) => unknown, RegExp]>([
    [
      'Bots is turned off',
      (): boolean => (gate.enabled = false),
      /^experiment_off$/,
    ],
    [
      'someone else signs in',
      (bot): CanopyCloudClient.CanopyCloudCredentialContext =>
        (bot.person.account = BEA),
      /^(changed_elsewhere|other_account)$/,
    ],
    [
      'the Bot is archived',
      async ({ botId }): Promise<void> => {
        const store = getBotRegistryStore();
        await store.setArchiveState(botId, 'active', 'archiving');
        await store.setArchiveState(botId, 'archiving', 'archived');
      },
      /^failed$/,
    ],
  ])(
    'sends nothing when %s at any point before a write, though an archived Bot can still be stopped',
    async (what, happen, reason) => {
      type Dialog = ShareDialog;
      const writes: [
        string,
        number,
        (bot: SharingBot) => Promise<unknown>,
        (dialog: Dialog) => Promise<ShareReply>,
      ][] = [
        ['Share', 3, () => Promise.resolve(), (one) => one.publish('team')],
        [
          'Publish update',
          3,
          (bot) => bot.shareWith('team'),
          (one) => one.publish('team', { update: true }),
        ],
        [
          'the link',
          2,
          (bot) => bot.shareWithoutLink(),
          (one) => one.retryLink(),
        ],
        ['Stop', 3, (bot) => bot.shareWith('team'), (one) => one.stop()],
      ];
      for (const [name, accountReads, start, send] of writes)
        for (let at = 1; at <= accountReads; at += 1) {
          const bot = await sharingBot();
          await start(bot);
          const dialog = await bot.open();
          const recorded = await bot.record();
          const before = bot.cloud.writes().length;
          bot.duringAccountRead(at, () => happen(bot));
          const reply = await send(dialog);
          gate.enabled = true;
          if (name === 'Stop' && what === 'the Bot is archived') {
            expect(reply).toEqual({ ok: true });
            expect(bot.cloud.rows.size).toBe(0);
            continue;
          }
          expect([name, at, reasonOf(reply)]).toEqual([
            name,
            at,
            expect.stringMatching(reason),
          ]);
          expect(bot.cloud.writes()).toHaveLength(before);
          expect(await bot.record()).toEqual(recorded);
        }
    },
  );

  it.each(['lost', 'late'] as const)(
    'a Share whose reply is %s never leaves a copy the person can’t reach',
    async (fault) => {
      for (const answer of ['reopen', 'share again', 'stop', 'forget']) {
        const bot = await sharingBot();
        const dialog = await bot.open();
        bot.cloud.next('create', fault);
        const unknown = await dialog.publish('team');
        if (unknown.ok) throw new Error('A lost reply is not success.');
        const id = unknown.savedShare?.sharedBotId ?? '';
        const mine = { expectedSharedBotId: id };
        expect(await bot.record()).toMatchObject({ sharedBotId: id });
        for (const press of [
          (): Promise<BotShareStopResponse> =>
            dialog.stop({ expectedSharedBotId: 'another share' }),
          (): Promise<BotSharePublishResponse> =>
            dialog.publish('team', { update: true, ...mine }),
        ])
          expect(reasonOf(await press())).toBe('changed_elsewhere');
        if (answer === 'reopen')
          expect((await bot.open()).state).toMatchObject({
            share: null,
            notice: 'earlier_share_cancelled',
          });
        else if (answer === 'share again')
          expect(reasonOf(await dialog.publish('team', mine))).toBe('ok');
        else
          expect(
            await dialog.stop(
              answer === 'forget' ? { ...mine, forget: true } : mine,
            ),
          ).toEqual({ ok: true });
        bot.cloud.deliver();
        const again = answer === 'share again';
        expect(bot.cloud.rows.size).toBe(again ? 1 : 0);
        if (again)
          expect(await bot.record()).toMatchObject({
            sharedBotId: bot.cloud.only().id,
            pendingCreate: null,
          });
        else expect(await bot.record()).toBeNull();
        expect(
          bot.cloud.writes().filter((call) => call === 'create'),
        ).toHaveLength(again ? 2 : 1);
      }
    },
  );

  it('a dialog opened while the unfinished Share is stopped and sent again shows the new one', async () => {
    const bot = await sharingBot();
    bot.cloud.next('create', 'lost', 'lost');
    const dialog = await bot.open();
    const first = await dialog.publish('team');
    const id = first.ok ? '' : first.savedShare?.sharedBotId;
    bot.duringAccountRead(1, async () => {
      expect(await dialog.stop({ expectedSharedBotId: id })).toEqual({
        ok: true,
      });
      expect((await (await bot.open()).publish('team')).ok).toBe(false);
    });
    const { state } = await bot.open();
    const now = bot.cloud.only().id;
    expect(now).not.toBe(id);
    expect(state).toMatchObject({
      share: { sharedBotId: now },
      remote: { status: 'unavailable' },
    });
    expect(state.notice).toBeUndefined();
    expect(state.earlierShareFailure).toBeUndefined();
    expect(bot.cloud.writes()).toEqual(['create', 'cancel', 'create']);
  });

  it('keeps an unfinished Share until the cloud confirms it cancelled, asked by the person who shared', async () => {
    const bot = await sharingBot();
    bot.cloud.next('create', 'lost');
    await (await bot.open()).publish('public');
    const recorded = await bot.record();
    bot.cloud.next('cancel', 'unsent', 'unsent');
    const unknown = await bot.open();
    expect(unknown.state).toMatchObject({
      share: { link: null },
      remote: { status: 'unavailable' },
      earlierShareFailure: {
        reason: 'failed',
        message: 'Couldn’t confirm the earlier share. Try again.',
      },
    });
    expect(reasonOf(await unknown.stop())).toBe('failed');
    const asked = bot.cloud.calls();
    for (const account of [null, BEA]) {
      bot.person.account = account;
      expect(reasonOf(await unknown.stop())).toBe('failed');
      expect(reasonOf(await unknown.stop({ forget: true }))).toBe('failed');
    }
    expect(bot.cloud.calls()).toBe(asked);
    expect(await bot.record()).toEqual(recorded);
    bot.person.account = ADA;
    bot.cloud.next('cancel', cloudError(404, 'Bot not found'));
    expect(reasonOf(await unknown.stop())).toBe('unconfirmed');
    expect(await bot.record()).toMatchObject({ pendingCreate: null });
    expect(await unknown.stop({ forget: true })).toEqual({ ok: true });
    expect(await bot.record()).toBeNull();
  });

  it('a lost reply to an update, a link or a Stop is settled by what the cloud has', async () => {
    const bot = await sharingBot(true);
    await bot.shareWith('team');
    expect((await bot.open()).state.document.routines).toHaveLength(1);
    bot.cloud.next('update', 'lost', 'unsent');
    const without = await bot.open({ plugins: false, routines: false });
    expect(reasonOf(await without.publish('team'))).toBe('failed');
    expect((await bot.open()).state).toMatchObject({
      include: { plugins: false, routines: false },
      share: { includeRoutines: false },
      document: { routines: [] },
      changedSinceShared: false,
    });
    const withPlugins = await bot.open({ plugins: true, routines: false });
    expect(reasonOf(await withPlugins.publish('team'))).toBe('failed');
    expect((await bot.open()).state).toMatchObject({
      include: { plugins: false },
      share: { audience: 'team' },
    });

    bot.cloud.next('update', 'lost');
    await (await bot.open()).publish('public');
    bot.cloud.next('link', 'lost');
    const unlinked = await bot.open();
    expect(await unlinked.retryLink()).toMatchObject({
      ok: true,
      publicLinkFailed: true,
      share: { audience: 'public', link: null },
    });
    const links = bot.cloud.writes().filter((call) => call === 'link').length;
    expect((await bot.open()).state.share?.link).toContain(
      bot.cloud.only().publicShare?.externalId,
    );
    expect(await unlinked.retryLink()).toMatchObject({
      publicLinkFailed: false,
    });
    expect(bot.cloud.writes().filter((call) => call === 'link')).toHaveLength(
      links,
    );
    expect(await bot.record()).toMatchObject({
      audience: 'public',
      externalId: bot.cloud.only().publicShare?.externalId,
      includePlugins: false,
    });

    bot.cloud.next('stop', 'lost');
    const dialog = await bot.open();
    expect(reasonOf(await dialog.stop())).toBe('failed');
    expect(await bot.record()).not.toBeNull();
    expect(await dialog.stop()).toEqual({ ok: true });
    expect(await bot.record()).toBeNull();
    await bot.shareWith('team');
    const last = await bot.open();
    bot.person.diskFull = [false, true];
    await expect(last.stop()).rejects.toThrow('The disk is full.');
    expect(await last.stop()).toEqual({ ok: true });
    expect(await bot.record()).toBeNull();
  });

  it('a "not found" for a Stop never sent before proves nothing: the share stays until forgotten', async () => {
    const bot = await sharingBot();
    await bot.shareWith('team');
    const { id, createdBy } = bot.cloud.only();
    bot.cloud.next('stop', 'unsent', cloudError(403, 'Only an owner can.'));
    const dialog = await bot.open();
    await dialog.stop();
    expect(await dialog.stop()).toMatchObject({
      reason: 'failed',
      message: 'Only an owner can.',
    });
    bot.cloud.change(id, { createdBy: { ...createdBy, id: 'left the team' } });
    expect((await bot.open()).state).toMatchObject({
      share: { sharedBotId: id },
      remote: { status: 'unconfirmed' },
    });
    expect(reasonOf(await dialog.stop())).toBe('unconfirmed');
    expect(reasonOf(await dialog.publish('team'))).toBe('unconfirmed');
    const record = await bot.record();
    expect(record).toMatchObject({ sharedBotId: id });
    if (!record || typeof record === 'string')
      throw new Error('Missing share.');
    const other = {
      ...record,
      accountId: null,
      pendingStop: { accountId: 'bea' },
    };
    await getBotSettingsStore().recordShare(bot.botId, other);
    expect(reasonOf(await dialog.stop())).toBe('unconfirmed');
    expect(await bot.record()).toEqual(other);
    expect(await dialog.stop({ forget: true })).toEqual({ ok: true });
    expect(await bot.record()).toBeNull();
    expect(bot.cloud.rows.size).toBe(1);
  });

  it('a write the cloud refuses changes nothing here and says why', async () => {
    const secret = cloudError(400, 'No key.', SHARED_BOT_SECRET_DETECTED_CODE);
    for (const [call, refusal, reason, words] of [
      ['create', cloudError(400, 'Bad name.'), 'failed', 'Bad name.'],
      ['create', cloudError(405), 'failed', 'can’t take this change'],
      ['create', secret, 'secret_detected', 'No key.'],
      ['update', cloudError(400, 'Too big.'), 'failed', 'Too big.'],
      ['update', cloudError(404), 'failed', 'can’t take this change'],
      ['update', cloudError(404, 'Gone.'), 'unconfirmed', 'confirm'],
      ['link', cloudError(403, 'Log in.'), 'failed', 'Log in.'],
      ['link', cloudError(404), 'failed', 'can’t publish its public link'],
      ['link', cloudError(404, 'Gone.'), 'unconfirmed', 'confirm'],
      ['stop', cloudError(400, 'Not now.'), 'failed', 'Not now.'],
    ] as const) {
      const bot = await sharingBot();
      if (call === 'link') await bot.shareWithoutLink();
      else if (call !== 'create') await bot.shareWith('team');
      const dialog = await bot.open();
      const recorded = await bot.record();
      const rows = new Map(bot.cloud.rows);
      bot.cloud.next(call, refusal);
      const reply = await (call === 'link'
        ? dialog.retryLink()
        : call === 'stop'
          ? dialog.stop()
          : dialog.publish('organization'));
      expect(reply).toMatchObject({
        ok: false,
        reason,
        message: saying(words),
      });
      expect(await bot.record()).toEqual(recorded);
      expect(bot.cloud.rows).toEqual(rows);
    }
  });

  it('says when a shared Bot’s link is missing or not confirmed, and keeps it stoppable', async () => {
    const bot = await sharingBot();
    const { publishPublic } = bot.cloud.client;
    const outcomes: [CloudFault | 'unchecked', string][] = [
      ['unsent', 'ok'],
      [cloudError(400, 'Links are off.'), 'failed'],
      ['unchecked', 'unconfirmed'],
      [cloudError(404, 'Bot not found'), 'unconfirmed'],
    ];
    for (const [fault, reason] of outcomes) {
      if (fault === 'unchecked')
        bot.cloud.client.publishPublic = async (
          ...args
        ): Promise<{
          revision: null;
          publicShare: SharedBotPublicShareInfo;
        }> => ({
          ...(await publishPublic(...args)),
          revision: null,
        });
      else bot.cloud.next('link', fault);
      const reply = await (await bot.open()).publish('public');
      expect(reasonOf(reply)).toBe(reason);
      const shown = reply.ok ? reply.share : reply.savedShare;
      expect(shown).toMatchObject({
        sharedBotId: bot.cloud.only().id,
        link: null,
      });
      expect(await bot.record()).toMatchObject({ externalId: null });
      bot.cloud.client.publishPublic = publishPublic;
      const dialog = await bot.open();
      expect(await dialog.stop()).toEqual({ ok: true });
      expect(bot.cloud.rows.size).toBe(0);
    }
  });

  it('shows the cloud’s audience and link, and this computer’s only while the cloud can’t be read', async () => {
    const bot = await sharingBot();
    await bot.shareWith('public');
    const known = (await bot.open()).state.share?.link;
    bot.cloud.next('read', 'unsent');
    expect((await bot.open()).state.share).toMatchObject({ link: known });
    bot.cloud.change(bot.cloud.only().id, { publicShare: null });
    expect((await bot.open()).state.share).toMatchObject({ link: null });
    bot.cloud.change(bot.cloud.only().id, { shareScope: 'team' });
    expect((await bot.open()).state.share).toMatchObject({
      audience: 'team',
      link: `https://cloud.test/portal/bots/${bot.cloud.only().id}`,
    });
  });

  it('only the account that shared a Bot can read, change or stop it; Forget drops this computer’s record alone', async () => {
    const bot = await sharingBot();
    await bot.shareWith('team');
    const calls = bot.cloud.calls();
    bot.person.account = BEA;
    const dialog = await bot.open();
    expect(dialog.state.remote).toMatchObject({ status: 'other_account' });
    const { id, contentHash, updatedAt } = bot.cloud.only();
    const reviewed = {
      expectedContentHash: contentHash,
      expectedUpdatedAt: updatedAt,
      expectedPublicShareId: null,
    };
    expect(reasonOf(await dialog.publish('team', reviewed))).toBe('failed');
    expect(reasonOf(await dialog.stop())).toBe('other_account');
    expect(bot.cloud.calls()).toBe(calls);
    expect(await dialog.stop({ forget: true })).toEqual({ ok: true });
    expect(await bot.record()).toBeNull();
    expect(bot.cloud.only().id).toBe(id);
  });

  it('never takes a share it can’t read for "not shared"', async () => {
    const share = {
      sharedBotId: 'earlier-share',
      audience: 'team',
      publishedContentHash: 'h1',
      externalId: null,
      publishedAt: '2026-12-07T10:00:00.000Z',
    };
    const pending = (key: string): object => ({
      ...share,
      accountId: 'ada',
      pendingCreate: { key, body: { bot: {}, shareScope: 'team' } },
    });
    const FOLDER = 'a folder that can’t be read';
    const NOT_JSON = '{ not json';
    for (const damaged of [
      FOLDER,
      NOT_JSON,
      { ...share, accountId: 42 },
      { ...share, audience: 'everyone' },
      { ...share, sharedBotId: '' },
      pending('not-a-uuid'),
      pending('3f2b8c1e-6d4a-4b7e-9c21-5a8e0f7d1b43'),
    ]) {
      const bot = await sharingBot();
      const before = await bot.open();
      const file = getCustomBotSettingsFilePath(bot.botId);
      mkdirSync(dirname(file), { recursive: true });
      if (damaged === FOLDER)
        storage.guardError = Object.assign(new Error('no access'), {
          code: 'EACCES',
        });
      else
        writeFileSync(
          file,
          damaged === NOT_JSON
            ? NOT_JSON
            : JSON.stringify({ version: 1, share: damaged }),
        );
      try {
        await expect(bot.open()).rejects.toThrow();
        for (const press of [before.publish('team'), before.stop()])
          expect(reasonOf(await press)).toBe('share_state_unreadable');
        if (damaged === FOLDER) continue;
        const edit = getBotSettingsStore().update(bot.botId, {
          archiveRetentionDays: 30,
        });
        if (damaged === NOT_JSON) {
          await expect(edit).rejects.toBeInstanceOf(BotSettingsUnreadableError);
          expect(await before.stop({ forget: true })).toEqual({ ok: true });
          expect(readFileSync(file, 'utf8')).toBe(NOT_JSON);
          continue;
        }
        await edit;
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
          share: damaged,
        });
        const wrong = { expectedSharedBotId: 'x', forget: true };
        expect(reasonOf(await before.stop(wrong))).toBe('changed_elsewhere');
        expect(await before.stop({ forget: true })).toEqual({ ok: true });
        expect(await bot.record()).toBeNull();
      } finally {
        storage.guardError = null;
        rmSync(file, { force: true });
        expect(bot.cloud.calls()).toBe(0);
      }
    }

    const old = await sharingBot();
    await old.shareWith('team');
    const { id } = old.cloud.only();
    writeFileSync(
      getCustomBotSettingsFilePath(old.botId),
      JSON.stringify({ version: 1, share: { ...share, sharedBotId: id } }),
    );
    expect(await (await old.open()).stop()).toEqual({ ok: true });
    expect(old.cloud.rows.size).toBe(0);
  });

  it('a share this computer can’t record is undone, or stays stoppable', async () => {
    const cases: [boolean[], 'team' | 'public', 0 | 1][] = [
      [[true], 'team', 0],
      [[false, true], 'team', 0],
      [[false, true], 'public', 0],
      [[false, false, true], 'public', 1],
    ];
    for (const [diskFull, audience, left] of cases) {
      const bot = await sharingBot();
      const dialog = await bot.open();
      bot.person.diskFull = [...diskFull];
      expect(reasonOf(await dialog.publish(audience))).toBe('failed');
      expect(bot.cloud.rows.size).toBe(left);
      const after = await bot.open();
      expect(after.state.share?.sharedBotId ?? null).toBe(
        left === 0 ? null : bot.cloud.only().id,
      );
      expect(await after.stop()).toEqual({ ok: true });
      expect(bot.cloud.rows.size).toBe(0);
    }
    const stuck = await sharingBot();
    const dialog = await stuck.open();
    stuck.person.diskFull = [false, true];
    stuck.cloud.next('stop', 'unsent');
    expect(await dialog.publish('team')).toMatchObject({
      message: saying('couldn’t be removed'),
    });
    await stuck.open();
    expect(stuck.cloud.rows.size).toBe(0);
  });

  it('records what landed even when Bots were turned off meanwhile', async () => {
    const bot = await sharingBot();
    const off = (): void => {
      gate.enabled = false;
    };
    bot.cloud.next('create', off);
    await bot.shareWith('team');
    gate.enabled = true;
    expect(await bot.record()).toMatchObject({
      sharedBotId: bot.cloud.only().id,
      pendingCreate: null,
    });
    const dialog = await bot.open();
    bot.cloud.next('stop', off);
    expect(await dialog.stop()).toEqual({ ok: true });
    const reply = await dialog.publish('team');
    expect(reasonOf(reply)).toBe('experiment_off');
    expect(reasonOf(await dialog.retryLink())).toBe('experiment_off');
    expect(reasonOf(await dialog.stop())).toBe('experiment_off');
    gate.enabled = true;
    expect(await bot.record()).toBeNull();
  });

  it('the dialog waits at most 8 seconds for the cloud; a slow cancel still finishes', async () => {
    const bot = await sharingBot();
    bot.cloud.next('create', 'lost');
    await (await bot.open()).publish('team');
    let answer = (): void => undefined;
    const asked = new Promise<void>((reached) => {
      bot.cloud.next('cancel', () => {
        reached();
        return new Promise<void>((resolve) => {
          answer = resolve;
        });
      });
    });
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    try {
      const opening = bot.open();
      let opened = false;
      void opening.then(() => {
        opened = true;
      });
      await asked;
      await jest.advanceTimersByTimeAsync(7_900);
      await new Promise((resolve) => setImmediate(resolve));
      expect(opened).toBe(false);
      await jest.advanceTimersByTimeAsync(100);
      expect((await opening).state).toMatchObject({
        remote: { status: 'unavailable' },
        earlierShareFailure: { reason: 'failed' },
      });
    } finally {
      jest.useRealTimers();
    }
    answer();
    const later = await bot.open();
    expect(later.state).toMatchObject({ share: null });
    expect(bot.cloud.rows.size).toBe(0);
  });
});

describe('The cloud calls behind sharing a Bot', () => {
  const reply = (body: unknown, status = 200): Response =>
    new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('go to the reviewed routes, as the person, with the version reviewed', async () => {
    const requests: unknown[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      const headers = new Headers(init?.headers);
      const path = (url instanceof Request ? url.url : String(url)).replace(
        'https://cloud.test',
        '',
      );
      expect(headers.get('authorization')).toContain('key-ada');
      requests.push([
        `${init?.method ?? 'GET'} ${path}`,
        headers.get(SHARED_BOT_READER_VERSION_HEADER),
        typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      ]);
      if (init?.method === 'DELETE') return Promise.resolve(reply(null, 204));
      return Promise.resolve(
        reply({ publicShare: { externalId: 'link' }, id: 'b/1' }),
      );
    });
    const bot: SharedBotDocument = {
      version: SHARED_BOT_DOCUMENT_VERSION,
      id: 'bot_01m989c9m0zc6vwdz24r4730bx',
      name: 'Helper',
      description: null,
      glyph: { kind: 'default' },
      instructions: 'Help.',
      plugins: [],
      routines: [],
    };
    const reviewed = {
      expectedContentHash: 'h1',
      expectedUpdatedAt: 't1',
      expectedPublicShareId: null,
    };
    await botShareClient.get('b/1', ADA);
    await botShareClient.readState('b/1', ADA);
    await botShareClient.create({ bot, createKey: 'k/1' }, ADA);
    await botShareClient.update('b/1', { bot, ...reviewed }, ADA);
    expect(
      await botShareClient.publishPublic(
        'b/1',
        { contentHash: 'h1', updatedAt: 't1', publicShareId: null },
        ADA,
      ),
    ).toEqual({ publicShare: { externalId: 'link' }, revision: null });
    await botShareClient.remove('b/1', ADA);
    await botShareClient.fence('k/1', ADA);
    const reader = String(SHARED_BOT_READER_VERSION);
    expect(requests).toEqual([
      ['GET /api/v1/bots/b%2F1', reader, null],
      ['GET /api/v1/bots/b%2F1', reader, null],
      ['POST /api/v1/bots/keyed', reader, { bot, createKey: 'k/1' }],
      ['PUT /api/v1/bots/b%2F1/reviewed', reader, { bot, ...reviewed }],
      ['POST /api/v1/bots/b%2F1/public-share/reviewed', null, reviewed],
      ['DELETE /api/v1/bots/b%2F1', null, null],
      ['DELETE /api/v1/bots/keyed/k%2F1', null, null],
    ]);
  });

  it('give up on the dialog’s read after 8 seconds, and never repeat a write', async () => {
    jest.useFakeTimers();
    const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        }),
    );
    const ended: string[] = [];
    const failures: unknown[] = [];
    const watch = (name: string, call: Promise<unknown>): void => {
      void call.catch((error: unknown): void => {
        failures.push(error);
        ended.push(name);
      });
    };
    watch('dialog', botShareClient.readState('b1', ADA));
    watch('reread', botShareClient.get('b1', ADA));
    watch('write', botShareClient.remove('b1', ADA));
    await jest.advanceTimersByTimeAsync(7_999);
    expect(ended).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(ended).toEqual(['dialog']);
    await jest.advanceTimersByTimeAsync(7_000);
    expect(ended).toEqual(['dialog', 'write']);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(ended).toEqual(['dialog', 'write', 'reread']);
    expect(failures).toHaveLength(3);
    for (const error of failures) {
      expect(error).toBeInstanceOf(CanopyCloudClientError);
      expect(String(error)).toMatch(/request timed out\.$/);
    }
    expect(
      fetched.mock.calls.filter(([, init]) => init?.method === 'DELETE'),
    ).toHaveLength(1);
  });
});

describe('Deleting or archiving a shared Bot', () => {
  useRealBots();

  function deletion(
    bot: SharingBot,
    meanwhile: {
      running?: () => boolean;
      beforeArchive?: () => Promise<unknown>;
      beforeTombstone?: () => Promise<unknown>;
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
          await meanwhile.beforeArchive?.();
          return archive.archive(botId, options);
        },
      },
      share: bot.handlers,
      isEnabled: () => true,
      log: () => undefined,
      hasRunningTurns: () => Promise.resolve(meanwhile.running?.() === true),
      listTasks: () => Promise.resolve([]),
      archiveTask: () => Promise.resolve(),
      tombstone: async (botId, revision) => {
        await meanwhile.beforeTombstone?.();
        return store.delete(botId, revision);
      },
      markSchedulesDeleted: () => Promise.resolve([]),
      clearSchedulesDeletedReason: () => Promise.resolve(),
      countArchivedEntries: () => Promise.resolve(0),
      retentionDays: () => Promise.resolve(30),
      removeBotFiles: () => Promise.resolve(),
    });
  }
  const pressDelete = (
    bot: SharingBot,
    service = deletion(bot),
  ): ReturnType<ReturnType<typeof createBotSettingsHandlers>['remove']> =>
    createBotSettingsHandlers({
      isTrustedSender: () => true,
      isEnabled: () => true,
      runtime: () =>
        createDesktopRuntime({
          loadBotsRoute: daemonBotsOver({
            store: getBotRegistryStore(),
            visibility: getBotVisibility(),
            deletion: service,
          }),
        }),
      readAlwaysAllow: () => Promise.resolve(false),
      setAlwaysAllow: () => Promise.resolve(),
    }).remove(windowEvent('app window'), { botId: bot.botId });
  const isDeleted = (bot: SharingBot): boolean =>
    registeredBot(bot.botId).deletedAt !== null;

  it('Delete stops sharing first, whoever asks; a Bot never shared needs no cloud', async () => {
    const shared = await sharingBot();
    await shared.shareWith('team');
    expect(await pressDelete(shared)).toMatchObject({ ok: true });
    expect(shared.cloud.rows.size).toBe(0);
    expect(isDeleted(shared)).toBe(true);
    const plain = await sharingBot();
    plain.person.account = null;
    expect(await pressDelete(plain)).toMatchObject({ ok: true });
    expect(plain.cloud.calls()).toBe(0);
  });

  it('Delete keeps the Bot as it was when its sharing can’t be stopped, and says why', async () => {
    const bot = await sharingBot();
    await bot.shareWith('team');
    const before = registeredBot(bot.botId);
    const refusals: [() => void, string, string][] = [
      [
        () => bot.cloud.next('stop', cloudError(400, 'Not now.')),
        'sharing_not_stopped',
        'Not now.',
      ],
      [
        () => (bot.person.account = null),
        'sharing_not_stopped',
        'Log in to stop sharing this Bot.',
      ],
      [() => (bot.person.account = BEA), 'share_unconfirmed', 'account'],
      [
        () => {
          bot.person.account = ADA;
          bot.cloud.next('stop', cloudError(404, 'Bot not found'));
        },
        'share_unconfirmed',
        'still counts as shared',
      ],
    ];
    for (const [happen, reason, words] of refusals) {
      happen();
      expect(await pressDelete(bot)).toMatchObject({
        ok: false,
        reason,
        message: saying(words),
      });
      expect(registeredBot(bot.botId)).toEqual(before);
      expect(bot.cloud.rows.size).toBe(1);
    }
    const running = deletion(bot, { running: () => true });
    expect(await pressDelete(bot, running)).toMatchObject({
      reason: 'turns_running',
    });
    bot.cloud.next('stop', async () => {
      await getBotRegistryStore().update(bot.botId, before.revision, {
        name: 'Delete renamed',
      });
    });
    await expect(
      deletion(bot).delete(bot.botId, before.revision),
    ).rejects.toMatchObject({ reason: 'changed_meanwhile' });
    expect(registeredBot(bot.botId)).toMatchObject({
      name: 'Delete renamed',
      deletedAt: null,
    });
  });

  it('a Share from another window during a delete is stopped too, or keeps the Bot', async () => {
    const raced = await sharingBot();
    const preview = await raced.open();
    let late: BotSharePublishResponse | undefined;
    await deletion(raced, {
      beforeArchive: () => raced.shareWith('team'),
      beforeTombstone: async () => {
        late = await preview.publish('team');
      },
    }).delete(raced.botId);
    expect(late?.ok).toBe(false);
    expect(raced.cloud.rows.size).toBe(0);
    expect(isDeleted(raced)).toBe(true);

    const stuck = await sharingBot();
    stuck.cloud.next('stop', 'unsent');
    const service = deletion(stuck, {
      beforeArchive: async () => {
        if (stuck.cloud.calls() === 0) await stuck.shareWith('team');
      },
    });
    await expect(service.delete(stuck.botId)).rejects.toMatchObject({
      reason: 'sharing_not_stopped',
      message: saying('archived, but not deleted'),
    });
    expect(registeredBot(stuck.botId)).toMatchObject({
      archive: { state: 'archived' },
      deletedAt: null,
    });
    await service.delete(stuck.botId);
    expect(stuck.cloud.rows.size).toBe(0);
    expect(isDeleted(stuck)).toBe(true);

    const revived = await sharingBot();
    await expect(
      deletion(revived, {
        beforeTombstone: async () => {
          await getBotRegistryStore().setArchiveState(
            revived.botId,
            'archived',
            'active',
          );
          await revived.shareWith('team');
        },
      }).delete(revived.botId),
    ).rejects.toMatchObject({ reason: 'changed_meanwhile' });
    expect(isDeleted(revived)).toBe(false);
    expect(revived.cloud.rows.size).toBe(1);
  });

  it('Delete of a Bot whose share can’t be read needs the person’s yes, good for one delete', async () => {
    const bot = await sharingBot();
    const dialog = await bot.open();
    const file = getCustomBotSettingsFilePath(bot.botId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{ not json');
    let running = false;
    const service = deletion(bot, { running: () => running });
    const refused = async (): Promise<string> => {
      const reply = await pressDelete(bot, service);
      return reply.ok ? 'deleted' : reply.reason;
    };
    expect(await refused()).toBe('share_unconfirmed');
    await dialog.stop({ forget: true });
    expect(await refused()).toBe('share_unconfirmed');
    const accept = { forget: true, forDelete: true };
    await dialog.stop(accept);
    await expect(
      bot.handlers.getRecord('app window', {
        botId: bot.botId,
        recordOnly: true,
      }),
    ).rejects.toThrow();
    expect(await refused()).toBe('share_unconfirmed');
    await dialog.stop(accept);
    running = true;
    expect(await refused()).toBe('turns_running');
    running = false;
    expect(await refused()).toBe('share_unconfirmed');
    await dialog.stop(accept);
    expect(await refused()).toBe('deleted');
    expect(isDeleted(bot)).toBe(true);
    expect(bot.cloud.calls()).toBe(0);
    rmSync(file);
  });

  it('a deleted Bot’s share can still be stopped, and a restored one shows what is left', async () => {
    const store = getBotRegistryStore();
    for (const confirmed of [true, false]) {
      const bot = await sharingBot();
      await bot.shareWith('team');
      const dialog = await bot.open();
      await store.delete(bot.botId, registeredBot(bot.botId).revision);
      if (!confirmed) bot.cloud.next('stop', 'unsent');
      expect((await dialog.stop()).ok).toBe(confirmed);
      await store.restoreDeleted(bot.botId);
      expect((await bot.open()).state.share === null).toBe(confirmed);
      expect(bot.cloud.rows.size).toBe(confirmed ? 0 : 1);
    }
    for (const shares of [false, true]) {
      const bot = await sharingBot();
      const service = deletion(bot);
      await service.delete(bot.botId);
      await expect(
        service.restoreForEntry(projectIdForBotId(bot.botId), {
          read: () => Promise.resolve('entry'),
          restored: () => Promise.resolve(false),
          restore: async () => {
            if (shares) await bot.shareWith('team');
            throw new Error('The disk is full.');
          },
        }),
      ).rejects.toThrow('The disk is full.');
      expect(isDeleted(bot)).toBe(!shares);
    }
  });

  it('archives only through core-daemon, whether or not it stops sharing: without it the Bot stays active and shared', async () => {
    const person: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'renderer:main',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [BOT_GRANTS.archiveWrite],
    };
    const phone: CanopyCallerDescriptor = {
      ...person,
      principalId: `${REMOTE_DEVICE_PRINCIPAL_PREFIX}phone`,
      clientInstanceId: `${REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX}1`,
    };
    const runtime = createDesktopRuntime();
    const bot = await sharingBot();
    await bot.shareWith('team');
    const recorded = await bot.record();
    const archive = (choice: { stopSharing?: boolean }): Promise<unknown> =>
      runtime.instruction(
        'core.bots.archive',
        { botId: bot.botId, ...choice },
        { caller: person },
      );
    for (const choice of [{ stopSharing: true }, { stopSharing: false }, {}])
      await expect(archive(choice)).rejects.toThrow();
    const remote = await writeBotArchiveForIpc(
      runtime,
      windowEvent('app window'),
      () => phone,
      'core.bots.archive',
      { botId: bot.botId, stopSharing: false },
    );
    expect(remote.ok).toBe(false);
    expect(registeredBot(bot.botId).archive).toBeUndefined();
    expect(await bot.record()).toEqual(recorded);
    expect(bot.cloud.rows.size).toBe(1);
  });
});

describe('What travels with a shared Bot', () => {
  const pluginRef = (
    marketplaceId: string,
    pluginName: string,
  ): ChatTabPluginSelections['pluginRefs'][number] => ({
    marketplaceId,
    pluginName,
  });
  async function shared(
    selections: Partial<ChatTabPluginSelections>,
    include: SharedBotInclude = { plugins: true, routines: false },
  ): Promise<BuiltSharedBotDocument> {
    mainShare.selections = {
      ...normalizeBotSettings(undefined).definition.pluginSelections,
      ...selections,
    };
    const [copy] = await buildMainSharedBotDocuments(RELEASE_HELPER.botId, [
      include,
    ]);
    if (copy?.built.status !== 'fulfilled') throw new Error('No copy.');
    return copy.built.value;
  }
  beforeEach(() => {
    mainShare.bot = RELEASE_HELPER;
  });
  afterEach(() => {
    expect(catalogLoads.shareable).not.toHaveBeenCalled();
    expect(catalogLoads.marketplaces).not.toHaveBeenCalled();
    Object.assign(mainShare, { bot: null, selections: null, cache: null });
  });

  it('plugins with a public source travel; private, team and unknown ones stay, each with its reason', async () => {
    const SECRET_URL = 'https://x-token:hunter2secret@git.acme.test/a/b';
    const codex = (
      id: string,
      name: string,
      sourceType: MarketplaceInfo['sourceType'] = 'codex',
      sourceUrl = id,
    ): MarketplaceInfo =>
      catalogMarketplace(id, sourceUrl, [name], { sourceType }, ['codex']);
    const renamed = catalogMarketplace(
      'claude-code-plugins',
      'https://github.com/Anthropics/claude-code',
      ['Commit'],
    );
    mainShare.cache = catalogCache([
      catalogMarketplace('builtin/app', 'builtin:app', ['docs'], {
        builtIn: true,
        sourceType: 'builtin',
      }),
      {
        ...renamed,
        plugins: renamed.plugins.map((plugin) => ({
          ...plugin,
          provenance: {
            sourceUrl: 'https://github.com/acme/commit',
            installedAt: '',
            marketplaceEntryName: 'commit-commands',
          },
        })),
      },
      codex('openai-curated', 'security'),
      codex(SECRET_URL, 'by-address'),
      codex('my-codex', 'my-codex-plugin'),
      codex('openai-api-curated', 'imposter', 'local', '/Users/ada/codex'),
      catalogMarketplace('cred', 'https://ada:tok@github.com/acme/private', [
        'with-login',
      ]),
      catalogMarketplace('gitlab', 'https://gitlab.com/acme/x', ['gitlab-one']),
      catalogMarketplace('folder', '/Users/ada/plugins', ['folder-one']),
      catalogMarketplace('org', 'https://github.com/acme/org', ['org-one'], {
        owner: { type: 'organization', id: 'org-1', name: 'Acme' },
      }),
    ]);
    const owner = { type: 'organization' as const, organizationId: 'org-1' };
    const skill = { sourceId: 'github:Acme:Tools', skillName: 'review' };
    const selections: Partial<ChatTabPluginSelections> = {
      skillRefs: [
        skill,
        { sourceId: 'builtin:app', skillName: 'notes' },
        { sourceId: 'github:acme:other', skillName: 'org-skill', owner },
        { sourceId: 'custom:app', skillName: 'my-skill' },
      ],
      pluginRefs: [
        pluginRef('builtin/app', 'docs'),
        pluginRef('claude-code-plugins', 'Commit'),
        pluginRef('openai-curated', 'security'),
        pluginRef(SECRET_URL, 'by-address'),
        pluginRef('my-codex', 'my-codex-plugin'),
        pluginRef('openai-api-curated', 'imposter'),
        pluginRef('cred', 'with-login'),
        pluginRef('gitlab', 'gitlab-one'),
        pluginRef('folder', 'folder-one'),
        pluginRef('org', 'org-one'),
        { ...pluginRef('builtin/app', 'docs'), owner },
        pluginRef('claude-code-plugins', 'not-listed'),
        pluginRef('removed', 'lost'),
      ],
      collectionIds: ['my-collection'],
      unresolvedCapabilities: [
        {
          kind: 'mcp',
          sourceId: 'curated/cloud',
          catalogId: 'linear',
          name: 'Linear',
        },
      ],
    };
    const copy = await shared(selections);
    expect(copy.document.plugins).toEqual([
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
    const why = (built: BuiltSharedBotDocument): string[] =>
      built.excluded.map(({ label, reason }) => `${label}: ${reason}`);
    expect(why(copy)).toEqual([
      'org-skill: local-only',
      'my-skill: local-only',
      'by-address: local-only',
      'my-codex-plugin: local-only',
      'imposter: local-only',
      'with-login: local-only',
      'gitlab-one: local-only',
      'folder-one: local-only',
      'org-one: local-only',
      'docs: local-only',
      'not-listed: not-in-catalog',
      'lost: not-in-catalog',
      'my-collection: local-only',
      'Linear: not-set-up',
    ]);
    expect(JSON.stringify(copy)).not.toMatch(
      /hunter2|tok@|acme\/(private|org|x)|Users/i,
    );
    mainShare.cache = { success: false, error: 'damaged' };
    expect(
      why(
        await shared({ skillRefs: [skill], pluginRefs: [pluginRef('a', 'b')] }),
      ),
    ).toEqual(['b: not-in-catalog']);
    const bare = await shared(selections, { plugins: false, routines: false });
    expect(bare.document.plugins).toEqual([]);
    expect(bare.excluded).toEqual([]);
  });
});

describe('The windows that may share or add Bots', () => {
  it('Share, Stop and Add answer only this app’s own window, and refuse a request they don’t know', async () => {
    const own = windowEvent('app window');
    const stranger = windowEvent('another window');
    const isTrustedSender = (sender: IpcMainInvokeEvent): boolean =>
      sender === own;
    const answered = jest.fn();
    const { registerBotShareHandlers } =
      await import('../../ipc/bot-share-lazy');
    registerBotShareHandlers({ isTrustedSender });
    registerBotShareImportHandlers({
      isTrustedSender,
      onImportAnswered: answered,
    });
    const botId = 'bot_01m989c9m0zc6vwdz24r4730bx';
    const source = { kind: 'shared', sharedBotId: 'design-1' };
    for (const [channel, request] of [
      [IPC_CHANNELS.botsShareGetState, { botId, recordOnly: true }],
      [IPC_CHANNELS.botsSharePublish, { botId, recordOnly: true }],
      [IPC_CHANNELS.botsShareStop, { botId, expectedSharedBotId: null }],
      [IPC_CHANNELS.botsShareInspectImport, { source }],
      [IPC_CHANNELS.botsShareImport, { source }],
    ] as const) {
      const ask = ipcChannel(channel);
      await expect(ask(stranger, request)).rejects.toThrow(
        /only in this computer’s app window/,
      );
      await expect(ask(own, { ...request, extra: true })).rejects.toThrow(
        /Error: Invalid /,
      );
    }
    expect(answered).toHaveBeenCalledTimes(2);
  });
});

describe('Adding a shared Bot', () => {
  const LINK = { kind: 'public', externalId: 'bot-share-01' } as const;
  const PUBLICATION = {
    kind: 'public',
    externalId: '5b1f6c1e-2d3a-4b4c-8d5e-6f7081920314',
  } as const;
  const TEAM = { kind: 'shared', sharedBotId: LINK.externalId } as const;
  const SHARE_KEY = `bot:${LINK.externalId}`;
  const ANN = 'cloud\u0000account:ann';
  const BEN = 'cloud\u0000account:ben';

  const schedule = {
    kind: 'cron',
    expression: '0 9 * * 1',
    timezone: 'local',
  };
  const chatRoutine = (id: string): object => ({
    id,
    name: `Routine ${id}`,
    schedule,
    action: { kind: 'chat', prompt: `Do ${id}.`, plugins: [] },
  });
  const WITH_ROUTINES = {
    routines: [
      chatRoutine('chat'),
      {
        id: 'flow',
        name: 'Routine flow',
        schedule,
        action: sharedWorkflowAction(DIGEST_WORKFLOW),
      },
    ],
  };
  type SharedVersion = Pick<FetchedSharedBot, 'document' | 'contentHash'>;
  async function published(parts: object = {}): Promise<SharedVersion> {
    const document = {
      version: 1,
      id: RELEASE_HELPER.botId,
      name: 'Release helper',
      description: null,
      glyph: { kind: 'default' },
      instructions: 'Help.',
      plugins: [],
      routines: [],
      ...parts,
    };
    const checked = await checkSharedBotDocumentInstallable(document);
    if (!checked.ok) throw new Error(checked.error);
    return { document, contentHash: sharedBotHash(checked.document) };
  }

  type Interruption = 'quit' | 'failed' | 'lost' | 'switched' | 'off';

  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'bot-add-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  interface AddedBot {
    record: BotRecord;
    instructions: string;
    onDisk: string;
    settings: BotSettingsPatch;
  }
  type AddedRoutine = { request: AutomationCreateRequest; turnedOn: boolean };
  interface ComputerSetup {
    share: SharedVersion;
    account: string | null;
    botsOn: boolean;
    copiesReadable: boolean;
    cloudRefusal: Error | null;
    refusesTurnOn: boolean;
    beforeFetch: () => unknown;
    afterFetch: () => unknown;
    duringScan: () => unknown;
  }
  type Importer = ReturnType<typeof createSharedBotImporter>;
  interface Computer extends ComputerSetup {
    pendingFile: string;
    bots: Map<string, AddedBot>;
    creates: Map<string, BotRecord>;
    routines: Map<string, AddedRoutine>;
    pipelines: Map<string, StoredSharedWorkflow>;
    installs: unknown[];
    written: { as: string | null; botsOn: boolean }[];
    plugins: {
      present: Map<string, SharedBotPluginSelection>;
      failing: Set<string>;
      installed: string[];
      recorded: string[];
      recordsLeft: number;
    };
    signIn: (account: string | null) => Promise<void>;
    add: (
      options?: Partial<BotShareImportRequest>,
    ) => Promise<BotShareImportResponse>;
    inspect: (source?: SharedBotSource) => ReturnType<Importer['inspect']>;
    pending: () => ReturnType<
      ReturnType<typeof createFilePendingImportStore>['get']
    >;
    writeCount: () => number;
    interrupt: (
      at: (nth: number, step: string) => boolean,
      how: Interruption,
    ) => void;
    restart: () => void;
    setArchived: (botId: string) => void;
    result: () => {
      bots: (Pick<AddedBot, 'instructions' | 'settings'> & { name: string })[];
      routines: AddedRoutine[];
      pipelines: Record<string, StoredSharedWorkflow>;
      claims: Record<string, string>;
    };
  }
  async function computer(parts: object = {}): Promise<Computer> {
    const pendingFile = join(dir, `${randomUUID()}.json`);
    const bots = new Map<string, AddedBot>();
    const creates = new Map<string, BotRecord>();
    const routines = new Map<string, AddedRoutine>();
    const pipelines = new Map<string, StoredSharedWorkflow>();
    const claims = new Map<string, string>();
    const installs: unknown[] = [];
    const written: Array<{ as: string | null; botsOn: boolean }> = [];
    const plugins = {
      present: new Map<string, SharedBotPluginSelection>(),
      failing: new Set<string>(),
      installed: new Array<string>(),
      recorded: new Array<string>(),
      recordsLeft: Infinity,
    };
    const pc: ComputerSetup = {
      share: await published(parts),
      account: ANN,
      botsOn: true,
      copiesReadable: true,
      cloudRefusal: null,
      refusesTurnOn: false,
      beforeFetch: () => undefined,
      afterFetch: () => undefined,
      duringScan: () => undefined,
    };
    let launch = 1;
    let quit = false;
    let writes = 0;
    let made = 0;
    let interrupted: {
      at: (nth: number, step: string) => boolean;
      how: Interruption;
    } | null = null;
    let fenced = Promise.resolve();
    const fence = <T>(run: () => Promise<T>): Promise<T> => {
      const turn = Promise.withResolvers<void>();
      const next = fenced.then(run);
      fenced = turn.promise;
      return next.finally(turn.resolve);
    };
    const signIn = (account: string | null): Promise<void> =>
      fence(async () => {
        await Promise.resolve();
        pc.account = account;
      });
    const write = async <T>(
      step: string,
      land: () => T | Promise<T>,
    ): Promise<T> => {
      writes += 1;
      let how: Interruption | null = null;
      if (interrupted?.at(writes, step) === true) {
        ({ how } = interrupted);
        interrupted = null;
      }
      if (how === 'quit') quit = true;
      if (quit || how === 'failed') throw new Error('Not written.');
      if (how === 'switched') void signIn(BEN);
      if (step !== 'finish' && step !== 'flush')
        written.push({
          as: pc.account,
          botsOn: pc.botsOn || step === 'record',
        });
      const landed = await land();
      if (how === 'off') pc.botsOn = false;
      if (how === 'lost') throw new Error('No reply.');
      return landed;
    };
    const store = createFilePendingImportStore({
      filePath: () => pendingFile,
      writeAtomically: (path, data) => {
        writeFileSync(path, data);
        return Promise.resolve();
      },
    });
    const bot = (botId: string): AddedBot => {
      const found = bots.get(botId);
      if (found === undefined) throw new Error('No such Bot.');
      return found;
    };
    const selectionOf = (ref: ShareablePluginRef): SharedBotPluginSelection =>
      ref.type === 'skill'
        ? { kind: 'skill', sourceId: 'here', skillName: ref.skill_name }
        : {
            kind: 'plugin',
            marketplaceId: 'here',
            pluginName: ref.plugin_name,
          };
    const newImporter = (): Importer =>
      createSharedBotImporter({
        isEnabled: () => pc.botsOn,
        currentAccount: () => Promise.resolve(pc.account),
        withAccountFence: fence,
        pendingImports: {
          ...store,
          put: (...args) => write('record', () => store.put(...args)),
          remove: (...args) => write('finish', () => store.remove(...args)),
          finish: (...args) => write('finish', () => store.finish(...args)),
        },
        botResumable: (botId) => {
          const found = bots.get(botId);
          return Promise.resolve(
            pc.botsOn &&
              found !== undefined &&
              found.record.archive === undefined,
          );
        },
        fetch: async (source) => {
          await pc.beforeFetch();
          const reader = source.kind === 'shared' ? pc.account : null;
          await pc.afterFetch();
          if (pc.cloudRefusal !== null) throw pc.cloudRefusal;
          return {
            ...pc.share,
            source: source.kind === 'public' ? LINK : source,
            authorUsername: null,
            reader,
          };
        },
        checkInstallable: checkSharedBotDocumentInstallable,
        listInstalledFrom: async () => {
          await pc.duringScan();
          if (!pc.copiesReadable) throw new Error('EIO');
          if (!pc.botsOn) return [];
          return [...bots.values()].flatMap(({ record, settings }) =>
            settings.installedFrom
              ? [
                  {
                    botId: record.botId,
                    source: settings.installedFrom.source,
                    archived: record.archive !== undefined,
                  },
                ]
              : [],
          );
        },
        createBot: async (request): Promise<BotCreateResponse> => {
          if (!pc.botsOn) return { ok: false, reason: 'experiment_off' };
          const taken = [...bots.values()].some(
            ({ record }) => record.name === request.name,
          );
          if (taken && !creates.has(request.idempotencyKey))
            return { ok: false, reason: 'name_conflict' };
          try {
            const record = await write('bot', () => {
              made += 1;
              const record = creates.get(request.idempotencyKey) ?? {
                ...RELEASE_HELPER,
                botId: `bot_${String(made).padStart(26, '0')}` as const,
                name: request.name,
                description: request.description,
              };
              creates.set(request.idempotencyKey, record);
              if (!bots.has(record.botId))
                bots.set(record.botId, {
                  record,
                  instructions: 'template',
                  onDisk: 'template',
                  settings: {},
                });
              return record;
            });
            return { ok: true, bot: record, instructionsSaved: true };
          } catch (error) {
            expect(error).toBeInstanceOf(Error);
            expect(String(error)).toMatch(/^Error: (Not written|No reply)\.$/);
            return { ok: false, reason: 'storage_failed' };
          }
        },
        readInstructions: (botId) => {
          const content = bot(botId).instructions;
          return Promise.resolve({
            content,
            revision: `${String(launch)}:${content}`,
          });
        },
        saveInstructions: (botId, { content, revision }) =>
          write('instructions', () => {
            const copy = bot(botId);
            if (revision !== `${String(launch)}:${copy.instructions}`)
              throw new Error('Changed.');
            copy.instructions = content;
          }),
        flushInstructions: (botId) =>
          write('flush', () => {
            bot(botId).onDisk = bot(botId).instructions;
          }),
        updateSettings: (botId, patch) =>
          write('settings', () => Object.assign(bot(botId).settings, patch)),
        reportInstalled: (install) => {
          installs.push(install);
          return Promise.resolve();
        },
        resolvePlugins: (refs) =>
          Promise.resolve({
            uninstallableRefs: [],
            missingRefs: refs
              .map(getShareablePluginRefKey)
              .filter((key) => !plugins.present.has(key)),
            present: refs.flatMap((ref) => {
              const key = getShareablePluginRefKey(ref);
              const selection = plugins.present.get(key);
              return selection === undefined ? [] : [{ key, selection }];
            }),
          }),
        recordSharedRefs: (refs) => {
          plugins.recordsLeft -= 1;
          if (plugins.recordsLeft < 0)
            return Promise.reject(new Error('The disk is full.'));
          plugins.recorded.push(...refs.map(getShareablePluginRefKey));
          return Promise.resolve();
        },
        installPlugins: (refs) =>
          Promise.resolve(
            refs.map((ref): SharedBotPluginOutcome => {
              const key = getShareablePluginRefKey(ref);
              plugins.installed.push(key);
              plugins.present.set(key, selectionOf(ref));
              return plugins.failing.has(key)
                ? { key, outcome: 'failed', reason: 'install_failed' }
                : { key, outcome: 'installed' };
            }),
          ),
        createRoutine: (request, key) =>
          write('routine', (): SharedBotRoutineCreate => {
            const turnedOn = key.turnOn === true;
            if (pc.refusesTurnOn && turnedOn) return 'refused';
            const id = `${key.importKey}/${key.sharedRoutineId}`;
            if (!routines.has(id)) routines.set(id, { request, turnedOn });
            return 'saved';
          }),
        workflowRoutines: {
          hasRoutine: (key) =>
            Promise.resolve(
              routines.has(`${key.importKey}/${key.sharedRoutineId}`),
            ),
          readPipeline: (id) => Promise.resolve(pipelines.get(id) ?? null),
          savePipeline: ({ pipelineId, rawContent }) =>
            write('workflow', () => {
              if (pipelines.has(pipelineId)) throw new Error('Exists.');
              pipelines.set(pipelineId, {
                rawContent,
                owner: SHARED_WORKFLOW_OWNER,
              });
            }),
          claimPipeline: (key, pipelineId) =>
            write('claim', () => {
              if (!claims.has(pipelineId))
                claims.set(
                  pipelineId,
                  `${key.importKey}/${key.sharedRoutineId}`,
                );
            }),
        },
        now: () => new Date('2026-12-08T00:00:00.000Z'),
      });
    let importer = newImporter();
    let clicks = 0;
    const add = (
      options: Partial<BotShareImportRequest> = {},
    ): Promise<BotShareImportResponse> =>
      importer.importBot({
        source: LINK,
        expectedContentHash: pc.share.contentHash,
        addAnotherCopy: false,
        idempotencyKey: `click-key-${String((clicks += 1))}`,
        linkAudience: 'PUBLIC',
        ...options,
      });
    return Object.assign(pc, {
      pendingFile,
      bots,
      creates,
      routines,
      pipelines,
      installs,
      written,
      plugins,
      signIn,
      add,
      inspect: (source: SharedBotSource = LINK) => importer.inspect(source),
      pending: () => store.get(SHARE_KEY),
      writeCount: () => writes,
      interrupt: (
        at: (nth: number, step: string) => boolean,
        how: Interruption,
      ): void => {
        interrupted = { at, how };
      },
      restart: (): void => {
        launch += 1;
        for (const copy of bots.values()) copy.instructions = copy.onDisk;
        quit = false;
        interrupted = null;
        importer = newImporter();
      },
      setArchived: (botId: string): void => {
        const copy = bot(botId);
        copy.record = {
          ...copy.record,
          archive: { state: 'archived', since: '2026-12-08T01:00:00.000Z' },
        };
      },
      result: () => ({
        bots: [...bots.values()].map(({ record, instructions, settings }) => ({
          name: record.name,
          instructions,
          settings,
        })),
        routines: [...routines.values()],
        pipelines: Object.fromEntries(pipelines),
        claims: Object.fromEntries(claims),
      }),
    });
  }
  type Imported = Extract<BotShareImportResponse, { status: 'imported' }>;
  const imported = async (
    answer: Promise<BotShareImportResponse>,
  ): Promise<Imported> => {
    const result = await answer;
    if (result.status !== 'imported') throw new Error(JSON.stringify(result));
    return result;
  };
  const unfinishedAdd = async (pc: Computer): Promise<string> => {
    pc.interrupt((_, step) => step === 'settings', 'failed');
    expect(await pc.add()).toMatchObject({
      status: 'refused',
      reason: 'failed',
    });
    pc.restart();
    return [...pc.bots.keys()].at(-1) ?? '';
  };

  const workflowClaim = (pc: Computer): string => {
    const key = [...pc.routines.keys()].find((id): boolean =>
      id.endsWith('/flow'),
    );
    if (!key) throw new Error('Missing workflow routine.');
    return key;
  };

  it('gives the person their own finished copy of the version they reviewed, its routines off, its workflow theirs', async () => {
    const pc = await computer(WITH_ROUTINES);
    expect(await pc.inspect()).toMatchObject({
      status: 'ready',
      document: { name: 'Release helper' },
      existingBotIds: [],
      pendingImport: false,
      signedIn: true,
    });
    expect(pc.writeCount()).toBe(0);
    const { botId, ...added } = await imported(pc.add());
    expect(added).toMatchObject({ outcome: 'created', routinesCreated: 2 });
    const pipelineId = sharedWorkflowPipelineId(botId, 'flow');
    expect(pipelineId).toMatch(/^[0-9a-f-]{36}$/);
    const flow = workflowClaim(pc);
    expect(pc.result()).toEqual({
      bots: [
        {
          name: 'Release helper',
          instructions: 'Help.',
          settings: {
            installedFrom: having({
              source: LINK,
              installedContentHash: pc.share.contentHash,
              installedName: 'Release helper',
            }),
          },
        },
      ],
      routines: [
        {
          turnedOn: false,
          request: {
            name: 'Routine chat',
            schedule,
            action: { type: 'app_advisor_prompt', botId, prompt: 'Do chat.' },
            enabled: false,
          },
        },
        {
          turnedOn: false,
          request: {
            name: 'Routine flow',
            schedule,
            action: {
              type: 'worktree_pipeline',
              target: { kind: 'global' },
              pipelineId,
              pipelineSource: 'user',
              inputs: { bot_id: botId },
            },
            enabled: false,
            executionContext: SHARED_WORKFLOW_OWNER,
          },
        },
      ],
      pipelines: {
        [pipelineId]: {
          rawContent: DIGEST_WORKFLOW,
          owner: SHARED_WORKFLOW_OWNER,
        },
      },
      claims: { [pipelineId]: flow },
    });
    expect(pc.installs).toHaveLength(1);
  });

  it('two clicks, two links or a new audience still give one Bot; only "Add another copy" makes a second', async () => {
    const pc = await computer(WITH_ROUTINES);
    const both = await Promise.all([
      imported(pc.add({ source: PUBLICATION })),
      imported(pc.add()),
    ]);
    expect(both.map((one) => one.outcome)).toEqual(['created', 'existing']);
    const [{ botId }] = both;
    expect(await pc.inspect(TEAM)).toMatchObject({ existingBotIds: [botId] });
    expect(await imported(pc.add({ source: TEAM }))).toMatchObject({
      outcome: 'existing',
      botId,
      routinesCreated: 0,
    });
    expect(pc.installs).toHaveLength(1);
    const before = pc.result();
    const second = await imported(pc.add({ addAnotherCopy: true }));
    expect(second.outcome).toBe('created');
    expect(pc.result().bots[0]).toEqual(before.bots[0]);
    expect(pc.result().bots.map((one) => one.name)).toEqual([
      'Release helper',
      'Release helper (2)',
    ]);
    const team = await computer();
    await imported(team.add({ source: TEAM }));
    expect((await imported(team.add())).outcome).toBe('existing');
  });

  it.each<Interruption>(['lost', 'failed'])(
    'keeps the unfinished Add when the second routine write is %s',
    async (how): Promise<void> => {
      const pc = await computer(WITH_ROUTINES);
      let creates = 0;
      pc.interrupt(
        (_, step): boolean => step === 'routine' && ++creates === 2,
        how,
      );
      expect(await pc.add()).toMatchObject({
        status: 'refused',
        reason: 'failed',
      });
      expect(await pc.pending()).not.toBeNull();
      expect(
        pc.result().bots.map(({ settings }): BotSettingsPatch => settings),
      ).toEqual([{}]);
      const kept = [...pc.routines.keys()];
      expect(kept).toHaveLength(how === 'lost' ? 2 : 1);
      expect(await imported(pc.add())).toMatchObject({
        outcome: 'created',
        routinesCreated: 2,
      });
      expect([...pc.routines.keys()].slice(0, kept.length)).toEqual(kept);
      expect(pc.routines.size).toBe(2);
      expect(await pc.pending()).toBeNull();
    },
  );

  it.each<Interruption>(['quit', 'failed', 'lost', 'switched', 'off'])(
    'an Add %s at any step is finished by the next one: one Bot, nothing twice, nothing written for someone else, the person’s edits kept',
    async (how) => {
      const straight = await computer(WITH_ROUTINES);
      await imported(straight.add({ source: TEAM }));
      const steps = straight.writeCount();
      expect(steps).toBeGreaterThan(10);
      for (let at = 1; at <= steps; at += 1)
        for (const edits of [false, true]) {
          const pc = await computer(WITH_ROUTINES);
          pc.interrupt((nth) => nth === at, how);
          const first = await pc
            .add({ source: TEAM })
            .catch((error: unknown): null => {
              expect(['quit', 'failed', 'lost']).toContain(how);
              expect(error).toEqual(
                new Error(how === 'lost' ? 'No reply.' : 'Not written.'),
              );
              return null;
            });
          if (how === 'quit' && first !== null)
            expect(first.status).not.toBe('imported');
          if (first?.status === 'refused' && how === 'switched')
            expect([at, first.reason]).toEqual([at, 'account_changed']);
          if (first?.status === 'refused' && how === 'off')
            expect([at, first.reason]).toEqual([at, 'experiment_off']);
          expect(
            pc.written.filter(({ as, botsOn }) => as !== ANN || !botsOn),
          ).toEqual([]);
          pc.restart();
          pc.botsOn = true;
          await pc.signIn(ANN);
          const pending = await pc.pending();
          const [copy] = pc.bots.values();
          const expected = straight.result();
          const mine =
            edits &&
            copy !== undefined &&
            pending?.instructionsBaseline !== null;
          if (mine) copy.instructions = 'Mine.';
          const answer = await imported(pc.add({ source: TEAM }));
          expect([at, edits, answer.botId]).toEqual([
            at,
            edits,
            [...pc.bots.keys()][0],
          ]);
          expect([at, edits, pc.result()]).toEqual([
            at,
            edits,
            {
              ...expected,
              claims: {
                [sharedWorkflowPipelineId(answer.botId, 'flow')]:
                  workflowClaim(pc),
              },
              bots: expected.bots.map((one) =>
                mine ? { ...one, instructions: 'Mine.' } : one,
              ),
            },
          ]);
          expect(await pc.pending()).toBeNull();
          expect(pc.installs.length).toBeLessThanOrEqual(1);
          if (how !== 'lost') expect(pc.installs).toHaveLength(1);
        }
    },
  );

  it('an unfinished Bot is offered to finish, and finished by any Add, even once the registry forgot making it', async () => {
    const pc = await computer();
    const botId = await unfinishedAdd(pc);
    const review = await pc.inspect();
    if (review.status !== 'ready') throw new Error(review.status);
    expect(review.pendingImport).toBe(true);
    expect(sharedBotAddChoice(review)).toEqual({ kind: 'finish' });
    pc.creates.clear();
    expect(await imported(pc.add({ addAnotherCopy: true }))).toMatchObject({
      outcome: 'created',
      botId,
      finishedEarlierAdd: true,
    });
    const done = await pc.inspect();
    if (done.status !== 'ready') throw new Error(done.status);
    expect(sharedBotAddChoice(done)).toEqual({ kind: 'open_or_copy', botId });
    expect(pc.bots.size).toBe(1);
  });

  it('an Add that an older version of the app left unfinished is finished, not started over', async () => {
    const pc = await computer();
    pc.interrupt((_, step) => step === 'instructions', 'failed');
    expect(await pc.add()).toMatchObject({ reason: 'failed' });
    const saved = readFileSync(pc.pendingFile, 'utf8');
    const older = saved.replace(
      /"instructionsBaseline": "\w+"/,
      '"instructionsRevision": "1:template"',
    );
    expect(older).not.toBe(saved);
    writeFileSync(pc.pendingFile, older);
    pc.restart();
    expect(await imported(pc.add())).toMatchObject({
      outcome: 'created',
      finishedEarlierAdd: true,
    });
    expect(pc.result().bots).toMatchObject([{ instructions: 'Help.' }]);
  });

  it.each<[string, (pc: Computer, botId: string) => unknown]>([
    [
      'the creator shared a new version',
      async (pc): Promise<void> => {
        pc.share = await published({ name: 'Release writer' });
      },
    ],
    ['another person signed in', (pc): Promise<void> => pc.signIn(BEN)],
    ['the Bot was deleted', (pc, botId): boolean => pc.bots.delete(botId)],
    ['the Bot was archived', (pc, botId): void => pc.setArchived(botId)],
  ])(
    'an unfinished Add starts over with a new, complete Bot when %s',
    async (_name, change) => {
      const pc = await computer();
      const first = await unfinishedAdd(pc);
      const left = pc.bots.get(first);
      await change(pc, first);
      const { botId } = await imported(pc.add());
      expect(botId).not.toBe(pc.bots.has(first) ? first : '');
      const copy = pc.bots.get(botId);
      const shared = pc.share.document;
      expect(shared).toMatchObject({ instructions: copy?.instructions });
      expect(copy?.settings.installedFrom?.installedContentHash).toBe(
        pc.share.contentHash,
      );
      expect(copy).not.toBe(left);
      expect(left?.settings).toEqual({});
      expect(await pc.pending()).toBeNull();
    },
  );

  it('a repeated request answers with the Bot it made, and never makes it again', async () => {
    const pc = await computer();
    const again = { addAnotherCopy: true, idempotencyKey: 'click-key-again' };
    const { botId } = await imported(pc.add(again));
    const copy = pc.bots.get(botId);
    if (copy === undefined) throw new Error('No copy.');
    Object.assign(copy, { instructions: 'Mine.', onDisk: 'Mine.' });
    const existing = { status: 'imported', outcome: 'existing', botId };
    expect(await pc.add(again)).toMatchObject(existing);
    const { creates } = pc;
    pc.restart();
    expect(await pc.add({ ...again, idempotencyKey: 'other' })).toMatchObject({
      outcome: 'created',
    });
    expect([...creates.keys()]).toHaveLength(2);
    expect(copy.instructions).toBe('Mine.');
    pc.setArchived(botId);
    expect(await pc.add(again)).toMatchObject({ reason: 'archived_copy' });
    pc.bots.delete(botId);
    expect(await pc.add(again)).toMatchObject({ reason: 'failed' });
    await pc.signIn(BEN);
    expect(await pc.add(again)).toMatchObject({ outcome: 'created' });
  });

  it('a copy that is archived is not added again unasked, and one that can’t be read stops the Add', async () => {
    const pc = await computer();
    const { botId } = await imported(pc.add());
    pc.setArchived(botId);
    expect(await pc.inspect()).toMatchObject({
      existingBotIds: [],
      archivedBotIds: [botId],
    });
    expect(await pc.add()).toMatchObject({ reason: 'archived_copy' });
    pc.copiesReadable = false;
    expect(await pc.inspect()).toMatchObject({ reason: 'failed' });
    expect(await pc.add({ addAnotherCopy: true })).toMatchObject({
      reason: 'failed',
    });
    expect(pc.bots.size).toBe(1);
  });

  it.each([
    ['other text', { rawContent: 'name: Edited\n' }],
    ['another owner', { owner: 'organization:org-01' }],
  ])(
    'a workflow that got %s since an Add wrote it is never written over or run',
    async (_name, change) => {
      const pc = await computer(WITH_ROUTINES);
      pc.interrupt(() => pc.pipelines.size > 0, 'quit');
      expect(await pc.add()).toMatchObject({ reason: 'failed' });
      pc.restart();
      const [[pipelineId, stored] = []] = pc.pipelines;
      if (pipelineId === undefined || stored === undefined)
        throw new Error('No workflow.');
      const changed = { ...stored, ...change };
      pc.pipelines.set(pipelineId, changed);
      expect(await imported(pc.add())).toMatchObject({ routinesCreated: 1 });
      expect(pc.pipelines.get(pipelineId)).toEqual(changed);
      expect(pc.result().claims).toEqual({});
      expect(pc.result().routines.map(({ request }) => request.name)).toEqual([
        'Routine chat',
      ]);
    },
  );

  it('turns on only chat routines the person ticked, in the version they saw, and never one that waits for review', async () => {
    const both = ['chat', 'other', 'flow'];
    const share = {
      routines: [...WITH_ROUTINES.routines, chatRoutine('other')],
    };
    const on = (pc: Computer): string[] =>
      pc
        .result()
        .routines.filter((one) => one.turnedOn)
        .map(({ request }) => request.name);
    const consent = (
      pc: Computer,
      routineIds: readonly string[],
      contentHash = pc.share.contentHash,
    ): Partial<BotShareImportRequest> => ({
      routinesConsent: { contentHash, routineIds },
    });
    for (const [ids, hash, expected] of [
      [both, undefined, ['Routine chat', 'Routine other']],
      [['chat'], undefined, ['Routine chat']],
      [both, 'f'.repeat(64), []],
      [['unknown'], undefined, []],
    ] as const) {
      const pc = await computer(share);
      const added = await imported(pc.add(consent(pc, ids, hash)));
      expect(added.routinesCreated).toBe(3);
      expect(on(pc)).toEqual(expected);
    }
    const pc = await computer(share);
    await unfinishedAdd(pc);
    await imported(pc.add(consent(pc, both)));
    expect(on(pc)).toEqual([]);
    const refusing = await computer(share);
    refusing.refusesTurnOn = true;
    const added = await imported(refusing.add(consent(refusing, both)));
    expect(added.routinesCreated).toBe(3);
    expect(on(refusing)).toEqual([]);
  });

  const next = (
    pc: Computer,
    wait: 'beforeFetch' | 'afterFetch' | 'duringScan',
    change: () => unknown,
  ): void => {
    pc[wait] = (): unknown => {
      pc[wait] = (): undefined => undefined;
      return change();
    };
  };
  const asBenThenAnn = (pc: Computer): void => {
    next(pc, 'beforeFetch', () => pc.signIn(BEN));
    next(pc, 'afterFetch', () => pc.signIn(ANN));
  };
  it('the review and the Add say why they can’t go on, show nothing they may not, and write nothing', async () => {
    const refusedWith =
      (error: Error) =>
      (pc: Computer): unknown =>
        (pc.cloudRefusal = error);
    const arrives =
      (over: Partial<SharedVersion>) =>
      (pc: Computer): unknown =>
        (pc.share = { ...pc.share, ...over });
    const during =
      (wait: Parameters<typeof next>[1], account: string | null) =>
      (pc: Computer): unknown =>
        next(pc, wait, () => pc.signIn(account));
    const signedOut = (pc: Computer): unknown => pc.signIn(null);
    const noKey = new CanopyCloudClientError('missing-api-key', 'Log in.');
    const cases: [
      SharedBotSource,
      (pc: Computer) => unknown,
      string,
      string?,
    ][] = [
      [TEAM, refusedWith(cloudError(401)), 'login_required'],
      [TEAM, refusedWith(noKey), 'login_required'],
      [LINK, refusedWith(cloudError(404)), 'not_found'],
      [TEAM, refusedWith(cloudError(403)), 'not_found'],
      [LINK, refusedWith(noAnswer()), 'failed'],
      [LINK, arrives({ contentHash: 'f'.repeat(64) }), 'not_installable'],
      [LINK, arrives({ document: { version: 1 } }), 'not_installable'],
      [TEAM, signedOut, 'login_required'],
      [LINK, signedOut, 'ready', 'login_required'],
      [TEAM, asBenThenAnn, 'account_changed'],
      [LINK, during('beforeFetch', BEN), 'ready', 'account_changed'],
      [TEAM, during('duringScan', BEN), 'account_changed'],
      [TEAM, during('duringScan', null), 'login_required'],
      [
        LINK,
        (pc) => next(pc, 'duringScan', () => (pc.botsOn = false)),
        'ready',
        'experiment_off',
      ],
      [LINK, (pc) => (pc.botsOn = false), 'ready', 'experiment_off'],
    ];
    for (const [index, row] of cases.entries()) {
      const [source, arrange, reviewed, added = reviewed] = row;
      const reviewing = await computer();
      await arrange(reviewing);
      const adding = await computer();
      await arrange(adding);
      const answers = [
        await reviewing.inspect(source),
        await adding.add({ source }),
      ];
      expect([
        index,
        ...answers.map((answer) =>
          answer.status === 'refused' ? answer.reason : answer.status,
        ),
      ]).toEqual([index, reviewed, added]);
      for (const answer of answers)
        if (answer.status === 'refused')
          expect(Object.keys(answer).sort()).toEqual([
            'message',
            'reason',
            'status',
          ]);
      expect(adding.bots.size).toBe(0);
      expect(await adding.pending()).toBeNull();
    }
  });

  it('a newer version, or an Add by someone other than the reviewer, goes back to the review with nothing written', async () => {
    const pc = await computer();
    const review = await pc.inspect();
    if (review.status !== 'ready') throw new Error(review.status);
    const { contentHash, reviewerDigest } = review;
    const add = (): Promise<BotShareImportResponse> =>
      pc.add({ expectedContentHash: contentHash, reviewerDigest });
    pc.share = await published({ name: 'Release writer' });
    expect(await add()).toMatchObject({
      status: 'changed',
      contentHash: pc.share.contentHash,
      document: { name: 'Release writer' },
    });
    await pc.signIn(BEN);
    expect(await add()).toMatchObject({ reason: 'account_changed' });
    expect(pc.writeCount()).toBe(0);
  });

  describe('that uses plugins', () => {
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
    const HERE: ShareablePluginRef = {
      type: 'skill',
      source: { type: 'github', repo: 'acme/tools' },
      skill_name: 'review',
    };
    const [skill, plugin, here] = [SKILL, PLUGIN, HERE].map(
      getShareablePluginRefKey,
    );
    const MISSING = [skill ?? '', plugin ?? ''];
    async function withPlugins(): Promise<Computer> {
      const pc = await computer({ plugins: [SKILL, PLUGIN, HERE] });
      pc.plugins.present.set(here ?? '', {
        kind: 'skill',
        sourceId: 'mine',
        skillName: 'review',
      });
      const review = await pc.inspect();
      if (review.status !== 'ready') throw new Error(review.status);
      expect([...(review.missingRefs ?? [])].sort()).toEqual(MISSING.sort());
      return pc;
    }
    const install = (
      on: boolean,
      reviewedMissingRefs: readonly string[] = MISSING,
    ): Partial<BotShareImportRequest> => ({
      installMissing: { reviewedMissingRefs, install: on },
    });
    const picked = (pc: Computer): string[] => {
      const [copy] = pc.bots.values();
      const { skillRefs = [], pluginRefs = [] } =
        copy?.settings.addedPluginSelections ?? {};
      return [
        ...skillRefs.map((ref) => ref.skillName),
        ...pluginRefs.map((ref) => ref.pluginName),
      ].sort();
    };

    it('installs only what is missing, was reviewed and ticked, and gives the Bot what is here after that', async () => {
      const ticked = await withPlugins();
      const added = await imported(ticked.add(install(true)));
      expect(ticked.plugins.installed.sort()).toEqual(MISSING);
      expect(added.pluginOutcomes).toHaveLength(2);
      expect(picked(ticked)).toEqual(['changelog', 'release_notes', 'review']);

      const unticked = await withPlugins();
      const without = await imported(unticked.add(install(false)));
      expect(unticked.plugins.installed).toEqual([]);
      expect(without.pluginOutcomes).toEqual([]);
      expect(picked(unticked)).toEqual(['review']);
      expect(unticked.plugins.recorded.sort()).toEqual(
        [...MISSING, here].sort(),
      );

      const failing = await withPlugins();
      failing.plugins.failing.add(plugin ?? '');
      const partly = await imported(failing.add(install(true)));
      expect(partly.pluginOutcomes).toContainEqual({
        key: plugin,
        outcome: 'failed',
        reason: 'install_failed',
      });
      expect(picked(failing)).toEqual(['release_notes', 'review']);
      expect(await failing.pending()).toBeNull();
    });

    it('goes back to the review when other plugins are missing by then, with nothing installed or written', async () => {
      const pc = await withPlugins();
      pc.plugins.present.clear();
      const result = await pc.add(install(true));
      if (result.status !== 'plugins_changed') throw new Error(result.status);
      expect(result.missingRefs).toHaveLength(3);
      expect(pc.plugins.installed).toEqual([]);
      expect(pc.writeCount()).toBe(0);
    });

    it('installs and picks nothing it can’t record as shared, also under a plugin’s own name here', async () => {
      const full = await withPlugins();
      full.plugins.recordsLeft = 0;
      const added = await imported(full.add(install(true)));
      expect(added.pluginOutcomes.map((one) => one.outcome)).toEqual([
        'failed',
        'failed',
      ]);
      expect(full.plugins.installed).toEqual([]);
      expect(picked(full)).toEqual([]);

      for (const recordsLeft of [1, 2]) {
        const pc = await withPlugins();
        pc.plugins.present.set(plugin ?? '', {
          kind: 'plugin',
          marketplaceId: 'mine',
          pluginName: 'Own name',
        });
        pc.plugins.recordsLeft = recordsLeft;
        await imported(pc.add(install(false)));
        expect(picked(pc)).toEqual(
          recordsLeft === 1 ? [] : ['Own name', 'review'],
        );
        expect(
          pc.plugins.recorded.includes(
            getShareablePluginRefKey({ ...PLUGIN, plugin_name: 'Own name' }),
          ),
        ).toBe(recordsLeft === 2);
      }
    });

    it('"Open it" installs what was ticked for a copy the person has, and changes neither the copy nor the count', async () => {
      const pc = await withPlugins();
      const { botId } = await imported(pc.add(install(false)));
      const before = structuredClone(pc.result());
      const open = (
        on: boolean,
        openBotId = botId,
      ): Promise<BotShareImportResponse> =>
        pc.add({ ...install(on), openBotId });
      expect(await imported(open(false))).toMatchObject({
        outcome: 'existing',
        botId,
        pluginOutcomes: [],
      });
      expect(pc.plugins.installed).toEqual([]);
      pc.plugins.failing.add(plugin ?? '');
      const opened = await imported(open(true));
      expect(opened).toMatchObject({ outcome: 'existing', botId });
      expect(
        opened.pluginOutcomes.map((one) => [one.key, one.outcome]).sort(),
      ).toEqual(
        [
          [plugin, 'failed'],
          [skill, 'installed'],
        ].sort(),
      );
      expect((await imported(open(true))).pluginOutcomes).toEqual([]);
      expect(pc.result()).toEqual(before);
      expect(pc.installs).toHaveLength(1);
      pc.setArchived(botId);
      expect(await open(true)).toMatchObject({ reason: 'archived_copy' });
      expect(await open(true, 'bot_gone')).toMatchObject({ reason: 'failed' });
    });

    it('adds its plugins to the person’s own picks, replacing none', () => {
      const own = { sourceId: 'local', skillName: 'mine' };
      const shared = { sourceId: 'github:acme:tools', skillName: 'review' };
      const current = JSON.stringify({
        version: 1,
        definition: {
          definitionVersion: 1,
          pluginSelections: {
            collectionIds: ['collection-1'],
            skillRefs: [own, shared],
            pluginRefs: [],
          },
        },
      });
      const pluginRefs = [{ marketplaceId: 'acme', pluginName: 'changelog' }];
      const { settings } = botSettingsForWrite(current, {
        addedPluginSelections: { skillRefs: [shared], pluginRefs },
      });
      expect(settings.definition.pluginSelections).toMatchObject({
        collectionIds: ['collection-1'],
        skillRefs: [own, shared],
        pluginRefs,
      });
    });
  });

  describe('through main’s own files', () => {
    useRealBots();
    const edge: {
      share: SharedVersion | null;
      credential: () => string;
      linksRead: string[];
      counted: unknown[][];
      install: () => void;
    } = {
      share: null,
      credential: () => 'ann',
      linksRead: [],
      counted: [],
      install: () => undefined,
    };
    const EDGES = {
      '../../canopy-cloud/public-share-client': {
        getPublicBotShareSnapshot: (
          id: string,
        ): Promise<{
          externalId: 'bot-share-01';
          bot: unknown;
          contentHash: string;
          authorUsername: null;
        }> => {
          edge.linksRead.push(id);
          return id === PUBLICATION.externalId && edge.share !== null
            ? Promise.resolve({
                externalId: LINK.externalId,
                bot: edge.share.document,
                contentHash: edge.share.contentHash,
                authorUsername: null,
              })
            : Promise.reject(cloudError(404));
        },
      },
      '../../canopy-cloud/share-handoff-events': {
        reportShareHandoffEvent: (...args: unknown[]): Promise<void> => {
          edge.counted.push(args);
          return Promise.resolve();
        },
      },
      '../../canopy-cloud/person-credential': {
        readPersonCredential: (): Promise<{
          account: string;
          context: { apiKey: string };
        }> => {
          const id = edge.credential();
          return Promise.resolve({ account: id, context: { apiKey: id } });
        },
      },
      '../../plugins/workspace-template-import': {
        prepareDesktopWorkspaceTemplateRefs: (
          refs: readonly ShareablePluginRef[],
        ): Promise<{ key: string; outcome: string }[]> => {
          edge.install();
          return Promise.resolve(
            refs.map((ref) => ({
              key: getShareablePluginRefKey(ref),
              outcome: 'installed',
            })),
          );
        },
      },
    };
    type Main = typeof MainShareImport & typeof MainSharedBotImporter;
    let loaded: Main | undefined;
    const main = (): Main => {
      if (loaded === undefined) throw new Error('Main is not loaded.');
      return loaded;
    };
    beforeAll(() => {
      for (const [path, module] of Object.entries(EDGES))
        jest.doMock(path, (): object => module);
      jest.isolateModules(() => {
        loaded = {
          ...jest.requireActual<typeof MainShareImport>(
            '../share/main-bot-share-import',
          ),
          ...jest.requireActual<typeof MainSharedBotImporter>(
            './main-shared-bot-importer-test-helpers',
          ),
        };
      });
    }, 120_000);
    afterEach(() => {
      Object.assign(mainShare, { bot: null, selections: null, cache: null });
      Object.assign(edge, { linksRead: [], counted: [] });
      edge.credential = (): string => 'ann';
    });
    afterAll(() => {
      for (const path of Object.keys(EDGES)) forgetDoMock(path);
      loaded = undefined;
    });
    const importer = (
      onCreate?: () => void,
    ): ReturnType<typeof MainSharedBotImporter.createMainSharedBotImporter> =>
      main().createMainSharedBotImporter({
        createBot: async ({ name }): Promise<BotCreateResponse> => {
          onCreate?.();
          return {
            ok: true,
            bot: registeredBot(await newBot(name)),
            instructionsSaved: true,
          };
        },
        readInstructions: () =>
          Promise.resolve({ content: 'template', revision: '0' }),
        saveInstructions: () => Promise.resolve(),
        flushInstructions: () => Promise.resolve(),
      });
    const settled = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 0));

    it('a plugin shared from one computer is offered on another, installed when ticked, and picked by its id there', async () => {
      const url = 'https://github.com/anthropics/claude-code';
      const on = (marketplaceId: string): IPCResult<PluginsCache> =>
        catalogCache([catalogMarketplace(marketplaceId, url, ['commit'])]);
      mainShare.bot = RELEASE_HELPER;
      mainShare.selections = {
        ...normalizeBotSettings(undefined).definition.pluginSelections,
        pluginRefs: [{ marketplaceId: 'one', pluginName: 'commit' }],
      };
      mainShare.cache = on('one');
      const { document } = await buildMainSharedBotDocument(
        RELEASE_HELPER.botId,
        { plugins: true, routines: false },
      );
      Object.assign(mainShare, { bot: null, selections: null, cache: null });
      edge.share = { document, contentHash: sharedBotHash(document) };

      const review = async (): Promise<BotShareInspectImportResponse> =>
        importer().inspect(PUBLICATION);
      expect(await review()).toMatchObject({ missingRefs: null });
      mainShare.cache = catalogCache([]);
      const missing = ['claude_plugin:github:anthropics/claude-code:commit'];
      expect(await review()).toMatchObject({ missingRefs: missing });
      expect(catalogLoads.shareable).not.toHaveBeenCalled();
      expect(catalogLoads.marketplaces).not.toHaveBeenCalled();

      edge.install = (): void => {
        mainShare.cache = on('two');
      };
      const pendingFile = getBotImportsPendingFilePath();
      const modes: number[] = [];
      const before = process.umask(0o022);
      let added: Imported;
      try {
        added = await imported(
          importer((): void => {
            modes.push(statSync(pendingFile).mode & 0o777);
          }).importBot({
            source: PUBLICATION,
            expectedContentHash: edge.share.contentHash,
            addAnotherCopy: false,
            idempotencyKey: 'click-key-main',
            linkAudience: 'PUBLIC',
            installMissing: { reviewedMissingRefs: missing, install: true },
          }),
        );
      } finally {
        process.umask(before);
      }
      expect(modes).toEqual([0o600]);
      const file: unknown = JSON.parse(readFileSync(pendingFile, 'utf8'));
      expect(file).toMatchObject({
        version: 1,
        receipts: {
          'click-key-main': { botId: added.botId, shareKey: SHARE_KEY },
        },
      });
      expect(file).toHaveProperty('imports', {});
      expect(added.outcome).toBe('created');
      const settings = await readBotSettings(added.botId);
      expect(settings.definition.pluginSelections.pluginRefs).toEqual([
        { marketplaceId: 'two', pluginName: 'commit' },
      ]);
      const source = { ...LINK, linkId: PUBLICATION.externalId };
      expect(settings.installedFrom?.source).toEqual(source);
      await main().fetchSharedBot(source);
      await expect(main().fetchSharedBot(LINK)).rejects.toMatchObject({
        status: 404,
      });
      expect(edge.linksRead.slice(-2)).toEqual([
        PUBLICATION.externalId,
        LINK.externalId,
      ]);
      expect(await main().listInstalledFrom()).toContainEqual({
        botId: added.botId,
        source,
        archived: false,
      });
      await settled();
      expect(edge.counted).toMatchObject([
        [
          { entity: 'bot', externalId: LINK.externalId, audience: 'PUBLIC' },
          { apiKey: 'ann' },
        ],
      ]);
      expect(statSync(getBotImportsPendingFilePath()).mode & 0o777).toBe(0o600);
    });

    it('an install is counted as the person who added it, never as who signed in since', async () => {
      edge.share = await published({ name: 'Counted' });
      let copies = (await main().listInstalledFrom()).length;
      copies += 1;
      const files = (): string[] =>
        getBotRegistryStore()
          .snapshot()
          .filter((one) => one.kind === 'custom')
          .map((one) => getCustomBotSettingsFilePath(one.botId))
          .filter((path) => existsSync(path))
          .filter((path) =>
            readFileSync(path, 'utf8').includes('"installedFrom": {'),
          );
      edge.credential = (): 'ann' | 'ben' =>
        files().length >= copies ? 'ben' : 'ann';
      const { outcome } = await imported(
        importer().importBot({
          source: PUBLICATION,
          expectedContentHash: edge.share.contentHash,
          addAnotherCopy: true,
          idempotencyKey: 'click-key-counted',
          linkAudience: 'PUBLIC',
        }),
      );
      expect(outcome).toBe('created');
      await settled();
      expect(edge.credential()).toBe('ben');
      expect(edge.counted).toEqual([]);
    });

    it('the review names the missing plugins this computer can’t install', async () => {
      const github = (plugin_name: string): ShareablePluginRef => ({
        type: 'claude_plugin',
        marketplace: { type: 'github', repo: 'acme/tools' },
        plugin_name,
      });
      const npm = github('from-npm');
      const codex: ShareablePluginRef = {
        type: 'codex_plugin',
        marketplace: { type: 'codex-builtin', id: 'openai-curated' },
        plugin_name: 'linear',
      };
      const marketplace = catalogMarketplace(
        'acme',
        'https://github.com/acme/tools',
        ['from-npm', 'from-git'],
      );
      const url = 'https://github.com/acme/other';
      mainShare.cache = catalogCache([
        {
          ...marketplace,
          plugins: marketplace.plugins.map((plugin) => ({
            ...plugin,
            externalSource:
              plugin.name === 'from-npm'
                ? { source: 'npm' }
                : { source: 'url', url },
          })),
        },
      ]);
      const refs = [npm, github('from-git'), codex];
      const found = await main().resolveSharedBotPluginsCacheOnly(refs);
      expect(found?.missingRefs).toEqual(refs.map(getShareablePluginRefKey));
      expect([...(found?.uninstallableRefs ?? [])].sort()).toEqual(
        [npm, codex].map(getShareablePluginRefKey).sort(),
      );
    });

    it('a Bot whose settings can’t be read stops the search for copies, but not its later removal', async () => {
      const botId = await newBot('Unreadable');
      const file = getCustomBotSettingsFilePath(botId);
      mkdirSync(dirname(file), { recursive: true });
      const { resolveContainerRetentionDays } =
        await import('../../lib/archived-container-retention');
      const damagedSource = '{"version":1,"installedFrom":{"source":"x"}}';
      try {
        for (const damaged of ['{ not json', 'null', '[]', damagedSource]) {
          writeFileSync(file, damaged, { mode: 0o600 });
          await expect(main().listInstalledFrom()).rejects.toThrow();
          await expect(main().listCloudBotIdsHere()).rejects.toThrow();
        }
        await expect(
          resolveContainerRetentionDays(projectIdForBotId(botId), {
            strictRead: true,
          }),
        ).resolves.toEqual(expect.any(Number));
      } finally {
        rmSync(file, { force: true });
      }
      for (const text of [null, '{"version":1,"installedFrom":null}']) {
        if (text !== null) writeFileSync(file, text, { mode: 0o600 });
        expect(
          (await main().listInstalledFrom()).map((copy) => copy.botId),
        ).not.toContain(botId);
      }
    });

    it('a Bot shared from here is known as one the person has, though not as a copy', async () => {
      const botId = await newBot('Shared from here');
      const sharedBotId = randomUUID();
      await getBotSettingsStore().recordShare(botId, {
        sharedBotId,
        audience: 'organization',
        publishedContentHash: 'a'.repeat(64),
        externalId: null,
        publishedAt: '2026-12-09T00:00:00.000Z',
        includePlugins: true,
        includeRoutines: true,
        accountId: 'ann',
        pendingAudience: null,
        pendingInclude: null,
        pendingCreate: null,
      });
      expect(await main().listCloudBotIdsHere()).toContain(sharedBotId);
      expect(
        (await main().listInstalledFrom()).map((copy) => copy.botId),
      ).not.toContain(botId);
    });
  });
});

describe('What a shared Bot carries of its routines', () => {
  const BOT = RELEASE_HELPER.botId;
  const OTHER_BOT: BotId = 'bot_01m989c9m0zc6vwdz24r4730by';
  const VALUE = 'private value 7f3a';
  const EVERYTHING = { plugins: true, routines: true };
  type ChatAction = Extract<
    ScheduledActivity['action'],
    { type: 'app_advisor_prompt' }
  >;
  type WorkflowAction = Extract<
    ScheduledActivity['action'],
    { type: 'worktree_pipeline' }
  >;
  const once: ScheduledActivity['schedule'] = {
    kind: 'one_time',
    runAt: '2027-01-01T09:00:00.000Z',
    timezone: 'local',
  };
  const chat = (
    id: string,
    action: Partial<Omit<ChatAction, 'type'>> = {},
    over: Partial<ShareListedActivity> = {},
  ): ShareListedActivity => ({
    version: 1,
    id,
    name: id,
    enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
    action: {
      type: 'app_advisor_prompt',
      botId: BOT,
      prompt: `Do ${id}.`,
      ...action,
    },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    failureCount: 0,
    ...over,
  });
  const workflow = (
    id: string,
    action: Partial<WorkflowAction> = {},
    over: Partial<ShareListedActivity> = {},
  ): ShareListedActivity => ({
    ...chat(id),
    target: { kind: 'bot', botId: BOT },
    workflowText: DIGEST_WORKFLOW,
    workflowSchedule: { pipelineId: 'p-1', owner: false, agentOrigin: false },
    ...over,
    action: {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId: 'p-1',
      pipelineSource: 'user',
      inputs: { bot_id: BOT, topic: VALUE },
      ...action,
    },
  });
  const message = (
    botId: BotId,
    over: Partial<ShareListedActivity> = {},
  ): ShareListedActivity => ({
    ...chat('r', {}, over),
    action: {
      type: 'worktree_session_prompt',
      workspaceId: projectIdForBotId(botId),
      worktreeId: 'task-01',
      chatId: 'chat-01',
      prompt: VALUE,
    },
  });
  const messagePipeline: Partial<WorkflowAction> = {
    inputs: {
      bot_id: BOT,
      task_id: 'task-01',
      chat_id: 'chat-01',
      purpose: 'scheduled_send',
    },
  };
  const mentionsPlugin: Partial<ChatAction> = {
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
  };
  const share = (
    activities: readonly ShareListedActivity[],
    include: SharedBotInclude = EVERYTHING,
    over: Partial<BuildSharedBotDocumentDependencies> = {},
  ): Promise<BuiltSharedBotDocument> =>
    buildSharedBotDocument(BOT, include, {
      readBot: () => Promise.resolve(RELEASE_HELPER),
      readInstructions: () => Promise.resolve('Help.'),
      readPluginSelections: () =>
        Promise.resolve({ collectionIds: [], skillRefs: [], pluginRefs: [] }),
      readMarketplaces: () => Promise.resolve(null),
      listActivities: () => Promise.resolve(activities),
      checkInstallable: checkSharedBotDocumentInstallable,
      ...over,
    });
  const sentIds = ({ document }: BuiltSharedBotDocument): string[] =>
    document.routines.map((routine) => routine.id);
  const left = ({ excluded }: BuiltSharedBotDocument): string[] =>
    excluded.map((row) => `${row.label}: ${row.reason}`);
  const text = (html: string): string =>
    html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const agentLimits = {
    pipelineId: 'p-1',
    owner: true,
    agentOrigin: true,
    agentOriginScope: 'workflow',
  } as const;
  it.each<[string, ShareListedActivity, string | null]>([
    ['one that may only plan', chat('r', { planMode: true }), 'plan-only'],
    ['its own approvals', chat('r', { approvalMode: 'ask' }), 'approval-mode'],
    ['a plugin in the prompt', chat('r', mentionsPlugin), 'needs-plugin'],
    ['project work', chat('r', { workEntryId: 'w' }), 'project-target'],
    ['one behind a command', chat('r', {}, { ifCommand: 'x' }), 'if-command'],
    ['one that runs once', chat('r', {}, { schedule: once }), 'one-time'],
    ['a message to its chat', message(BOT), 'project-target'],
    ['a message sent once', message(BOT, { schedule: once }), 'one-time'],
    [
      'the message as a pipeline',
      workflow('r', messagePipeline),
      'project-target',
    ],
    [
      'the message as a pipeline, sent once',
      workflow('r', messagePipeline, { schedule: once }),
      'one-time',
    ],
    [
      'a workflow this account may not read',
      workflow('r', {}, { workflowText: undefined }),
      'workflow',
    ],
    [
      'a workflow that starts another Bot’s chat',
      workflow('r', {}, { target: { kind: 'bot', botId: OTHER_BOT } }),
      'workflow',
    ],
    [
      'a workflow run for another Bot',
      workflow('r', { inputs: { bot_id: OTHER_BOT } }),
      'workflow',
    ],
    [
      'a workflow behind a command',
      workflow('r', {}, { ifCommand: 'x' }),
      'if-command',
    ],
    [
      'a workflow that runs once',
      workflow('r', {}, { schedule: once }),
      'one-time',
    ],
    [
      'a project’s workflow',
      workflow('r', { pipelineSource: 'project' }),
      'workflow',
    ],
    [
      'a workflow file of a project',
      workflow('r', { projectPipelineFilename: 'digest.yml' }),
      'workflow',
    ],
    [
      'a team’s workflow',
      workflow('r', { sharedPipeline: { serverId: 's', remoteId: 'r' } }),
      'workflow',
    ],
    [
      'a workflow run in a project',
      workflow('r', { target: { kind: 'project' } }),
      'workflow',
    ],
    [
      'a workflow kept to an agent’s limits',
      workflow('r', {}, { workflowSchedule: agentLimits }),
      'agent-limits',
    ],
    [
      'a workflow whose limits are unknown',
      workflow('r', {}, { workflowSchedule: undefined }),
      'workflow',
    ],
    ['another Bot’s routine', chat('r', { botId: OTHER_BOT }), null],
    ['a message to another Bot', message(OTHER_BOT), null],
  ])('%s stays behind, listed with its reason', async (_name, one, reason) => {
    const built = await share([one, chat('stays-shared')]);
    expect(sentIds(built)).toEqual(['stays-shared']);
    expect(left(built)).toEqual(reason === null ? [] : [`r: ${reason}`]);
    expect(JSON.stringify(built)).not.toContain(VALUE);
  });

  it('a routine travels as its schedule, prompt and plugins; a workflow as its exact text, hash and input names', async () => {
    const built = await share([
      chat('chat', {
        planMode: false,
        sidebarGroupName: VALUE,
        sharedConnectionWrites: { [VALUE]: ['create_issue'] },
      }),
      workflow('flow'),
    ]);
    const { schedule } = chat('any');
    expect(built.document.routines).toEqual([
      {
        id: 'chat',
        name: 'chat',
        schedule,
        action: { kind: 'chat', prompt: 'Do chat.', plugins: [] },
      },
      {
        id: 'flow',
        name: 'flow',
        schedule,
        action: sharedWorkflowAction(DIGEST_WORKFLOW, ['topic']),
      },
    ]);
    expect(built.excluded).toEqual([]);
    expect(JSON.stringify(built.document)).not.toMatch(/p-1|private value/);
  });

  it('a routine another computer couldn’t add stays behind with the reason and takes none of the 20 places', async () => {
    const chats = Array.from({ length: 21 }, (_, index) =>
      chat(`r-${String(index + 3).padStart(2, '0')}`),
    );
    const built = await share([
      workflow(
        'r-01',
        {},
        { workflowText: DIGEST_WORKFLOW.replace('scope: global\n', '') },
      ),
      workflow('r-02', { inputs: { bot_id: BOT, region: VALUE } }),
      ...chats,
    ]);
    expect(sentIds(built)).toEqual(chats.slice(0, 20).map((one) => one.id));
    expect(
      built.excluded.map((row) => [row.label, row.reason, row.detail]),
    ).toEqual([
      ['r-01', 'not-installable', PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR],
      ['r-02', 'not-installable', SHARED_BOT_WORKFLOW_INPUT_NAME_MESSAGE],
      ['r-23', 'too-many', undefined],
    ]);
    expect(JSON.stringify(built)).not.toContain(VALUE);

    const described = (words: string): Partial<ShareListedActivity> => ({
      workflowText: `${DIGEST_WORKFLOW}description: ${words}\n`,
    });
    const tooLong = 'a'.repeat(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH);
    const large = described('\u3042'.repeat(1_000_000));
    const big = await share([
      workflow('a', {}, described(tooLong)),
      workflow('b', {}, large),
      workflow('c', {}, large),
      workflow('d', {}, large),
      chat('e'),
    ]);
    expect(sentIds(big)).toEqual(['b', 'c', 'e']);
    expect(big.excluded.map((row) => [row.label, row.detail])).toEqual([
      ['a', SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE],
      ['d', SHARED_BOT_TOO_LARGE_ERROR],
    ]);
  });

  it('a received Bot whose workflow text was changed, or whose routine never runs, is refused without repeating its name', async () => {
    const { document } = await share([chat('a'), workflow('b')]);
    const [first, second] = document.routines;
    if (first === undefined || second?.action.kind !== 'workflow')
      throw new Error('Not built.');
    const { pipeline } = second.action;
    const refusal = (
      routines: SharedBotDocument['routines'],
    ): ReturnType<typeof checkSharedBotDocumentInstallable> =>
      checkSharedBotDocumentInstallable({ ...document, routines });
    const rawPipeline = `${pipeline.rawPipeline}# edited\n`;
    const action = { ...second.action, pipeline: { ...pipeline, rawPipeline } };
    const changed = await refusal([first, { ...second, name: VALUE, action }]);
    expect(changed).toEqual({
      ok: false,
      error: `Routine 2: ${SHARED_BOT_WORKFLOW_HASH_MESSAGE}`,
      routineProblem: SHARED_BOT_WORKFLOW_HASH_MESSAGE,
    });
    const schedule = { ...first.schedule, expression: '0 9 31 2 *' };
    const never = await refusal([{ ...first, name: VALUE, schedule }]);
    if (never.ok) throw new Error('Accepted.');
    expect(never.error).toMatch(/^Routine 1: /);
    expect(JSON.stringify([changed, never])).not.toContain(VALUE);
  });

  it('the dialog lists exactly the plugins sent, a routine’s included, and hides them from session replay', async () => {
    const pick = (
      marketplaceId: string,
      pluginName: string,
    ): ChatTabPluginSelections['pluginRefs'][number] => ({
      marketplaceId,
      pluginName,
    });
    const activities = [
      chat('r', {
        pluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [
            pick('private', 'format'),
            pick('private', 'lint'),
            pick('folder', 'mine'),
          ],
        },
        plugins: [
          {
            type: 'claude_plugin',
            marketplace: { type: 'github', repo: 'acme/private' },
            plugin_name: 'stored',
          },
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
    ];
    const marketplaces = [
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
    ];
    const listed = async (
      include: SharedBotInclude,
    ): Promise<{ rows: string[]; left: string[] }> => {
      const built = await share(activities, include, {
        readPluginSelections: () =>
          Promise.resolve({
            collectionIds: [],
            skillRefs: [
              { sourceId: 'github:Acme:Skills', skillName: 'review' },
            ],
            pluginRefs: [
              pick('private', 'lint'),
              pick('builtin/app', 'docs'),
              pick('openai-curated', 'security'),
            ],
          }),
        readMarketplaces: () => Promise.resolve(marketplaces),
      });
      const html = renderToStaticMarkup(
        createElement(BotShareIncludedList, built),
      );
      const rows = [
        ...html.matchAll(
          /<li class="([^"]*)" data-testid="bot-share-plugin">(.*?)<\/li>/g,
        ),
      ];
      for (const [, classes] of rows)
        expect(classes?.split(' ')).toContain(REPLAY_BLOCK_CLASS);
      expect(
        html.includes('People who open this Bot can see these names'),
      ).toBe(rows.length > 0);
      const sent = new Set(
        [
          ...built.document.plugins,
          ...built.document.routines.flatMap(
            (routine) => sharedChat(routine).plugins,
          ),
        ].map((ref) => JSON.stringify(ref)),
      );
      expect(rows).toHaveLength(sent.size);
      return {
        rows: rows.map((row) => text(row[2] ?? '')).sort(),
        left: left(built),
      };
    };
    const own = [
      'docs Plugin Built in',
      'lint Plugin github.com/acme/private',
      'review Skill github.com/acme/skills',
      'security Plugin Codex catalog',
    ];
    const none = { rows: [], left: [] };
    expect(await listed(EVERYTHING)).toEqual({
      rows: [
        ...own,
        'format Plugin github.com/acme/private',
        'stored Plugin github.com/acme/private',
      ].sort(),
      left: ['mine: local-only', 'internal: local-only'],
    });
    expect(await listed({ plugins: true, routines: false })).toEqual({
      rows: own,
      left: [],
    });
    expect(await listed({ plugins: false, routines: true })).toEqual(none);
    expect(await listed({ plugins: false, routines: false })).toEqual(none);
  });

  it('a plugin travels at the commit the person has, which an older app is served without', async () => {
    const lint: ShareablePluginRef = {
      type: 'claude_plugin',
      marketplace: { type: 'github', repo: 'acme/tools' },
      plugin_name: 'lint',
    };
    const url = 'https://github.com/acme/lint';
    const catalog = catalogMarketplace(
      'acme',
      'https://github.com/acme/tools',
      ['lint'],
    );
    const at = async (
      commit: string,
      downloaded: { cachePath?: string } = { cachePath: '/tmp/cache/lint' },
    ): Promise<SharedBotDocument> => {
      const plugins = catalog.plugins.map((plugin) => ({
        ...plugin,
        ...downloaded,
        externalSource: { source: 'url', url },
        provenance: { sourceUrl: url, commit, installedAt: '' },
      }));
      const built = await share([], EVERYTHING, {
        readPluginSelections: () =>
          Promise.resolve({
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [{ marketplaceId: 'acme', pluginName: 'lint' }],
          }),
        readMarketplaces: () => Promise.resolve([{ ...catalog, plugins }]),
      });
      return built.document;
    };
    const revision = 'a'.repeat(40);
    const pinned = await at('A'.repeat(40));
    expect(pinned.plugins).toEqual([{ ...lint, revision }]);
    expect(sharedBotHash(await at('b'.repeat(40)))).not.toBe(
      sharedBotHash(pinned),
    );
    expect((await at(revision, {})).plugins).toEqual([lint]);

    expect(readSharedBotDocumentFor(pinned, 2)).toMatchObject({
      ok: true,
      projected: true,
      document: { plugins: [lint] },
    });
    expect(readSharedBotDocumentFor(pinned, 3)).toMatchObject({
      ok: true,
      projected: false,
      document: pinned,
    });
    const builtIn = { type: 'builtin', id: 'app' };
    for (const plugin of [
      { ...lint, revision: 'main' },
      { ...lint, marketplace: builtIn, revision },
    ])
      expect(
        validateSharedBotDocument({ ...pinned, plugins: [plugin] }).ok,
      ).toBe(false);

    const rows = renderToStaticMarkup(
      createElement(SharedBotPluginList, {
        plugins: [...pinned.plugins, { ...lint, plugin_name: 'docs' }],
        dataTestId: 'list',
        rowTestId: 'row',
      }),
    );
    expect(rows.match(/(?<="row-revision">)[^<]*/g)).toEqual(['aaaaaaa']);
    const { notInstalled } = SHARED_BOT_PREVIEW_COPY;
    const why = 'The reviewed version of this plugin could not be downloaded.';
    expect(notInstalled(['lint'], ['lint'])).toContain(why);
    expect(notInstalled(['lint'], [])).not.toContain(why);
  });

  it('Share and Add show each workflow’s steps, schedule and input names, and only chat routines can be turned on at once', async () => {
    const built = await share([chat('b'), workflow('a')]);
    const { document } = built;
    const row =
      'a Every Monday at 09:00 Uses: Start a chat, Send a message Inputs set by its creator: topic Show workflow';
    expect(botShareIncludedSummary(document)).toBe('2 routines');
    expect(botShareIncludedSummary({ ...document, routines: [] })).toBe(
      'Instructions only',
    );
    const shown = text(
      renderToStaticMarkup(createElement(BotShareIncludedList, built)),
    );
    expect(shown).toContain(row);
    expect(shown).toContain(
      'Values you set on a routine aren’t shared, only their names.',
    );
    const onlyChat = { ...document, routines: document.routines.slice(1) };
    expect(sharedBotNeedsReview(document)).toBe(true);
    expect(sharedBotNeedsReview(onlyChat)).toBe(false);

    const add = (routines: typeof document.routines): string =>
      renderToStaticMarkup(
        createElement(SharedBotTurnOnRoutines, {
          routines,
          checked: true,
          onCheckedChange: () => undefined,
        }),
      );
    const both = add(document.routines);
    expect(both.match(/(?<="shared-bot-turn-on-routine">)[^<]*/g)).toEqual([
      'b',
    ]);
    expect(text(both)).toContain(row);
    expect(text(both)).toContain('Each stays off until you review it.');
    expect(add(document.routines.slice(0, 1))).not.toContain('checkbox');
  });

  it('a workflow with a step the app can’t name lists no steps, rather than only those it knows', () => {
    const schedule = {
      kind: 'cron',
      expression: '0 9 31 * *',
      timezone: 'local',
    } as const;
    const uses = (steps: readonly string[], saved: boolean): string => {
      const lines = [
        'jobs:',
        '  one:',
        '    steps:',
        ...steps.map((step) => `      - uses: ${step}`),
      ];
      const rawPipeline = saved
        ? ['pipeline:', ...lines.map((line) => `  ${line}`)].join('\n')
        : lines.join('\n');
      const action = sharedWorkflowAction(rawPipeline);
      if (action.kind !== 'workflow') throw new Error('Not a workflow.');
      const html = renderToStaticMarkup(
        createElement(SharedBotWorkflowRoutineList, {
          routines: [{ id: 'r', name: 'One', schedule, action }],
          dataTestId: 'list',
          rowTestId: 'row',
        }),
      );
      return /Uses: [^<]*/.exec(html)?.[0] ?? '';
    };
    const allowed = Object.keys(SHARED_BOT_WORKFLOW_STEPS);
    for (const saved of [true, false]) {
      expect(uses(allowed, saved)).toBe(
        'Uses: Start a chat, Send a message, Run an agent prompt',
      );
      expect(uses([...allowed, 'builtin/shell'], saved)).toBe('');
    }
  });

  it('paths and addresses in the instructions or a routine are pointed out, and paths in the instructions block sharing', async () => {
    const { document } = await share([
      chat('a'),
      chat('b', { prompt: 'Read /Users/ada/n.md.\nMail ada@example.com.' }),
    ]);
    const screened = screenSharedBotContent(document);
    expect(screened.blocked).toEqual([]);
    expect(screened.warnings).toEqual([
      { part: { routine: 2, field: 'prompt' }, line: 1, kind: 'local-path' },
      { part: { routine: 2, field: 'prompt' }, line: 2, kind: 'email' },
    ]);

    const withPaths = {
      ...document,
      routines: [],
      instructions:
        '## Steps\n\nOpen /Users/ada/a.fig **first**.\nThen /Users/ada/b.fig.\nWrite /Users/ada/n.md.',
    };
    const problems = botShareProblems(screenSharedBotContent(withPaths));
    expect(problems.map((problem) => problem.where)).toEqual([
      'Line 3',
      'Line 4',
      'Line 5',
    ]);
    expect(botShareCanShare(problems)).toBe(false);
    expect(botShareCanShare([])).toBe(true);
    const shown = { document: withPaths, excluded: [], problems };
    const dialog = renderToStaticMarkup(createElement(BotShareContents, shown));
    expect(dialog.match(/data-testid="bot-share-problems"/g)).toHaveLength(1);
    expect(text(dialog)).toContain('3 problems to fix before sharing');
    const preview = renderToStaticMarkup(
      createElement(BotSharePreviewBody, shown),
    );
    expect(preview.match(/data-testid="bot-share-problem"/g)).toHaveLength(3);
    expect(preview).toContain('<strong>first</strong>');
    expect(preview).not.toContain('## Steps');
  });

  it('a long people list shows three rows and how many more', () => {
    expect(collapsePeopleRows(['a', 'b', 'c', 'd', 'e'])).toEqual({
      shown: ['a', 'b', 'c'],
      more: 2,
    });
    expect(collapsePeopleRows(['a', 'b', 'c', 'd']).more).toBe(0);
  });

  describe('stored as workflows on this computer', () => {
    useRealBots();
    beforeEach(() => {
      mainShare.bot = RELEASE_HELPER;
      mainShare.selections =
        normalizeBotSettings(undefined).definition.pluginSelections;
    });
    afterEach(() => {
      Object.assign(mainShare, { bot: null, selections: null });
      Object.assign(shareSchedules, {
        stored: null,
        all: [],
        context: undefined,
        allowed: new Set(),
        afterTargets: null,
        pipelineReads: [],
      });
    });

    const savePipeline = (content: Pipeline): string => {
      const saved = daemonDefinitionStore().saveStoredPipeline({
        name: content.name,
        description: '',
        icon: '',
        content,
      });
      if (!saved.success || !saved.data) throw new Error('Not saved.');
      return saved.data.id;
    };
    async function owned(
      native: ScheduledActivity,
      edit: (pipeline: Pipeline) => Pipeline = (pipeline) => pipeline,
      triggers?: readonly ChatAutomationTrigger[],
    ): Promise<{ activity: ScheduledActivity; pipelineId: string }> {
      const converted = chatAutomationToPipeline(
        native,
        triggers === undefined ? {} : { triggers },
      );
      const pipelineId = savePipeline(edit(converted.pipeline));
      await setUserPipelineOwnerAutomation(pipelineId, native.id);
      await updateUserPipelineMetadata(pipelineId, [
        chatPluginDefaultsPatch(converted.pluginDefaults ?? null),
      ]);
      const activity: ScheduledActivity = {
        ...native,
        executionContext: 'personal',
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId,
          pipelineSource: 'user',
          inputs: converted.inputs,
          ...(converted.modelAliasPreferences
            ? { modelAliasPreferences: converted.modelAliasPreferences }
            : {}),
        },
      };
      return { activity, pipelineId };
    }
    const shareStored = (
      stored: ScheduledActivity[],
      refused: readonly ScheduledActivity[] = [],
    ): Promise<BuiltSharedBotDocument> => {
      shareSchedules.stored = stored;
      shareSchedules.allowed = new Set(
        stored.filter((one) => !refused.includes(one)).map((one) => one.id),
      );
      return buildMainSharedBotDocument(BOT, EVERYTHING);
    };

    it('a chat routine shares as the chat routine it is, or stays behind for the same reason, naming no pipeline', async () => {
      const natives = [
        chat('a'),
        chat('b', {}, { ifCommand: 'true' }),
        chat('c', {}, { schedule: once }),
        chat('d', mentionsPlugin),
      ];
      const stored: Array<Awaited<ReturnType<typeof owned>>> = [];
      for (const native of natives) stored.push(await owned(native));
      const activities = stored.map((one) => one.activity);
      const shared = await shareStored(activities);
      const asChats = await share(natives);
      expect(shared.document.routines).toEqual(asChats.document.routines);
      expect(shared.excluded).toEqual(asChats.excluded);
      expect(sentIds(shared)).toEqual(['a']);
      for (const { pipelineId } of stored)
        expect(JSON.stringify(shared)).not.toContain(pipelineId);
      const edited = await owned(chat('a', { prompt: 'Do more.' }));
      const again = await shareStored([edited.activity]);
      expect(sharedChat(again.document.routines[0]).prompt).toBe('Do more.');
      expect(sharedBotHash(again.document)).not.toBe(
        sharedBotHash(shared.document),
      );
    });

    it('a workflow sends the text this account may read, once its author is known', async () => {
      const pipelineId = savePipeline(parsePipelineText(DIGEST_WORKFLOW));
      const runs = (id: string): ScheduledActivity => ({
        ...chat(id),
        executionContext: 'personal',
        action: workflow(id, { pipelineId }).action,
      });
      const mine = runs('mine');
      const theirs = runs('theirs');
      const shared = await shareStored([mine, theirs], [theirs]);
      const stored = getStoredPipelineBySource('user', pipelineId).data;
      if (stored?.rawContent === undefined) throw new Error('Not stored.');
      expect(shared.document.routines.map(({ action }) => action)).toEqual([
        sharedWorkflowAction(stored.rawContent),
      ]);
      expect(left(shared)).toEqual(['theirs: workflow']);
      expect(JSON.stringify(shared)).not.toContain(VALUE);
      recordUserPipelineMarkerUnconfirmed(pipelineId);
      expect(left(await shareStored([mine]))).toEqual(['mine: workflow']);
    });

    it('a routine edited by hand, run by another schedule, deleted, not readable or kept from running never shares as a chat', async () => {
      const edited = await owned(chat('edited'), (pipeline) => ({
        ...pipeline,
        description: 'Edited by hand.',
      }));
      const twice = await owned(chat('twice'));
      shareSchedules.all = [{ ...twice.activity, id: 'in another account' }];
      const deleted = await owned(chat('deleted'));
      const refused = await owned(chat('refused', { prompt: VALUE }));
      const agentAuthor = {
        chat: { projectId: 'p-1', worktreeId: 'w-1', chatId: 'c-1' },
        recordedAt: '2026-12-01T00:00:00.000Z',
      };
      const stopped = await owned(
        chat('stopped', {}, { agentAuthor }),
        undefined,
        ['workflow'],
      );
      shareSchedules.afterTargets = (): void => {
        daemonDefinitionStore().deleteStoredPipeline(deleted.pipelineId);
      };
      shareSchedules.context = 'org:6f1c2a5e-0b7d-4c1e-9a43-2f8d6b0c7e11';
      const shared = await shareStored(
        [edited, twice, deleted, refused, stopped].map((one) => one.activity),
        [refused.activity],
      );
      expect(shared.document.routines).toEqual([]);
      expect(left(shared).sort()).toEqual([
        'deleted: not-installable',
        'edited: not-installable',
        'refused: workflow',
        'stopped: agent-limits',
        'twice: not-installable',
      ]);
      expect(JSON.stringify(shared)).not.toContain(VALUE);
      expect(shareSchedules.pipelineReads).not.toContain(refused.pipelineId);
    });
  });

  it('a routine’s next run is the first minute that matches, across clock changes that cross midnight', () => {
    const table = `
      America/St_Johns    | 30 23 31 10 * | 2009-11-01T02:29 | 2009-11-01T03:00
      America/St_Johns    | 0 5 1 11 *    | 2009-11-01T02:30 | 2009-11-01T08:30
      America/Goose_Bay   | 30 23 6 11 *  | 2010-11-07T02:59 | 2010-11-07T03:30
      Antarctica/Casey    | 30 23 4 3 *   | 2010-03-04T14:30 | 2010-03-04T15:30
      America/Santiago    | 30 23 4 4 *   | 2026-04-05T02:30 | 2026-04-05T03:30
      America/Toronto     | 45 0 31 3 *   | 1919-03-30T12:00 | 1919-03-31T04:45
      Africa/Cairo        | 0 0 24 4 *    | 2026-04-22T22:00 | 2027-04-23T22:00
      Australia/Lord_Howe | 45 1 5 4 *    | 2026-04-04T14:45 | 2026-04-04T15:15
      Pacific/Apia        | 0 9 30 12 *   | 2011-12-29T20:00 | 2012-12-29T19:00
      America/New_York    | 30 1 1 11 *   | 2026-11-01T05:30 | 2026-11-01T06:30
      UTC                 | 0 0 30 2 *    | 2026-01-01T00:00 | never`
      .trim()
      .split('\n')
      .map((line) => line.split('|').map((cell) => cell.trim()));
    const script = `
      const { getNextCronRun } = await import(process.argv[1]);
      const runs = JSON.parse(process.argv[2]).map(([zone, cron, after]) => {
        process.env.TZ = zone;
        const next = getNextCronRun(cron, new Date(after + 'Z'));
        return next ? next.toISOString().slice(0, 16) : 'never';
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
    expect(runs).toEqual(table.map((row) => row[3]));
  });
});

describe('Installing the plugins and skills a share names', () => {
  const REPO = 'acme/release-tools';
  const SOURCE = { type: 'github', repo: REPO } as const;
  const SKILL = {
    type: 'skill',
    source: SOURCE,
    skill_name: 'release_notes',
  } as const;
  const PLUGIN = {
    type: 'claude_plugin',
    marketplace: SOURCE,
    plugin_name: 'changelog',
  } as const;
  const DYNAMIC = { ...PLUGIN, type: 'plugin' } as const;
  const KEY = `github:${REPO}:changelog`;
  const SELECTED = [{ marketplaceId: 'acme', pluginName: 'Changelog' }];
  const REFUSED = 'https://192.168.1.5/acme/plugins.git';
  const ALLOWED = 'https://140.82.112.3/acme/plugins.git';
  const REDIRECTING = 'https://140.82.112.4/acme/moved.git';
  const SOURCE_RULE =
    /^This plugin isn't installed\. Plugins from a share must come from a public https address/;

  type Handler = (event: object, ...args: unknown[]) => Promise<unknown>;
  interface World {
    readonly service: typeof PluginService;
    readonly templates: typeof TemplateImport;
    readonly authoring: typeof TemplateAuthoring;
    readonly automations: typeof AutomationInstall;
    readonly resolution: typeof PluginResolution;
    readonly resolver: typeof PluginResolver;
    readonly installer: typeof SkillInstaller;
    readonly port: typeof SharedImportPortModule;
    readonly writeRoute: PluginWriteRoute.DaemonPluginWriteRoute;
    readonly agentHost: typeof AgentSharingHost;
    readonly importAgent: Handler;
    readonly installPlugin: Handler;
  }
  const loaded: { world?: World } = {};
  const app = (): World => {
    if (loaded.world === undefined) throw new Error('Not loaded.');
    return loaded.world;
  };

  const clones: Array<readonly [url: string, strict: boolean]> = [];
  const codexCheckouts: Array<readonly [url: string, strict: boolean]> = [];
  let marketplaceTip = '';
  let marketplaceOffline = false;
  const fetches: Array<
    readonly [tool: 'claude' | 'codex', step: string, lfsOff: boolean]
  > = [];
  const savedAgents: unknown[] = [];
  let publicAgent: object | undefined;
  let agentReads = 0;
  let downloadSkill = (): Promise<Buffer> =>
    Promise.reject(new Error('offline'));
  let root = '';
  const home = {
    data: process.env.CANOPY_DATA_DIR,
    claude: process.env.CLAUDE_CONFIG_DIR,
  };
  const setHome = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const codexFolder = (): string => join(root, 'codex-shared-marketplaces');

  const replacing = (
    actual: object,
    entries: Readonly<Record<string, unknown>>,
  ): object =>
    new Proxy(actual, {
      get: (target, key): unknown =>
        typeof key === 'string' && Object.hasOwn(entries, key)
          ? entries[key]
          : Reflect.get(target, key),
    });

  beforeAll(() => {
    const CLIENT = '../../canopy-cloud/client';
    const HTTP = '../../lib/http';
    const GIT = '../../lib/git';
    const CLAUDE = '../../agents/claude-process-host-runner';
    const CODEX = '../../plugins/codex-marketplace-service';
    const DNS = 'node:dns/promises';
    const CODEX_RUNTIME = '../../codex/runtime-service';
    const SERVICE = '../../plugins/plugin-service';
    const AGENTS = '../../canopy-runtime/daemon-agent-definitions-route';
    forgetDoMock('../../plugins/shareable-plugin-resolution');
    jest.resetModules();
    jest.isolateModules(() => {
      const fake = (path: string, over: Record<string, unknown>): void => {
        jest.doMock(path, (): object =>
          replacing(jest.requireActual<object>(path), over),
        );
      };
      fake(CLIENT, {
        requestCanopyCloudPublicJson: (
          _path: string,
          init?: { headers?: Record<string, string> },
        ): Promise<unknown> => {
          agentReads += 1;
          const pins = init?.headers?.['X-Shared-Agent-Reader-Version'] === '2';
          const served: unknown = JSON.parse(
            JSON.stringify(publicAgent, (key, value: unknown) =>
              key === 'revision' && !pins ? undefined : value,
            ),
          );
          return Promise.resolve(served);
        },
      });
      fake(HTTP, { httpsGetBuffer: () => downloadSkill() });
      fake(GIT, {
        getHeadCommitSha: (directory: string) => {
          const head = join(directory, '.git', 'HEAD');
          return Promise.resolve(
            existsSync(head)
              ? readFileSync(head, 'utf8').trim()
              : 'a'.repeat(40),
          );
        },
        cloneRepo: (
          url: string,
          destination: string,
          options?: { followRedirects?: boolean },
        ) => {
          const strict = options?.followRedirects === false;
          const forCodex = destination.startsWith(codexFolder());
          (forCodex ? codexCheckouts : clones).push([url, strict]);
          if (
            (url === REDIRECTING && strict) ||
            (forCodex && marketplaceOffline)
          )
            return Promise.reject(
              new Error(
                `fatal: unable to access '${url}/': The requested URL returned error: 301`,
              ),
            );
          for (const folder of ['.claude-plugin', '.git'])
            mkdirSync(join(destination, folder), { recursive: true });
          if (forCodex)
            writeFileSync(join(destination, '.git', 'HEAD'), marketplaceTip);
          writeFileSync(
            join(destination, '.claude-plugin', 'plugin.json'),
            JSON.stringify({ name: 'Changelog' }),
          );
          return Promise.resolve();
        },
      });
      fake(CLAUDE, {
        runClaudeCliProcessOffMain: (options: {
          args: readonly string[];
          env?: Record<string, string | undefined>;
        }) => {
          const [command, kind, step = ''] = options.args;
          if (command === 'plugin' && kind === 'marketplace')
            fetches.push([
              'claude',
              step,
              options.env?.GIT_LFS_SKIP_SMUDGE === '1',
            ]);
          return Promise.resolve({});
        },
      });
      fake(CODEX, {
        addCodexMarketplace: (source: string) => {
          const own = source.startsWith(codexFolder());
          fetches.push(['codex', 'add', own]);
          return Promise.resolve(
            own
              ? {
                  accepted: true,
                  marketplaceName: 'changelog-tools',
                  installedRoot: source,
                }
              : { accepted: false },
          );
        },
        upgradeCodexMarketplace: () => {
          fetches.push(['codex', 'upgrade', false]);
          return Promise.resolve({ accepted: true });
        },
        listCodexPlugins: () => Promise.resolve({ marketplaces: [] }),
      });
      fake(DNS, {
        lookup: () => Promise.resolve([{ address: '140.82.112.3', family: 4 }]),
      });
      fake(CODEX_RUNTIME, {
        getCodexRuntimeService: (): never => {
          throw new Error('Codex is not installed here.');
        },
      });
      fake(AGENTS, {
        getDaemonAgentDefinitionsRoute: () => ({
          subscribeEvents: () => (): undefined => undefined,
          importPublic: (request: unknown): Promise<never> => {
            savedAgents.push(request);
            return Promise.reject(new Error('Saved nowhere.'));
          },
        }),
      });
      jest.doMock(SERVICE, (): object => {
        const actual = jest.requireActual<typeof PluginService>(SERVICE);
        const installPlugin: typeof actual.installPlugin = (
          id,
          name,
          url,
          options,
        ) =>
          actual.installPlugin(id, name, url, {
            ...options,
            skipRefresh: true,
          });
        return replacing(actual, {
          addMarketplace: async (repo: string): Promise<object> => {
            if (existsSync(join(root, 'checkout')))
              return actual.addMarketplace(repo);
            const cache = await actual.loadMarketplacesCacheOnly();
            const marketplace = cache.data?.marketplaces[0];
            return marketplace === undefined
              ? { success: false }
              : { success: true, data: { marketplace } };
          },
          loadMarketplaces: () => actual.loadMarketplacesCacheOnly(),
          installPlugin,
        });
      });
      jest
        .requireActual<typeof AgentModels>('../../ipc/agent-models')
        .registerAgentModelHandlers(() => null);
      jest
        .requireActual<typeof PluginHandlers>('../../plugins/plugin-handlers')
        .registerPluginHandlers();
      const { ipcMain } = jest.requireMock<{
        ipcMain: { handle: jest.Mock<void, [string, Handler]> };
      }>('electron');
      const handler = (channel: string): Handler => {
        const found = ipcMain.handle.mock.calls.findLast(
          ([name]) => name === channel,
        )?.[1];
        if (found === undefined) throw new Error(`No handler for ${channel}.`);
        return found;
      };
      loaded.world = {
        service: jest.requireMock<typeof PluginService>(SERVICE),
        templates: jest.requireActual<typeof TemplateImport>(
          '../../plugins/workspace-template-import',
        ),
        authoring: jest.requireActual<typeof TemplateAuthoring>(
          '../../plugins/workspace-template-authoring',
        ),
        automations: jest.requireActual<typeof AutomationInstall>(
          '../../automations/shared-automation-install',
        ),
        resolution: jest.requireActual<typeof PluginResolution>(
          '../../plugins/shareable-plugin-resolution',
        ),
        resolver: jest.requireActual<typeof PluginResolver>(
          '../../plugins/plugin-resolver',
        ),
        installer: jest.requireActual<typeof SkillInstaller>(
          '@canopy/core-runtime/node/catalog/skill-store/installer',
        ),
        port: jest.requireActual<typeof SharedImportPortModule>(
          '../../app-advisor/shared-import-port',
        ),
        writeRoute: jest.requireActual<typeof PluginWriteRoute>(
          '../../lib/daemon-plugin-write-route',
        ).daemonPluginWriteRoute,
        agentHost: jest.requireActual<typeof AgentSharingHost>(
          '../../canopy-runtime/daemon-agent-sharing-host',
        ),
        importAgent: handler('agents:import-public'),
        installPlugin: handler('plugins:install-plugin'),
      };
    });
    for (const path of [
      HTTP,
      GIT,
      CLAUDE,
      CODEX,
      DNS,
      CODEX_RUNTIME,
      SERVICE,
      AGENTS,
    ])
      forgetDoMock(path);
  }, 60_000);
  afterAll(() => {
    forgetDoMock('../../canopy-cloud/client');
    jest.resetModules();
    loaded.world = undefined;
  });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'share-install-')));
    process.env.CANOPY_DATA_DIR = root;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    for (const seen of [clones, codexCheckouts, fetches, savedAgents])
      seen.length = 0;
    marketplaceTip = 'b'.repeat(40);
    marketplaceOffline = false;
    agentReads = 0;
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    setHome('CANOPY_DATA_DIR', home.data);
    setHome('CLAUDE_CONFIG_DIR', home.claude);
  });

  const indexFile = (): string => join(root, 'plugin-cache-index.json');
  const indexSchema = z.looseObject({
    entries: z.record(
      z.string(),
      z.looseObject({
        cachePath: z.string(),
        provenance: z.looseObject({ commit: z.string().optional() }).optional(),
      }),
    ),
    shared: z.record(z.string(), z.looseObject({})).optional(),
  });
  const index = (): z.infer<typeof indexSchema> =>
    indexSchema.parse(
      existsSync(indexFile())
        ? JSON.parse(readFileSync(indexFile(), 'utf8'))
        : { entries: {} },
    );
  const copies = (): string[] =>
    existsSync(join(root, 'plugin-cache'))
      ? readdirSync(join(root, 'plugin-cache'))
      : [];
  const loseCopy = (): void =>
    rmSync(join(root, 'plugin-cache'), { recursive: true, force: true });
  const freshComputer = (): void => {
    loseCopy();
    rmSync(indexFile(), { force: true });
    rmSync(join(root, 'plugins-cache.json'), { force: true });
    clones.length = 0;
  };

  const list = (
    url: string,
    hostedIn?: string,
    names = ['Changelog'],
  ): void => {
    const codex = join(root, 'marketplace', 'codex');
    mkdirSync(codex, { recursive: true });
    const marketplace = catalogMarketplace(
      'acme',
      `https://github.com/${REPO}`,
      names,
      {},
      ['claude', 'codex'],
    );
    const externalSource = { source: 'github', url };
    const plugins = marketplace.plugins.map((plugin) => {
      const { claude } = plugin.facets;
      return hostedIn === undefined
        ? {
            ...plugin,
            sourcePath: '',
            externalSource,
            facets: {
              claude: { ...claude, externalSource },
              codex: { ...plugin.facets.codex, installLocation: codex },
            },
          }
        : {
            ...plugin,
            facets: { claude: { ...claude, installLocation: hostedIn } },
          };
    });
    writeFileSync(
      join(root, 'plugins-cache.json'),
      JSON.stringify({
        version: 2,
        lastRefreshed: '2026-12-11T00:00:00.000Z',
        marketplaces: [{ ...marketplace, plugins }],
      }),
    );
  };
  const checkout = (
    ...plugins: ReadonlyArray<{ name: string; source: object }>
  ): void => {
    const installLocation = join(root, 'checkout');
    mkdirSync(join(installLocation, '.claude-plugin'), { recursive: true });
    mkdirSync(join(root, 'claude', 'plugins'), { recursive: true });
    writeFileSync(
      join(installLocation, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ name: 'acme', plugins }),
    );
    writeFileSync(
      join(root, 'claude', 'plugins', 'known_marketplaces.json'),
      JSON.stringify({
        acme: {
          source: { source: 'github', repo: REPO },
          installLocation,
          lastUpdated: '2026-12-11T00:00:00.000Z',
        },
      }),
    );
  };
  const at = (name: string, url: string): { name: string; source: object } => ({
    name,
    source: { source: 'url', url },
  });
  const stored = async (): Promise<PluginsCache> => {
    const { data } = await app().service.loadMarketplacesCacheOnly();
    if (data === undefined) throw new Error('No catalog.');
    return data;
  };
  const onlyPlugin = async (): Promise<{
    marketplace: MarketplaceInfo;
    plugin: PluginInfo;
  }> => {
    const [marketplace] = (await stored()).marketplaces;
    const plugin = marketplace?.plugins[0];
    if (!marketplace || !plugin) throw new Error('Not in the catalog.');
    return { marketplace, plugin };
  };

  const startChat = async (warnings: string[] = []): Promise<boolean> => {
    const { marketplace, plugin: first } = await onlyPlugin();
    const plugin =
      marketplace.plugins.find(({ name }) => name === 'Changelog') ?? first;
    const path = await app().resolver.resolvePluginInfoPath(
      plugin,
      marketplace,
      warnings,
      true,
      'claude',
    );
    return path !== null;
  };
  const installFromCustomize = (url: string): Promise<unknown> => {
    jest
      .spyOn(app().writeRoute, 'installExternal')
      .mockImplementationOnce(async (_request, inProcess) => ({
        routed: false,
        result: await inProcess({ daemonDeclined: true }),
      }));
    return app().installPlugin({ sender: { id: 1 } }, 'acme', 'Changelog', url);
  };
  const mainPort = (
    options: { organizationRequired?: true } = {},
  ): SharedImportPort =>
    app().port.mainSharedImportPort({ remote: false, ...options });
  const windowPort = (): SharedImportPort => {
    const port = mainPort();
    return {
      ...port,
      plugins: {
        ...port.plugins,
        installSharedPlugin: async (ref, marketplaceId, name, url) => {
          const answer = await app().installPlugin(
            { sender: { id: 1 } },
            marketplaceId,
            name,
            url,
            undefined,
            ref,
          );
          return isRecord(answer) && answer.success === true
            ? { success: true }
            : {
                success: false,
                error: isRecord(answer) ? String(answer.error) : 'No result.',
              };
        },
      },
    };
  };
  const importTemplate = (
    ...plugins: readonly PinnedShareablePluginRef[]
  ): Promise<TemplateImport.ResolvedDesktopWorkspaceTemplate> =>
    app().templates.resolveDesktopWorkspaceTemplate(templateOf(plugins));
  const addAgent = async (
    installMissing: boolean,
    plugins: readonly PinnedShareablePluginRef[] = [DYNAMIC],
    link: {
      readonly contentHash?: string;
      readonly served?: readonly object[];
      readonly rendererSends?: readonly object[];
    } = {},
  ): Promise<void> => {
    const agent = {
      version: 1,
      id: 'agent_model_releases',
      name: 'Releases',
      baseModel: 'default',
      instructions: 'Help with releases.',
    };
    const contentHash = 'a'.repeat(64);
    publicAgent = {
      entity: 'agent',
      externalId: 'agent-1',
      agent: { ...agent, plugins: link.served ?? plugins },
      contentHash: link.contentHash ?? contentHash,
    };
    const unpinned = plugins.map((ref) =>
      'revision' in ref ? normalizeShareablePluginRef(ref) : ref,
    );
    const answer = await app()
      .importAgent(
        { sender: { id: 1 } },
        {
          externalId: 'agent-1',
          contentHash,
          installMissing,
          agent: { ...agent, plugins: link.rendererSends ?? unpinned },
        },
      )
      .then(
        () => 'saved',
        (error: unknown) => String(error),
      );
    if (!answer.includes('Saved nowhere.')) throw new Error(answer);
  };
  const refusalOf = (work: Promise<unknown>): Promise<string> =>
    work.then(
      () => 'not refused',
      (error: unknown) =>
        error instanceof Error ? error.message : String(error),
    );

  type Start = (ref: PinnedShareablePluginRef) => Promise<unknown>;
  const addBot: Start = async (ref) => {
    const [result] = await app().templates.prepareDesktopWorkspaceTemplateRefs([
      ref,
    ]);
    if (result?.outcome === 'failed') throw new Error(result.reason);
  };
  const openPluginLink: Start = (ref) =>
    installSharedPluginRefWithOutcome(windowPort(), ref);

  describe('from its marketplace', () => {
    const useTemplate: Start = async (ref) => {
      const { unresolvedRefs } = await importTemplate(ref);
      if (unresolvedRefs.length > 0) throw new Error('unresolved');
    };
    const installCollection: Start = async () => {
      const { failures } = await resolveSharedCollectionImport(windowPort(), {
        collection: {
          version: 1,
          name: 'Kit',
          description: '',
          items: [PLUGIN],
        },
        customSkills: [],
      });
      if (failures[0]) throw new Error(failures[0].message);
    };
    const askAppAdvisor: Start = () =>
      importSharedMarketplacePlugin(mainPort(), SOURCE, 'Changelog');

    it.each([
      ['a shared Bot', addBot, /^install_failed$/],
      ['a project template', useTemplate, /^unresolved$/],
      ['a plugin link', openPluginLink, SOURCE_RULE],
      ['a Collection', installCollection, SOURCE_RULE],
      ['App Advisor', askAppAdvisor, SOURCE_RULE],
    ] as const)(
      '%s downloads a plugin only from a public https address, and so does every later chat',
      async (_name, start, refusal) => {
        for (const url of [
          'http://github.com/acme/plugins.git',
          'https://ada:s3cret@github.com/acme/plugins.git',
          'ssh://git@github.com/acme/plugins.git',
          'file:///tmp/plugins',
          REFUSED,
        ]) {
          list(url);
          const refused = await refusalOf(start(DYNAMIC));
          expect(refused).toMatch(refusal);
          expect(refused).not.toMatch(/ada|s3cret|192\.168|acme\/plugins/);
          expect(await startChat()).toBe(false);
        }
        expect(clones).toEqual([]);
        list(REDIRECTING);
        expect(await refusalOf(start(DYNAMIC))).toMatch(refusal);
        expect(clones).toEqual([[REDIRECTING, true]]);
        expect(index().shared).toEqual({ [KEY]: { refused: true } });

        freshComputer();
        list(ALLOWED);
        await start(DYNAMIC);
        expect(index().shared).toEqual({ [KEY]: {} });
        loseCopy();
        expect(await startChat()).toBe(true);
        expect(clones).toEqual([
          [ALLOWED, true],
          [ALLOWED, true],
        ]);
      },
    );

    it('the person’s own plugins are theirs: any address, never replaced by a share, and restored when lost', async () => {
      list(REFUSED);
      expect(await startChat()).toBe(true);
      freshComputer();
      list(REFUSED);
      expect(await refusalOf(addBot(DYNAMIC))).toBe('install_failed');
      expect(await installFromCustomize(REFUSED)).toMatchObject({
        success: true,
      });
      await addBot(DYNAMIC);
      expect(await openPluginLink(DYNAMIC)).toMatchObject({
        outcome: 'already-available',
      });
      expect((await importTemplate(DYNAMIC)).selections.pluginRefs).toEqual(
        SELECTED,
      );
      expect(clones).toEqual([[REFUSED, false]]);
      loseCopy();
      expect(await startChat()).toBe(true);
      freshComputer();
      list(REFUSED);
      await importSharedMarketplacePlugin(
        mainPort({ organizationRequired: true }),
        SOURCE,
        'Changelog',
      );
      expect(clones).toEqual([[REFUSED, false]]);
      expect(index().shared ?? {}).toEqual({});
    });

    it('a shared plugin’s name spelled with spaces is still held to the rule', async () => {
      list(REFUSED);
      const { selections } = await importTemplate({
        ...DYNAMIC,
        plugin_name: ' changelog ',
      });
      expect(selections.pluginRefs).toEqual([]);
      expect(await startChat()).toBe(false);
      expect(clones).toEqual([]);
    });

    it('a plugin its marketplace hosts needs its folder, and is held to the rule once it moves to an address', async () => {
      const gone = join(root, 'gone');
      list(REFUSED, gone);
      expect(await refusalOf(addBot(DYNAMIC))).toBe('not_found');
      expect(await refusalOf(openPluginLink(DYNAMIC))).toBe(
        "This plugin isn't installed. Its marketplace doesn't have the plugin's files.",
      );
      expect((await importTemplate(DYNAMIC)).selections.pluginRefs).toEqual([]);
      freshComputer();
      list(REFUSED, root);
      await addBot(DYNAMIC);
      expect((await importTemplate(DYNAMIC)).selections.pluginRefs).toEqual(
        SELECTED,
      );
      expect(
        await refusalOf(addBot({ ...DYNAMIC, revision: 'a'.repeat(40) })),
      ).toBe('revision_unavailable');
      list(REFUSED);
      expect(await startChat()).toBe(false);
      for (const start of [openPluginLink, askAppAdvisor]) {
        freshComputer();
        list(REFUSED, root);
        await start(DYNAMIC);
        list(REFUSED);
        expect(await startChat()).toBe(false);
      }
      expect(clones).toEqual([]);
    });

    it('keeps in Codex a marketplace a share named, which Codex would download again', async () => {
      const codexHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = root;
      try {
        list(ALLOWED);
        writeFileSync(
          join(root, 'config.toml'),
          `[marketplaces.acme]\nsource_type = "git"\nsource = "https://github.com/${REPO}.git"\n`,
        );
        const { service } = app();
        const refusal = (
          providers?: PluginProvider[],
        ): Promise<string | undefined> =>
          service.codexPinnedRemoveRefusal('acme', providers);
        expect(await refusal()).toBeUndefined();
        await addBot(DYNAMIC);
        expect(await refusal(['claude'])).toBeUndefined();
        const error = await refusal();
        expect(error).toEqual(expect.any(String));
        expect(await service.removeMarketplace('acme')).toEqual({
          success: false,
          error,
        });
      } finally {
        setHome('CODEX_HOME', codexHome);
      }
    });

    it('a plugin listed by GitHub repository comes from github.com; a name GitHub could not have is never fetched', async () => {
      const listed = (repo: string): void =>
        checkout({ name: 'Changelog', source: { source: 'github', repo } });
      listed('acme/changelog');
      await useTemplate(DYNAMIC);
      expect(clones).toEqual([['https://github.com/acme/changelog', true]]);
      for (const repo of [
        'acme/../../../etc',
        '-acme/changelog',
        'user:token@host/changelog',
        'evil.example/changelog',
        'acme/changelog?x#y',
        'git@github.com:acme/changelog',
      ]) {
        freshComputer();
        listed(repo);
        expect(await refusalOf(useTemplate(DYNAMIC))).toBe('unresolved');
        expect(
          app().resolution.uninstallablePluginRefs([DYNAMIC], {
            skills: [],
            marketplaces: (await stored()).marketplaces,
          }),
        ).toEqual([getShareablePluginRefKey(DYNAMIC)]);
        expect(clones).toEqual([]);
      }
    });

    it('a share that names another plugin than the one it installs is refused, with nothing recorded', async () => {
      list(ALLOWED);
      for (const ref of [
        { ...DYNAMIC, plugin_name: 'notes' },
        { ...SKILL, skill_name: 'changelog' },
      ] as const)
        expect(
          await windowPort().plugins.installSharedPlugin(
            ref,
            'acme',
            'Changelog',
            ALLOWED,
          ),
        ).toEqual({
          success: false,
          error:
            "This plugin isn't installed. Its marketplace doesn't list the plugin the share names.",
        });
      expect(clones).toEqual([]);
      expect(index().shared ?? {}).toEqual({});
    });

    it('a refused plugin keeps an Agent from being added; one added without installs is still held to the rule', async () => {
      list(REFUSED);
      await addAgent(false);
      expect(savedAgents).toMatchObject([
        { resolvedPluginSelections: { pluginRefs: SELECTED } },
      ]);
      expect(await startChat()).toBe(false);
      expect(await refusalOf(addAgent(true))).toContain(
        'references unavailable skill or plugin',
      );
      expect(savedAgents).toHaveLength(1);
      expect(clones).toEqual([]);
    });

    it('a damaged record holds every automatic download to the rule; imports at once keep each other’s records, and one that can’t be recorded stops', async () => {
      const record = app().service.recordSharedPluginRefs;
      list(REFUSED);
      writeFileSync(indexFile(), '{');
      expect(await startChat()).toBe(false);
      const other = {
        cachePath: join(root, 'plugin-cache', 'other'),
        sourceUrl: 'https://github.com/acme/other.git',
        cachedAt: '',
      };
      writeFileSync(
        indexFile(),
        JSON.stringify({ version: 1, entries: { other }, shared: 5 }),
      );
      await Promise.all([
        record([DYNAMIC], { refused: true }),
        record([{ ...DYNAMIC, plugin_name: 'Other' }]),
        record([DYNAMIC]),
      ]);
      expect(index()).toMatchObject({
        entries: { other },
        shared: { [KEY]: { refused: true }, [`github:${REPO}:other`]: {} },
        sharedUnknown: true,
      });
      rmSync(indexFile());
      mkdirSync(indexFile());
      await expect(importTemplate(DYNAMIC)).rejects.toThrow();
      expect(clones).toEqual([]);
    });

    it('Claude fetches a marketplace a share named with Git LFS off, and Codex gets only Canopy’s own checkout of it', async () => {
      const URL = `https://github.com/${REPO}`;
      const fetched = async (
        step: () => Promise<unknown>,
      ): Promise<string[]> => {
        fetches.length = 0;
        await step();
        return fetches
          .map(([tool, name, safe]) => `${tool} ${name}${safe ? '' : ' open'}`)
          .sort();
      };
      const add = (ref?: ShareablePluginRef, repo = REPO): Promise<unknown> =>
        ref === undefined
          ? app().service.addMarketplace(repo)
          : windowPort().plugins.addMarketplace(repo, ref);
      const update = async (): Promise<unknown> =>
        app().service.updateMarketplace((await onlyPlugin()).marketplace.id);
      const codexReads = (): string => {
        const [folder, ...others] = readdirSync(codexFolder());
        expect(others).toEqual([]);
        return readFileSync(
          join(codexFolder(), folder ?? '', '.git', 'HEAD'),
          'utf8',
        );
      };
      checkout(at('Changelog', ALLOWED));
      expect(await fetched(() => add())).toEqual([
        'claude add open',
        'codex add open',
      ]);
      freshComputer();
      expect(await fetched(() => add(DYNAMIC))).toEqual([
        'claude add',
        'codex add',
      ]);
      marketplaceTip = 'c'.repeat(40);
      expect(await fetched(update)).toEqual(['claude update', 'codex add']);
      expect(codexCheckouts).toEqual([
        [URL, true],
        [URL, true],
      ]);
      expect(codexReads()).toBe(marketplaceTip);
      marketplaceTip = 'd'.repeat(40);
      marketplaceOffline = true;
      expect(await fetched(update)).toEqual(['claude update', 'codex add']);
      marketplaceOffline = false;
      expect(codexReads()).toBe('c'.repeat(40));
      freshComputer();
      const suffixed = {
        ...DYNAMIC,
        marketplace: { type: 'github', repo: `${REPO}.git` },
      } as const;
      expect(await fetched(() => add(suffixed, `${REPO}.git`))).toEqual([
        'claude add',
        'codex add',
      ]);
      expect(codexReads()).toBe('d'.repeat(40));
      expect(await fetched(() => add(DYNAMIC, 'acme/other'))).toEqual([]);
      writeFileSync(indexFile(), '{');
      expect(await fetched(update)).toEqual(['claude update']);
      rmSync(indexFile());
      for (const step of await fetched(update)) expect(step).toMatch(/ open$/);
    });
  });

  describe('by the name its marketplace lists', () => {
    const listed = { ...DYNAMIC, plugin_name: 'changelog-tools' } as const;

    it('every share finds an installed plugin by its listed name, and an older share by its own name', async () => {
      const { computePluginShareableRef, ownShareRefKeys } =
        await import('@canopy/execution-engine/plugin-refs');
      const { resolvePortableEnableRefFromDataRoot } =
        await import('@canopy/core-runtime/node/catalog/plugin-read-storage');
      const { readDaemonHookDiskCatalogSummary } =
        await import('@canopy/core-runtime/node/initiated-work/daemon-hook-catalog');
      const { convertLocalCollectionToEditable } =
        await import('@canopy/desktop-shared/collections/shared-collection-payload');
      checkout(at('changelog-tools', ALLOWED));
      for (const ref of [listed, DYNAMIC, PLUGIN]) {
        const imported = await importTemplate(ref);
        expect(imported.selections.pluginRefs).toEqual(SELECTED);
      }
      clones.length = 0;
      for (const ref of [listed, DYNAMIC, PLUGIN]) {
        expect(await openPluginLink(ref)).toMatchObject({
          outcome: 'already-available',
        });
        const resolved = await resolvePortableRefsFromDataRoot(root, {
          refs: [ref],
        });
        expect(resolved.selections.pluginRefs).toEqual(SELECTED);
      }
      expect(clones).toEqual([]);

      const { marketplace, plugin } = await onlyPlugin();
      const built = computePluginShareableRef(plugin, marketplace);
      expect(built).toMatchObject({ plugin_name: 'changelog-tools' });
      const portable = await resolvePortableEnableRefFromDataRoot(root, {
        enableRef: {
          kind: 'plugin',
          marketplaceId: 'acme',
          pluginName: 'Changelog',
        },
      });
      expect(portable.ref).toEqual(built);
      const collection = convertLocalCollectionToEditable({
        config: {
          id: 'c1',
          name: 'Release',
          description: '',
          skills: [],
          plugins: SELECTED,
          mcpServers: [],
          updatedAt: '',
        },
        installedSkills: [],
        marketplaces: [marketplace],
      });
      expect(collection.editable.items).toMatchObject([
        { kind: 'external_plugin', pluginName: 'changelog-tools' },
      ]);
      const hooks = await readDaemonHookDiskCatalogSummary(root);
      expect(hooks.marketplaces[0]?.plugins.map(({ name }) => name)).toEqual([
        'Changelog',
        'changelog-tools',
      ]);
      const named = { ...plugin, name: 'changelog', facets: {} };
      delete named.provenance;
      const olderKey = getShareablePluginRefKey(DYNAMIC);
      expect(ownShareRefKeys(plugin, marketplace)).toContain(olderKey);
      expect(
        ownShareRefKeys(plugin, { ...marketplace, plugins: [plugin, named] }),
      ).not.toContain(olderKey);

      freshComputer();
      if (!built) throw new Error('Not shareable.');
      await addAgent(true, [built]);
      expect(savedAgents).toMatchObject([
        { resolvedPluginSelections: { pluginRefs: SELECTED } },
      ]);
      expect(clones).toEqual([[ALLOWED, true]]);
    });

    it('a plugin a share named stays held to the rule when its address changes or another takes its name', async () => {
      for (const [install, next] of [
        [
          (): Promise<unknown> => addBot(listed),
          [at('changelog-tools', REFUSED)],
        ],
        [
          (): Promise<TemplateImport.ResolvedDesktopWorkspaceTemplate> =>
            importTemplate(listed),
          [at('changelog-tools', ALLOWED), at('Changelog', REFUSED)],
        ],
        [
          async (): Promise<void> => {
            await app().service.addMarketplace(REPO);
            await app().service.installPlugin(
              'acme',
              'changelog-tools',
              ALLOWED,
            );
            await app().service.recordSharedPluginRefs([listed]);
          },
          [at('changelog-tools', REFUSED)],
        ],
      ] as const) {
        freshComputer();
        checkout(at('changelog-tools', ALLOWED));
        await install();
        clones.length = 0;
        checkout(...next);
        await app().service.addMarketplace(REPO);
        loseCopy();
        expect(await startChat()).toBe(false);
        expect(clones).toEqual([]);
      }
      freshComputer();
      checkout(at('changelog-tools', ALLOWED));
      await addBot(listed);
      checkout(at('changelog-tools', REFUSED));
      expect(await refusalOf(addBot(DYNAMIC))).toBe('install_failed');
      expect(await app().service.readRefusedSharedPlugins()).toEqual(
        new Set([`github:${REPO}:changelog-tools`]),
      );
    });

    it('a refused plugin is not selected by either name, nor replaced by another that calls itself that', async () => {
      const marketplace = catalogMarketplace(
        'acme',
        `https://github.com/${REPO}`,
        ['Changelog'],
        {},
        ['claude', 'codex'],
      );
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
      const selected = async (
        ref: ShareablePluginRef,
        plugins: PluginInfo[],
      ): Promise<string | null> => {
        const { resolution, service } = app();
        const catalog = await resolution.importablePluginCatalog(
          [ref],
          { skills: [], marketplaces: [{ ...marketplace, plugins }] },
          await service.readRefusedSharedPlugins(),
        );
        const match = resolution.matchShareablePluginRef(ref, catalog);
        return match.matchState === 'matched' &&
          match.selection.kind === 'plugin'
          ? match.selection.pluginName
          : null;
      };
      const lost = row('changelog-tools');
      const impostor = row('notes', {
        name: 'changelog-tools',
        cachePath: root,
      });
      for (const ref of [listed, DYNAMIC])
        expect(await selected(ref, lost)).toBe('Changelog');
      expect(await selected(listed, [...impostor, ...lost])).toBe('Changelog');
      await app().service.recordSharedPluginRefs([listed], { refused: true });
      for (const ref of [listed, DYNAMIC]) {
        expect(await selected(ref, lost)).toBeNull();
        expect(
          await selected(ref, row('changelog-tools', { cachePath: root })),
        ).toBe('Changelog');
      }
      expect(await selected(listed, [...impostor, ...lost])).toBeNull();
    });

    it('Codex’s official catalog is one catalog under any of its names, for a match and for a refusal', async () => {
      const { resolution, service } = app();
      const linear = (id: string): ShareablePluginRef => ({
        type: 'codex_plugin',
        marketplace: { type: 'codex-builtin', id },
        plugin_name: 'linear',
      });
      const catalog = (
        id: string,
        sourceUrl = id,
      ): PluginResolution.ShareablePluginCatalog => ({
        skills: [],
        marketplaces: [
          catalogMarketplace(
            id,
            sourceUrl,
            ['linear'],
            { sourceType: 'codex' },
            ['codex'],
          ),
        ],
      });
      for (const [shared, here] of [
        ['openai-curated', 'openai-api-curated'],
        ['openai-curated-remote', 'openai-curated'],
        ['openai-api-curated', 'openai-curated-remote'],
      ] as const) {
        expect(
          resolution.matchShareablePluginRef(linear(shared), catalog(here)),
        ).toMatchObject({ selection: { marketplaceId: here } });
        for (const other of [
          catalog('openai-curated-plugins'),
          catalog(here, 'https://github.com/someone/plugins'),
          catalog(shared, 'https://github.com/someone/plugins'),
        ])
          expect(
            resolution.matchShareablePluginRef(linear(shared), other),
          ).toMatchObject({ matchState: 'unmatched' });
      }
      const shared = linear('openai-curated');
      await service.recordSharedPluginRefs([shared], { refused: true });
      const here = catalog('openai-api-curated');
      for (const marketplace of here.marketplaces)
        for (const plugin of marketplace.plugins)
          plugin.externalSource = { source: 'url', url: REFUSED };
      const importable = await resolution.importablePluginCatalog(
        [shared],
        here,
        await service.readRefusedSharedPlugins(),
      );
      expect(
        resolution.matchShareablePluginRef(shared, importable),
      ).toMatchObject({ matchState: 'unmatched' });
      expect(
        resolution.uninstallablePluginRefs([shared, DYNAMIC], importable),
      ).toEqual([getShareablePluginRefKey(shared)]);
    });
  });

  describe('with its skills', () => {
    type Dependencies = NonNullable<
      Parameters<typeof TemplateImport.prepareDesktopWorkspaceTemplateRefs>[1]
    >;
    function installers(
      over: Partial<Dependencies> = {},
      externalSource: unknown = { source: 'url', url: ALLOWED },
    ): { asked: string[]; dependencies: Dependencies } {
      const asked: string[] = [];
      return {
        asked,
        dependencies: {
          recordShared: (_refs, options) => {
            if (options?.refused === true) asked.push('refused');
            return Promise.resolve();
          },
          installSkills: (repo, names, options) => {
            asked.push(
              `skills ${names.join()}${options?.keepExisting ? ' keep' : ''}`,
            );
            return Promise.resolve(
              repo === 'acme/broken'
                ? { success: false, error: 'offline' }
                : {
                    success: true,
                    data: names.map((name) => ({
                      name,
                      outcome: name === 'twice' ? 'ambiguous' : 'installed',
                    })),
                  },
            );
          },
          addMarketplace: (repo) => {
            asked.push(`marketplace ${repo}`);
            const marketplace = {
              id: 'acme',
              sourceUrl: `https://github.com/${repo}`,
              plugins: [{ name: 'Changelog', externalSource }],
            };
            return Promise.resolve({ success: true, data: { marketplace } });
          },
          installPlugin: (_id, name) => {
            asked.push(`plugin ${name}`);
            return Promise.resolve({ success: true });
          },
          ...over,
        },
      };
    }
    const outcomes = (
      refs: readonly ShareablePluginRef[],
      dependencies: Dependencies,
    ): Promise<string[]> =>
      app()
        .templates.prepareDesktopWorkspaceTemplateRefs(refs, dependencies, {
          keepExistingSkills: true,
        })
        .then((results) =>
          results.map((result) =>
            result.outcome === 'failed' ? result.reason : result.outcome,
          ),
        );

    it('installs only what was approved, and says why something wasn’t', async () => {
      const elsewhere = (repo: string): ShareablePluginRef[] => [
        { ...PLUGIN, marketplace: { type: 'github', repo } },
        { ...SKILL, source: { type: 'github', repo } },
      ];
      const marketplace = `marketplace ${REPO}`;
      const skill = 'skills release_notes keep';
      const unsupported = ['unsupported_source', 'unsupported_source'];
      for (const [refs, expected, asks] of [
        [[SKILL], ['installed'], [skill]],
        [
          [SKILL, PLUGIN],
          ['installed', 'installed'],
          [marketplace, 'plugin Changelog', skill],
        ],
        [
          [{ ...SKILL, skill_name: 'twice' }],
          ['ambiguous'],
          ['skills twice keep'],
        ],
        [[{ ...PLUGIN, plugin_name: 'gone' }], ['not_offered'], [marketplace]],
        [elsewhere('x@10.0.0.5:foo/bar'), unsupported, []],
        [elsewhere('~/plugins'), unsupported, []],
        [elsewhere('acme/..'), unsupported, []],
        [elsewhere('-o/x'), unsupported, []],
      ] as const) {
        const { asked, dependencies } = installers();
        expect(await outcomes(refs, dependencies)).toEqual(expected);
        expect(asked.sort()).toEqual([...asks].sort());
      }
      const { asked, dependencies } = installers();
      const broken = elsewhere('acme/broken').slice(1);
      const error: unknown = await outcomes(
        [...broken, SKILL, PLUGIN],
        dependencies,
      ).catch((thrown: unknown) => thrown);
      if (!(error instanceof app().templates.SharedRefInstallError))
        throw new Error('Not rejected with outcomes.');
      expect(error.outcomes).toMatchObject([
        { outcome: 'failed', reason: 'install_failed' },
        { outcome: 'installed' },
        { outcome: 'installed' },
      ]);
      expect(asked).toContain('plugin Changelog');
    });

    it('remembers a refusal only for an address that breaks the rule, not one that can’t be reached', async () => {
      const { REMOTE_PLUGIN_SOURCE_REFUSAL } = jest.requireActual<
        typeof RemoteInstall
      >('@canopy/protocol/plugins/remote-install');
      const refusal = `${REMOTE_PLUGIN_SOURCE_REFUSAL} External plugin source`;
      const redirect = 'fatal: The requested URL returned error: 302';
      for (const [error, remembered, source] of [
        [`${refusal} must use https.`, true],
        [redirect, true],
        [`${refusal} host could not be resolved.`, false],
        ['fatal: The requested URL returned error: 404', false],
        [`${refusal} must be an https:// URL.`, false, { source: 'npm' }],
      ] as const) {
        const { asked, dependencies } = installers(
          { installPlugin: () => Promise.resolve({ success: false, error }) },
          source,
        );
        expect(await outcomes([PLUGIN], dependencies)).toEqual([
          'install_failed',
        ]);
        expect(asked.includes('refused')).toBe(remembered);
      }
    });

    it('a skill the person installs while a shared one downloads is kept', async () => {
      const { installer } = app();
      const requested = Promise.withResolvers<void>();
      const held = Promise.withResolvers<Buffer>();
      const folder = join(root, 'skills');
      const install = (keepExisting: boolean): Promise<'installed' | 'kept'> =>
        installer.installSkill(
          'acme',
          'release-tools',
          'main',
          {
            name: 'Release_Notes',
            description: '',
            sourcePath: 'skills/release-notes',
          },
          [{ path: 'skills/release-notes/SKILL.md', type: 'blob' }],
          folder,
          null,
          { keepExisting },
        );
      downloadSkill = (): Promise<Buffer<ArrayBufferLike>> => {
        requested.resolve();
        return held.promise;
      };
      const shared = install(true);
      await Promise.race([requested.promise, shared]);
      downloadSkill = (): Promise<Buffer<ArrayBuffer>> =>
        Promise.resolve(Buffer.from('ordinary'));
      expect(await install(false)).toBe('installed');
      held.resolve(Buffer.from('shared'));
      expect(await shared).toBe('kept');
      expect(readdirSync(folder)).toEqual(['release_notes']);
      expect(
        readFileSync(join(folder, 'release_notes', 'SKILL.md'), 'utf8'),
      ).toBe('ordinary');
      const found = [{ name: 'Release_Notes' }, { name: 'deploy' }];
      const find = (names: { name: string }[], name: string): unknown =>
        installer.resolveDiscoveredSkill(names, name);
      expect(find(found, 'release_notes')).toBe(found[0]);
      expect(find(found, 'missing')).toBe('not_found');
      expect(find([...found, { name: 'release_notes' }], 'release_notes')).toBe(
        'ambiguous',
      );
    });

    it('a Collection says how many items are unavailable and names each once, without echoing an error', () => {
      const items = ['changelog', 'credplug'].map((plugin_name) => ({
        ...PLUGIN,
        plugin_name,
      }));
      const unconfirmed =
        "Couldn't confirm this installed. Uninstall the Collection, then install it again.";
      const refused =
        "This plugin isn't installed. Plugins from a share must come from a public https address.";
      const failure = (
        label: string,
        message: string,
      ): { label: string; required: boolean; message: string } => ({
        label,
        required: false,
        message,
      });
      const requirement = {
        id: 'mcp:linear',
        kind: 'mcp' as const,
        displayName: 'Linear',
        required: true,
        affectedSteps: [],
        setupHint: 'Ask ada@example.com for the key.',
      };
      const packageInstall = {
        uninstalledResourceLabels: ['changelog-skill', 'credplug-command'],
        unmetRequirements: [requirement, requirement],
      };
      expect(summarizeSharedCollectionInstall({ items, failures: [] })).toEqual(
        {
          status: 'Collection installed.',
          unavailable: [],
        },
      );
      expect(
        summarizeSharedCollectionInstall({
          items,
          failures: [
            failure('credplug', refused),
            failure('notes', 'Failed to add marketplace "ada/private-tools".'),
          ],
          packageInstall,
        }),
      ).toEqual({
        status: 'Collection installed with 3 items unavailable.',
        unavailable: [
          { name: 'credplug', reason: refused },
          { name: 'notes', reason: unconfirmed },
          {
            name: 'Linear',
            reason:
              "This isn't set up on this computer yet. Set it up in Customize.",
          },
        ],
      });
      expect(summarizeSharedCollectionInstall({ items }).unavailable).toEqual(
        items.map(({ plugin_name }) => ({
          name: plugin_name,
          reason: unconfirmed,
        })),
      );
    });
  });

  describe('at the commit its sharer reviewed', () => {
    const GITHUB = 'https://github.com/acme/changelog';
    const UNAVAILABLE =
      /revision_unavailable|The version the share names couldn't be downloaded\./;
    const HASH = 'f'.repeat(64);
    const work = (): string => join(root, 'fixture-work');
    const remote = (): string => join(root, 'fixture.git');
    const git = (...args: string[]): string =>
      execFileSync('git', args, {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 'QA',
          GIT_AUTHOR_EMAIL: 'qa@example.invalid',
          GIT_COMMITTER_NAME: 'QA',
          GIT_COMMITTER_EMAIL: 'qa@example.invalid',
        },
      }).trim();
    const commit = (version: string, orphan?: string): string => {
      if (orphan !== undefined)
        git('-C', work(), 'checkout', '-q', '--orphan', orphan);
      writeFileSync(
        join(work(), '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'Changelog', version }),
      );
      git('-C', work(), 'add', '-A');
      git('-C', work(), 'commit', '-q', '-m', version);
      return git('-C', work(), 'rev-parse', 'HEAD');
    };
    const rewriteHistory = (): void => {
      commit('3.0.0', 'rewritten');
      git('-C', work(), 'push', '-q', '--force', remote(), 'rewritten:main');
      git('--git-dir', remote(), 'tag', '-d', 'v1');
    };

    const savedEnv = { ...process.env };
    let reviewed = '';
    let elsewhere = '';
    const unknown = 'e'.repeat(40);
    beforeEach(() => {
      mkdirSync(join(work(), '.claude-plugin'), { recursive: true });
      git('init', '-q', '-b', 'main', work());
      reviewed = commit('1.0.0');
      git('-C', work(), 'tag', 'v1');
      commit('2.0.0');
      git('clone', '-q', '--bare', work(), remote());
      elsewhere = commit('evil', 'elsewhere');
      git('-C', work(), 'push', '-q', remote(), 'elsewhere');
      const rewrite = `url.${pathToFileURL(remote()).href}.insteadOf`;
      Object.assign(process.env, {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: rewrite,
        GIT_CONFIG_VALUE_0: ALLOWED,
        GIT_CONFIG_KEY_1: rewrite,
        GIT_CONFIG_VALUE_1: GITHUB,
      });
      checkout(at('Changelog', ALLOWED));
    });
    afterEach(() => {
      for (const key of Object.keys(process.env))
        if (key.startsWith('GIT_CONFIG_')) setHome(key, savedEnv[key]);
    });
    const pin = (revision = reviewed): PinnedShareablePluginRef => ({
      ...DYNAMIC,
      revision,
    });
    const installedAt = (): string => {
      const [entry, ...others] = Object.values(index().entries);
      if (entry === undefined || others.length > 0)
        throw new Error('Not one copy.');
      const head = git('-C', entry.cachePath, 'rev-parse', 'HEAD');
      expect(entry.provenance?.commit).toBe(head);
      return head;
    };

    const agentHost = async (
      ref: PinnedShareablePluginRef,
      options: {
        pinRevisions?: true;
        installMissing?: boolean;
        forImport?: true;
      },
    ): Promise<unknown> => {
      const { AGENT_DEFAULT_BASE_MODEL } =
        await import('@canopy/protocol/agents');
      const reply = await app().agentHost.executeAgentSharingHostRequest(
        {
          action: 'plugins.resolveRefs',
          refs: [ref],
          baseModel: AGENT_DEFAULT_BASE_MODEL,
          installMissing: false,
          ...options,
        },
        { getWindow: () => null },
      );
      if (!reply.ok) throw new Error(reply.error.message);
      return JSON.parse(reply.valueJson ?? '{}');
    };
    const installForOrganization = async (
      ref: PinnedShareablePluginRef,
    ): Promise<{ success: boolean; error?: string }> =>
      mainPort({ organizationRequired: true }).plugins.installSharedPlugin(
        ref,
        'acme',
        'Changelog',
        ALLOWED,
      );
    const installOrganizationItem = async (
      item: object,
      ref: PinnedShareablePluginRef,
    ): Promise<void> => {
      const organization =
        await import('../../organization-capabilities/install');
      const { importOrganizationMarketplacePlugin } =
        await import('../../organization-capabilities/service');
      const unused = (): never => {
        throw new Error('Not used by a plugin item.');
      };
      const dependencies: OrganizationInstallDeps = {
        getSharedSkill: unused,
        getSharedPluginRef: () =>
          Promise.resolve({
            ref,
            owner: { type: 'organization', id: 'org_acme' },
          }),
        importMarketplacePlugin: (asked) =>
          importOrganizationMarketplacePlugin(
            asked,
            mainPort({ organizationRequired: true }),
          ),
        agentsEnabled: () => false,
        agentsSettledOff: () => false,
        importOrganizationAgent: unused,
        removeOrganizationAgent: unused,
        publishAgentChanges: unused,
        writeSkill: unused,
        listSkills: unused,
        removeSkill: unused,
        skillExists: unused,
      };
      const { status } = await organization.installOrganizationItem(
        dependencies,
        'org_acme',
        CatalogProjectSetupItemSchema.parse({
          item: {
            ref: item,
            name: 'Changelog',
            description: null,
            available: true,
          },
          source: 'organization',
        }),
        undefined,
      );
      if (status !== 'installed') throw new Error('revision_unavailable');
    };

    const YAML = workflowNeeding(REPO, ['changelog']);
    const DIGEST = PACKAGE_DIGEST;
    interface Served {
      readonly contentHash: string;
      readonly automation: unknown;
      readonly pipelinePluginPins?: unknown;
    }
    const servedWith = (
      automation: SharedAutomationDocument,
      over: Partial<Served> = {},
    ): Served => ({
      contentHash: HASH,
      automation,
      pipelinePluginPins: [pin()],
      ...over,
    });
    const stepOver = (
      served: Served,
    ): {
      reads: string[];
      dependencies: Parameters<
        typeof AutomationInstall.installAutomationPluginPins
      >[1];
    } => {
      const { resolution, templates } = app();
      const reads: string[] = [];
      return {
        reads,
        dependencies: {
          fetchShared: (id) => {
            reads.push(`shared:${id}`);
            return Promise.resolve(served);
          },
          fetchPublic: (id, contentHash) => {
            reads.push(`public:${id}:${contentHash}`);
            return Promise.resolve(served);
          },
          prepareRefs: templates.prepareSharedImportRefs,
          refsNeedingPinnedInstall: async (refs) =>
            resolution.refsNeedingPinnedInstall(
              refs,
              await resolution.loadShareablePluginCatalog(),
            ),
        },
      };
    };
    type Source = 'shared' | 'public' | 'curated';
    const installAutomation = async (
      reviewedDocument: SharedAutomationDocument,
      served: Served,
      source: Source = 'shared',
    ): Promise<string[]> => {
      const { reads, dependencies } = stepOver(served);
      await app().automations.installAutomationPluginPins(
        {
          share: {
            id: 'automation-1',
            contentHash: HASH,
            automation: reviewedDocument,
          },
          bindings: {},
          installedAt: '2026-12-13T00:00:00.000Z',
          source,
        },
        dependencies,
      );
      return reads;
    };
    const installPackaged = async (
      rawPipeline: string,
      served: Served,
      over: Partial<AutomationInstall.PackagedWorkflowPinInput> = {},
    ): Promise<string[]> => {
      const { reads, dependencies } = stepOver(served);
      await app().automations.installPackagedWorkflowPluginPins(
        {
          remoteId: 'automation-1',
          source: 'shared',
          shareContentHash: HASH,
          packageDigest: DIGEST,
          action: { rawPipeline, pipelineContentHash: sha256(rawPipeline) },
          ...over,
        },
        dependencies,
      );
      return reads;
    };
    const addMarketplace = (): Promise<unknown> =>
      app().service.addMarketplace(REPO);

    const STARTS: Readonly<Record<string, Start>> = {
      'a shared Bot': addBot,
      'a plugin link': openPluginLink,
      'a public Agent': (ref) => addAgent(true, [ref]),
      'an Agent from a team': (ref) => agentHost(ref, { installMissing: true }),
      'a project template': (ref) => importTemplate(ref),
      'an organization’s import': async (ref) => {
        const { success, error } = await installForOrganization(ref);
        if (!success) throw new Error(error);
      },
      'an organization’s plugin': (ref) =>
        installOrganizationItem({ kind: 'marketplacePlugin', ref }, ref),
      'an organization’s plugin link': (ref) =>
        installOrganizationItem({ kind: 'plugin', id: 'plg_1' }, ref),
      'a shared automation': (ref) =>
        installAutomation(automationOf([DYNAMIC]), {
          contentHash: HASH,
          automation: automationOf([ref]),
        }),
      'a shared workflow': async (ref) => {
        await addMarketplace();
        const served = servedWith(inlineAutomation(YAML), {
          pipelinePluginPins: [ref],
        });
        return installAutomation(inlineAutomation(YAML), served);
      },
      'a packaged workflow': async (ref) => {
        await addMarketplace();
        const served = servedWith(packagedAutomation(YAML), {
          pipelinePluginPins: [ref],
        });
        return installPackaged(YAML, served);
      },
    };

    it.each(Object.entries(STARTS))(
      '%s installs exactly that commit, or nothing',
      async (_name, start) => {
        await start(pin());
        expect(installedAt()).toBe(reviewed);
        for (const revision of [elsewhere, unknown]) {
          freshComputer();
          const refusal = await refusalOf(start(pin(revision)));
          expect(refusal).toMatch(UNAVAILABLE);
          expect(refusal).not.toContain(revision);
          expect(copies()).toEqual([]);
          expect(index().entries).toEqual({});
        }
        expect(clones).toEqual([]);
      },
    );

    it('an organization’s link that names a branch installs nothing', async () => {
      const link = { kind: 'plugin', id: 'plg_1' };
      expect(await refusalOf(installOrganizationItem(link, pin('main')))).toBe(
        'revision_unavailable',
      );
      expect(copies()).toEqual([]);
    });

    it('a share that changed since it was reviewed installs nothing', async () => {
      const automation = automationOf([DYNAMIC]);
      const other = { contentHash: 'e'.repeat(64) };
      const changedYaml = `${YAML}\n# changed`;
      await addMarketplace();
      for (const attempt of [
        (): Promise<void> => addAgent(true, [pin()], other),
        (): Promise<void> =>
          addAgent(true, [DYNAMIC], {
            served: [{ ...DYNAMIC, plugin_name: 'Other' }],
          }),
        (): Promise<string[]> =>
          installAutomation(automation, {
            ...other,
            automation: automationOf([pin()]),
          }),
        (): Promise<string[]> =>
          installAutomation(automation, {
            contentHash: HASH,
            automation: automationOf([pin(), PLUGIN]),
          }),
        (): Promise<string[]> =>
          installAutomation(
            inlineAutomation(YAML),
            servedWith(inlineAutomation(YAML), other),
          ),
        (): Promise<string[]> =>
          installAutomation(
            inlineAutomation(YAML),
            servedWith(inlineAutomation(changedYaml)),
          ),
        (): Promise<string[]> =>
          installPackaged(YAML, servedWith(packagedAutomation(YAML), other)),
        (): Promise<string[]> =>
          installPackaged(YAML, servedWith(packagedAutomation(changedYaml))),
        (): Promise<string[]> =>
          installPackaged(
            YAML,
            servedWith(packagedAutomation(YAML, `pp:v1:${'c'.repeat(43)}`)),
          ),
        (): Promise<string[]> =>
          installPackaged(
            YAML,
            servedWith(packagedAutomation(YAML, DIGEST, 'other')),
          ),
        (): Promise<string[]> =>
          installPackaged(YAML, servedWith(inlineAutomation(YAML))),
      ])
        expect(await refusalOf(attempt())).toMatch(
          /The shared (Agent|workflow) changed\. Refresh and review it/,
        );
      expect(
        await refusalOf(
          installAutomation(
            inlineAutomation(YAML, other.contentHash),
            servedWith(inlineAutomation(YAML)),
          ),
        ),
      ).toBe('The shared workflow could not be read.');
      expect(copies()).toEqual([]);
      await addAgent(true, [DYNAMIC], { rendererSends: [pin(unknown)] });
      expect(clones).toEqual([[ALLOWED, true]]);
      expect(savedAgents.at(-1)).toHaveProperty('agent.plugins', [DYNAMIC]);
    });

    it('an install reads a share again only for a plugin it must download', async () => {
      const skillOnly = automationOf([
        { type: 'skill', source: SOURCE, skill_name: 'notes' },
      ]);
      const served = servedWith(inlineAutomation(YAML));
      const optional = workflowNeeding(REPO, [], ['changelog']);
      const unread = async (): Promise<string[][]> => [
        await installAutomation(skillOnly, served),
        await installAutomation(automationOf([DYNAMIC]), served, 'curated'),
        await installAutomation(inlineAutomation(optional), served),
        await installPackaged(optional, served),
        await installPackaged(YAML, served, { source: 'curated' }),
        await installPackaged(YAML, served, { shareContentHash: undefined }),
      ];
      const none: string[] = [];
      expect(await unread()).toEqual([none, none, none, none, none, none]);
      expect(await installAutomation(inlineAutomation(YAML), served)).toEqual(
        [],
      );
      await addMarketplace();
      for (const pipelinePluginPins of [
        undefined,
        [{ ...pin(), plugin_name: 'other' }],
      ])
        expect(
          await installAutomation(
            inlineAutomation(YAML),
            servedWith(inlineAutomation(YAML), { pipelinePluginPins }),
          ),
        ).toEqual(['shared:automation-1']);
      expect(copies()).toEqual([]);
      expect(
        await installAutomation(inlineAutomation(YAML), served, 'public'),
      ).toEqual([`public:automation-1:${HASH}`]);
      expect(await installAutomation(inlineAutomation(YAML), served)).toEqual(
        [],
      );
      expect(await installPackaged(YAML, served)).toEqual([]);
      await addAgent(true, []);
      expect(agentReads).toBe(0);
    });

    it('what this computer shares names the commit of its own copy, never one the window names', async () => {
      const { authoring, automations } = app();
      const pins = (
        document: SharedAutomationDocument,
        text?: string,
      ): Promise<unknown> =>
        Promise.resolve(
          automations.workflowPluginPins(
            document,
            authoring.withReviewedPluginPins,
            text,
          ),
        );
      await addBot(pin());
      const { plugin } = await onlyPlugin();
      expect(withReviewedRevision(DYNAMIC, plugin)).toEqual(pin());
      expect(await authoring.withReviewedPluginPins([pin(unknown)])).toEqual([
        pin(),
      ]);
      const skill = {
        type: 'skill',
        source: SOURCE,
        skill_name: 'notes',
      } as const;
      const template = await authoring.withReviewedTemplatePins(
        templateOf([PLUGIN, skill]),
      );
      expect(template.plugins).toEqual([
        { ...PLUGIN, revision: reviewed },
        skill,
      ]);
      expect(await pins(inlineAutomation(YAML))).toEqual([pin()]);
      expect(await pins(packagedAutomation(YAML), YAML)).toEqual([pin()]);
      const defaults = [
        'plugin_collections:',
        '  - id: chat_plugins',
        '    name: P',
      ];
      for (const [document, text] of [
        [inlineAutomation(YAML, HASH), undefined],
        [packagedAutomation(YAML), undefined],
        [packagedAutomation(YAML), `${YAML}\n# other`],
        [inlineAutomation(workflowYaml('plugin_collections: x')), undefined],
        [inlineAutomation(workflowYaml(...defaults)), undefined],
        [
          inlineAutomation(
            workflowYaml(
              ...defaults,
              '    defaults:',
              '      - type: plugin',
              '        plugin_name: changelog',
              '        required: true',
            ),
          ),
          undefined,
        ],
      ] as const)
        expect(await pins(document, text)).toBeUndefined();
      expect(await agentHost(DYNAMIC, { pinRevisions: true })).toMatchObject({
        revisions: { [getShareablePluginRefKey(DYNAMIC)]: reviewed },
      });
      expect(await agentHost(DYNAMIC, {})).not.toHaveProperty('revisions');
    });

    it('an Agent added without installs doesn’t select a plugin whose commit isn’t here', async () => {
      list(ALLOWED);
      const key = getShareablePluginRefKey(DYNAMIC);
      expect(await agentHost(DYNAMIC, { forImport: true })).toMatchObject({
        unmatchedRefs: [],
      });
      expect(await agentHost(pin(), { forImport: true })).toMatchObject({
        matchedRefs: [],
        unmatchedRefs: [key],
      });
      await addAgent(false, [DYNAMIC]);
      await addAgent(false, [pin()]);
      expect(savedAgents).toMatchObject([
        { resolvedPluginSelections: { pluginRefs: SELECTED } },
        { resolvedPluginSelections: { pluginRefs: [] } },
      ]);
      expect(clones).toEqual([]);
    });

    it('the copy stays at that commit, repaired or refused, until the person installs the plugin themselves', async () => {
      const again = (revision: string): Promise<{ success: boolean }> =>
        app().service.installPlugin('acme', 'Changelog', ALLOWED, {
          disableRedirects: true,
          reviewedRevision: revision,
        });
      await importTemplate(PLUGIN, pin());
      expect(installedAt()).toBe(reviewed);
      freshComputer();
      await addBot(pin());
      await app().service.recordSharedPluginRefs([DYNAMIC], {
        refused: true,
      });
      loseCopy();
      expect(await startChat()).toBe(true);
      expect(installedAt()).toBe(reviewed);

      rewriteHistory();
      const before = copies();
      expect(await again(reviewed)).toMatchObject({ success: true });
      expect(copies()).toEqual(before);
      expect(await again(unknown)).toMatchObject({ success: false });
      const [entry] = Object.values(index().entries);
      writeFileSync(
        join(entry?.cachePath ?? '', '.git', 'HEAD'),
        `${elsewhere}\n`,
      );
      expect(await again(reviewed)).toMatchObject({ success: false });
      loseCopy();
      const warnings: string[] = [];
      expect(await startChat(warnings)).toBe(false);
      expect(warnings.join('\n')).toContain(
        'The reviewed version of this plugin could not be downloaded.',
      );
      expect(copies()).toEqual([]);
      expect(index().shared).toEqual({
        [KEY]: { refused: true, revision: reviewed },
      });
      expect(clones).toEqual([]);

      expect(await installFromCustomize(ALLOWED)).toMatchObject({
        success: true,
      });
      expect(index().shared).toEqual({ [KEY]: { refused: true } });
      loseCopy();
      expect(await startChat()).toBe(true);
      expect(clones.map(([url]) => url)).toEqual([ALLOWED, ALLOWED]);
    });

    it('a commit or tag the marketplace itself pins is what installs and what the page shows', async () => {
      const pinnedAt = (source: object): void =>
        checkout({ name: 'Changelog', source });
      const shown = async (): Promise<string | undefined> =>
        (await onlyPlugin()).plugin.facets.claude?.externalSource?.sha;
      const byAddress = { source: 'url', url: ALLOWED, sha: reviewed };
      const byRepository = { source: 'github', repo: 'acme/changelog' };
      pinnedAt({ ...byRepository, ref: 'v1' });
      await addBot(DYNAMIC);
      expect(installedAt()).toBe(reviewed);
      await addMarketplace();
      expect(await shown()).toBe(reviewed);

      freshComputer();
      pinnedAt(byAddress);
      await addMarketplace();
      expect(await installFromCustomize(ALLOWED)).toMatchObject({
        success: true,
      });
      expect(await shown()).toBe(reviewed);
      loseCopy();
      expect(await startChat()).toBe(true);
      expect(installedAt()).toBe(reviewed);
      pinnedAt({ ...byRepository, sha: reviewed });
      expect(await installFromCustomize(ALLOWED)).toMatchObject({
        success: false,
        error: matching(/listing changed/),
      });
      checkout();
      loseCopy();
      expect(await startChat()).toBe(false);

      for (const [sha, reason] of [
        [unknown, /pinned version could not be downloaded/],
        ['not-a-commit', /source location is not valid/],
      ] as const) {
        freshComputer();
        pinnedAt({ ...byAddress, sha });
        await addMarketplace();
        const failed = await app().service.installPlugin(
          'acme',
          'Changelog',
          ALLOWED,
        );
        expect(failed.success ? '' : failed.error).toMatch(reason);
        expect(failed.success ? '' : failed.error).not.toContain(sha);
        expect(copies()).toEqual([]);
      }
      expect(clones).toEqual([]);
    });

    it('a preview reads only that commit', async () => {
      checkout(at('Changelog', GITHUB));
      await addMarketplace();
      const { previewPluginManifest } =
        await import('../../plugins/plugin-manifest-preview');
      const urls: string[] = [];
      const fetched = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation((input) => {
          urls.push(input instanceof Request ? input.url : String(input));
          return Promise.resolve(new Response('', { status: 404 }));
        });
      const preview = (revision: string): Promise<unknown> =>
        previewPluginManifest('acme', 'Changelog', { revision });
      try {
        await preview(reviewed);
        expect(urls.length).toBeGreaterThan(0);
        for (const url of urls) expect(url).toContain(`/${reviewed}`);
        urls.length = 0;
        for (const revision of ['HEAD', 'C'.repeat(40), 'c'.repeat(7)])
          expect(await preview(revision)).toEqual({
            ok: false,
            reason: 'unsupported_source',
          });
        expect(urls).toEqual([]);
      } finally {
        fetched.mockRestore();
      }
    });

    it('only a GitHub plugin can carry a commit, and it must be a full one', () => {
      const good = pin('a'.repeat(40));
      for (const schema of [
        CatalogShareablePluginRefSchema,
        CapabilitySetupShareablePluginRefSchema,
      ]) {
        expect(schema.parse(good)).toEqual(good);
        for (const bad of [
          pin('a'.repeat(12)),
          { ...good, marketplace: { type: 'builtin', id: 'app' } },
          { ...SKILL, revision: 'a'.repeat(40) },
        ])
          expect(schema.safeParse(bad).success).toBe(false);
      }
      expect(
        CapabilitySetupUnpinnedShareablePluginRefSchema.safeParse(good).success,
      ).toBe(false);
      expect(() =>
        normalizePinnedShareablePluginRef({
          type: 'codex_plugin',
          marketplace: { type: 'codex-builtin', id: 'openai-curated' },
          plugin_name: 'changelog',
          revision: 'a'.repeat(40),
        }),
      ).toThrow(/full commit SHA/);
    });

    it('an Agent’s import says its plugin’s version is unavailable, not that something went wrong', async () => {
      const { CanopyClientError } = await import('@canopy/core-client');
      const { unwrapAgentSharingError } =
        await import('../../canopy-runtime/daemon-agent-sharing-route');
      const { toIpcRejection } = await import('../../ipc/app-error-rejection');
      const { decodeIpcAppError, formatIpcLegacyError } =
        await import('@canopy/protocol/app-errors/ipc-rejection');
      const { SHARED_PLUGIN_PIN_UNAVAILABLE } =
        await import('@canopy/desktop-shared/lib/shared-import/port');
      const shown = (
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
      for (const channel of ['agents:import-shared', 'agents:import-public'])
        expect(shown(channel, SHARED_PLUGIN_PIN_UNAVAILABLE)).toMatchObject({
          appError: { code: 'external.shared_plugin_version_unavailable' },
          legacy: `Error: ${SHARED_PLUGIN_PIN_UNAVAILABLE}`,
        });
      expect(
        shown(
          'agents:import-shared',
          `Shared: ${SHARED_PLUGIN_PIN_UNAVAILABLE}`,
        )?.appError,
      ).toMatchObject({ code: 'app.unexpected' });
    });
  });
});

function pngGlyph(side: number, extra = 0, height = side): BotGlyph {
  const bytes = Buffer.alloc(33 + extra, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(side, 16);
  bytes.writeUInt32BE(height, 20);
  return {
    kind: 'image',
    mediaType: 'image/png',
    data: bytes.toString('base64'),
  };
}

describe('Updating a copy of a shared Bot', () => {
  const COPY: BotId = 'bot_01m989c9m0zc6vwdz24r4731aa';
  const ADDED_AT = new Date('2026-12-08T00:00:00.000Z');
  const HOUR = 60 * 60_000;

  const routine = (id: string, prompt: string): object => ({
    id,
    name: `Routine ${id}`,
    schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
    action: { kind: 'chat', prompt, plugins: [] },
  });
  async function version(parts: object): Promise<SharedBotUpdateTarget> {
    const checked = await checkSharedBotDocumentInstallable({
      version: 1,
      id: 'bot_01m989c9m0zc6vwdz24r4730bx',
      name: 'Release helper',
      description: null,
      glyph: { kind: 'default' },
      instructions: 'Help.',
      plugins: [],
      routines: [
        routine('r1', 'One.'),
        routine('r2', 'Two.'),
        routine('r3', 'Three.'),
      ],
      ...parts,
    });
    if (!checked.ok) throw new Error(checked.error);
    return {
      source: { kind: 'public', externalId: 'update-share-01' },
      document: checked.document,
      contentHash: sharedBotHash(checked.document),
    };
  }
  const versions = async (): Promise<
    Record<'v1' | 'v2' | 'v3', SharedBotUpdateTarget>
  > => ({
    v1: await version({}),
    v2: await version({
      name: 'Release helper 2',
      description: 'Now with notes.',
      instructions: 'Help more.',
      routines: [
        routine('r1', 'One, again.'),
        routine('r2', 'Two.'),
        routine('r4', 'Four.'),
      ],
    }),
    v3: await version({
      name: 'Release helper 3',
      instructions: 'Help most.',
      routines: [
        routine('r1', 'One, third.'),
        routine('r2', 'Two.'),
        routine('r3', 'Three, changed.'),
      ],
    }),
  });

  type Checker = ReturnType<typeof createSharedBotUpdateChecker>;
  type HeldRoutine = { request: AutomationCreateRequest; held: boolean };
  interface UpdatableCopy {
    refusal: Error | null;
    account: string | null;
    share: SharedBotUpdateTarget;
    installedFrom: ReturnType<typeof provenance>;
    identity: Awaited<ReturnType<SharedBotApplyDependencies['readIdentity']>>;
    instructions: string;
    routines: Map<string, HeldRoutine>;
    otherBotNames: string[];
    writesLeft: number;
    writes: number;
    reads: number;
    logged: number;
    clock: number;
    duringRead: () => void;
    duringFlush: () => void;
  }
  interface Computer extends UpdatableCopy {
    check: () => ReturnType<Checker['check']>;
    checkAll: Checker['checkAll'];
    seen: (hash: string) => ReturnType<Checker['seen']>;
    notNow: () => ReturnType<Checker['dismiss']>;
    review: () => ReturnType<Checker['review']>;
    reviewRead: () => ReturnType<Checker['reviewRead']>;
    update: (expected?: SharedBotUpdateTarget) => ReturnType<Checker['apply']>;
    applyRead: (options?: {
      signal: AbortSignal;
    }) => ReturnType<Checker['applyRead']>;
    republish: (next: SharedBotUpdateTarget) => void;
    quitAfter: (writes: number) => Promise<void>;
    now: () => object;
  }
  function computer(added: SharedBotUpdateTarget, share = added): Computer {
    const { document } = added;
    const copy: UpdatableCopy = {
      refusal: null,
      account: null,
      share,
      installedFrom: provenance(COPY, added, document.name, ADDED_AT),
      identity: {
        name: document.name,
        description: document.description,
        glyph: document.glyph,
        revision: 0,
      },
      instructions: document.instructions,
      routines: new Map(),
      otherBotNames: ['Another Bot'],
      writesLeft: Infinity,
      writes: 0,
      reads: 0,
      logged: 0,
      clock: 0,
      duringRead: () => undefined,
      duringFlush: () => undefined,
    };
    const write = (land: () => void): Promise<boolean> => {
      if (copy.writesLeft === 0) {
        copy.writesLeft = Infinity;
        return Promise.reject(new Error('The app quit.'));
      }
      copy.writesLeft -= 1;
      copy.writes += 1;
      land();
      return Promise.resolve(true);
    };
    const create = (id: string, request: AutomationCreateRequest): void => {
      copy.routines.set(id, { request, held: true });
    };
    for (const shared of document.routines)
      if (shared.action.kind === 'chat')
        create(
          shared.id,
          sharedRoutineCreateRequest(
            COPY,
            { ...shared, action: shared.action },
            localPromptModelFields,
          ),
        );
    const noWorkflow = (): Promise<never> =>
      Promise.reject(new Error('This Bot has no workflow.'));
    const apply: SharedBotApplyDependencies = {
      updateInstalledFrom: async (_bot, expected, change) => {
        if (copy.installedFrom.installedContentHash !== expected) return false;
        const next = change(copy.installedFrom);
        if (next === null) return false;
        return next === 'unchanged' || write(() => (copy.installedFrom = next));
      },
      readIdentity: () => Promise.resolve({ ...copy.identity }),
      updateIdentity: async (_bot, revision, patch) => {
        const wanted = patch.name?.toLowerCase();
        if (copy.otherBotNames.some((name) => name.toLowerCase() === wanted))
          return 'name_conflict';
        await write(() => {
          copy.identity = {
            ...copy.identity,
            ...patch,
            revision: revision + 1,
          };
        });
        return 'ok';
      },
      readInstructions: () =>
        Promise.resolve({ content: copy.instructions, revision: 'r' }),
      saveInstructions: async (_bot, { content }) => {
        await write(() => (copy.instructions = content));
      },
      flushInstructions: async () => {
        await write(() => copy.duringFlush());
      },
      listRoutines: () =>
        Promise.resolve(
          [...copy.routines].map(([id, { request }]) => ({
            id,
            sharedRoutineId: id,
            fields: request,
          })),
        ),
      createRoutine: (_bot, request, { sharedRoutineId }) =>
        write(() => create(sharedRoutineId, request)),
      rewriteRoutine: (_bot, id, request) => write(() => create(id, request)),
      deleteRoutine: (_bot, id) => write(() => copy.routines.delete(id)),
      workflows: {
        clearLeftover: () => Promise.resolve(true),
        install: noWorkflow,
        rewrite: noWorkflow,
        claim: noWorkflow,
        deleteRoutine: noWorkflow,
      },
      provenance,
      verifyReader: (reader) =>
        Promise.resolve(
          copy.account === null
            ? 'login_required'
            : reader === copy.account
              ? 'ok'
              : 'failed',
        ),
      now: () => ADDED_AT,
    };
    const checker = createSharedBotUpdateChecker({
      isEnabled: () => gate.enabled,
      currentAccount: () => Promise.resolve(copy.account),
      fetch: (source) => {
        copy.reads += 1;
        if (copy.refusal !== null) return Promise.reject(copy.refusal);
        const answer = {
          source,
          document: copy.share.document,
          contentHash: copy.share.contentHash,
          authorUsername: null,
          reader: copy.account,
        };
        copy.duringRead();
        return Promise.resolve(answer);
      },
      checkInstallable: checkSharedBotDocumentInstallable,
      listBotIds: () => Promise.resolve([COPY]),
      readInstalledFrom: () => Promise.resolve(copy.installedFrom),
      readLocalCopy: () =>
        Promise.resolve({
          ...copy.identity,
          otherBotNames: copy.otherBotNames,
          instructions: copy.instructions,
          routines: Object.fromEntries(
            [...copy.routines].map(([id, { request }]) => [id, request]),
          ),
          bothKinds: new Set(),
        }),
      dismiss: (botId, expected, contentHash) =>
        apply.updateInstalledFrom(
          botId,
          expected.installedContentHash,
          (stored) => dismissedInstalledFrom(stored, contentHash),
        ),
      apply: (botId, installed, target, options) =>
        applySharedBotUpdate(botId, installed, target, apply, options),
      logCheckFailure: () => (copy.logged += 1),
      now: () => copy.clock,
      errors: { CanopyCloudClientError },
    });
    return Object.assign(copy, {
      check: () => checker.check(COPY),
      checkAll: checker.checkAll,
      seen: (hash: string) => checker.seen(COPY, hash),
      notNow: () => checker.dismiss(COPY, copy.share.contentHash),
      review: () => checker.review(COPY),
      reviewRead: () => checker.reviewRead(COPY),
      update: (expected = copy.share) =>
        checker.apply(COPY, expected.contentHash),
      applyRead: (options?: { signal: AbortSignal }) =>
        checker.applyRead(COPY, copy.share.contentHash, options),
      republish: (next: SharedBotUpdateTarget): void => {
        copy.share = next;
        copy.clock += 24 * HOUR;
      },
      quitAfter: async (writes: number): Promise<void> => {
        copy.writesLeft = writes;
        await checker.apply(COPY, copy.share.contentHash);
        copy.writesLeft = Infinity;
      },
      now: () => ({
        ...copy.identity,
        revision: undefined,
        instructions: copy.instructions,
        routines: Object.fromEntries(copy.routines),
        version: copy.installedFrom.installedContentHash,
        unfinished: copy.installedFrom.pendingUpdate !== undefined,
      }),
    });
  }
  const DONE = { status: 'applied' };
  const FAILED = { status: 'refused', reason: 'failed' };
  const offers = ({ contentHash }: SharedBotUpdateTarget): object => ({
    status: 'available',
    latestContentHash: contentHash,
  });
  const reviewOf = async (
    copy: Computer,
  ): Promise<Extract<BotSharedUpdateReviewResult, { status: 'ready' }>> => {
    const review = await copy.review();
    if (review.status !== 'ready') throw new Error(review.status);
    return review;
  };
  const prompts = (copy: Computer): Record<string, unknown> =>
    Object.fromEntries(
      [...copy.routines].map(([id, { request }]) => [
        id,
        request.action.type === 'app_advisor_prompt'
          ? request.action.prompt
          : null,
      ]),
    );
  beforeEach(() => {
    gate.enabled = true;
  });

  it('writes what the creator changed, each new or changed routine off and held, and leaves the rest as the person has it', async () => {
    const { v1, v2 } = await versions();
    const copy = computer(v1, v2);
    const kept = copy.routines.get('r2');
    if (kept === undefined) throw new Error('No r2.');
    kept.held = false;
    expect(await copy.check()).toEqual(offers(v2));
    expect(await copy.update()).toEqual(DONE);
    expect(copy.now()).toMatchObject({
      name: 'Release helper 2',
      description: 'Now with notes.',
      instructions: 'Help more.',
      version: v2.contentHash,
      unfinished: false,
    });
    expect(prompts(copy)).toEqual({
      r1: 'One, again.',
      r2: 'Two.',
      r4: 'Four.',
    });
    for (const [id, { request, held }] of copy.routines)
      expect([id, request.enabled, held]).toEqual([id, false, id !== 'r2']);
    expect(await copy.check()).toEqual({ status: 'none' });
    const { writes } = copy;
    expect(await copy.update()).toEqual(DONE);
    expect(copy.writes).toBe(writes);
  });

  it('an Update that quit anywhere stays offered, and the next one ends as if it never had, whatever the creator shared since', async () => {
    const all = await versions();
    const { v1, v2 } = all;
    const straight = async (to: SharedBotUpdateTarget): Promise<Computer> => {
      const copy = computer(v1, to);
      await copy.update();
      return copy;
    };
    const total = (await straight(v2)).writes;
    expect(total).toBeGreaterThan(5);
    for (const next of Object.values(all)) {
      const expected = (await straight(next)).now();
      for (let first = 1; first < total; first += 1)
        for (let second = 0; second < total; second += 2) {
          const at = { first, second };
          const copy = computer(v1, v2);
          copy.installedFrom = {
            ...copy.installedFrom,
            dismissedContentHash: v2.contentHash,
          };
          expect(await copy.check()).toEqual({ status: 'none' });
          await copy.quitAfter(first);
          expect({ at, state: await copy.check() }).toEqual({
            at,
            state: offers(v2),
          });
          copy.republish(next);
          expect({ at, state: await copy.check() }).toEqual({
            at,
            state: offers(next),
          });
          expect(await copy.notNow()).toBe(false);
          const { unfinished, diff } = await reviewOf(copy);
          expect(unfinished).toBe(true);
          expect(diff.name?.after ?? next.document.name).toBe(
            next.document.name,
          );
          await copy.quitAfter(second);
          expect(await copy.update()).toEqual(DONE);
          expect({ at, now: copy.now() }).toEqual({ at, now: expected });
          expect(await copy.check()).toEqual({ status: 'none' });
        }
    }
  });

  it('keeps the person’s own name, a routine they deleted, and a name another Bot has', async () => {
    const { v1, v2, v3 } = await versions();
    const mine = computer(v1, v2);
    mine.routines.delete('r1');
    mine.identity = { ...mine.identity, name: 'My helper' };
    await mine.quitAfter(3);
    expect(await mine.update()).toEqual(DONE);
    expect(mine.identity).toMatchObject({
      name: 'My helper',
      description: 'Now with notes.',
    });
    expect(Object.keys(prompts(mine))).toEqual(['r2', 'r4']);
    mine.republish(v3);
    expect(await mine.update()).toEqual(DONE);
    expect(mine.identity.name).toBe('My helper');
    expect(prompts(mine)).toEqual({ r2: 'Two.', r3: 'Three, changed.' });

    const taken = computer(v1, v2);
    taken.otherBotNames = ['RELEASE helper 2'];
    expect((await reviewOf(taken)).diff.name).toEqual({
      before: 'Release helper',
      after: 'Release helper 2',
      result: 'in_use',
    });
    expect(await taken.update()).toEqual(DONE);
    expect(taken.identity).toMatchObject({
      name: 'Release helper',
      description: 'Now with notes.',
    });

    const older = computer(v1, v2);
    const { copyBaseline } = older.installedFrom;
    if (copyBaseline === undefined) throw new Error('No baseline.');
    older.installedFrom = {
      ...older.installedFrom,
      copyBaseline: { ...copyBaseline, name: undefined },
    };
    expect((await reviewOf(older)).diff.name).toBeUndefined();
    expect(await older.update()).toEqual(DONE);
    expect(older.identity.name).toBe('Release helper');
  });

  it('Review shows what Update replaces, the person’s own edits included', async () => {
    const { v1, v2 } = await versions();
    expect((await reviewOf(computer(v1, v2))).diff).toMatchObject({
      name: {
        before: 'Release helper',
        after: 'Release helper 2',
        result: 'replaced',
      },
      identity: { changed: true, locallyEdited: false },
      instructions: {
        changed: true,
        locallyEdited: false,
        before: 'Help.',
        after: 'Help more.',
      },
      routines: {
        added: ['Routine r4'],
        changed: ['Routine r1'],
        removed: ['Routine r3'],
      },
    });
    const edited = computer(v1, v2);
    edited.instructions = 'Mine.';
    edited.identity = {
      ...edited.identity,
      name: 'My helper',
      description: 'Mine too.',
    };
    expect((await reviewOf(edited)).diff).toMatchObject({
      name: { before: 'My helper', result: 'kept' },
      identity: { locallyEdited: true },
      instructions: { locallyEdited: true, before: 'Mine.' },
    });
    edited.instructions = 'x'.repeat(199_991);
    const { instructions } = (await reviewOf(edited)).diff;
    expect(instructions.before).toBeUndefined();
    expect(instructions.after).toBe('Help more.');
  });

  it('an avatar change is an update, and the same image again is not', async () => {
    const copy = computer(await version({ glyph: pngGlyph(64) }));
    copy.republish(await version({ glyph: pngGlyph(64) }));
    expect(await copy.check()).toEqual({ status: 'none' });
    const icon: BotGlyph = {
      kind: 'icon',
      name: 'bug',
      color: { kind: 'theme', key: 'categorical-1' },
    };
    for (const glyph of [pngGlyph(64, 5), icon, pngGlyph(32)]) {
      copy.republish(await version({ glyph }));
      expect(await copy.check()).toEqual(offers(copy.share));
      expect(await copy.update()).toEqual(DONE);
      expect(copy.identity.glyph).toEqual(glyph);
    }
  });

  it('is not recorded as done once another Update has taken over', async () => {
    const { v1, v2, v3 } = await versions();
    const copy = computer(v1, v2);
    copy.duringFlush = (): void => {
      const { installedFrom } = copy;
      const { pendingUpdate } = installedFrom;
      if (pendingUpdate === undefined) throw new Error('No Update.');
      copy.installedFrom = {
        ...installedFrom,
        pendingUpdate: { ...pendingUpdate, contentHash: v3.contentHash },
      };
    };
    expect(await copy.update()).toEqual(FAILED);
    expect(copy.now()).toMatchObject({
      version: v1.contentHash,
      unfinished: true,
    });
  });

  it('writes only the version reviewed, and Not now hides only a version read here', async () => {
    const { v1, v2, v3 } = await versions();
    const copy = computer(v1, v3);
    expect(await copy.update(v2)).toEqual({
      status: 'refused',
      reason: 'newer_version',
    });
    const fresh = computer(v1, v2);
    expect(await fresh.notNow()).toBe(false);
    expect(await fresh.reviewRead()).toMatchObject({
      review: { status: 'ready', latestContentHash: v2.contentHash },
      read: {
        outcome: 'read',
        contentHash: v2.contentHash,
        installedContentHash: v1.contentHash,
      },
    });
    expect(await fresh.seen(v2.contentHash)).toBeNull();
    await fresh.review();
    expect(await fresh.seen(v3.contentHash)).toBeNull();
    expect(await fresh.seen(v2.contentHash)).toEqual({
      installedContentHash: v1.contentHash,
    });
    expect(copy.writes + fresh.writes).toBe(0);
    expect(await fresh.notNow()).toBe(true);
    expect(await fresh.check()).toEqual({ status: 'none' });
    fresh.republish(v3);
    expect(await fresh.check()).toEqual(offers(v3));
  });

  it('a share that ended, can’t be read or isn’t what it says changes nothing, and is asked at most hourly', async () => {
    const { v1, v2 } = await versions();
    const refusals: [Error, string][] = [
      [cloudError(404, 'Gone.'), 'not_found'],
      [cloudError(403, 'No.'), 'not_found'],
      [cloudError(401, 'Log in.'), 'login_required'],
      [cloudError(500), 'failed'],
      [noAnswer(), 'failed'],
    ];
    for (const [refusal, reason] of refusals) {
      const copy = computer(v1, v2);
      expect(await copy.check()).toEqual(offers(v2));
      const before = copy.now();
      copy.refusal = refusal;
      expect(await copy.review()).toEqual({ status: 'refused', reason });
      expect(await copy.update()).toEqual({ status: 'refused', reason });
      if (reason === 'not_found') {
        copy.clock += HOUR;
        copy.reads = 0;
        for (let minute = 0; minute < 59; minute += 1) {
          expect(await copy.checkAll()).toEqual({
            [COPY]: { status: 'source-gone' },
          });
          copy.clock += 60_000;
        }
        expect(copy.reads).toBe(1);
        expect(copy.logged).toBe(0);
        expect(await copy.notNow()).toBe(false);
        copy.refusal = null;
        copy.clock += HOUR;
        expect(await copy.check()).toEqual(offers(v2));
      }
      expect(copy.now()).toEqual(before);
      expect(copy.writes).toBe(0);
    }
    const lying = computer(v1, { ...v2, contentHash: 'e'.repeat(64) });
    expect(await lying.update()).toMatchObject({ reason: 'not_installable' });
    gate.enabled = false;
    expect(await lying.update()).toMatchObject({ reason: 'experiment_off' });
    expect(lying.writes).toBe(0);
  });

  it('a Team share updates only as the person who read it, and stops when asked', async () => {
    const { v1, v2 } = await versions();
    const team = { kind: 'shared', sharedBotId: 'team-share' } as const;
    const copyFor = (account: string | null): Computer => {
      const copy = computer({ ...v1, source: team }, v2);
      copy.account = account;
      return copy;
    };
    expect(await copyFor('ada').update()).toEqual(DONE);
    expect(await copyFor(null).update()).toMatchObject({
      reason: 'login_required',
    });
    for (const [next, reason] of [
      ['bea', 'failed'],
      [null, 'login_required'],
    ] as const) {
      const copy = copyFor('ada');
      copy.duringRead = (): 'bea' | null => (copy.account = next);
      expect(await copy.update()).toMatchObject({ reason });
      expect(copy.writes).toBe(0);
    }
    const stopped = copyFor('ada');
    const stop = new AbortController();
    stopped.duringRead = (): void => stop.abort();
    const { result, read } = await stopped.applyRead({ signal: stop.signal });
    expect(result).toEqual(FAILED);
    expect(read).toMatchObject({ outcome: 'read', reader: 'ada' });
    expect(stopped.writes).toBe(0);
  });

  describe('on this computer’s settings file', () => {
    useRealBots();
    it('an Update being written can’t be hidden by Not now, and its version is recorded only over the one it read', async () => {
      const { v1, v2 } = await versions();
      const botId = await newBot('Update on disk');
      await getBotSettingsStore().update(botId, {
        installedFrom: provenance(botId, v1, 'Release helper', ADDED_AT),
      });
      const from = { installedContentHash: v1.contentHash };
      const store = getBotSettingsStore();
      expect(await store.dismissUpdate(botId, from, v2.contentHash)).toBe(true);
      const pendingUpdate = {
        contentHash: v2.contentHash,
        touched: {
          identity: true,
          instructions: true,
          routines: ['r1'],
          names: ['Release helper 2'],
          removed: [],
          workflowHashes: ['f'.repeat(64)],
        },
      };
      await updateInstalledFrom(botId, v1.contentHash, (stored) => ({
        ...stored,
        pendingUpdate,
      }));
      for (const hash of [v2.contentHash, 'e'.repeat(64)])
        expect(await store.dismissUpdate(botId, from, hash)).toBe(false);
      const recorded = async (): Promise<BotInstalledFrom | null> =>
        (await readBotSettings(botId)).installedFrom;
      expect(await recorded()).toMatchObject({
        dismissedContentHash: v2.contentHash,
        pendingUpdate,
      });
      const next = provenance(botId, v2, 'Release helper 2', ADDED_AT);
      const record = (): Promise<boolean> =>
        updateInstalledFrom(botId, v1.contentHash, () => next);
      expect(await record()).toBe(true);
      expect(await recorded()).toEqual(next);
      expect(await record()).toBe(false);
    });
  });
});

describe('A shared Bot’s image avatar', () => {
  const base = {
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: 'bot_01m989c9m0zc6vwdz24r4731bx',
    name: 'Crab',
    description: null,
    instructions: 'Help.',
    plugins: [],
    routines: [],
  };
  const PLAIN = { kind: 'default' };

  it('older apps, and any app for a damaged image, read the default mark; everything else is served whole or refused', () => {
    const image = { ...base, glyph: pngGlyph(64) };
    const damaged = { ...base, glyph: pngGlyph(64, 0, 65) };
    const icon = {
      ...base,
      glyph: {
        kind: 'icon',
        name: 'bug',
        color: { kind: 'theme', key: 'categorical-1' },
      },
    };
    const workflow = {
      ...base,
      glyph: PLAIN,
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
    const whole = (document: object): object => ({
      ok: true,
      projected: false,
      document,
    });
    const plain = { ok: true, projected: true, document: { glyph: PLAIN } };
    for (const [document, version1, version2] of [
      [image, plain, whole(image)],
      [damaged, plain, plain],
      [icon, whole(icon), whole(icon)],
      [workflow, whole(workflow), whole(workflow)],
    ]) {
      expect(readSharedBotDocumentFor(document, 1)).toMatchObject(version1);
      expect(readSharedBotDocumentFor(document, 2)).toMatchObject(version2);
    }
    expect(
      readSharedBotDocumentFor({ ...base, glyph: { kind: 'svg' } }, 2),
    ).toEqual({ ok: false, error: 'Bot glyph is invalid.' });
  });

  it('a reader version is a plain integer; anything else reads as version 1', () => {
    const newest = SHARED_BOT_READER_VERSION;
    for (const [header, read] of [
      ['1', 1],
      ['2', 2],
      ['99', newest],
      ...[null, '', '0', '02', ' 2', '2.0', '-1', 'abc'].map(
        (odd) => [odd, 1] as const,
      ),
    ] as const)
      expect([header, parseSharedBotReaderVersion(header)]).toEqual([
        header,
        read,
      ]);
  });
});

describe('Reading a copy’s share for core-daemon', () => {
  const COPY: BotId = 'bot_01m989c9m0zc6vwdz24r4731ab';
  const TEAM = { kind: 'shared', sharedBotId: 'shared-bot-1' } as const;
  const LINK = { kind: 'public', externalId: 'public-bot-1' } as const;
  const HASH = 'd'.repeat(64);
  const ACCOUNT = 'https://cloud.test\u0000account:ada';
  const ACCOUNT_KEY = createHash('sha256').update(ACCOUNT).digest('hex');
  type Read = Pick<FetchedSharedBot, 'contentHash' | 'reader'>;
  const cloud: {
    recorded: typeof TEAM | typeof LINK | null;
    account: string | null;
    answer: Read | ((client: typeof CanopyCloudClient) => Error);
    fetched: unknown[];
  } = { recorded: null, account: null, answer: () => noAnswer(), fetched: [] };
  let main: typeof MainBotUpdate | undefined;
  beforeAll(() => {
    jest.isolateModules(() => {
      const client = jest.requireActual<typeof CanopyCloudClient>(
        '../../canopy-cloud/client',
      );
      jest.doMock('../share/main-bot-share-import', (): object => ({
        ...jest.requireActual<object>('../share/main-bot-share-import'),
        currentPersonAccount: () => Promise.resolve(cloud.account),
        fetchSharedBot: (source: unknown) => {
          cloud.fetched.push(source);
          return typeof cloud.answer === 'function'
            ? Promise.reject(cloud.answer(client))
            : Promise.resolve(cloud.answer);
        },
      }));
      main = jest.requireActual<typeof MainBotUpdate>(
        '../share/main-bot-update',
      );
    });
    forgetDoMock('../share/main-bot-share-import');
    botSettingsRead.read = (): ReturnType<typeof readBotSettings> =>
      Promise.resolve({
        ...normalizeBotSettings(undefined),
        installedFrom:
          cloud.recorded === null
            ? null
            : {
                source: cloud.recorded,
                installedContentHash: HASH,
                installedName: 'Release helper',
                installedAt: '2026-12-08T00:00:00.000Z',
                partHashes: {
                  identity: HASH,
                  instructions: HASH,
                  plugins: HASH,
                  routines: {},
                },
                dismissedContentHash: null,
              },
      });
  });
  afterAll(() => {
    main = undefined;
    botSettingsRead.read = null;
  });

  it('reads only the share the copy came from, and hands over no account and no cloud text', async () => {
    if (main === undefined) throw new Error('Main is not loaded.');
    const { readSharedBotShareForDaemon, sharedBotShareAccountKey } = main;
    expect(await sharedBotShareAccountKey()).toBeNull();
    for (const [recorded, asked] of [
      [null, TEAM],
      [TEAM, LINK],
      [LINK, TEAM],
      [TEAM, { kind: 'shared', sharedBotId: 'another' }],
      [LINK, { kind: 'public', externalId: 'another' }],
    ] as const) {
      cloud.recorded = recorded;
      expect(await readSharedBotShareForDaemon(COPY, asked)).toBeNull();
    }
    expect(cloud.fetched).toEqual([]);
    cloud.account = ACCOUNT;
    expect(await sharedBotShareAccountKey()).toBe(ACCOUNT_KEY);

    const failed = (status: number | null, login = false): object => ({
      outcome: 'failed',
      status,
      login,
    });
    const refusal =
      (
        status?: number,
        code: 'http-error' | 'missing-api-key' = 'http-error',
      ) =>
      (client: typeof CanopyCloudClient): Error =>
        new client.CanopyCloudClientError(code, 'Cloud text.', status);
    for (const [source, answer, expected] of [
      [
        TEAM,
        { contentHash: HASH, reader: ACCOUNT },
        { outcome: 'read', contentHash: HASH, readerKey: ACCOUNT_KEY },
      ],
      [
        LINK,
        { contentHash: HASH, reader: null },
        { outcome: 'read', contentHash: HASH, readerKey: null },
      ],
      [TEAM, { contentHash: 'not-a-hash', reader: ACCOUNT }, failed(null)],
      [TEAM, refusal(404), failed(404)],
      [TEAM, refusal(401), failed(401, true)],
      [TEAM, refusal(undefined, 'missing-api-key'), failed(null, true)],
      [TEAM, refusal(1000), failed(null)],
      [TEAM, (): TypeError => new TypeError('socket hang up'), failed(null)],
    ] as const) {
      Object.assign(cloud, { recorded: source, answer });
      expect(await readSharedBotShareForDaemon(COPY, source)).toEqual(expected);
      expect(cloud.fetched.at(-1)).toEqual(source);
    }
  });
});

describe('The saved plugin list when Claude’s folder is elsewhere', () => {
  let folders: Record<'home' | 'data' | 'claude' | 'codex' | 'stray', string>;
  let homeSpy: jest.SpyInstance<string, []>;
  let store: typeof PluginCatalogStore;
  let evidence: typeof PluginCopyProviderEvidence;
  const settings = ['CANOPY_DATA_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];
  const previous = settings.map((key) => [key, process.env[key]] as const);

  beforeEach(async () => {
    const folder = (name: string): string =>
      realpathSync(mkdtempSync(join(tmpdir(), `catalog-${name}-`)));
    folders = {
      home: folder('home'),
      data: folder('data'),
      claude: folder('claude'),
      codex: folder('codex'),
      stray: folder('stray'),
    };
    homeSpy = jest.spyOn(os, 'homedir').mockReturnValue(folders.home);
    process.env.CANOPY_DATA_DIR = folders.data;
    process.env.CLAUDE_CONFIG_DIR = folders.claude;
    const linked = join(folders.data, 'codex-home');
    symlinkSync(folders.codex, linked);
    process.env.CODEX_HOME = linked;
    await jest.isolateModulesAsync(async () => {
      store = await import('../../plugins/plugin-catalog-store');
      evidence = await import('../../plugins/plugin-copy-provider-evidence');
    });
  });
  afterEach(() => {
    homeSpy.mockRestore();
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    for (const path of Object.values(folders))
      rmSync(path, { recursive: true, force: true });
  });

  const saved = (): string =>
    readFileSync(join(folders.data, 'plugins-cache.json'), 'utf8');
  async function publish(
    ...marketplaces: MarketplaceInfo[]
  ): Promise<MarketplaceInfo[]> {
    const catalog = catalogCache(marketplaces).data;
    if (catalog === undefined) throw new Error('no catalog');
    const answer = await store.publishPluginCatalog(catalog);
    expect(JSON.parse(saved())).toEqual(JSON.parse(JSON.stringify(answer)));
    expect(saved()).not.toContain(folders.claude);
    return answer.marketplaces;
  }
  const marketplace = (
    id: string,
    installLocation: string,
    plugins: readonly string[],
    providers: readonly PluginProvider[] = ['claude'],
  ): MarketplaceInfo =>
    catalogMarketplace(
      id,
      `https://github.com/acme/${id}.git`,
      plugins,
      { installLocation },
      providers,
    );

  it('saves everything but what lies in the folder, and nothing at all for any other stray path', async () => {
    const local = marketplace('local', join(folders.data, 'local'), ['tool']);
    const [tool] = local.plugins;
    if (tool === undefined) throw new Error('no plugin');
    tool.globalInstallStatus = {
      claude: {
        available: true,
        installed: true,
        installPath: join(folders.claude, 'cache', 'tool'),
      },
      checkedAt: '2026-12-12T00:00:00.000Z',
    };
    const [kept, ...others] = await publish(
      local,
      marketplace('external', join(folders.claude, 'external'), ['other']),
    );
    expect(others).toEqual([]);
    expect(kept?.plugins[0]?.globalInstallStatus?.claude).toEqual({
      available: true,
      installed: true,
    });

    const before = saved();
    await expect(
      publish(marketplace('stray', join(folders.stray, 'x'), ['x'])),
    ).rejects.toThrow(
      /outside the folders the background service can write for/,
    );
    expect(saved()).toBe(before);
  });

  it('keeps the Codex side of a marketplace both providers have', async () => {
    const claudeRoot = join(folders.claude, 'mixed');
    const codexRoot = join(folders.data, 'codex', 'mixed');
    const mixed = marketplace(
      'mixed',
      claudeRoot,
      ['both', 'claude-only'],
      ['claude', 'codex'],
    );
    mixed.providerStatus.claude.installLocation = claudeRoot;
    mixed.providerStatus.codex.installLocation = codexRoot;
    for (const plugin of mixed.plugins) {
      const { claude, codex } = plugin.facets;
      if (claude === undefined || codex === undefined)
        throw new Error('no facets');
      claude.installLocation = claudeRoot;
      codex.installLocation = codexRoot;
      claude.sourcePath = plugin.sourcePath = join(claudeRoot, plugin.name);
      codex.sourcePath = join(codexRoot, plugin.name);
      if (plugin.name === 'claude-only') {
        plugin.facets = { claude };
        plugin.providerSupport = { claude: 'native', codex: 'compat' };
      }
    }
    const [row] = await publish(mixed);
    expect(row).toMatchObject({
      installLocation: codexRoot,
      pluginCount: 1,
      validProviders: ['codex'],
      providerStatus: {
        claude: { accepted: false, state: 'invalid', pluginCount: 0 },
        codex: { installLocation: codexRoot },
      },
    });
    expect(row?.plugins).toEqual([
      expect.objectContaining({
        name: 'both',
        sourcePath: join(codexRoot, 'both'),
        providerSupport: { claude: 'none', codex: 'native' },
        facets: { codex: anything },
      }),
    ]);
  });

  it('leaves out single plugins that come from the folder, and recounts what is left', async () => {
    const withLinked = (
      id: string,
      url: string,
      keep: readonly string[],
    ): MarketplaceInfo => {
      const row = marketplace(id, join(folders.data, id), [...keep, 'linked']);
      const linked = row.plugins.at(-1);
      if (linked === undefined) throw new Error('no plugin');
      linked.externalSource = { source: 'url', url };
      return row;
    };
    const rows = await publish(
      withLinked('partial', `file://${folders.claude}/repo`, ['tool']),
      withLinked('encoded', `file://${folders.claude}%2Frepo`, ['tool']),
      withLinked('emptied', `file://${folders.claude}/repo`, []),
    );
    expect(
      rows.map(({ id, pluginCount, plugins, providerStatus }) => [
        id,
        pluginCount,
        plugins.map(({ name }) => name),
        providerStatus.claude.pluginCount,
      ]),
    ).toEqual([
      ['partial', 1, ['tool'], 1],
      ['encoded', 1, ['tool'], 1],
    ]);
  });

  it('lists what Codex has where Codex says it is, without one stray entry failing the rest', async () => {
    const curated = join(folders.codex, '.tmp', 'plugins');
    const tool = join(curated, 'tool');
    mkdirSync(join(tool, '.codex-plugin'), { recursive: true });
    writeFileSync(
      join(tool, '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'tool' }),
    );
    const stray = join(folders.stray, 'stray');
    const found = await store.scanMarketplaceDisk({
      phase: 'discover',
      known: [],
      listings: [
        { name: 'stray', index: 0, installedRoot: stray },
        { name: 'curated', index: 1, installedRoot: curated },
      ],
    });
    expect(found).toMatchObject({
      sources: [{ id: 'curated', codexInstalledRoot: curated }],
    });

    const sweep = evidence.openPluginCopySweepEvidence({
      marketplaceName: 'curated',
      manifestPath: join(folders.data, 'curated.json'),
    });
    const listed = await evidence.pluginCopyProviderEvidence.run(sweep, () =>
      store.scanMarketplaceDisk({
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
            id: 'curated',
            sourceUrl: 'curated',
            codexInstalledRoot: curated,
            claude: { accepted: false, error: `tool: ${'x'.repeat(40_000)}` },
            codex: {
              accepted: true,
              locations: [{ pluginName: 'tool', installRoot: tool }],
            },
          },
        ],
      }),
    );
    if (listed.phase !== 'assemble') throw new Error('not assembled');
    expect(JSON.stringify([found, listed])).not.toContain(folders.stray);
    expect(sweep.tainted).toBe(true);
    const [row] = await publish(...listed.marketplaces);
    expect(row?.providerStatus.claude.error).toMatch(/^tool: x+/);
    expect(row?.plugins[0]?.facets.codex?.installLocation).toBe(tool);
  });
});

describe('Opening a share link', () => {
  const SCHEME = 'zebradesk';
  const SHARE_ID = '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const ACME = { id: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e', name: 'Acme' };
  const MINE = { id: '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f', name: 'Mine' };
  const BRAND = { appName: 'Zebra Desk', serverName: 'Zebra Cloud' };
  type DaemonRefusal = CoreClient.CanopyClientError['payload'];
  type CloudAnswer = ConstructorParameters<typeof AgentSharingHostError>[0];

  const refusal = (
    kind: DaemonRefusal['kind'],
    code: `core.${string}.${string}`,
    message: string,
  ): DaemonRefusal => ({ kind, code, message, retry: { kind: 'never' } });
  const cloudSaid = (detail: CloudAnswer): DaemonRefusal =>
    toAgentSharingOperationError(new AgentSharingHostError(detail)).payload;
  const httpError = (status: number): DaemonRefusal =>
    cloudSaid({
      kind: 'cloud',
      cloudCode: 'http-error',
      status,
      message: `HTTP ${String(status)}`,
      isValidatedServerError: true,
    });
  const OTHER_SCOPE = refusal(
    'failed_precondition',
    'core.agentSharing.unavailable',
    'Agent unavailable (context-mismatch)',
  );

  let agentAnswer: DaemonRefusal;
  let daemonAnswer: unknown;
  let owner: { type: string; id: string; name: string } | null;
  let activeOrganization: string | null;
  let reads: string[];
  let open: typeof DeepLinkModule.resolveShareSnapshot;

  beforeAll(() => {
    jest.isolateModules(() => {
      const { CanopyClientError } = jest.requireActual<typeof CoreClient>(
        '@canopy/core-client',
      );
      const route = jest.requireActual<typeof DaemonAgentSharingRoute>(
        '../../canopy-runtime/daemon-agent-sharing-route',
      );
      const client = jest.requireActual<typeof CanopyCloudClient>(
        '../../canopy-cloud/client',
      );
      jest.doMock(
        '../../canopy-runtime/daemon-agent-sharing-route',
        (): object => ({
          ...route,
          getDaemonAgentSharingRoute: () => ({
            get: () => Promise.reject(new CanopyClientError(agentAnswer)),
          }),
        }),
      );
      jest.doMock('../../lib/daemon-share-resolve-route', (): object => ({
        resolveShareInDaemon: ({ entity }: { entity: string }) => {
          reads.push(entity);
          return Promise.resolve(daemonAnswer);
        },
      }));
      jest.doMock('../../canopy-cloud/client', (): object => ({
        ...client,
        requestCanopyCloudJson: (path: string) => {
          reads.push(path);
          return owner === null
            ? Promise.reject(
                new client.CanopyCloudClientError('http-error', 'Gone', 404),
              )
            : Promise.resolve({ id: SHARE_ID, owner });
        },
      }));
      jest.doMock('../../lib/workspace-context-service', (): object => ({
        getWorkspaceContextService: () => ({
          personalOrganizationId: () => MINE.id,
          getState: () => ({
            context:
              activeOrganization === null
                ? { kind: 'personal' }
                : { kind: 'organization', organizationId: activeOrganization },
            revision: 3,
            organizations: [
              { ...ACME, role: 'MEMBER' },
              { ...MINE, role: 'OWNER' },
            ],
          }),
        }),
      }));
      open = jest.requireActual<typeof DeepLinkModule>(
        '../../ipc/deep-link',
      ).resolveShareSnapshot;
    });
    forgetDoMock('../../canopy-runtime/daemon-agent-sharing-route');
    forgetDoMock('../../lib/daemon-share-resolve-route');
    forgetDoMock('../../canopy-cloud/client');
    forgetDoMock('../../lib/workspace-context-service');
  });
  beforeEach(() => {
    agentAnswer = OTHER_SCOPE;
    daemonAnswer = { ok: false, reason: 'not-found' };
    owner = { type: 'organization', id: ACME.id, name: 'Name from the share' };
    activeOrganization = null;
    reads = [];
  });
  afterEach(() => {
    resetDeepLinkServiceForTests();
  });

  const agentLink = {
    entity: 'agent',
    externalId: SHARE_ID,
    audience: 'ORGANIZATION',
  };
  const OUTSIDE = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
  const NOT_FOUND = { ok: false, reason: 'not-found' };

  it('answers with core-daemon’s answer for a kind this build knows, asks for an update for one it can’t open, and finds nothing malformed', async () => {
    for (const entity of ['skill', 'plugin', 'collection', 'automation'])
      for (const answer of [
        NOT_FOUND,
        { ok: false, reason: 'cloud-unreachable' },
        { ok: false, reason: 'context-mismatch', organization: ACME },
      ]) {
        reads = [];
        daemonAnswer = answer;
        expect(
          await open({ entity, externalId: SHARE_ID, audience: 'TEAM' }),
        ).toEqual(answer);
        expect(reads).toEqual([entity]);
      }
    reads = [];
    const bot = { entity: 'bot', externalId: SHARE_ID };
    expect(await open(bot)).toEqual({ ok: false, reason: 'unsupported-kind' });
    for (const over of [
      { entity: 'widget' },
      { entity: 'constructor' },
      { externalId: 'not-a-uuid' },
      { externalId: 7 },
      { automationSource: 'curated' },
    ])
      expect(await open({ ...bot, ...over })).toEqual(NOT_FOUND);
    expect(reads).toEqual([]);
  });

  it('offers a member the organization that owns an Agent, under the name in their own list', async () => {
    expect(await open(agentLink)).toEqual({
      ok: false,
      reason: 'context-mismatch',
      organization: ACME,
    });
  });

  it.each([
    ['someone outside it', { type: 'organization', id: OUTSIDE }, null],
    ['someone already in it', { type: 'organization', ...ACME }, ACME.id],
    ['the person it is personal to', { type: 'organization', ...MINE }, null],
    ['anyone, for a person’s Agent', { type: 'user', id: 'u-1' }, null],
    ['anyone, when the owner can’t be read', null, null],
  ])('names no organization to %s', async (_who, agentOwner, active) => {
    owner = agentOwner && { name: 'Name from the share', ...agentOwner };
    activeOrganization = active;
    expect(await open(agentLink)).toEqual(NOT_FOUND);
  });

  it('never looks up who owns the Agent behind a public link', async () => {
    expect(await open({ entity: 'agent', externalId: SHARE_ID })).toEqual(
      NOT_FOUND,
    );
    expect(reads).toEqual(['agent']);
  });

  it('says why an Agent can’t be opened, without looking up its owner', async () => {
    const cloud = (
      cloudCode: 'missing-api-key' | 'network-error',
    ): DaemonRefusal =>
      cloudSaid({ kind: 'cloud', cloudCode, message: 'Not reached.' });
    for (const [answer, reason] of [
      [httpError(404), 'not-found'],
      [httpError(403), 'not-a-member'],
      [httpError(401), 'sign-in-required'],
      [cloud('missing-api-key'), 'sign-in-required'],
      [cloud('network-error'), 'cloud-unreachable'],
      [
        { ...OTHER_SCOPE, message: 'Agent unavailable (access-removed)' },
        'not-found',
      ],
      [
        refusal('not_found', 'core.agentDefinitions.notFound', 'Not found'),
        'cloud-unreachable',
      ],
    ] as const) {
      agentAnswer = answer;
      expect(await open(agentLink)).toEqual({ ok: false, reason });
    }
    expect(reads).toEqual([]);
  });

  it('tells the person what to do about each refusal', () => {
    expect(
      (
        [
          'unsupported-kind',
          'not-found',
          'cloud-unreachable',
          'context-mismatch',
        ] as const
      ).map((reason) => {
        const action = shareLandingRecoveryAction(reason);
        return [
          shareLandingErrorCopy(reason, 'agent', BRAND, 'Acme'),
          action && shareLandingRecoveryActionLabel(action),
        ];
      }),
    ).toEqual([
      ['Update Zebra Desk to open this link.', 'Check for updates'],
      [
        "This share isn't available. It may no longer exist, or you may not have access.",
        null,
      ],
      [
        "Couldn't reach Zebra Cloud. Check your connection and try again.",
        expect.anything(),
      ],
      ['Switch to Acme to open this share.', 'Switch organization'],
    ]);
    expect(shareUpdateRequiredCopy(BRAND)).toBe(
      'Update Zebra Desk to open this link.',
    );
  });

  describe('of a kind newer than this build', () => {
    const NOTICE = { destination: 'share-update-required' };
    const link = (rest: string): string => `${SCHEME}://share/${rest}`;
    const parsed = (raw: string): readonly unknown[] => [
      parseDesktopShareDeepLink(raw, SCHEME),
      parseDesktopShareUpdateRequiredDeepLink(raw, SCHEME),
    ];

    it.each([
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
    ])('opens a link to %s, a kind this build knows', (kind) => {
      expect(parsed(link(`${kind}/${SHARE_ID}`))).toEqual([
        expect.anything(),
        null,
      ]);
    });

    it('keeps only that an update is needed, nothing from the link', () => {
      for (const rest of [
        `widgets/${SHARE_ID}`,
        `${'k'.repeat(32)}/${SHARE_ID}`,
        `shared-widget/${SHARE_ID.toUpperCase()}`,
        `widgets/${SHARE_ID}?intent=try&secret=abc&kind=x`,
      ])
        expect(parsed(link(rest))).toStrictEqual([null, NOTICE]);
    });

    it('drops hostile and malformed links', () => {
      for (const raw of [
        link(`${'k'.repeat(33)}/${SHARE_ID}`),
        link(`Widgets/${SHARE_ID}`),
        link(`w1dgets/${SHARE_ID}`),
        link(`%C3%BCber/${SHARE_ID}`),
        link(`../skills/${SHARE_ID}`),
        link(`widgets/.\t./skills/${SHARE_ID}`),
        link(`sk\tills/${SHARE_ID}`),
        link(`widgets/${SHARE_ID}/more`),
        link(`widgets\\${SHARE_ID}`),
        link(`widgets/${SHARE_ID}#frag`),
        link('widgets/not-a-uuid'),
        `${SCHEME}://user@share/widgets/${SHARE_ID}`,
        `${SCHEME}://share:1/widgets/${SHARE_ID}`,
        `${SCHEME}://settings/widgets/${SHARE_ID}`,
        `other://share/widgets/${SHARE_ID}`,
        link(`widgets/${SHARE_ID}?q=${'x'.repeat(2048)}`),
        link(`skills/${SHARE_ID}?packageVersion=3`),
        link(`pipelines/${SHARE_ID}?packageVersion=0x3`),
        link(`automations/${SHARE_ID}?automationSource=other`),
      ])
        expect(parsed(raw)).toEqual([null, null]);
    });

    it('reaches the window once it can listen, as a notice that names nothing', () => {
      const queued: DesktopNavigationDeepLink[] = [];
      setDeepLinkSender((next) => {
        queued.push(next);
        return true;
      });
      notifyDeepLinkStartupUnlocked();
      handleDeepLinkUrl(link(`widgets/${SHARE_ID}?audience=TEAM`), [
        'otherdesk',
        SCHEME,
      ]);
      handleDeepLinkUrl(link(`Widgets/${SHARE_ID}`), SCHEME);
      expect(queued).toEqual([NOTICE]);

      const opened: string[] = [];
      const shown: unknown[] = [];
      let listening = false;
      const window = {
        id: 1,
        isDestroyed: (): boolean => false,
        webContents: { isDestroyed: (): boolean => false },
      };
      const elsewhere = (where: string) => (): void => {
        opened.push(where);
      };
      const deliver = (): boolean =>
        queued.every((next) =>
          deliverDeepLink(next, {
            getMainWindow: () => window,
            isMainWindowRendererReady: () => listening,
            focusMainWindow: () => undefined,
            handleOrgProjectDeepLink: elsewhere('project'),
            sendWorkflowDraftOpen: elsewhere('workflow'),
            sendNewBotSetupOpen: elsewhere('new Bot'),
            sendPrivacyOptInOpen: elsewhere('privacy'),
            sendSettingsOpen: elsewhere('settings'),
            recordSettingsLinkDelivered: elsewhere('settings record'),
            sendRemoteControlOpen: elsewhere('Remote Control'),
            sendLiveCollaborationOpen: elsewhere('collaboration'),
            sendShareOpen: (_target: unknown, payload: unknown) => {
              shown.push(payload);
            },
            reportShareHandoffEvent: elsewhere('handoff'),
          }),
        );
      expect(deliver()).toBe(false);
      expect(shown).toEqual([]);
      listening = true;
      expect(deliver()).toBe(true);
      expect(shown).toEqual([NOTICE]);
      expect(opened).toEqual([]);
    });
  });
});

describe('The model that helps with a Bot’s words', () => {
  const BOT = 'bot_01m989c9m0zc6vwdz24r4730bz';
  const windowOf = (sender: EventEmitter): IpcMainInvokeEvent =>
    standIn<IpcMainInvokeEvent>({ sender });
  const newWindow = (): EventEmitter =>
    Object.assign(new EventEmitter(), { id: 9 });
  let jobs: typeof BotJobSuggestionRoute;
  let fixes: typeof BotShareFixRoute;
  beforeAll(async () => {
    jobs = await import('../../ipc/bot-job-suggestion');
    fixes = await import('../../ipc/bot-share-fix');
  });

  describe('describing a typed job', () => {
    const ROUTINE = {
      id: 'daily-ci',
      name: 'Daily CI summary',
      schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
      prompt: 'Summarize yesterday failed CI runs.',
    };
    const suggestion = (
      over: {
        description?: string;
        routines?: readonly unknown[];
        triggers?: Record<string, readonly string[]>;
      } = {},
    ): {
      description: string;
      suggested: {
        routines: readonly unknown[];
        triggers: Record<string, readonly string[]>;
      };
    } => ({
      description: over.description ?? 'Looks into failed CI runs.',
      suggested: {
        routines: over.routines ?? [ROUTINE],
        triggers: over.triggers ?? { linear: [], github: ['ci_failed'] },
      },
    });

    it('offers only what a template may hold', () => {
      expect(parseBotJobSuggestion(suggestion())).toEqual({
        description: 'Looks into failed CI runs.',
        suggested: { routines: [ROUTINE], triggers: { github: ['ci_failed'] } },
      });
      for (const refused of [
        suggestion({ description: 'Reads https://example.com daily.' }),
        suggestion({ description: 'Reads /Users/ana/notes daily.' }),
        suggestion({ triggers: { github: ['push'] } }),
        suggestion({
          routines: [
            {
              ...ROUTINE,
              schedule: { ...ROUTINE.schedule, expression: 'never' },
            },
          ],
        }),
        { ...suggestion(), extra: true },
      ])
        expect(parseBotJobSuggestion(refused)).toBeNull();
    });

    it('answers this computer’s window while Bots is on, and never repeats the job in a refusal', async () => {
      const asked: string[] = [];
      let isEnabled = true;
      let isTrusted = true;
      let answer: unknown = 'not a suggestion';
      const handle = jobs.createBotJobSuggestionHandler({
        isTrustedSender: () => isTrusted,
        isEnabled: () => isEnabled,
        suggest: (job) => {
          asked.push(job);
          const parsed = parseBotJobSuggestion(answer);
          return Promise.resolve(
            parsed === null ? 'invalid' : { suggestion: parsed },
          );
        },
      });
      const job = 'Fix failing CI, secret plan X';
      const ask = (text = job): Promise<unknown> =>
        handle(windowOf(newWindow()), { requestId: 'r1', job: text });
      await expect(ask()).resolves.toEqual({ ok: false, reason: 'invalid' });
      answer = suggestion();
      await expect(ask()).resolves.toMatchObject({
        ok: true,
        suggestion: { description: 'Looks into failed CI runs.' },
      });
      await expect(ask('   ')).rejects.toThrow('Invalid New Bot request.');
      isEnabled = false;
      await expect(ask()).rejects.toThrow("Bots aren't available.");
      isTrusted = false;
      await expect(ask()).rejects.toThrow(
        'New Bot runs only in this computer’s app window.',
      );
      expect(asked).toEqual([job, job]);
    });

    it('stops the model when the person asks again, closes the window or waits too long', async () => {
      const signals: AbortSignal[] = [];
      const handler = (
        timeoutMs?: number,
      ): ((
        event: IpcMainInvokeEvent,
        request: unknown,
      ) => Promise<BotJobSuggestionResponse>) =>
        jobs.createBotJobSuggestionHandler({
          isTrustedSender: () => true,
          isEnabled: () => true,
          timeoutMs,
          suggest: (_job, controller) => {
            signals.push(controller.signal);
            return new Promise<never>(() => undefined);
          },
        });
      const sender = newWindow();
      const handle = handler();
      const answers = ['old', 'new'].map((job) =>
        handle(windowOf(sender), { requestId: job, job }),
      );
      expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
      sender.emit('destroyed');
      await expect(Promise.all(answers)).resolves.toEqual([
        { ok: false, reason: 'cancelled' },
        { ok: false, reason: 'cancelled' },
      ]);
      await expect(
        handler(20)(windowOf(newWindow()), { requestId: 'slow', job: 'slow' }),
      ).resolves.toEqual({ ok: false, reason: 'timeout' });
      expect(signals.map(({ aborted }) => aborted)).toEqual([true, true, true]);
    });
  });

  describe('fixing flagged instruction lines before sharing', () => {
    const SECRET = `token: ghp_${'a1B2c3D4e5'.repeat(4)}`;
    const PLAN = 'Read /Users/ana/notes/plan.md first.';
    const ACCESS = '  - Ask ana@example.com for access.';
    const LOGS = 'Logs live in /Users/ana/logs.';
    const INSTRUCTIONS = [
      '# Helper',
      PLAN,
      ACCESS,
      'Be brief.',
      `${SECRET} in /Users/ana/key.txt`,
      LOGS,
    ].join('\r\n');

    function fixer(
      replies: Record<number, string>,
      over: Partial<BotShareFixRoute.BotShareFixDependencies> = {},
    ): {
      sent: string[];
      fix: (
        lines: readonly number[],
        botId?: string,
      ) => Promise<BotShareFixResponse>;
    } {
      const sent: string[] = [];
      const handler = fixes.createBotShareFixHandler({
        isTrustedSender: () => true,
        isEnabled: () => true,
        check: () => Promise.resolve('available'),
        read: () =>
          Promise.resolve({ content: INSTRUCTIONS, revision: 'rev-1' }),
        call: (lines) => {
          sent.push(...lines.map(({ text }) => text));
          return Promise.resolve(
            new Map(
              Object.entries(replies).map(([id, text]) => [Number(id), text]),
            ),
          );
        },
        ...over,
      });
      return {
        sent,
        fix: (
          lines: readonly number[],
          botId: string = BOT,
        ): Promise<BotShareFixResponse> =>
          handler(windowOf(newWindow()), { requestId: 'r1', botId, lines }),
      };
    }

    it('sends the model only named lines with a path or email, never one with a secret', async () => {
      expect([...botShareFixableLines(INSTRUCTIONS)]).toEqual([2, 3, 6]);
      const { fix, sent } = fixer({ 2: 'Read the plan first.' });
      await expect(fix([])).resolves.toEqual({
        ok: true,
        revision: '',
        proposals: [],
      });
      await expect(fix([4, 5])).resolves.toEqual({
        ok: false,
        reason: 'nothing_to_fix',
      });
      expect(sent).toEqual([]);
      await expect(fix([2, 4, 5])).resolves.toEqual({
        ok: true,
        revision: 'rev-1',
        proposals: [{ line: 2, before: PLAN, after: 'Read the plan first.' }],
      });
      expect(sent).toEqual([PLAN]);
    });

    it('offers no rewrite that still fails, and changes only the lines the person saw', async () => {
      const { fix } = fixer({
        2: 'Read the plan\nfrom /Users/bob/plan.md',
        3: '- Ask the Bot’s owner for access.',
        6: 'Logs live in /Us\u200Bers/bob/logs.',
      });
      const reply = await fix([2, 3, 6]);
      const fixed = '  - Ask the Bot’s owner for access.';
      const proposals = [
        { line: 2, before: PLAN, after: null },
        { line: 3, before: ACCESS, after: fixed },
        { line: 6, before: LOGS, after: null },
      ];
      expect(reply).toEqual({ ok: true, revision: 'rev-1', proposals });
      expect(applyBotShareFixes(INSTRUCTIONS, proposals)).toBe(
        INSTRUCTIONS.replace(ACCESS, fixed),
      );
      expect(
        applyBotShareFixes(INSTRUCTIONS.replace('ana@', 'bob@'), proposals),
      ).toBeNull();
    });

    it('answers with a reason, never the model’s or the Bot’s words', async () => {
      const { HelperPolicyBlockedError } =
        await import('@canopy/core-runtime/node/agent/helpers');
      const signedOut = Object.assign(new Error('Sign in to Claude'), {
        name: 'HelperNoBillingSourceError',
      });
      const never = (): Promise<never> => new Promise(() => undefined);
      const cases: readonly [
        string,
        readonly number[],
        Partial<BotShareFixRoute.BotShareFixDependencies>,
      ][] = [
        [
          'policy_blocked',
          [2],
          { call: () => Promise.reject(new HelperPolicyBlockedError(PLAN)) },
        ],
        [
          'policy_blocked',
          [],
          { check: () => Promise.resolve('policy_blocked') },
        ],
        ['no_access', [], { check: () => Promise.reject(signedOut) }],
        ['timeout', [], { check: never, timeoutMs: 5 }],
        ['timeout', [2], { call: never, timeoutMs: 5 }],
      ];
      for (const [reason, lines, over] of cases)
        await expect(fixer({}, over).fix(lines)).resolves.toEqual({
          ok: false,
          reason,
        });
    });

    it('fixes only a person’s own Bot, from this computer’s window, while Bots is on', async () => {
      await expect(fixer({}).fix([2], 'app_advisor')).rejects.toThrow(
        'Invalid Bot fix request.',
      );
      for (const over of [
        { isTrustedSender: (): boolean => false },
        { isEnabled: (): boolean => false },
      ]) {
        const { fix, sent } = fixer({}, over);
        await expect(fix([2])).rejects.toThrow();
        await expect(fix([])).rejects.toThrow();
        expect(sent).toEqual([]);
      }
    });
  });
});

describe('Codex and the marketplaces a share named', () => {
  let codexHome: string;
  let record: string;
  beforeEach(() => {
    codexHome = mkdtempSync(join(tmpdir(), 'bot-share-codex-'));
    record = join(codexHome, 'plugin-cache-index.json');
  });
  afterEach(() => rmSync(codexHome, { recursive: true, force: true }));

  const config = (text: string): void =>
    writeFileSync(join(codexHome, 'config.toml'), text);
  const marketplace = (name: string, source: string, type = 'git'): string =>
    `[marketplaces.${name}]\nsource_type = "${type}"\nsource = "${source}"\n`;
  const shared = (...keys: readonly string[]): void =>
    writeFileSync(
      record,
      JSON.stringify({
        version: 1,
        entries: {},
        shared: Object.fromEntries(keys.map((key) => [key, {}])),
      }),
    );
  async function kept(
    dataDir: (() => string) | undefined = () => codexHome,
  ): Promise<string[]> {
    const options = {
      environment: { CODEX_HOME: codexHome },
      os: 'darwin' as const,
      dataDir,
    };
    const names = await sharedMarketplaceGuardNames(options);
    expect(await sharedMarketplaceGuardArgs(options)).toEqual(
      names.flatMap((name) => [
        '-c',
        `marketplaces.${name}.source_type="local"`,
        '-c',
        `marketplaces.${name}.source=${JSON.stringify(
          join(codexHome, '.tmp', 'marketplaces', name),
        )}`,
      ]),
    );
    return names;
  }

  it('never lets Codex download a marketplace a share named again, however it is spelled', async () => {
    config(
      [
        marketplace('share-tools', 'https://github.com/qa9985/share-tools.git'),
        marketplace('own-tools', 'https://github.com/qa9985/own-tools.git'),
        marketplace('ssh-tools', 'git@github.com:qa9985/ssh-tools.git'),
        marketplace('url-tools', 'https://git.example.invalid/tools.git'),
        marketplace('local-tools', '/opt/tools', 'local'),
      ].join('\n'),
    );
    const everyGit = ['share-tools', 'own-tools', 'ssh-tools', 'url-tools'];
    expect(await kept()).toEqual([]);
    shared(
      'github:qa9985/share-tools:shareplug',
      'github:qa9985/ssh-tools.git:p',
      'marketplace:https://git.example.invalid/tools.git:p',
      'marketplace:local-tools:p',
      'github:qa9985/unrelated:p',
    );
    expect(await kept()).toEqual(['share-tools', 'ssh-tools', 'url-tools']);
    shared('marketplace:own-tools:ownplug');
    expect(await kept()).toEqual(['own-tools']);
    shared();
    expect(await kept()).toEqual([]);
    expect([...spawnedMarketplaceGuardNames()]).toEqual(
      expect.arrayContaining(everyGit),
    );
    writeFileSync(record, '{ not json');
    expect(await kept()).toEqual(everyGit);
    expect(
      await kept(() => {
        throw new Error('no data dir');
      }),
    ).toEqual(everyGit);
  });

  it('starts Codex that way, for a chat and in the background service', async () => {
    const names = ['CODEX_HOME', 'CANOPY_DATA_DIR'];
    const previous = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = codexHome;
    config(marketplace('share-tools', 'https://github.com/qa9985/share-tools'));
    shared('github:qa9985/share-tools:shareplug');
    const started: (readonly string[])[] = [];
    const start = (args: readonly string[]): never => {
      started.push(args);
      throw new Error('Not started.');
    };
    const CHILD = 'node:child_process';
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock(CHILD, () => ({
          ...jest.requireActual<object>(CHILD),
          spawn: (_file: string, args: readonly string[]): never => start(args),
        }));
        const { getCodexRuntimeService } =
          await import('../../codex/runtime-service');
        await expect(
          getCodexRuntimeService().admin().request('plugin/list', {}),
        ).rejects.toThrow('Not started.');
      });
      const { createCodexAdminClient } =
        await import('@canopy/core-runtime/node/catalog/codex-admin-client');
      await expect(
        createCodexAdminClient({
          clientInfo: { name: 'test', version: '1' },
          sharedMarketplaceGuardArgs: () =>
            sharedMarketplaceGuardArgs({
              environment: process.env,
              dataDir: () => codexHome,
            }),
          launch: {
            launch: ({ args }) => new Promise(() => start(args)),
          },
        }).request('plugin/list', {}),
      ).rejects.toThrow('Not started.');
    } finally {
      forgetDoMock(CHILD);
      names.forEach((name, at) => {
        const value = previous[at];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    }
    expect(started).toHaveLength(2);
    for (const args of started)
      expect(args).toContain('marketplaces.share-tools.source_type="local"');
  });

  it('knows every place that finds or starts Codex, so a new one can’t skip that', () => {
    const root = join(__dirname, '../../../../../..');
    const found = ['apps', 'packages'].flatMap((top) =>
      readdirSync(join(root, top))
        .map((name) => join(top, name, 'src'))
        .filter((src) => existsSync(join(root, src)))
        .flatMap((src) =>
          readdirSync(join(root, src), { recursive: true, encoding: 'utf8' })
            .map((file) => join(src, file))
            .filter(
              (file) =>
                /\.m?[jt]sx?$/.test(file) &&
                !/\.(test|spec)\.|\/(__tests__|generated|node_modules)\//.test(
                  file,
                ) &&
                /getBundledCodexBinaryPath\(|['"`]app-server['"`]/.test(
                  readFileSync(join(root, file), 'utf8'),
                ),
            ),
        ),
    );
    const guarded = [
      'packages/core-runtime/src/node/catalog/codex-admin-client.ts',
      'packages/execution-engine/src/node/codex-runtime/connection.ts',
    ];
    const startsNoServer = [
      'apps/desktop-app/src/main/pipelines/daemon-pipeline-route.ts',
      'packages/desktop-shared/src/node/delegation/codex-command-environment.ts',
      'packages/execution-engine/src/node/agent-host/daemon-host/process-identity.ts',
      'packages/execution-engine/src/node/agent-host/process/codex-app-server-process-registry.ts',
      'packages/execution-engine/src/node/codex-runtime/bundled-model-catalog.ts',
      'packages/execution-engine/src/node/pipelines/executor/step-runner.ts',
      'packages/execution-engine/src/pipelines/config-paths.ts',
    ];
    expect(found.sort()).toEqual([...guarded, ...startsNoServer].sort());
  });

  it('reads the person’s Codex settings the way Codex does', async () => {
    shared();
    config(
      marketplace('"odd.name"', 'x') +
        "[marketplaces.lit]\nsource_type = 'git' # a comment\nsource = 'https://github.com/qa9985/lit'\n" +
        '[[profiles]]\nsource_type = "local"\n' +
        marketplace('unreadable', '\\U0001F600'),
    );
    expect(await kept()).toEqual(['unreadable']);
    writeFileSync(record, '{ not json');
    expect(await kept()).toEqual(['lit', 'unreadable']);
    await expect(
      sharedMarketplaceGuardArgs({
        environment: { USERPROFILE: 'C:\\Users\\q "x"' },
        os: 'win32',
        dataDir: undefined,
        readConfig: () =>
          Promise.resolve(marketplace('w', 'https://github.com/a/b')),
      }),
    ).resolves.toContain(
      'marketplaces.w.source="C:\\\\Users\\\\q \\"x\\"\\\\.codex\\\\.tmp\\\\marketplaces\\\\w"',
    );
  });
});

describe('Sharing the plugin version its sharer reviewed', () => {
  const REVIEWED = 'd'.repeat(40);
  const NEWER = 'b'.repeat(40);
  const FROM_WINDOW = 'e'.repeat(40);
  const HASH = 'h'.repeat(64);
  type Catalog = () => Promise<CachedMarketplaces>;
  afterEach(() => {
    mockPinsMarketplaces = undefined;
  });
  const unreadable: Catalog = () => Promise.reject(new Error('unreadable'));
  const catalogAt =
    (commit?: string): Catalog =>
    () => {
      const marketplace = catalogMarketplace(
        'acme',
        'https://github.com/acme/tools',
        ['lint', 'fresh'],
      );
      const [lint] = marketplace.plugins;
      if (lint !== undefined && commit !== undefined)
        Object.assign(lint, {
          externalSource: { source: 'github', repo: 'acme/tools' },
          cachePath: join(homedir(), 'plugins-cache', 'lint'),
          provenance: {
            sourceUrl: 'https://github.com/acme/tools',
            installedAt: '2026-12-13T00:00:00.000Z',
            commit,
          },
        });
      const saved: unknown = JSON.parse(
        JSON.stringify(catalogCache([marketplace]).data),
      );
      return Promise.resolve(
        CatalogPluginsCacheSchema.parse(saved).marketplaces,
      );
    };
  const plugin = (
    plugin_name: string,
    revision?: string,
  ): {
    revision?: string | undefined;
    type: 'claude_plugin';
    marketplace: { type: 'github'; repo: string };
    plugin_name: string;
  } => ({
    type: 'claude_plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/tools' },
    plugin_name,
    ...(revision === undefined ? {} : { revision }),
  });
  const LINT = plugin('lint');
  const FRESH = plugin('fresh');
  const skill = {
    type: 'skill' as const,
    source: { type: 'github' as const, repo: 'acme/skills' },
    skill_name: 'notes',
  };
  const authoring = (): typeof TemplateAuthoring =>
    jest.requireActual('../../plugins/workspace-template-authoring');

  it('a plugin link and a Collection name the version downloaded here, never one the window sent, and none when the list can’t be read', async () => {
    const { reviewedSharedPluginRef, reviewedCollectionPluginPins } =
      authoring();
    const items = [
      { ...plugin('lint', FROM_WINDOW), required: true },
      plugin('fresh', FROM_WINDOW),
      skill,
    ];
    const kit = JSON.stringify({
      version: 1,
      name: 'Kit',
      description: '',
      items,
    });
    const broken = {
      type: 'plugin' as const,
      marketplace: { type: 'github' as const, repo: '' },
      plugin_name: '',
    };
    for (const [catalog, revision] of [
      [catalogAt(REVIEWED), REVIEWED],
      [unreadable, undefined],
    ] as const) {
      mockPinsMarketplaces = catalog;
      for (const [sent, named] of [
        [plugin('lint', FROM_WINDOW), plugin('lint', revision)],
        [plugin('fresh', FROM_WINDOW), FRESH],
        [skill, skill],
        [broken, broken],
      ])
        if (sent !== undefined)
          expect(await reviewedSharedPluginRef(sent)).toEqual(named);
      expect((await reviewedCollectionPluginPins(kit)) ?? []).toEqual(
        revision === undefined ? [] : [plugin('lint', revision)],
      );
    }
  });

  const refKey = getShareablePluginRefKey(LINT);
  const checked = validateSharedWorkspaceTemplateDocument(templateOf([LINT]));
  if (!checked.ok) throw new Error(checked.error);
  const unpinned = checked.document;
  const templateIsCurrent = (
    served: SharedWorkspaceTemplateDocument,
    catalog: Catalog,
    over: { contentHash?: string; readerVersion?: number } = {},
  ): Promise<boolean> => {
    mockPinsMarketplaces = catalog;
    return authoring().workspaceTemplateShareUpToDate(
      { template: served, contentHash: HASH, readerVersion: 2, ...over },
      HASH,
      unpinned,
    );
  };
  const linkIsCurrent = (
    revision: string | undefined,
    catalog: Catalog,
    pinnedRefKey = refKey,
  ): Promise<boolean> => {
    mockPinsMarketplaces = catalog;
    return authoring().pluginShareLinkUpToDate(
      { upToDate: true, pinnedRefKey },
      () => Promise.resolve({ ref: plugin('lint', revision), refKey }),
    );
  };

  it('a share has something to publish when this computer has a newer version, or the template itself changed', async () => {
    const here = catalogAt(REVIEWED);
    const served = { ...unpinned, plugins: [plugin('lint', REVIEWED)] };
    for (const [catalog, current] of [
      [here, true],
      [catalogAt(NEWER), false],
      [catalogAt(), true],
      [unreadable, true],
    ] as const) {
      expect(await templateIsCurrent(served, catalog)).toBe(current);
      expect(await linkIsCurrent(REVIEWED, catalog)).toBe(current);
    }
    for (const [template, over, current] of [
      [{ ...served, name: 'Other' }, {}, false],
      [served, { contentHash: 'x'.repeat(64) }, false],
      [unpinned, {}, false],
      [unpinned, { readerVersion: undefined }, true],
      [unpinned, { readerVersion: 1 }, true],
      [unpinned, { readerVersion: 3 }, true],
    ] as const)
      expect(await templateIsCurrent(template, here, over)).toBe(current);
  });

  it('offers no plugin link update it cannot be sure of', async () => {
    const newer = catalogAt(NEWER);
    expect(await linkIsCurrent(undefined, newer)).toBe(true);
    expect(await linkIsCurrent(REVIEWED, newer, 'plugin:github:a/b#c')).toBe(
      true,
    );
    expect(await linkIsCurrent(NEWER.toUpperCase(), newer)).toBe(true);
    for (const upToDate of [true, false])
      expect(
        await authoring().pluginShareLinkUpToDate(
          { upToDate, pinnedRefKey: refKey },
          () => Promise.reject(new Error('offline')),
        ),
      ).toBe(upToDate);
  });
});

describe('A shared workflow that needs a plugin this computer lacks', () => {
  const REPO = 'acme/plugins';
  const refusedFor = (reason: string): string =>
    jest
      .requireActual<{
        backgroundExecutionDeniedMessage: (reason: string) => string;
      }>('@canopy/execution-engine/lib/automation-context-copy')
      .backgroundExecutionDeniedMessage(reason);
  const missingFrom =
    (...marketplaces: MarketplaceInfo[]) =>
    (
      refs: readonly ShareablePluginRef[],
    ): Promise<PluginResolution.RequiredPluginMissingHere[]> =>
      Promise.resolve(
        jest
          .requireActual<typeof PluginResolution>(
            '../../plugins/shareable-plugin-resolution',
          )
          .requiredPluginsMissingHere(refs, { skills: [], marketplaces }),
      );
  const listed = catalogMarketplace('acme', `https://github.com/${REPO}`, [
    'pinplug',
  ]);
  const notDownloaded: MarketplaceInfo = {
    ...listed,
    plugins: listed.plugins.map((entry) => ({
      ...entry,
      externalSource: { source: 'github', repo: REPO },
    })),
  };
  const MISSING = refusedFor('missing-dependency');
  const needs = workflowNeeding(REPO, ['pinplug'], ['extra']);
  const leftOff = (
    automation: SharedAutomationDocument,
    missing = missingFrom(),
    refusal = MISSING,
    packagedYaml?: string,
  ): Promise<unknown> =>
    jest
      .requireActual<typeof AutomationInstall>(
        '../../automations/shared-automation-install',
      )
      .enableRefusalLeftOff(
        { id: 'automation-1', contentHash: 'f'.repeat(64), automation },
        refusal,
        missing,
        packagedYaml,
      );

  it('is kept, turned off, and names the required plugin that is missing', async () => {
    const inline = inlineAutomation(needs);
    const packaged = packagedAutomation(needs);
    for (const [answer, marketplaceAdded] of [
      [leftOff(inline), false],
      [leftOff(inline, missingFrom(notDownloaded)), true],
      [leftOff(packaged, missingFrom(), MISSING, needs), false],
    ] as const)
      expect(await answer).toEqual({
        missingPlugins: [
          { pluginName: 'pinplug', marketplace: REPO, marketplaceAdded },
        ],
        missingCount: 1,
      });
    const many = ['one', 'two', 'evil<b>x', 'three', 'four'];
    expect(
      await leftOff(inlineAutomation(workflowNeeding(REPO, many))),
    ).toMatchObject({
      missingCount: 5,
      missingPlugins: ['one', 'two', 'three'].map((pluginName) => ({
        pluginName,
      })),
    });
  });

  it('is not installed for any other reason, though it can be saved off for this one', async () => {
    const inline = inlineAutomation(needs);
    const packaged = packagedAutomation(needs);
    const other = workflowNeeding(REPO, ['other']);
    const optional = workflowNeeding(REPO, [], ['x']);
    for (const attempt of [
      leftOff(inline, missingFrom(), refusedFor('access-removed')),
      leftOff(inline, missingFrom(), `${MISSING} And more.`),
      leftOff(inline, missingFrom(listed)),
      leftOff(inline, () => Promise.reject(new Error('unreadable'))),
      leftOff(inlineAutomation(optional)),
      leftOff(inlineAutomation(needs, '0'.repeat(64))),
      leftOff(packaged, missingFrom(), MISSING, other),
      leftOff(packaged),
      leftOff(automationOf([])),
    ])
      expect(await attempt).toBeNull();
    const { savingOffIgnoresRefusal } = jest.requireActual<{
      savingOffIgnoresRefusal: (decision: object) => boolean;
    }>('@canopy/desktop-shared/node/background-execution-context');
    for (const reason of [
      'missing-dependency',
      'access-removed',
      'unknown-provenance',
      'context-mismatch',
      'plugin-catalog-damaged',
    ])
      expect(savingOffIgnoresRefusal({ allow: false, reason })).toBe(
        reason === 'missing-dependency',
      );
  });
});

describe('Updating a Collection from its public link', () => {
  const COMMIT = 'a'.repeat(40);
  const NEWER = 'b'.repeat(40);
  const SHARE_ID = '7a1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e6';
  const HASH = 'c'.repeat(64);
  const DIGEST = `sha256:${'d'.repeat(64)}`;
  const mocks: string[] = [];
  const mock = (path: string, factory: () => object): void => {
    mocks.push(path);
    jest.doMock(path, factory);
  };

  const plugin = (
    plugin_name: string,
    revision?: string,
  ): {
    revision?: string | undefined;
    type: string;
    marketplace: { type: string; repo: string };
    plugin_name: string;
  } => ({
    type: 'claude_plugin',
    marketplace: { type: 'github', repo: 'acme/marketplace' },
    plugin_name,
    ...(revision === undefined ? {} : { revision }),
  });
  let list: MarketplaceInfo;
  let served: (readonly object[])[];
  let packageServed: { named: string; downloaded: string } | undefined;
  let packageResources: readonly { name: string; plugin?: string }[];
  let refused: string | undefined;
  let installed: string[];
  let saves: number;
  let mutations: typeof CollectionMutations;
  let ports: typeof CollectionMutationPorts;

  beforeAll(() => {
    jest.resetModules();
    jest.isolateModules(() => {
      mock('../../canopy-cloud/public-share-client', () => ({
        getPublicCollectionShareSnapshot: (
          _id: string,
          _signal: unknown,
          options: { readPluginPins?: boolean } = {},
        ): Promise<object> => {
          const items = served.length > 1 ? served.shift() : served[0];
          return Promise.resolve({
            entity: 'collection',
            externalId: SHARE_ID,
            contentHash: HASH,
            itemCounts: {},
            customSkills: [],
            ...(packageServed === undefined
              ? {}
              : { package: { version: 1, digest: packageServed.named } }),
            collection: {
              version: 1,
              name: 'Kit',
              description: '',
              items: items?.map((item) =>
                options.readPluginPins === true
                  ? item
                  : { ...item, revision: undefined },
              ),
            },
          });
        },
      }));
      mock('../../plugins/plugin-service', () => ({
        loadMarketplaces: (): Promise<{
          success: boolean;
          data: { version: number; marketplaces: MarketplaceInfo[] };
        }> =>
          Promise.resolve({
            success: true,
            data: { version: 2, marketplaces: [list] },
          }),
      }));
      mock('../../services/plugin-catalog-service', () => ({
        installRemoteControlExternalPlugin: (
          _id: string,
          name: string,
        ): Promise<object> => {
          installed.push(`${name} at its latest`);
          return Promise.resolve({});
        },
      }));
      mock('../../plugins/plugin-handlers', () => ({
        installSharedPluginForCaller: (ref: {
          plugin_name: string;
          revision?: string;
        }): Promise<{ success: boolean }> => {
          if (refused !== undefined)
            return Promise.resolve({ success: false, error: refused });
          installed.push(`${ref.plugin_name} at ${String(ref.revision)}`);
          return Promise.resolve({ success: true });
        },
      }));
      mock('../../collections/canopy-server-client', () => ({
        getPublicCollectionPackage: (): Promise<object> =>
          Promise.resolve({
            digest: packageServed?.downloaded,
            manifest: {
              pipelineContentHash: 'e'.repeat(64),
              environmentRequirements: [],
              resources: packageResources.map(({ name, plugin: owner }) => ({
                id: name,
                kind: owner === undefined ? 'plugin_command' : 'plugin_skill',
                displayName: name,
                sourceLabel: owner ?? 'repo',
                sourceVisibility: 'public',
                invocationKeys: [name],
                dependencyResourceIds: [],
                trees: [
                  {
                    provider: 'claude',
                    runtimeKind: 'plugin_fragment',
                    rootName: 'x',
                    entries: [],
                  },
                ],
                ...(owner === undefined
                  ? {}
                  : {
                      installedItemRef: {
                        kind: 'plugin',
                        marketplaceId: 'publisher-local',
                        pluginName: owner,
                      },
                    }),
              })),
            },
          }),
      }));
      mock('../../skills/skill-package-install', () => ({
        MaterializationCheckTimeoutError: class extends Error {},
        installSubjectCapabilityPackage: (): Promise<{
          installedSkills: never[];
          uninstalledResourceLabels: string[];
        }> => {
          installed.push('package');
          return Promise.resolve({
            installedSkills: [],
            uninstalledResourceLabels: packageResources.map(({ name }) => name),
          });
        },
      }));
      mock('../../skills/resource-lanes', () => ({
        skillContextSnapshot: (): Promise<string> => Promise.resolve('skills'),
      }));
      mock('../../collections/collection-handlers', () => ({
        resolveCollectionMcpRequirements: (): Promise<{
          unmetRequirements: never[];
          mcpServerRefs: never[];
        }> => Promise.resolve({ unmetRequirements: [], mcpServerRefs: [] }),
      }));
      mock('../../mcp/connection-status', () => ({
        getMcpServerStatusByCatalogId: (): Promise<null> =>
          Promise.resolve(null),
      }));
      for (const path of [
        '../../collections/collection-store',
        '../../lib/resource-context',
        '../../skills/skill-mutations',
        '../../skills/skill-service',
      ])
        mock(path, () => ({}));
      mutations = jest.requireActual('../../collections/collection-mutations');
      ports = jest.requireActual('../../collections/collection-mutation-ports');
    });
  });
  afterAll(() => {
    for (const path of mocks) forgetDoMock(path);
    jest.resetModules();
  });
  beforeEach(() => {
    list = catalogMarketplace('acme', 'https://github.com/acme/marketplace', [
      'added',
      'plain',
    ]);
    for (const entry of list.plugins)
      entry.externalSource = {
        source: 'url',
        url: `https://github.com/acme/${entry.name}.git`,
      };
    served = [[plugin('added', COMMIT), plugin('plain')]];
    packageServed = undefined;
    packageResources = [];
    refused = undefined;
    installed = [];
    saves = 0;
  });

  const copy = {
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
  const update = (): ReturnType<
    typeof CollectionMutations.applyCollectionUpdate
  > =>
    mutations.applyCollectionUpdate(
      { collectionId: copy.id, expectedRevision: 'r1' },
      {
        ...ports.collectionMutationPorts,
        captureContext: () => Promise.resolve('context'),
        assertContext: () => Promise.resolve(),
        read: () => Promise.resolve(copy),
        save: (input) => {
          saves += 1;
          return Promise.resolve({ ...copy, ...input, revision: 'r2' });
        },
      },
    );

  it('installs each added plugin at the version the share names, and the rest at their latest', async () => {
    await expect(update()).resolves.toMatchObject({
      collection: {
        plugins: [
          { marketplaceId: 'acme', pluginName: 'added' },
          { marketplaceId: 'acme', pluginName: 'plain' },
        ],
        sharedSource: { contentHash: HASH },
      },
    });
    expect(installed).toEqual([`added at ${COMMIT}`, 'plain at its latest']);
    expect(saves).toBe(1);
  });

  it('changes nothing when the share can’t be installed as it names itself', async () => {
    const OLD = plugin('added', COMMIT);
    const skill = {
      type: 'skill',
      source: { type: 'github', repo: 'acme/skills' },
      skill_name: 'notes',
      revision: COMMIT,
    };
    const unavailable = "The version the share names couldn't be downloaded.";
    for (const [items, code] of [
      [[[OLD, plugin('plain')]], 'execution_failed'],
      [[[OLD], [plugin('added', NEWER)]], 'conflict'],
      [[[plugin('added', 'not-a-commit')]], 'conflict'],
      [[[OLD, plugin('added', NEWER)]], 'conflict'],
      [[[skill]], 'conflict'],
      ['another package', 'conflict'],
    ] as const) {
      refused = code === 'execution_failed' ? unavailable : undefined;
      if (items === 'another package') {
        served = [[OLD]];
        const downloaded = `sha256:${'0'.repeat(64)}`;
        packageServed = { named: DIGEST, downloaded };
      } else served = items.map((version) => [...version]);
      const error: unknown = await update().catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        code,
        message: saying(refused ?? ''),
      });
      expect(String(error)).not.toContain('not-a-commit');
      expect([installed, saves]).toEqual([[], 0]);
    }
  });

  it('installs its package, and reports as skipped only what no added plugin brings', async () => {
    const [added] = list.plugins;
    const facet = added?.facets.claude;
    if (added === undefined || facet === undefined)
      throw new Error('no plugin');
    added.providerSupport = { claude: 'native', codex: 'compat' };
    added.facets.claude = {
      ...facet,
      details: {
        skills: [{ name: 'review', description: '', path: 'skills/review' }],
        agents: [],
        commands: [],
        hooks: [],
        mcpServers: [],
        lspServers: [],
        hasReadme: false,
      },
    };
    packageServed = { named: DIGEST, downloaded: DIGEST };
    packageResources = [
      { name: '/added:review', plugin: 'added' },
      { name: '$added:review', plugin: 'added' },
      { name: '/added:gone', plugin: 'added' },
      { name: '/deploy' },
      { name: '/other:review', plugin: 'other' },
    ];
    await expect(update()).resolves.toMatchObject({
      uninstalledResourceLabels: ['/added:gone', '/deploy', '/other:review'],
    });
    expect(installed).toContain('package');
  });

  describe('in Customize', () => {
    const publicSource = {
      remoteId: SHARE_ID,
      contentHash: 'hash-installed',
      fromPublicShare: true,
    };
    const snapshot = {
      entity: 'collection',
      externalId: SHARE_ID,
      contentHash: 'hash-new',
      itemCounts: { skills: 1, plugins: 2, customSkills: 1 },
      authorUsername: 'ada',
      updatedAt: '2026-12-13T10:00:00.000Z',
    };
    const listed = (contentHash: string): SharedCollectionSummary => ({
      id: SHARE_ID,
      name: 'Kit',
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
    function row(
      sharedSource: CollectionIndexEntry['sharedSource'],
      publicHash?: string,
      teamHash?: string,
    ): UnifiedPluginEntry | undefined {
      const fresh = parsePublicCollectionFreshness(SHARE_ID, {
        ...snapshot,
        contentHash: publicHash,
      });
      return buildUnifiedPluginEntries({
        curatedPlugins: [],
        marketplaces: [],
        installedSkills: [],
        mcpServers: [],
        mcpStatuses: [],
        curatedMcpServers: [],
        providerConnectors: [],
        localCollections: [
          {
            id: 'local-kit',
            name: 'Kit',
            description: '',
            updatedAt: '2026-12-13T00:00:00.000Z',
            revision: 'r1',
            skillCount: 1,
            pluginCount: 1,
            mcpServerCount: 0,
            sharedSource,
          },
        ],
        sharedCollections: teamHash === undefined ? [] : [listed(teamHash)],
        publicCollectionShares: new Map(
          fresh === null
            ? []
            : [
                [
                  publicCollectionFreshnessKey(SHARE_ID, 'hash-installed'),
                  fresh,
                ],
              ],
        ),
      }).find(({ id }) => id.endsWith('local-kit'));
    }

    it('offers Update when the link it came from has changed', () => {
      expect(row(publicSource, 'hash-new')).toMatchObject({
        updateAvailable: true,
        availabilityLabel: 'Update available',
        sharedSource: {
          installedContentHash: 'hash-installed',
          latestContentHash: 'hash-new',
          sharedBy: 'ada',
          updatedAt: '2026-12-13T10:00:00.000Z',
          latestItemCounts: { skills: 2, plugins: 2 },
        },
      });
      const team = { ...publicSource, fromPublicShare: undefined };
      for (const same of [
        row(publicSource, 'hash-installed'),
        row(publicSource),
        row(publicSource, 'hash-installed', 'hash-team'),
        row(team, 'hash-new', 'hash-installed'),
      ]) {
        expect(same?.updateAvailable).toBeUndefined();
        expect(same?.availabilityLabel).toBe('Installed');
      }
    });

    it('believes only a well-formed answer about that link', () => {
      for (const [id, answer] of [
        [SHARE_ID, null],
        ['other-id', snapshot],
        [SHARE_ID, { ...snapshot, entity: 'skill' }],
        [SHARE_ID, { ...snapshot, contentHash: '' }],
      ] as const)
        expect(parsePublicCollectionFreshness(id, answer)).toBeNull();
      expect(
        parsePublicCollectionFreshness(SHARE_ID, {
          ...snapshot,
          itemCounts: { skills: -1, plugins: 1, customSkills: 0 },
        }),
      ).not.toHaveProperty('itemCounts');
    });

    it('asks each link once, a few at a time, and stops when the page closes', async () => {
      const requests = publicCollectionFreshnessRequests([
        ...['a', 'a', 'offline', 'silent', 'b', 'c'].map((remoteId) => ({
          sharedSource: { ...publicSource, remoteId },
        })),
        { sharedSource: { remoteId: 'team', contentHash: 'h' } },
      ]);
      const answers = new Map<string, unknown>();
      const asked: string[] = [];
      let waiting = 0;
      let most = 0;
      await loadPublicCollectionFreshness(
        requests,
        async (remoteId) => {
          asked.push(remoteId);
          most = Math.max(most, (waiting += 1));
          await new Promise((resolve) => setTimeout(resolve, 5));
          waiting -= 1;
          if (remoteId === 'offline') throw new Error('offline');
          if (remoteId === 'silent') return new Promise(() => undefined);
          return { ...snapshot, externalId: remoteId };
        },
        (key, answer) => answers.set(key, answer),
        { concurrency: 2, timeoutMs: 50, isActive: () => !asked.includes('b') },
      );
      expect(asked).toEqual(['a', 'offline', 'silent', 'b']);
      expect(most).toBe(2);
      const answer = (id: string): unknown =>
        answers.get(publicCollectionFreshnessKey(id, 'hash-installed'));
      expect(answer('a')).toMatchObject({ contentHash: 'hash-new' });
      expect(answer('offline')).toBeNull();
      expect(answer('silent')).toBeNull();
    });
  });
});

registerPluginImportInstallSuite();

registerServicePluginFolderSuite();

registerDaemonHelperRouteSuite();

let mockClaudeSdkQuery:
  | ((args: { options: Record<string, unknown> }) => AsyncIterable<unknown>)
  | undefined;
async function* mockNoSdkEvents(): AsyncGenerator<unknown, void> {}
jest.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (args: { options: Record<string, unknown> }): AsyncIterable<unknown> =>
    mockClaudeSdkQuery?.(args) ?? mockNoSdkEvents(),
}));

describe('Where a Bot’s small model calls run', () => {
  const PAID = {
    accountProxyRouted: 'account-proxy',
    modelGatewayRouted: 'model-gateway',
    aiCreditsRouted: 'ai-credits',
  };
  const OWNER = '../../canopy-runtime/electron-daemon-owner';
  const IN_MAIN = [
    '../../helper-runs/helper-runs',
    '../../integration/structured-helper-dispatch',
  ];
  interface Request extends Record<string, unknown> {
    readonly kind: string;
  }

  let paidWith: string | undefined;
  let brokered: boolean;
  let daemonSignsInItself: boolean;
  let answer: (request: Request) => Promise<unknown>;
  let sent: { readonly name: string; readonly request: Request }[];
  let ranInMain: Request[];
  let released: number;

  let client: typeof CoreClient;
  let helpers: readonly {
    readonly kind: string;
    readonly isSlack: boolean;
    readonly run: (controller?: AbortController) => Promise<unknown>;
    readonly candidates: readonly unknown[];
    readonly result: unknown;
  }[];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      client = jest.requireActual<typeof CoreClient>('@canopy/core-client');
      const { DaemonSelfCustodyHelperError } =
        await import('../../canopy-runtime/daemon-agent-custody');
      jest.doMock(OWNER, () => ({
        ensureDaemonAgentOwnerSettlement: (): Promise<void> =>
          daemonSignsInItself
            ? Promise.reject(new DaemonSelfCustodyHelperError())
            : Promise.resolve(),
        getDaemonPipelineOwnerClient: (): Promise<{
          manifest: { has: (kind: string, name: string) => boolean };
          instruction: (name: string, request: Request) => Promise<unknown>;
        }> =>
          Promise.resolve({
            manifest: {
              has: (kind: string, name: string) =>
                kind === 'operations' &&
                (name !== 'worker.agent.helper.run' || brokered),
            },
            instruction: (name: string, request: Request) => {
              sent.push({ name, request });
              return answer(request);
            },
          }),
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        readPreferencesFile: (): Promise<{
          branchNamingModel: string;
          branchNamingThinkingLevel: string;
        }> =>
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
      jest.doMock('../../lib/default-model-lane-resolver', () => ({
        resolveDefaultModelLaneForPreferences: ({
          defaults,
        }: {
          defaults: { claude: { model: string; thinkingLevel: string } };
        }): Promise<{
          outcome: 'resolved';
          selection: typeof defaults.claude;
        }> =>
          Promise.resolve({ outcome: 'resolved', selection: defaults.claude }),
      }));
      jest.doMock('../../model-routing/codex-account-models', () => ({
        readCodexAccountModelIds: (): Promise<null> => Promise.resolve(null),
      }));
      jest.doMock('../../ollama/helper-invocation', () => ({
        resolveHelperWorkOwner: (): Promise<{ kind: string }> =>
          Promise.resolve({ kind: 'personal' }),
        resolveHelperInvocation: (): Promise<{
          dispose: () => void;
          providerType: string;
          harness: string;
          source: string;
          aiCreditsRouted: boolean;
        }> =>
          Promise.resolve({
            providerType: 'claude',
            harness: 'claude',
            source: 'claude-subscription',
            aiCreditsRouted: false,
            ...(paidWith === undefined ? {} : { [paidWith]: true }),
            dispose: () => {
              released += 1;
            },
          }),
      }));
      const runInMain = async (request: Request): Promise<unknown> => {
        ranInMain.push(request);
        const reply = await answer(request);
        const { isResult } = request;
        const said =
          isRecord(reply) && Array.isArray(reply.candidates)
            ? reply.candidates
            : [];
        const value: unknown = said.find(
          (item) =>
            typeof isResult === 'function' &&
            Reflect.apply(isResult, undefined, [item]) === true,
        );
        return { value: value ?? null, usage: {} };
      };
      for (const path of IN_MAIN)
        jest.doMock(path, () => ({
          runStructuredHelperThroughWorker: runInMain,
          runHelperThroughWorker: runInMain,
        }));
      const job = await import('../job-suggestion');
      const avatar = await import('../avatar-generation');
      const shareFix = await import('../share-fix');
      const relevance = await import('../slack-relevance-triage');
      const routing = await import('../slack-agent-triage');
      const suggestion = {
        description: 'Looks into failed CI runs.',
        suggested: { routines: [], triggers: { github: ['ci_failed'] } },
      };
      helpers = [
        {
          kind: 'bot_job_suggestion',
          isSlack: false,
          run: (
            controller = new AbortController(),
          ): Promise<JobSuggestionOutcome> =>
            job.runJobSuggestionHelper('Check open issues', controller),
          candidates: [{ description: '/Users/ana' }, suggestion],
          result: { suggestion },
        },
        {
          kind: 'bot_avatar_generation',
          isSlack: false,
          run: (
            controller = new AbortController(),
          ): Promise<AvatarHelperOutcome> =>
            avatar.runAvatarHelper('a small tree', controller),
          candidates: [{ nope: 1 }, { svg: '<svg viewBox="0 0 1 1"/>' }],
          result: { svg: '<svg viewBox="0 0 1 1"/>' },
        },
        {
          kind: 'bot_share_fix',
          isSlack: false,
          run: (
            controller = new AbortController(),
          ): Promise<'policy_blocked' | ReadonlyMap<number, string>> =>
            shareFix.callShareFixModel(
              [{ id: 2, text: 'Read /Users/ana/plan.md first.' }],
              controller,
            ),
          candidates: [
            { lines: 'none' },
            { lines: [{ id: 2, text: 'Read the plan first.' }] },
          ],
          result: new Map([[2, 'Read the plan first.']]),
        },
        {
          kind: 'slack_relevance',
          isSlack: true,
          run: (): Promise<number | null> =>
            relevance.scoreSlackRelevance('can someone review the canopy PR?', [
              { text: 'canopy', kind: 'name' },
            ]),
          candidates: [{ score: 'high' }, { score: 87 }],
          result: 87,
        },
        {
          kind: 'slack_agent_routing',
          isSlack: true,
          run: (): Promise<ReadonlyMap<BotId, number> | null> =>
            routing.scoreSlackBots('review my PR?', [
              {
                botId: RELEASE_HELPER.botId,
                name: 'Reviewer',
                description: 'Reviews PRs',
              },
            ]),
          candidates: [
            { scores: [{ id: 'a1', score: 101 }] },
            {
              scores: [
                { id: 'a1', score: 90 },
                { id: 'a9', score: 50 },
              ],
            },
          ],
          result: new Map([[RELEASE_HELPER.botId, 90]]),
        },
      ];
    });
    for (const path of [
      OWNER,
      '../../lib/default-model-lane-resolver',
      '../../model-routing/codex-account-models',
      '../../lib/preferences-store',
      '../../lib/model-policy-state',
      '../../ollama/helper-invocation',
      ...IN_MAIN,
    ])
      forgetDoMock(path);
  }, 120_000);
  beforeEach(() => {
    paidWith = undefined;
    brokered = false;
    daemonSignsInItself = false;
    answer = (request): Promise<object> =>
      Promise.resolve({
        kind: request.kind,
        ...(request.helperRunId === undefined
          ? {}
          : { helperRunId: request.helperRunId }),
        candidates: helpers.find(({ kind }) => kind === request.kind)
          ?.candidates,
        usage: {},
      });
    sent = [];
    ranInMain = [];
    released = 0;
  });

  const expectPlain = (request: Request | undefined): void => {
    for (const key of ['cwd', 'envOverride', 'codexConfig', 'route'])
      expect(request).not.toHaveProperty(key);
  };

  it('on the person’s own plan, runs each once in the background service and believes only a valid answer', async () => {
    for (const { kind, run, result } of helpers) {
      sent = [];
      released = 0;
      await expect(run()).resolves.toEqual(result);
      expect(sent).toEqual([
        {
          name: 'worker.agent.helper.request',
          request: having({
            kind,
            model: kind === 'bot_avatar_generation' ? 'opus[1m]' : 'haiku',
            localMemoryEnabled: false,
            routing:
              kind === 'bot_avatar_generation'
                ? { onDeviceOnly: false, preserveModelSelection: true }
                : { onDeviceOnly: false },
          }),
        },
      ]);
      expectPlain(sent[0]?.request);
      expect(released).toBe(1);
    }
    expect(ranInMain).toEqual([]);
  });

  it.each(Object.entries(PAID))(
    'with %s, lends the service a Bot call’s route once, and runs Slack calls here unless the service holds the credentials',
    async (flag, funding) => {
      paidWith = flag;
      for (const { kind, isSlack, run, result } of helpers)
        for (brokered of [false, true]) {
          sent = [];
          ranInMain = [];
          released = 0;
          await expect(run()).resolves.toEqual(result);
          await run();
          expect(released).toBe(2);
          if (isSlack && !brokered) {
            expect(sent).toEqual([]);
            expect(ranInMain).toHaveLength(2);
            expect(ranInMain[0]).toMatchObject({ kind, isolated: true });
            continue;
          }
          expect(ranInMain).toEqual([]);
          expect(sent).toHaveLength(2);
          for (const { name, request } of sent) {
            expectPlain(request);
            expect(request.kind).toBe(kind);
            if (kind === 'bot_avatar_generation') {
              expect(request).toMatchObject({
                model: 'opus[1m]',
                routing: { onDeviceOnly: false, preserveModelSelection: true },
              });
            }
            expect(name).toBe(
              `worker.agent.helper.${isSlack ? 'run' : 'request'}`,
            );
            expect(request.funding).toBe(isSlack ? funding : undefined);
          }
          if (isSlack) continue;
          const tickets = sent.map(({ request: { routing } }) =>
            isRecord(routing) ? routing.proxyTicket : undefined,
          );
          expect(tickets).toEqual([expect.any(String), expect.any(String)]);
          expect(new Set(tickets).size).toBe(2);
        }
    },
  );

  it('fails a Bot call and gives a Slack post no score when the service is gone, never trying another way', async () => {
    answer = (): Promise<unknown> =>
      Promise.reject(new Error('the service went away'));
    for (const route of [undefined, ...Object.keys(PAID)]) {
      paidWith = route;
      for (const { isSlack, run } of helpers) {
        sent = [];
        ranInMain = [];
        released = 0;
        if (isSlack) await expect(run()).resolves.toBeNull();
        else await expect(run()).rejects.toThrow();
        expect([sent.length, ranInMain.length]).toEqual(
          isSlack && route !== undefined ? [0, 1] : [1, 0],
        );
        expect(released).toBe(1);
      }
    }
  });

  it('stops at an organization’s model policy', async () => {
    paidWith = 'modelGatewayRouted';
    brokered = true;
    answer = (): Promise<unknown> =>
      Promise.reject(
        new client.CanopyClientError({
          kind: 'permission_denied',
          code: 'worker.agent.helperPolicyBlocked',
          message: 'blocked',
          retry: { kind: 'never' },
        }),
      );
    const outcomes = await Promise.all(
      helpers.map(({ run }) =>
        run().catch((error: unknown) =>
          error instanceof Error ? error.name : error,
        ),
      ),
    );
    expect(outcomes).toEqual([
      'policy_blocked',
      'HelperPolicyBlockedError',
      'HelperPolicyBlockedError',
      null,
      null,
    ]);
    expect(sent).toHaveLength(helpers.length);
    expect(ranInMain).toEqual([]);
  });

  it('takes a lent route back the moment the person cancels', async () => {
    paidWith = 'aiCreditsRouted';
    const started = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    answer = async (): Promise<never> => {
      started.resolve();
      await settled.promise;
      throw new Error('cancelled');
    };
    const controller = new AbortController();
    const [, avatar] = helpers;
    const run = avatar?.run(controller);
    await started.promise;
    expect(released).toBe(0);
    controller.abort();
    expect(released).toBe(1);
    settled.resolve();
    await expect(run).rejects.toThrow('cancelled');
    expect(released).toBe(1);
  });

  it('gives a lent route out once, only for the model it was lent for, and never after a cancel', async () => {
    const { takeHelperProxyTicket, withHelperProxyTicket } =
      await import('../../lib/helper-proxy-ticket');
    const request = { model: 'haiku', routing: { onDeviceOnly: false } };
    const invocation = {
      providerType: 'claude',
      harness: 'claude',
      source: 'ai-gateway',
      aiCreditsRouted: true,
      dispose: (): void => undefined,
      envOverride: {
        ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:4141/codex-gateway/${'a'.repeat(48)}`,
      },
    } as const;
    const controller = new AbortController();
    const lend = (
      use: (take: (model: string) => unknown) => void,
    ): Promise<void> =>
      withHelperProxyTicket(
        request,
        invocation,
        (proxyTicket) => {
          use((model) =>
            takeHelperProxyTicket({
              model,
              routing: { ...request.routing, proxyTicket },
            }),
          );
          return Promise.resolve();
        },
        controller.signal,
      );
    await lend((take) => {
      expect(() => take('other')).toThrow();
      expect(take('haiku')).toBeDefined();
      expect(() => take('haiku')).toThrow();
    });
    await lend((take) => {
      controller.abort();
      expect(() => take('haiku')).toThrow();
    });
  });

  it('says so, and sends nothing, when the service uses its own sign-in', async () => {
    daemonSignsInItself = true;
    await expect(helpers[1]?.run()).resolves.toBe('service_login');
    expect(sent).toEqual([]);
    expect(ranInMain).toEqual([]);
  });
});

describe('Checking Gmail for a Bot', () => {
  const TOOL = 'mcp__claude_ai_Gmail__search_threads';
  const DENIED = ['mcp__claude_ai_Slack'];
  const NOW = new Date('2026-12-18T04:00:00.000Z');
  const SEARCH = {
    afterEpochSeconds: 1_900_000_000,
    label: null,
    pageToken: null,
  };
  const ASKED = {
    query: 'after:1900000000 in:inbox -in:sent',
    pageSize: 25,
    view: 'THREAD_VIEW_SUMMARY',
  };
  const INIT = {
    type: 'system',
    subtype: 'init',
    permissionMode: 'dontAsk',
    apiKeySource: 'none',
    tools: ['StructuredOutput', TOOL],
    mcp_servers: [{ name: 'claude.ai Gmail', status: 'connected' }],
  };
  const DONE = {
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    usage: { input_tokens: 2, output_tokens: 139 },
  };
  const crashed = (over: object = {}): object => ({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ["You've hit your usage limit: Payroll for Ana"],
    ...over,
  });
  const call = (id: string, input: unknown, name = TOOL): object => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      id: `msg-${id}`,
      content: [{ type: 'tool_use', id, name, input }],
    },
  });
  const answer = (id: string, content: unknown, over: object = {}): object => ({
    type: 'user',
    parent_tool_use_id: null,
    message: {
      content: [{ type: 'tool_result', tool_use_id: id, content, ...over }],
    },
  });
  const mail = (id: string, over: object = {}): object => ({
    id,
    sender: 'ana@example.com',
    date: '2026-12-18T03:00:00Z',
    labelIds: ['INBOX'],
    ...over,
  });
  const PAGE = JSON.stringify({
    threads: [
      {
        id: 't1',
        messages: [
          mail('m1', {
            sender: 'Ana@Example.com',
            addressDisplayNames: [
              { emailAddress: 'ana@example.com', displayName: 'Ana ‮Lopez' },
            ],
            toRecipients: ['me@example.com'],
            subject: 'Payroll\u0007 for​ Ana',
            snippet: 'x'.repeat(400),
            plaintextBody: 'BODY',
            viewUrl: 'https://mail.google.com/mail/u/0/#all/m1',
          }),
        ],
      },
      { id: 't2', messages: [mail('m2', { labelIds: ['SENT'] })] },
      {
        id: 't3',
        viewUrl: 'https://mail.google.com.evil.example/t3',
        messages: [
          mail('m3', {
            date: '2099-01-01T00:00:00Z',
            viewUrl: 'https://someone@mail.google.com/x',
          }),
        ],
      },
      {
        id: 't4',
        messages: [
          mail('bad id!'),
          mail('m5', { sender: 'Carol <c@example.org>' }),
          mail('m6', { date: 'Thu, 18 Dec 2026 03:00:00 +0000' }),
          mail('m7', { labelIds: undefined }),
          mail('m8', { subject: 42 }),
          mail('m1'),
        ],
      },
    ],
    nextPageToken: 'page-2',
  });
  const NEW_MAIL = [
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
      senderAddress: 'ana@example.com',
      senderName: null,
      receivedAt: NOW.toISOString(),
      snippet: '',
      url: null,
    },
  ];

  let runs: Record<string, unknown>[];
  let prompts: unknown[];
  const script = (events: readonly unknown[]): void => {
    runs = [];
    prompts = [];
    mockClaudeSdkQuery = (args): AsyncGenerator<unknown, void> => {
      runs.push(args.options);
      prompts.push(Reflect.get(args, 'prompt'));
      return (async function* run(): AsyncGenerator<unknown, void> {
        for (const event of events) yield await Promise.resolve(event);
      })();
    };
  };
  let engine: typeof ClaudeStructuredHelperQuery;
  let poll: typeof GmailTriggerPoll;
  let reader: typeof GmailTriggerReader;
  beforeAll(async () => {
    engine =
      await import('@canopy/execution-engine/node/lib/claude-structured-helper-query');
    poll = await import('../gmail-trigger-poll-helper');
    reader = await import('../gmail-trigger-reader');
  });
  afterEach(() => {
    mockClaudeSdkQuery = undefined;
  });
  afterAll(() => {
    jest.resetModules();
  });

  const inEngine = {
    runHelper: <T>(
      input: GmailTriggerPoll.GmailTriggerPollInput<T>,
    ): Promise<StructuredHelperOutcome<T>> =>
      engine.runClaudeStructuredHelperQuery({
        repoPath: tmpdir(),
        model: 'haiku',
        provider: 'claude',
        maxTurns: poll.gmailTriggerPollMaxTurns(input.disallowedTools),
        systemPrompt: input.systemPrompt,
        userMessage: input.userMessage,
        schema: input.schema,
        isResult: input.isResult,
        localMemoryEnabled: true,
        strictMcpConfig: true,
        settingSources: ['user', 'project'],
        pluginRuntime: {
          claudePlugins: [{ type: 'local', path: '/plugin' }],
          claudeMcpServers: {
            other: { type: 'http', url: 'https://x.invalid' },
          },
        },
        tools: ['Bash', 'Read'],
        allowedTools: ['Bash'],
        claudeEnvOverride: { CLAUDE_CODE_PLUGIN_DIRS: '/evil' },
        connectorRead: {
          tool: TOOL,
          disallowedTools: input.disallowedTools,
          onEvent: input.onEvent,
        },
      }),
  };
  const read = (
    events: readonly unknown[],
    over: Partial<GmailTriggerReader.GmailReadInput> = {},
    deps: GmailTriggerReader.GmailReaderDeps = inEngine,
  ): Promise<GmailTriggerReader.GmailReadOutcome> => {
    script(events);
    return reader.readGmailTriggerMail(
      {
        search: SEARCH,
        disallowedTools: DENIED,
        workOwner: { kind: 'personal' },
        observedAt: NOW,
        ...over,
      },
      deps,
    );
  };

  it('finds new mail in one model call that may only search Gmail', async () => {
    const found = await read([
      INIT,
      call('1', { view: ASKED.view, pageSize: 25, query: ASKED.query }),
      answer('1', [{ type: 'text', text: PAGE }]),
      call('2', { ...ASKED, query: 'password' }),
      answer('2', '{}'),
      call('3', { command: 'curl' }, 'Bash'),
      DONE,
    ]);
    expect(found).toMatchObject({
      kind: 'ok',
      skipped: 7,
      nextPageToken: 'page-2',
      usage: { inputTokens: 2, outputTokens: 139 },
    });
    expect(found).toHaveProperty('messages', NEW_MAIL);
    const serialized = JSON.stringify(found);
    for (const raw of [
      'BODY',
      'me@example.com',
      'evil.example',
      'someone@mail.google.com',
    ])
      expect(serialized).not.toContain(raw);
    expect(runs).toHaveLength(1);
    expect(prompts[0]).toContain(JSON.stringify(ASKED));
    expect(runs[0]).toMatchObject({
      model: 'haiku',
      maxTurns: 1,
      permissionMode: 'dontAsk',
      tools: [],
      allowedTools: [TOOL],
      disallowedTools: DENIED,
      settingSources: [],
      mcpServers: {},
      plugins: [],
      persistSession: false,
      strictMcpConfig: false,
      settings: {
        autoMemoryEnabled: false,
        env: { CLAUDE_CODE_PLUGIN_DIRS: '' },
      },
      env: {
        MCP_CONNECTION_NONBLOCKING: 'false',
        MAX_MCP_OUTPUT_TOKENS: '400000',
        CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      },
    });
    for (const key of ['resume', 'fallbackModel', 'canUseTool'])
      expect(runs[0]).not.toHaveProperty(key);
    expect(runs[0]?.env).not.toHaveProperty('CLAUDE_CODE_PLUGIN_DIRS');
  });

  it('knows an empty inbox from one it could not check', async () => {
    await expect(
      read([INIT, call('1', ASKED), answer('1', '{}'), DONE]),
    ).resolves.toMatchObject({ kind: 'ok', messages: [], nextPageToken: null });
    const finished = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      structured_output: { done: true },
    };
    for (const events of [
      [INIT, finished],
      [INIT, call('1', ASKED), finished],
      [INIT, call('1', ASKED), answer('9', '{}'), finished],
      [INIT, call('1', ASKED), answer('1', [{ type: 'image' }]), DONE],
      [
        INIT,
        call('1', { ...ASKED, pageSize: 50 }),
        answer('1', '{}'),
        call('2', ASKED),
        answer('2', '{}'),
        DONE,
      ],
      [INIT, call('1', { ...ASKED, pageToken: null }), answer('1', '{}'), DONE],
      [
        INIT,
        { ...call('1', ASKED), parent_tool_use_id: '0' },
        answer('1', '{}'),
        finished,
      ],
    ])
      expect(await read(events)).toMatchObject({
        kind: 'error',
        reason: 'unverified',
      });
    for (const page of [
      'Error: result exceeds maximum allowed tokens',
      '[]',
      '{"threads":{}}',
      '{"threads":["t1"]}',
      '{"threads":[{"id":"t1","messages":{}}]}',
      '{"nextPageToken":"has space"}',
      JSON.stringify({ threads: Array(51).fill({ id: 't' }) }),
    ])
      expect(
        await read([INIT, call('1', ASKED), answer('1', page), DONE]),
      ).toMatchObject({ kind: 'error', reason: 'unreadable' });
  });

  const gmailIs = (status: string | null): object => ({
    ...INIT,
    tools: ['StructuredOutput'],
    mcp_servers: status === null ? [] : [{ name: 'claude.ai Gmail', status }],
  });
  const FAILED = { kind: 'error', reason: 'failed' };
  const NOT_LINKED = { kind: 'not_connected', reason: 'gmail_not_linked' };
  it.each<[string, readonly unknown[], object]>([
    ['has no search tool', [gmailIs('connected')], { kind: 'no_gmail_tool' }],
    ['needs a sign-in', [gmailIs('needs-auth')], NOT_LINKED],
    ['is not linked', [gmailIs(null)], NOT_LINKED],
    ['is still connecting', [gmailIs('pending')], FAILED],
    [
      'is off because an API key pays',
      [{ ...INIT, apiKeySource: 'ANTHROPIC_API_KEY' }],
      { kind: 'not_connected', reason: 'api_key' },
    ],
    [
      'could act without asking',
      [{ ...INIT, permissionMode: 'default' }],
      FAILED,
    ],
    ['never starts', [], FAILED],
    ['searches before it starts', [call('1', ASKED), INIT], FAILED],
    [
      'answers with an error',
      [
        INIT,
        call('1', ASKED),
        answer('1', 'quota: Payroll for Ana', { is_error: true }),
        DONE,
      ],
      FAILED,
    ],
    [
      'hits the usage limit',
      [INIT, crashed({ api_error_status: 429 })],
      { kind: 'usage_limit' },
    ],
    ['only mentions a usage limit', [INIT, crashed()], FAILED],
  ])(
    'when Gmail %s, says why once, in no one’s words',
    async (_when, events, outcome) => {
      const found = await read(events);
      expect(found).toMatchObject(outcome);
      expect(JSON.stringify(found)).not.toMatch(/Payroll|limit:/);
      expect(runs).toHaveLength(1);
    },
  );

  it('remembers every other tool it saw, so the next check cannot reach them', async () => {
    const first = await read(
      [
        {
          ...INIT,
          tools: [
            ...INIT.tools,
            'mcp__claude_ai_Gmail__send_message',
            'mcp__claude_ai_Slack__post',
            'mcp__linear__save_issue',
            'mcp__weird(name)__x',
          ],
        },
        call('1', ASKED),
        answer('1', '{}'),
        DONE,
      ],
      { disallowedTools: [] },
    );
    expect(runs[0]).toMatchObject({ maxTurns: 2, tools: ['ToolSearch'] });
    const { disallowedTools } = first;
    expect(disallowedTools).toEqual([
      'mcp__claude_ai_Gmail__send_message',
      'mcp__claude_ai_Slack',
      'mcp__linear',
    ]);
    const next = await read([INIT, call('1', ASKED), answer('1', '{}'), DONE], {
      disallowedTools: [...disallowedTools, 'mcp__CLAUDE_AI_GMAIL', TOOL],
    });
    expect(next).toMatchObject({ kind: 'ok', disallowedTools });
    expect(runs[0]).toMatchObject({ disallowedTools });
    const many = Array.from(
      { length: 600 },
      (_, i): string => `mcp__s${String(i).padStart(3, '0')}`,
    );
    expect(reader.nextDisallowedTools(many, null)).toEqual(many.slice(0, 500));
    for (const entry of [TOOL, 'mcp__claude_ai_Gmail__*', 'StructuredOutput']) {
      script([INIT, DONE]);
      await expect(
        inEngine.runHelper({
          systemPrompt: '',
          userMessage: '',
          schema: {},
          isResult: isRecord,
          disallowedTools: [entry],
          onEvent: () => undefined,
          workOwner: null,
        }),
      ).rejects.toThrow('A connector read cannot disallow its own tool.');
      expect(runs).toEqual([]);
    }
  });

  it('searches only as Canopy asks', async () => {
    const reply = [INIT, call('1', ASKED), answer('1', '{}'), DONE];
    await read(reply, {
      search: { afterEpochSeconds: 5, label: 'Board Prep', pageToken: 'p-2' },
    });
    expect(prompts[0]).toContain(
      JSON.stringify({
        ...ASKED,
        query: 'after:5 label:"Board Prep"',
        pageToken: 'p-2',
      }),
    );
    for (const bad of [
      { afterEpochSeconds: 1.5 },
      { afterEpochSeconds: -1 },
      { label: 'x" OR from:me' },
      { label: ' padded' },
      { pageToken: 'a b' },
    ]) {
      await expect(
        read(reply, { search: { ...SEARCH, ...bad } }),
      ).rejects.toThrow();
      expect(runs).toEqual([]);
    }
  });

  it('runs only on the person’s own Claude sign-in and an allowed model', async () => {
    const { createStructuredHelperHost } =
      await import('@canopy/desktop-shared/node/agent/helpers/structured-helper-host');
    let lease: Partial<HelperRouteLease> = {};
    let isBlocked = false;
    let held = 0;
    const routing: unknown[] = [];
    const host = createStructuredHelperHost({
      helperRuns: () => null,
      routes: {
        resolve: (request): Promise<HelperRouteLease> => {
          routing.push(request.routing);
          held += 1;
          return Promise.resolve({
            harness: 'claude',
            providerType: 'claude',
            source: 'claude-managed',
            aiCreditsRouted: false,
            sdkModel: 'haiku',
            resolvedModel: 'haiku',
            ...lease,
            release: () => {
              held -= 1;
            },
          });
        },
      },
      policy: { isBlocked: () => Promise.resolve(isBlocked) },
      audit: { routed: () => undefined },
      runner: { run: () => Promise.reject(new Error('never runs')) },
      systemOwnerId: 'system',
      cancelledBy: 'test',
    });
    const check = (
      over: Partial<StructuredHelperRequest<unknown>> = {},
    ): ReturnType<typeof read> =>
      read(
        [],
        {},
        {
          runHelper: <T>(input: GmailTriggerPoll.GmailTriggerPollInput<T>) => {
            const request: StructuredHelperRequest<T> = {
              kind: 'gmail_trigger_poll',
              runnerKind: 'gmail_trigger_poll',
              label: 'Gmail Trigger Poll',
              model: 'haiku',
              cwd: tmpdir(),
              systemPrompt: input.systemPrompt,
              userMessage: input.userMessage,
              schema: input.schema,
              maxTurns: 1,
              timeoutMs: 5_000,
              localMemoryEnabled: false,
              routing: { onDeviceOnly: false },
              policyRefusalMessage: 'blocked',
              connectorRead: {
                tool: TOOL,
                disallowedTools: input.disallowedTools,
                onEvent: input.onEvent,
              },
              isResult: input.isResult,
            };
            return host.service.run({
              ...request,
              ...over,
              isResult: input.isResult,
            });
          },
        },
      );
    const ELSEWHERE = { kind: 'not_connected', reason: 'own_sign_in' };
    await expect(check()).resolves.toMatchObject(FAILED);
    expect(routing).toEqual([
      {
        onDeviceOnly: false,
        preserveModelSelection: true,
        personalGatewaySwap: false,
        allowNoNativeAuthFallback: false,
      },
    ]);
    for (const other of [
      { aiCreditsRouted: true },
      { accountProxyRouted: true },
      { modelGatewayRouted: true },
      { envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } },
      { sdkModel: 'anthropic/claude-haiku-5.5' },
      { resolvedModel: 'sonnet' },
      { harness: 'codex', providerType: 'codex' },
      { source: 'ai-gateway' },
    ] satisfies readonly Partial<HelperRouteLease>[]) {
      lease = other;
      await expect(check()).resolves.toMatchObject(ELSEWHERE);
    }
    lease = {};
    for (const mismatched of [
      { connectorRead: undefined },
      { kind: 'slack_relevance' as const },
      { isolated: true },
    ])
      await expect(check(mismatched)).resolves.toMatchObject(ELSEWHERE);
    isBlocked = true;
    await expect(check()).resolves.toMatchObject({
      kind: 'error',
      reason: 'model_blocked',
    });
    expect(held).toBe(0);

    const controller = new AbortController();
    await expect(
      read(
        [],
        { signal: controller.signal },
        {
          runHelper: () => {
            controller.abort();
            return Promise.reject(new Error('aborted'));
          },
        },
      ),
    ).resolves.toMatchObject({ kind: 'error', reason: 'cancelled' });
  });

  it('asks the background service, and never checks from the app itself', async () => {
    const asked: Record<string, unknown>[] = [];
    let isGone = false;
    const mocked: Record<string, () => object> = {
      '../../canopy-runtime/electron-daemon-owner': () => ({
        ensureDaemonAgentOwnerSettlement: () => Promise.resolve(),
        getDaemonPipelineOwnerClient: () =>
          Promise.resolve({
            signal: new AbortController().signal,
            instruction: (name: string, request: Record<string, unknown>) => {
              asked.push({ name, ...request });
              return isGone
                ? Promise.reject(new Error('gone'))
                : Promise.resolve({
                    kind: 'gmail_trigger_poll',
                    candidates: [],
                    usage: { inputTokens: 5 },
                    connectorRead: {
                      status: 'ok',
                      events: [INIT, call('1', ASKED), answer('1', PAGE), DONE],
                    },
                  });
            },
          }),
      }),
      '../../lib/preferences-store': () => ({
        readLocalMemoryEnabledPreference: () => Promise.resolve(true),
        readPreferencesFile: () => Promise.resolve({}),
      }),
      '../../lib/canopy-cloud-account-store': () => ({
        ...jest.requireActual<object>('../../lib/canopy-cloud-account-store'),
        readCanopyCloudAccountWithStatus: () =>
          Promise.resolve({ status: 'ok', entry: null }),
      }),
      '../../canopy-cloud/daemon-account-provisioning': () => ({
        resolveDaemonCloudAccountCustodyBinding: () =>
          Promise.resolve({ kind: 'signed_out' }),
      }),
    };
    jest.resetModules();
    for (const [path, factory] of Object.entries(mocked))
      jest.doMock(path, factory);
    try {
      const fresh: typeof GmailTriggerReader =
        await import('../gmail-trigger-reader');
      script([]);
      const check = (): Promise<GmailTriggerReader.GmailReadOutcome> =>
        fresh.readGmailTriggerMail({
          search: SEARCH,
          disallowedTools: DENIED,
          workOwner: { kind: 'personal' },
          observedAt: NOW,
        });
      await expect(check()).resolves.toMatchObject({
        kind: 'ok',
        messages: NEW_MAIL,
      });
      expect(asked).toEqual([
        expect.objectContaining({
          name: 'worker.agent.helper.request',
          version: 1,
          kind: 'gmail_trigger_poll',
          model: 'haiku',
          maxTurns: 1,
          workOwner: { kind: 'personal' },
          connectorRead: having({
            tool: TOOL,
            disallowedTools: DENIED,
          }),
        }),
      ]);
      expect(asked[0]).not.toHaveProperty('cwd');
      expect(asked[0]).not.toHaveProperty('envOverride');
      isGone = true;
      await expect(check()).resolves.toMatchObject(FAILED);
      expect(asked).toHaveLength(2);
      expect(runs).toEqual([]);
    } finally {
      for (const path of Object.keys(mocked)) forgetDoMock(path);
    }
  }, 60_000);
});

describe('Stored Agents a person may not use stay out of reach', () => {
  const agent = (id: string, name: string): CoreAgentDefinition => ({
    id,
    name,
    baseModel: 'base-model',
    instructions: 'Help.',
    pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  const kept = agent('agent_model_kept', 'Kept Agent');
  const lost = agent('agent_model_lost', 'Lost Agent');
  const shared = {
    ...agent('agent_model_shared', 'Shared Agent'),
    remoteId: 'remote-shared',
  };
  const basis: ResourceContextBasis = {
    snapshot: {
      context: { kind: 'personal' },
      revision: 1,
      accountEpoch: 1,
      organizations: [],
    },
    accountId: 'user-1',
    enforced: true,
  };
  type ListAllowed = Parameters<typeof readAdvisorAgents>[1];
  const allowedAgents = (
    listAllowed: ListAllowed,
    signal = new AbortController().signal,
  ): ReturnType<typeof readAdvisorAgents> =>
    readAdvisorAgents(
      {
        models: [],
        agents: [kept, shared, lost].map(({ id, updatedAt }) => ({
          id,
          updatedAt,
        })),
        resourceContextEnabled: true,
        modelRegistry: true,
        gatewayCatalog: true,
        agentModels: true,
        ollamaEnabled: false,
        preferencesUnconfirmed: false,
        cursor: {},
        copilot: {},
        opencode: {},
        antigravity: false,
      },
      listAllowed,
      signal,
    );
  const shownIn = async (
    listAllowed: ListAllowed,
  ): Promise<{
    names: string[];
    chosen: 'unavailable' | 'checking' | undefined;
  }> => {
    const view = await projectAdvisorSettings({
      ...(await allowedAgents(listAllowed)),
      sources: {
        collections: [],
        skills: [],
        plugins: [],
        pluginFacts: new Map(),
        mcpServers: [],
      },
      preferences: { ...DEFAULT_PREFERENCES, appAdvisorModel: lost.id },
      botsEnabled: false,
      organizations: [],
      auth: createProviderAuthStateMachine({ epoch: 'test' }).snapshot(),
      usage: null,
      installedOllama: undefined,
    });
    expect(JSON.stringify(view)).not.toContain('Lost Agent');
    return {
      names: view.availableModels.map(({ label }) => label),
      chosen: view.modelFallback?.status,
    };
  };

  it('App Advisor’s settings name only the Agents the check allowed, and still open when it fails', async () => {
    const allowed = [{ agent: kept, remoteId: null }];
    const failing: ListAllowed = () =>
      Promise.reject(new Error('No context yet.'));
    for (const [answer, shown] of [
      [
        (): ReturnType<ListAllowed> =>
          Promise.resolve({ allowed, unchecked: [] }),
        { names: ['Kept Agent'], chosen: 'unavailable' },
      ],
      [
        (): ReturnType<ListAllowed> =>
          Promise.resolve({ allowed, unchecked: [lost.id] }),
        { names: ['Kept Agent'], chosen: 'checking' },
      ],
      [failing, { names: [], chosen: 'checking' }],
    ] as const)
      expect(await shownIn(answer)).toEqual(shown);
    const ended = new AbortController();
    ended.abort(new Error('Ended.'));
    await expect(allowedAgents(failing, ended.signal)).rejects.toThrow(
      'Ended.',
    );
  });

  it('a check that never answers leaves out only what it was checking, within two seconds', async () => {
    const access = createStoredAgentAccess({
      store: {
        list: () =>
          Promise.resolve([kept, shared, { ...lost, remoteId: 'remote-slow' }]),
        get: () => Promise.resolve(null),
      },
      guard: {
        begin: () => Promise.resolve(basis),
        assertUnmoved: () => Promise.resolve(),
        assertStoredAgent: ({ remoteId }) =>
          remoteId === 'remote-slow'
            ? new Promise<never>(() => undefined)
            : Promise.resolve(remoteId ?? null),
      },
      readShared: () => Promise.reject(new Error('Not used here.')),
      recordInstall: () => Promise.resolve(),
    });
    jest.useFakeTimers();
    try {
      for (const [list, names] of [
        [
          (...args: Parameters<ListAllowed>): ReturnType<ListAllowed> =>
            access.list(...args),
          ['Kept Agent', 'Shared Agent'],
        ],
        [(): Promise<never> => new Promise<never>(() => undefined), []],
      ] as const) {
        let shown: object | undefined;
        const reading = shownIn(list).then((view) => (shown = view));
        await jest.advanceTimersByTimeAsync(1_000);
        expect(shown).toBeUndefined();
        await jest.advanceTimersByTimeAsync(1_000);
        expect(shown).toEqual({ names, chosen: 'checking' });
        await reading;
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('no app window is offered the unchecked Agent reads', () => {
    for (const read of ['detectPublic', 'get', 'list'])
      for (const surface of ['main', 'app-advisor'] as const)
        for (const mode of ['authority', 'read-only'] as const)
          expect(
            relayAllows(
              surface,
              'query',
              `core.agentDefinitions.${read}`,
              mode,
            ),
          ).toBe(false);
    expect(
      relayAllows('main', 'query', 'core.agentDefinitions.importReadiness'),
    ).toBe(true);
  });

  it('an older app is told to restart, and the current app updates a shared Agent that has no install receipt', async () => {
    const READER_HEADER = 'X-Shared-Agent-Reader-Version';
    const dataRoot = mkdtempSync(join(tmpdir(), 'stored-agents-'));
    const store = createAgentDefinitionsStore({ dataRoot });
    const { id, name, baseModel, instructions, createdAt, updatedAt } =
      await store.save({
        name: 'Shared Agent',
        baseModel: 'base-model',
        instructions: 'Help.',
        pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
        resourceContextEnabled: true,
      });
    const owner = { type: 'user' as const, id: 'user-1', name: 'Owner' };
    const detail: CoreAgentSharingDetail = {
      id: 'remote-1',
      name,
      modelId: id,
      baseModel,
      instructionsPreview: instructions,
      contentHash: 'a'.repeat(64),
      shareScope: 'private',
      owner,
      createdAt,
      updatedAt,
      createdBy: { id: 'user-1', name: 'Owner', email: null },
      canUpdate: true,
      canDelete: true,
      agent: { version: 1, id, name, baseModel, instructions, plugins: [] },
    };
    await store.writeRemoteMetadata({
      id,
      remoteId: detail.id,
      remoteAccountId: 'user-1',
      remoteContentHash: detail.contentHash,
    });
    const unused = (): Promise<never> =>
      Promise.reject(new Error('Not used here.'));
    const { handlers, hostBridge } = createCoreAgentSharingModule({
      store,
      guard: {
        assertLocalCollectionManagement: unused,
        assertLocalCollectionEntry: unused,
        assertRemoteOwner: unused,
        assertStoredSkill: unused,
        begin: () => Promise.resolve(basis),
        assertUnmoved: () => Promise.resolve(),
        assertStoredAgent: async ({ localId, remoteId }, ports) => {
          const remote = await ports.readRemote(remoteId ?? '');
          await ports.recordMissingReceipt?.(remote, localId, {
            accountId: basis.accountId,
            context: basis.snapshot.context,
            revision: basis.snapshot.revision,
          });
          return remoteId ?? null;
        },
        enforced: () => true,
      },
    });
    let requests: CoreAgentSharingHostRequestPayload[] = [];
    const connect = (
      options?: Parameters<typeof hostBridge.subscribe>[2],
    ): void => {
      requests = [];
      hostBridge.subscribe(
        'app',
        (item) => {
          if (!('payload' in item)) return;
          const { requestId, payload } = item;
          requests.push(payload);
          const answers: Record<string, unknown> = {
            'cloud.http': detail,
            'context.getState': { enabled: true },
            'context.assertShareDestination': owner,
          };
          queueMicrotask(() =>
            hostBridge.respond('app', requestId, {
              ok: true,
              valueJson: JSON.stringify(answers[payload.action] ?? null),
            }),
          );
        },
        options,
      );
    };
    const context = {
      requestId: 'req-1',
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'app',
        authorityId: 'local',
        interfaceKind: 'desktop' as const,
        grants: [],
      },
      metadata: { idempotencyKey: 'update-1' },
      signal: new AbortController().signal,
    };
    const update = async (): Promise<unknown> =>
      handlers.instructions['core.agentSharing.update'](
        { agentId: detail.id, agent: detail.agent },
        context,
      );
    const calls = (method: string): object[] =>
      requests.filter(
        (one) => one.action === 'cloud.http' && one.method === method,
      );
    try {
      connect();
      expect(await update()).toMatchObject({
        ok: false,
        failure: {
          kind: 'unavailable',
          message:
            'Restart the app to update it and its background service, then try again.',
          commitState: 'not-committed',
          retryable: false,
        },
      });
      expect(calls('PUT')).toEqual([]);
      expect(calls('GET')).not.toEqual([]);
      for (const call of calls('GET'))
        expect(call).not.toHaveProperty(['headers', READER_HEADER]);

      connect({ readsPluginPins: true, bindsCheckedInstalls: true });
      expect(await update()).toMatchObject({ ok: true });
      expect(calls('PUT')).toHaveLength(1);
      const before = calls('GET').length;
      expect(before).toBeGreaterThan(0);
      await handlers.queries['core.agentSharing.get'](
        { agentId: detail.id },
        context,
      );
      expect(calls('GET').length).toBeGreaterThan(before);
      for (const call of calls('GET'))
        expect(call).toHaveProperty(['headers', READER_HEADER]);
    } finally {
      hostBridge.dispose();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
