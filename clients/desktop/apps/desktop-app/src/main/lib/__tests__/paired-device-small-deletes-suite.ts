import { AsyncLocalStorage } from 'node:async_hooks';
import { cloudAccountCredentialDigest } from '@canopy/core-runtime/node/cloud-account/authority';
import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { INSTALLED_ITEM_CHANNELS } from '@canopy/desktop-shared/types/installed-items';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type * as AutomationDaemon from '../../__tests__/helpers/automation-daemon';
import * as automationsService from '../../automations/service';
import * as cloudClient from '../../canopy-cloud/client';
import * as cloudConfig from '../../canopy-cloud/config';
import * as accountProvisioning from '../../canopy-cloud/daemon-account-provisioning';
import { definitionSendOptions } from '../../canopy-runtime/daemon-pipeline-definition-import';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import * as daemonHealth from '../../canopy-runtime/electron-daemon-health';
import * as daemonRuntimeClient from '../../canopy-runtime/electron-daemon-runtime-client';
import * as splitPreviewAccess from '../../canopy-runtime/electron-daemon-split-preview-access';
import * as definitionDispatch from '../../canopy-runtime/pipeline-definition-dispatch';
import * as hostedFeatures from '../../local-only/hosted-features';
import * as pipelineOwner from '../../pipelines/daemon-pipeline-owner';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import * as accountStore from '../canopy-cloud-account-store';
import * as githubPoller from '../github-poller';
import { createOrgMemberCodeCreator } from '../org-member-code-create';
import { createOrgMemberMultiRepoCreator } from '../org-member-multi-repo-create';
import { createOrgProjectMaterialization } from '../org-project-materialization';
import { createOrgProjectMover } from '../org-project-move';
import * as orgProjectMoveDeps from '../org-project-move-deps';
import { getDataDir } from '../paths';
import * as preferencesStore from '../preferences-store';
import * as splitTemporaryWorkspace from '../split-temporary-workspace';
import { isRecord } from '../type-guards';

export interface PairedDeviceSmallDeletes {
  caller: CanopyCallerDescriptor;
  runtime: () => DesktopCanopyDispatcher;
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
}

export function registerPairedDeviceSmallDeletesSuite(
  context: PairedDeviceSmallDeletes,
): void {
  describe('a smaller delete from a device that is unpaired before the request is sent', () => {
    const LOST = 'The paired session no longer authorizes this change.';
    const ACCOUNT = 'account-a';
    const UUID = '11111111-1111-4111-8111-111111111111';
    const ENTRY = { apiKey: 'key-a', account: { id: ACCOUNT } };
    const NO_WINDOW = (): null => null;
    const sent: string[] = [];
    const startedBy = new AsyncLocalStorage<symbol>();
    let onlyCase: symbol | undefined;
    const ignoreLeftoversOfEarlierCases = (): void => {
      onlyCase = Symbol('case');
      startedBy.enterWith(onlyCase);
    };
    const record = (entry: string): void => {
      if (onlyCase === undefined || startedBy.getStore() === onlyCase)
        sent.push(entry);
    };
    let signedIn = true;
    let closeInstalledItems: (() => void) | undefined;

    afterEach(() => {
      closeInstalledItems?.();
      closeInstalledItems = undefined;
    });

    const standIn = (value: unknown): jest.Mock =>
      jest.fn().mockReturnValue(value);
    function pretend<T>(value: unknown): T;
    function pretend(value: unknown): unknown {
      return value;
    }
    const sentTo = (operation: RegExp): string[] =>
      sent.filter((entry) => operation.test(entry));

    function whilePaired(isPaired: () => boolean): void {
      jest
        .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
        .mockReturnValue(isPaired);
    }
    function pairedOnArrivalOnly(): void {
      let asked = false;
      whilePaired(() => {
        const paired = !asked;
        asked = true;
        return paired;
      });
    }
    async function refusal(answer: Promise<unknown>): Promise<unknown> {
      const value = await answer.catch((error: unknown) => String(error));
      if (isRecord(value)) return value.error;
      return String(value).includes('input.remote_sidebar_change_refused')
        ? LOST
        : value;
    }

    const client = {
      signal: new AbortController().signal,
      manifest: {
        has: (): boolean => true,
        schemaRevisions: { get: (): number => 99 },
      },
      instruction: (operation: string): Promise<unknown> => {
        record(operation);
        if (operation === 'core.agentDefinitions.access.get')
          return Promise.resolve({
            agent: null,
            checkedFor: { accountId: ACCOUNT, context: null, revision: 0 },
          });
        if (operation === 'core.agentDefinitions.access.list')
          return Promise.resolve({
            allowed: [],
            denied: [],
            unchecked: [],
            checkedFor: { accountId: ACCOUNT, context: null, revision: 0 },
          });
        return Promise.resolve({ ok: true, response: { ok: true } });
      },
      query: (
        operation: string,
        params: { endpointAuthority?: string },
      ): Promise<unknown> => {
        if (operation === 'core.integration.cloudAccount.custody.get')
          return Promise.resolve({
            state: 'active',
            endpointAuthority: params.endpointAuthority,
            credentialDigest: cloudAccountCredentialDigest(ENTRY.apiKey),
            credentialGeneration: 1,
            sessionExpired: false,
          });
        if (operation === 'core.ollama.state.get')
          return Promise.resolve({
            state: { mode: 'external', port: 11434, models: [] },
            installedModels: null,
          });
        return Promise.resolve({});
      },
      openStream: (): Promise<unknown> =>
        Promise.resolve({
          onFrame: () => () => undefined,
          close: () => undefined,
        }),
    };

    beforeEach(() => {
      sent.length = 0;
      onlyCase = undefined;
      signedIn = true;
      const connection = { client, signal: client.signal };
      jest
        .spyOn(bridgeWindow, 'resolveRemoteBridgeSender')
        .mockReturnValue('device-a');
      jest.spyOn(bridgeWindow, 'isRemoteBridgeSender').mockReturnValue(true);
      jest
        .spyOn(daemonHealth.getElectronDaemonHealth(), 'isLatched')
        .mockReturnValue(false);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockImplementation(
          standIn(
            Promise.resolve({
              authorityId: 'local-desktop',
              canonicalDataRoot: getDataDir(),
            }),
          ),
        );
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockImplementation(
          standIn({ get: () => Promise.resolve(connection) }),
        );
      jest
        .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue(undefined);
      jest
        .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
        .mockImplementation((domain) =>
          domain === daemonRuntimeClient.DAEMON_DOMAIN_IDS.cloudAccount
            ? {
                admissionIdentity: (): Promise<string> =>
                  Promise.resolve(ACCOUNT),
                admissionRefused: (): boolean => false,
              }
            : null,
        );
      jest
        .spyOn(accountProvisioning, 'daemonCloudAccountAdmissionIdentity')
        .mockResolvedValue(ACCOUNT);
      jest
        .spyOn(accountStore, 'peekCanopyCloudAccount')
        .mockImplementation(
          jest.fn().mockImplementation(() => (signedIn ? ENTRY : null)),
        );
      jest
        .spyOn(accountStore, 'peekCanopyCloudAccountId')
        .mockImplementation(() => (signedIn ? ACCOUNT : null));
      jest
        .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
        .mockImplementation(
          standIn(Promise.resolve({ status: 'ok', entry: ENTRY })),
        );
      jest
        .spyOn(hostedFeatures, 'organizationProjectsAvailable')
        .mockReturnValue(false);
      jest
        .spyOn(hostedFeatures, 'accountMcpConnectionsAvailable')
        .mockReturnValue(true);
      jest
        .spyOn(cloudConfig, 'getCanopyCloudBaseUrl')
        .mockReturnValue('https://cloud.example.test');
      jest
        .spyOn(cloudClient, 'assertCanopyCloudCapability')
        .mockResolvedValue(undefined);
      jest
        .spyOn(cloudClient, 'resolveCanopyCloudCredentialContext')
        .mockImplementation(
          standIn(
            Promise.resolve({
              ...ENTRY,
              baseUrl: 'https://cloud.example.test',
            }),
          ),
        );
      jest
        .spyOn(cloudClient, 'requestCanopyCloudNoContent')
        .mockImplementation((target, init) => {
          record(`${String(init.method)} ${target}`);
          return Promise.resolve();
        });
      jest
        .spyOn(cloudClient, 'requestCanopyCloudJson')
        .mockImplementation(async (target, init) => {
          await init?.beforeRequest?.();
          record(`${String(init?.method)} ${target}`);
          return {};
        });
      jest
        .spyOn(automationsService, 'getAutomationsService')
        .mockImplementation(
          standIn({
            setCloudScheduleRemote: () => undefined,
            setCloudScheduleHost: () => undefined,
            configure: () => undefined,
            allActivities: () => Promise.resolve([]),
            clearActivityRemoteMetadataByRemoteId: () => Promise.resolve(0),
          }),
        );
      setDesktopCanopyRuntime(context.runtime());
    });

    afterEach(() => {
      setDesktopCanopyRuntime(null);
    });

    const agents = async (): Promise<void> =>
      (await import('../../ipc/agent-models')).registerAgentModelHandlers(
        NO_WINDOW,
      );
    const mcpServers = async (): Promise<void> =>
      (await import('../../ipc/mcp-servers')).registerMcpServerHandlers(
        NO_WINDOW,
      );
    const collections = async (): Promise<void> =>
      (
        await import('../../collections/collection-handlers')
      ).registerCollectionHandlers();
    const localMemory = async (): Promise<void> => {
      (await import('../../ipc/local-memory')).registerLocalMemoryHandlers();
    };
    const workspaceItems = async (): Promise<void> => {
      const dispatcher = standIn({
        query: () => Promise.resolve({ revision: 3 }),
        instruction: client.instruction,
      });
      (await import('../../ipc/workspace-items')).registerWorkspaceItemHandlers(
        {
          dispatcher: pretend(dispatcher()),
          resolveCaller: () => context.caller,
        },
      );
    };
    const automations = async (): Promise<void> => {
      const store = jest.requireMock<typeof AutomationDaemon>(
        '../daemon-automation-store-route',
      );
      jest
        .spyOn(store, 'serveAutomationManage')
        .mockImplementation(() => undefined);
      (await import('../../ipc/automations')).registerAutomationsHandlers({
        getMainWindow: NO_WINDOW,
        getAppAdvisorWindow: NO_WINDOW,
        openAppAdvisorWindow: () =>
          Promise.reject(new Error('No window in this golden.')),
        ensureAppAdvisorWindow: () =>
          Promise.reject(new Error('No window in this golden.')),
        sendAppAdvisorWindowCommand: () => undefined,
      });
    };
    const skills = async (): Promise<void> => {
      const { resetDaemonSkillWriteBridgeForTests } =
        await import('../daemon-skill-write-route');
      resetDaemonSkillWriteBridgeForTests();
      (await import('../../skills/skill-handlers')).registerSkillHandlers();
    };
    const plugins = async (): Promise<void> => {
      const service = await import('../../plugins/plugin-service');
      jest
        .spyOn(service, 'codexPinnedRemoveRefusal')
        .mockResolvedValue(undefined);
      (await import('../../plugins/plugin-handlers')).registerPluginHandlers();
    };
    const workflows = async (): Promise<void> => {
      const chats =
        await import('../../pipeline-editor/workflow-chat-registry');
      jest
        .spyOn(chats, 'retireDeletedWorkflowChatScopesInBackground')
        .mockImplementation(() => undefined);
      const runtime = context.runtime();
      const send = runtime.instruction.bind(runtime);
      jest.spyOn(runtime, 'instruction').mockImplementation((...args) => {
        if (args[0] !== 'core.pipeline.definition.delete') return send(...args);
        sent.push(args[0]);
        return Promise.resolve({});
      });
      (
        await import('../../pipelines/pipeline-handlers')
      ).registerPipelineHandlers();
    };
    const transfers = async (): Promise<void> => {
      (
        await import('../../ipc/session-transfer')
      ).registerSessionTransferHandlers(NO_WINDOW);
    };

    interface Row {
      readonly name: string;
      readonly channel: string;
      readonly args: readonly unknown[];
      readonly sends: RegExp;
      readonly register: () => Promise<unknown>;
      readonly signedOut?: true;
    }

    const rows: Row[] = [
      {
        name: 'agentsDelete',
        channel: IPC_CHANNELS.agentsDelete,
        args: [{ id: 'agent_model_helper' }],
        sends: /^core\.agentDefinitions\.delete$/,
        register: agents,
      },
      {
        name: 'agentsUninstallPublic',
        channel: IPC_CHANNELS.agentsUninstallPublic,
        args: [
          {
            agentId: 'agent_model_helper',
            externalId: 'public-a',
            contentHash: 'h',
          },
        ],
        sends: /^core\.agentDefinitions\.uninstallPublic$/,
        register: agents,
      },
      {
        name: 'agentsSharedDelete',
        channel: IPC_CHANNELS.agentsSharedDelete,
        args: [{ agentId: 'shared-a' }],
        sends: /^core\.agentSharing\.delete$/,
        register: agents,
      },
      {
        name: 'accountProxyRemoveAccount',
        channel: IPC_CHANNELS.accountProxyRemoveAccount,
        args: [{ authIndex: 'a1b2c3d0' }],
        sends: /^DELETE proxy \/credentials/,
        register: async () => {
          const connection = {
            id: 'proxy-a',
            kind: 'server',
            url: 'https://proxy.example.test',
          };
          const saved = await preferencesStore.readPreferencesFile();
          const credentials = await import('../account-proxy-credential-store');
          const management =
            await import('../../account-proxy/management-client');
          const { daemonAccountProxy } =
            await import('../daemon-account-proxy-route');
          jest
            .spyOn(preferencesStore, 'readPreferencesFile')
            .mockImplementation(
              standIn(
                Promise.resolve({
                  ...saved,
                  accountProxyEnabled: true,
                  accountProxyConnection: connection,
                }),
              ),
            );
          jest
            .spyOn(credentials, 'loadAccountProxyCredentials')
            .mockResolvedValue({
              managementKey: 'management',
              clientKey: null,
              keyRejection: null,
            });
          jest
            .spyOn(management, 'requestAccountProxyManagement')
            .mockImplementation(
              jest
                .fn()
                .mockImplementation(
                  ({
                    method,
                    path: target,
                  }: {
                    method: string;
                    path: string;
                  }) => {
                    if (method === 'DELETE')
                      sent.push(`DELETE proxy ${target}`);
                    return Promise.resolve({
                      version: null,
                      body:
                        target === '/credentials'
                          ? {
                              files: [
                                {
                                  id: 'account-one',
                                  name: 'account-one.json',
                                  auth_index: 'a1b2c3d0',
                                  provider: 'claude',
                                  status: 'active',
                                },
                              ],
                            }
                          : {},
                    });
                  },
                ),
            );
          jest.spyOn(daemonAccountProxy, 'removeAccount').mockImplementation(
            standIn(
              Promise.resolve({
                ok: true,
                connection,
                method: 'DELETE',
                path: '/credentials',
                authIndex: 'a1b2c3d0',
              }),
            ),
          );
          const { getAccountProxyStatus } =
            await import('../../account-proxy/service');
          await getAccountProxyStatus({ refresh: true });
          (
            await import('../../ipc/account-proxy')
          ).registerAccountProxyHandlers();
        },
      },
      {
        name: 'ollamaDeleteModel',
        channel: IPC_CHANNELS.ollamaDeleteModel,
        args: [{ model: 'llama3' }],
        sends: /^core\.ollama\.model\.remove$/,
        register: async () =>
          (await import('../../ipc/ollama')).registerOllamaHandlers(NO_WINDOW),
      },
      {
        name: 'panelLayoutDelete',
        channel: IPC_CHANNELS.panelLayoutDelete,
        args: [{ projectId: 'app', worktreeId: 'task' }],
        sends: /^core\.panelLayout\.worktree\.delete$/,
        register: async () => {
          (await import('../../ipc/panel-layout')).registerPanelLayoutHandlers(
            pretend(undefined),
          );
        },
      },
      {
        name: 'chatSessionCloudExportDelete',
        channel: IPC_CHANNELS.chatSessionCloudExportDelete,
        args: [{ exportId: 'export-a' }],
        sends: /^core\.chat\.transfer\.delete$/,
        register: transfers,
      },
      {
        name: 'chatSessionImportDiscard',
        channel: IPC_CHANNELS.chatSessionImportDiscard,
        args: [{ exportId: 'export-a' }],
        sends: /^core\.chat\.transfer\.import\.discard$/,
        register: transfers,
      },
      {
        name: 'automationsDelete',
        channel: IPC_CHANNELS.automationsDelete,
        args: [{ id: 'automation-a' }],
        sends: /^core\.automation\.manage\.delete$/,
        register: automations,
      },
      {
        name: 'githubSplitPrDiscard',
        channel: IPC_CHANNELS.githubSplitPrDiscard,
        args: [{ projectId: 'app', worktreeId: 'task' }],
        sends: /^core\.pullRequest\.splitWorkflow\.discard$/,
        register: async () => {
          jest
            .spyOn(githubPoller, 'startPolling')
            .mockImplementation(() => undefined);
          (await import('../../ipc/github')).registerGitHubHandlers(NO_WINDOW, {
            dispatcher: context.runtime(),
            resolveCaller: () => context.caller,
          });
        },
      },
      {
        name: 'personalOrganizationUpgradeConvert',
        channel: IPC_CHANNELS.personalOrganizationUpgradeConvert,
        args: [
          { operationId: UUID, organizationId: UUID, workspaceIds: ['app'] },
        ],
        sends: /^core\.workspace\.personalUpgrade\.convert$/,
        register: async () =>
          (
            await import('../../ipc/personal-organization-upgrade')
          ).registerPersonalOrganizationUpgradeHandlers(),
      },
      {
        name: 'workspaceNotesDelete',
        channel: IPC_CHANNELS.workspaceNotesDelete,
        args: [{ projectId: 'app', noteId: 'plan' }],
        sends: /^core\.workspace\.item\.delete$/,
        register: workspaceItems,
      },
      {
        name: 'workspacePromptsDelete',
        channel: IPC_CHANNELS.workspacePromptsDelete,
        args: [{ projectId: 'app', promptId: 'review' }],
        sends: /^core\.workspace\.item\.delete$/,
        register: workspaceItems,
      },
      {
        name: 'workspaceAttachmentsDelete',
        channel: IPC_CHANNELS.workspaceAttachmentsDelete,
        args: [{ projectId: 'app', worktreeId: 'task', filename: 'shot.png' }],
        sends: /^core\.workspace\.item\.delete$/,
        register: workspaceItems,
      },
      {
        name: 'localMemoryDeleteItem',
        channel: IPC_CHANNELS.localMemoryDeleteItem,
        args: [{ scope: 'user', fileKey: 'a.md', itemId: 'a', revision: '1' }],
        sends: /^core\.memory\.item\.delete$/,
        register: localMemory,
      },
      {
        name: 'localMemoryDeleteFile',
        channel: IPC_CHANNELS.localMemoryDeleteFile,
        args: [{ scope: 'user', fileKey: 'a.md', revision: '1' }],
        sends: /^core\.memory\.document\.delete$/,
        register: localMemory,
      },
      {
        name: 'automationsSharedDelete',
        channel: IPC_CHANNELS.automationsSharedDelete,
        args: [{ automationId: 'shared-a' }],
        sends: /^core\.automation\.shared\.delete$/,
        register: automations,
      },
      {
        name: 'MCP_SERVER_CHANNELS.REMOVE_ACCOUNT',
        channel: MCP_SERVER_CHANNELS.REMOVE_ACCOUNT,
        args: ['connection-a'],
        sends: /^DELETE .*connection-a/,
        register: mcpServers,
      },
      {
        name: 'MCP_SERVER_CHANNELS.REMOVE_ACCOUNT of an unfinished sign-in',
        channel: MCP_SERVER_CHANNELS.REMOVE_ACCOUNT,
        args: ['connection-a', { unlessConnected: true }],
        sends: /^POST .*connection-a\/abandon$/,
        register: mcpServers,
      },
      {
        name: 'MCP_SERVER_CHANNELS.DELETE_SERVER',
        channel: MCP_SERVER_CHANNELS.DELETE_SERVER,
        args: [UUID],
        sends: /^core\.catalog\.mcpServer\.delete$/,
        register: mcpServers,
      },
      {
        name: 'INSTALLED_ITEM_CHANNELS.UNINSTALL',
        channel: INSTALLED_ITEM_CHANNELS.UNINSTALL,
        args: [{ target: { kind: 'mcp-server', serverId: 'server-a' } }],
        sends: /^core\.catalog\.installedItems\.uninstall$/,
        register: async () => {
          const admission =
            await import('../../installed-items/installed-item-admission');
          const contexts = await import('../workspace-context-service');
          jest
            .spyOn(admission, 'unscopedInstalledItemMutationAdmission')
            .mockResolvedValue({
              requestedScope: null,
              validateCurrent: () => Promise.resolve(),
            });
          jest
            .spyOn(contexts, 'getWorkspaceScopingContext')
            .mockReturnValue(undefined);
          jest
            .spyOn(contexts, 'getWorkspaceContextService')
            .mockImplementation(standIn({ accountId: () => ACCOUNT }));
          closeInstalledItems = (
            await import('../../ipc/installed-items')
          ).registerInstalledItemHandlers();
        },
      },
      {
        name: 'COLLECTIONS_CHANNELS.DELETE_COLLECTION',
        channel: COLLECTIONS_CHANNELS.DELETE_COLLECTION,
        args: [UUID],
        sends: /^core\.catalog\.collection\.delete$/,
        register: collections,
      },
      {
        name: 'COLLECTIONS_CHANNELS.SHARED_DELETE through core-daemon',
        channel: COLLECTIONS_CHANNELS.SHARED_DELETE,
        args: [{ collectionId: 'shared-a' }],
        sends: /^core\.catalog\.collection\.shared\.delete$/,
        register: collections,
      },
      {
        name: 'COLLECTIONS_CHANNELS.SHARED_DELETE from the app',
        channel: COLLECTIONS_CHANNELS.SHARED_DELETE,
        args: [{ collectionId: 'shared-a' }],
        sends: /^DELETE .*shared-a$/,
        register: collections,
        signedOut: true,
      },
      {
        name: 'SKILLS_CHANNELS.REMOVE',
        channel: SKILLS_CHANNELS.REMOVE,
        args: ['custom:app', 'skill-a'],
        sends: /^core\.catalog\.skill\.remove$/,
        register: skills,
      },
      {
        name: 'SKILLS_CHANNELS.SHARED_DELETE through core-daemon',
        channel: SKILLS_CHANNELS.SHARED_DELETE,
        args: [{ skillId: 'shared-a' }],
        sends: /^core\.catalog\.skill\.shared\.delete$/,
        register: skills,
      },
      {
        name: 'SKILLS_CHANNELS.SHARED_DELETE from the app',
        channel: SKILLS_CHANNELS.SHARED_DELETE,
        args: [{ skillId: 'shared-a' }],
        sends: /^DELETE .*shared-a$/,
        register: skills,
        signedOut: true,
      },
      {
        name: 'PLUGINS_CHANNELS.REMOVE',
        channel: PLUGINS_CHANNELS.REMOVE,
        args: [{ id: 'marketplace-a' }],
        sends: /^core\.catalog\.pluginMarketplace\.remove$/,
        register: plugins,
      },
      {
        name: 'PLUGINS_CHANNELS.SHARED_DELETE through core-daemon',
        channel: PLUGINS_CHANNELS.SHARED_DELETE,
        args: [{ remoteId: 'shared-a' }],
        sends: /^core\.catalog\.plugin\.shared\.delete$/,
        register: plugins,
      },
      {
        name: 'PLUGINS_CHANNELS.SHARED_DELETE from the app',
        channel: PLUGINS_CHANNELS.SHARED_DELETE,
        args: [{ remoteId: 'shared-a' }],
        sends: /^DELETE .*shared-a$/,
        register: plugins,
        signedOut: true,
      },
      {
        name: 'PIPELINE_CHANNELS.DELETE',
        channel: PIPELINE_CHANNELS.DELETE,
        args: ['workflow-a'],
        sends: /^core\.pipeline\.definition\.delete$/,
        register: workflows,
      },
      {
        name: 'PIPELINE_CHANNELS.DELETE of a workflow made for an automation',
        channel: PIPELINE_CHANNELS.DELETE,
        args: [
          'workflow-a',
          { discardInstallAssets: true, expectedRevision: 1 },
        ],
        sends: /^core\.pipeline\.definition\.delete$/,
        register: workflows,
      },
      {
        name: 'PIPELINE_CHANNELS.SHARED_DELETE',
        channel: PIPELINE_CHANNELS.SHARED_DELETE,
        args: [{ remoteId: 'shared-a' }],
        sends: /^core\.pipeline\.shared\.delete$/,
        register: workflows,
      },
    ];

    it.each(rows)(
      '$name is refused, and works while it stays paired',
      async ({ channel, args, sends, register, signedOut }) => {
        signedIn = !signedOut;
        await register();
        sent.length = 0;
        pairedOnArrivalOnly();
        expect(await refusal(context.invoke(channel, ...args))).toBe(LOST);
        expect(sentTo(sends)).toEqual([]);

        whilePaired(() => true);
        await refusal(context.invoke(channel, ...args));
        expect(sentTo(sends)).toHaveLength(1);
      },
    );

    it('deleting a workflow is refused after the app connected, with the reason', async () => {
      ignoreLeftoversOfEarlierCases();
      definitionDispatch.setDefaultPipelineDefinitionRouteProvider(
        standIn({
          clientInstanceId: 'electron-main:definition-test',
          serves: () => true,
          delete: (_params: unknown, options?: object) => {
            definitionSendOptions(options, client);
            sent.push('definition route');
            return Promise.resolve({});
          },
        }),
      );
      try {
        expect(
          await definitionDispatch.deleteUserPipeline(
            'workflow-a',
            1,
            undefined,
            () => {
              throw new Error(LOST);
            },
          ),
        ).toEqual({ success: false, error: LOST });
        expect(sent).toEqual([]);
        await definitionDispatch.deleteUserPipeline('workflow-a', 1);
        expect(sent).toEqual(['definition route']);
      } finally {
        definitionDispatch.setDefaultPipelineDefinitionRouteProvider(null);
      }
    });

    it('splitting a temporary project asks again before it spends the approval, except on this computer', async () => {
      ignoreLeftoversOfEarlierCases();
      const asksAgain: boolean[] = [];
      const approval = standIn({
        previewRevision: 'preview-a',
        repos: [],
        root: { present: true, canArchive: true },
      });
      const done = standIn({});
      jest
        .spyOn(splitTemporaryWorkspace, 'splitTemporaryWorkspaceWorktree')
        .mockImplementation(async (_request, hooks) => {
          asksAgain.push(hooks?.assertCanRemove !== undefined);
          await hooks?.consumeDestructiveApproval?.(pretend(approval()));
          return pretend(done());
        });
      jest
        .spyOn(
          splitPreviewAccess,
          'consumeDaemonSplitTemporaryDestructiveApprovalOnDaemon',
        )
        .mockImplementation((_params, assertCanRemove) => {
          assertCanRemove?.();
          sent.push('spend approval');
          return Promise.resolve(done());
        });
      const split = (): Promise<unknown> =>
        context.invoke(IPC_CHANNELS.workspaceSplitTemporary, {
          workspaceId: 'temporary',
          worktreeId: 'task',
          selections: { api: 'split' },
        });
      whilePaired(() => false);
      expect(await refusal(split())).toBe(LOST);
      expect(asksAgain).toEqual([]);

      pairedOnArrivalOnly();
      expect(await refusal(split())).toBe(LOST);
      expect(asksAgain).toEqual([true]);
      expect(sent).toEqual([]);

      jest.mocked(bridgeWindow.remoteBridgeCommitGuard).mockRestore();
      jest.mocked(bridgeWindow.isRemoteBridgeSender).mockRestore();
      jest.mocked(bridgeWindow.resolveRemoteBridgeSender).mockRestore();
      await split();
      expect(asksAgain).toEqual([true, false]);
      expect(sent).toEqual(['spend approval']);
    });

    it.each(['single-repo', 'multi-repo', 'cowork'])(
      'moving a %s project creates nothing in the organization',
      async (type) => {
        ignoreLeftoversOfEarlierCases();
        const item = {
          id: 'personal-a',
          type,
          name: 'Personal',
          repoPath: '/repo',
          repos: [{ id: 'api', name: 'api', repoPath: '/repo' }],
          worktrees: [],
        };
        const create = (): Promise<never> => {
          sent.push('create organization project');
          return Promise.reject(
            new cloudClient.CanopyCloudClientError(
              'http-error',
              'The organization has no room for another project.',
              409,
            ),
          );
        };
        const readItems = standIn(Promise.resolve([item]));
        const eligible = (): Promise<boolean> => Promise.resolve(true);
        const materialization = createOrgProjectMaterialization(
          pretend({
            now: () => '2026-12-25T00:00:00.000Z',
            access: () =>
              Promise.resolve({
                enabled: true,
                accountId: ACCOUNT,
                capabilities: [
                  'org-projects-v1',
                  'org-member-code-projects-v1',
                ],
              }),
            readItems,
            workspace: {
              readOwnership: () => Promise.resolve({ authority: 'ok', type }),
              readRemoteUrl: () => Promise.resolve(null),
            },
            cloud: {
              createMemberCoworkProject: create,
              createMemberMultiRepoProject: create,
            },
          }),
        );
        const code = createOrgMemberCodeCreator(
          pretend({
            eligible,
            inspect: () =>
              Promise.resolve({
                kind: 'code',
                target: 'new',
                repository: null,
                personalWorkspaceId: item.id,
              }),
            cloud: { create },
          }),
        );
        const multiRepo = createOrgMemberMultiRepoCreator(
          pretend({
            eligible,
            materialization: {
              adoptMultiRepoWorkspace: (
                ...args: Parameters<
                  typeof materialization.convertMultiRepoWorkspace
                >
              ): ReturnType<typeof materialization.convertMultiRepoWorkspace> =>
                materialization.convertMultiRepoWorkspace(...args),
            },
          }),
        );
        jest.spyOn(orgProjectMoveDeps, 'getOrgProjectMover').mockReturnValue(
          createOrgProjectMover({
            readItems,
            eligible,
            code,
            multiRepo,
            materialization,
          }),
        );
        (await import('../../ipc/org-projects')).registerOrgProjectsHandlers();
        const move = (): Promise<unknown> =>
          context.invoke(IPC_CHANNELS.orgProjectsMoveWorkspace, {
            workspaceId: item.id,
            organizationId: UUID,
          });
        pairedOnArrivalOnly();
        expect(await refusal(move())).toBe(LOST);
        expect(sent).toEqual([]);

        whilePaired(() => true);
        expect(await move()).toMatchObject({ ok: false });
        expect(sent).toEqual(['create organization project']);
      },
    );
  });
}
