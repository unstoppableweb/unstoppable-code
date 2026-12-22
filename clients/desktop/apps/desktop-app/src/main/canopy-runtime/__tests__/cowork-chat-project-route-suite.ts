import { CanopyClientError } from '@canopy/core-client';
import { CoreTemplateShareDocumentBuildParamsSchema } from '@canopy/protocol/canopy-core';
import {
  DAEMON_COWORK_CHAT_PROJECT_PLATFORMS,
  applyCoworkTemplateInstallInDaemon,
  buildWorkspaceTemplateDocumentInDaemon,
  createTemplateShareInDaemon,
  getTemplateShareSnapshotInDaemon,
  loadCoworkInstructionsInDaemon,
  provisionCoworkWorkspaceInDaemon,
  recordCoworkTemplateShareInDaemon,
  republishTemplateShareInDaemon,
  resolveReviewedTemplatePinsInDaemon,
  revokeTemplateShareInDaemon,
  saveCoworkInstructionsInDaemon,
  ensureOrgDefaultCoworkInDaemon,
} from '../../lib/daemon-cowork-chat-project-route';
import { buildDesktopWorkspaceTemplateDocument } from '../../plugins/workspace-template-authoring';
import { CanopyCloudClientError } from '../../canopy-cloud/client';
import { trackCloudWrites } from '../../canopy-cloud/cloud-write-tracking';
import * as daemonAccess from '../electron-daemon-access';
import * as daemonHealth from '../electron-daemon-health';
import * as daemonRuntimeClient from '../electron-daemon-runtime-client';
import * as accountStore from '../../lib/canopy-cloud-account-store';
import * as paths from '../../lib/paths';
import * as sidebarItems from '../../lib/sidebar-items';
import * as sharedItemSubscriptions from '../../canopy-cloud/shared-item-subscriptions';
import {
  createCoworkWorkspaceFromBlueprint,
  createCoworkWorkspaceFromTemplate,
} from '../../lib/cowork-workspace-crud';
import type { ChatProjectData } from '@canopy/desktop-shared/types';

export function registerCoworkChatProjectRouteSuite(): void {
  describe('daemon-cowork-chat-project-route (CAN-9912 L6)', () => {
    const query = jest.fn<
      Promise<unknown>,
      [string, unknown, Record<string, unknown>?]
    >();
    const instruction = jest.fn();

    beforeEach(() => {
      query.mockReset();
      instruction.mockReset();
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
        isLatched: () => false,
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'local-desktop',
          canonicalDataRoot: '/tmp/canopy-data',
        });
      jest.spyOn(paths, 'getDataDir').mockReturnValue('/tmp/canopy-data');
      jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true);
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: jest.fn().mockResolvedValue({
          client: {
            query,
            instruction,
            signal: new AbortController().signal,
          },
        }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      jest.spyOn(daemonRuntimeClient, 'getDaemonDomainRoute').mockReturnValue({
        admissionIdentity: jest
          .fn()
          .mockResolvedValue({ accountId: 'acct-1', credentialGeneration: 1 }),
        admissionRefused: jest.fn().mockReturnValue(false),
      });
      jest
        .spyOn(accountStore, 'peekCanopyCloudAccountId')
        .mockReturnValue('acct-1');
      jest
        .spyOn(accountStore, 'subscribeCanopyCloudAccountChanges')
        .mockReturnValue(() => undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('enables all desktop platforms including win32', () => {
      expect(DAEMON_COWORK_CHAT_PROJECT_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes chat-project:load-claude-md and chat-project:save-claude-md to core.workspace.cowork.instructions.{load,save}', async () => {
      query.mockResolvedValueOnce({
        content: '# Hello',
        fileName: 'CLAUDE.md',
        layout: 'alias',
        revision: 'rev-1',
      });
      await expect(
        loadCoworkInstructionsInDaemon('cowork-default', (m) => new Error(m)),
      ).resolves.toMatchObject({ content: '# Hello', revision: 'rev-1' });
      expect(query).toHaveBeenCalledWith(
        'core.workspace.cowork.instructions.load',
        { workspaceId: 'cowork-default' },
      );

      instruction.mockResolvedValueOnce({ status: 'saved' });
      await expect(
        saveCoworkInstructionsInDaemon(
          'cowork-default',
          { content: '# Updated', revision: 'rev-1' },
          (m) => new Error(m),
        ),
      ).resolves.toEqual({ status: 'saved' });
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.cowork.instructions.save',
        {
          workspaceId: 'cowork-default',
          content: '# Updated',
          revision: 'rev-1',
        },
      );
    });

    it('routes chat-project:template-share-get, chat-project:template-share-publish, and chat-project:template-share-revoke to core.workspace.templateShare.* and core.workspace.cowork.templateShare.record', async () => {
      query.mockResolvedValueOnce({
        snapshot: {
          entity: 'workspace',
          externalId: 'share-1',
          contentHash: 'h1',
          template: { version: 2, name: 'T' },
          authorUsername: 'alice',
          updatedAt: '2026-12-19T00:00:00.000Z',
        },
      });
      await expect(
        getTemplateShareSnapshotInDaemon('share-1', undefined, {
          readPluginPins: true,
        }),
      ).resolves.toMatchObject({ externalId: 'share-1' });

      expect(query).toHaveBeenCalledWith(
        'core.workspace.templateShare.snapshot.get',
        { externalId: 'share-1', readPluginPins: true },
        expect.objectContaining({
          metadata: { expectedCloudAccountId: 'acct-1' },
        }),
      );

      query.mockResolvedValueOnce({ refs: [] });
      await expect(resolveReviewedTemplatePinsInDaemon([])).resolves.toEqual(
        [],
      );
      expect(query).toHaveBeenCalledWith(
        'core.workspace.templateShare.pins.resolve',
        { refs: [] },
      );

      instruction.mockResolvedValueOnce({
        externalId: 'share-1',
        sharePath: '/s/w/share-1',
        pinnedContentHash: 'h1',
      });
      const tracked = trackCloudWrites(() =>
        createTemplateShareInDaemon(
          {
            version: 2,
            name: 'T',
            description: '',
            instructions: '',
            plugins: [],
            customSkills: [],
            starterPrompts: [],
          },
          'pub-key-1',
        ),
      );
      await expect(tracked.result).resolves.toMatchObject({
        externalId: 'share-1',
      });
      expect(tracked.writeSent()).toBe(true);
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.templateShare.desktop.create',
        expect.objectContaining({ clientPublicationKey: 'pub-key-1' }),
        expect.objectContaining({
          metadata: { expectedCloudAccountId: 'acct-1' },
        }),
      );

      instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.workspace.templateShare.cloudError',
          message: 'HTTP 404: Share not found',
          retry: { kind: 'never' },
          details: {
            cloudErrorCode: 'http-error',
            httpStatus: 404,
            serverCode: 'not_found',
            isValidatedServerError: true,
          },
        }),
      );
      let caught: unknown;
      try {
        await republishTemplateShareInDaemon('share-1', {
          version: 2,
          name: 'T',
          description: '',
          instructions: '',
          plugins: [],
          customSkills: [],
          starterPrompts: [],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CanopyCloudClientError);
      if (caught instanceof CanopyCloudClientError) {
        expect(caught.status).toBe(404);
        expect(caught.serverCode).toBe('not_found');
      }
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.templateShare.desktop.republish',
        expect.objectContaining({ externalId: 'share-1' }),
        expect.objectContaining({
          metadata: { expectedCloudAccountId: 'acct-1' },
        }),
      );

      instruction.mockResolvedValueOnce({ ok: true });
      await expect(
        revokeTemplateShareInDaemon('share-1'),
      ).resolves.toBeUndefined();
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.templateShare.desktop.revoke',
        { externalId: 'share-1' },
        expect.objectContaining({
          metadata: { expectedCloudAccountId: 'acct-1' },
        }),
      );

      instruction.mockResolvedValueOnce({ workspaceId: 'cowork-default' });
      await expect(
        recordCoworkTemplateShareInDaemon({
          workspaceId: 'cowork-default',
          change: { kind: 'publication', publicationKey: 'pub-key-1' },
        }),
      ).resolves.toBeUndefined();
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.cowork.templateShare.record',
        expect.objectContaining({ workspaceId: 'cowork-default' }),
      );
    });

    it('routes chat-project:list and chat-project:ensure-org-default-cowork to core.workspace.cowork.provision and core.workspace.cowork.orgDefault.ensure', async () => {
      instruction.mockResolvedValueOnce({
        item: {
          id: 'cowork-default',
          name: 'Chats',
          type: 'cowork',
          color: '#3b82f6',
          collapsed: false,
          order: 0,
        },
        scaffold: true,
        notify: true,
      });
      await expect(
        provisionCoworkWorkspaceInDaemon({
          workspaceId: 'cowork-default',
          name: 'Chats',
          createdAt: '2025-01-01T00:00:00.000Z',
        }),
      ).resolves.toMatchObject({ scaffold: true, notify: true });
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.cowork.provision',
        expect.objectContaining({ workspaceId: 'cowork-default' }),
      );

      instruction.mockResolvedValueOnce({
        workspaceId: 'cowork-org-1',
        instanceId: 'inst-1',
        scaffold: true,
        notify: true,
      });
      await expect(
        ensureOrgDefaultCoworkInDaemon({
          organizationId: '11111111-1111-4111-8111-111111111111',
          deviceId: 'dev-1',
          installationGeneration: 1,
          name: 'Chats',
          createdAt: '2025-01-01T00:00:00.000Z',
        }),
      ).resolves.toMatchObject({ workspaceId: 'cowork-org-1', notify: true });
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.cowork.orgDefault.ensure',
        expect.objectContaining({
          organizationId: '11111111-1111-4111-8111-111111111111',
        }),
        expect.objectContaining({
          metadata: { expectedCloudAccountId: 'acct-1' },
        }),
      );
    });

    // CAN-9908: chat-project:create-from-template's seed and completion.
    it('routes chat-project:create-from-template seeds and completions to core.workspace.cowork.templateInstall.apply with no in-process fallback', async () => {
      const item = {
        id: 'cowork-tpl',
        name: 'Launch',
        type: 'cowork',
        color: '#123456',
        collapsed: false,
        order: 1,
        installedFromTemplateExternalId: 'share-1',
      };
      instruction.mockResolvedValueOnce({ workspaceId: 'cowork-tpl', item });
      const params = {
        workspaceId: 'cowork-tpl',
        defaultPluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        },
        change: {
          kind: 'complete' as const,
          externalId: 'share-1',
          contentHash: 'b'.repeat(64),
        },
      };
      await expect(applyCoworkTemplateInstallInDaemon(params)).resolves.toEqual(
        item,
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.cowork.templateInstall.apply',
        params,
      );

      // A malformed item is refused, never projected.
      instruction.mockResolvedValueOnce({
        workspaceId: 'cowork-tpl',
        item: { id: 'cowork-tpl' },
      });
      await expect(applyCoworkTemplateInstallInDaemon(params)).rejects.toThrow(
        'Invalid Cowork template install response',
      );

      // A daemon refusal stays typed.
      instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.workspace.cowork.notFound',
          message: 'Chat project not found',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        applyCoworkTemplateInstallInDaemon(params),
      ).rejects.toMatchObject({
        payload: { code: 'core.workspace.cowork.notFound' },
      });

      // A latched daemon refuses; main does not write the files itself.
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
        isLatched: () => true,
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
      instruction.mockClear();
      await expect(
        applyCoworkTemplateInstallInDaemon(params),
      ).rejects.toThrow();
      expect(instruction).not.toHaveBeenCalled();
    });

    // CAN-9908: an install the daemon can't seed creates nothing, and a
    // retry after a failed seed reseeds the project it made.
    it('refuses a template or Blueprint install before creating a project while core-daemon cannot seed it, and reseeds the project a failed seed made on retry', async () => {
      const template = {
        version: 2 as const,
        name: 'Launch',
        description: 'Ship it',
        instructions: '# Template rules\n',
        plugins: [],
        customSkills: [],
        starterPrompts: [],
      };
      const selections = { collectionIds: [], skillRefs: [], pluginRefs: [] };
      const source = {
        externalId: '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a',
        contentHash: 'b'.repeat(64),
      };
      const unseeded = {
        id: 'cowork-launch',
        name: 'Launch',
        type: 'cowork',
        color: '#3b82f6',
        collapsed: false,
        order: 1,
      };
      const create = jest
        .fn<Promise<ChatProjectData>, [string]>()
        .mockResolvedValue(unseeded as unknown as ChatProjectData);
      const listed = jest
        .spyOn(sidebarItems, 'readAllSidebarItems')
        .mockResolvedValue({ items: [] } as unknown as Awaited<
          ReturnType<typeof sidebarItems.readAllSidebarItems>
        >);
      jest
        .spyOn(sharedItemSubscriptions, 'recordSharedItemInstall')
        .mockImplementation(() => undefined);

      // Serving another data root: refused typed, nothing created.
      jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(false);
      await expect(
        createCoworkWorkspaceFromTemplate(template, selections, source, {
          create,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      // Latched: the Blueprint path is refused the same way.
      jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true);
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
        isLatched: () => true,
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
      await expect(
        createCoworkWorkspaceFromBlueprint(template, selections, source, {
          create,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(create).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();

      // Served again: the first seed fails after the create, the retry
      // reseeds that project instead of creating a second.
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
        isLatched: () => false,
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
      instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'unavailable',
          code: 'core.workspace.cowork.unavailable',
          message: 'The workspace index is unavailable',
          retry: { kind: 'same_request' },
        }),
      );
      await expect(
        createCoworkWorkspaceFromTemplate(template, selections, source, {
          create,
        }),
      ).rejects.toMatchObject({
        payload: { code: 'core.workspace.cowork.unavailable' },
      });
      listed.mockResolvedValue({ items: [unseeded] } as unknown as Awaited<
        ReturnType<typeof sidebarItems.readAllSidebarItems>
      >);
      instruction.mockResolvedValueOnce({
        workspaceId: 'cowork-launch',
        item: {
          ...unseeded,
          installedFromTemplateExternalId: source.externalId,
          installedFromTemplateContentHash: source.contentHash,
        },
      });
      const project = await createCoworkWorkspaceFromTemplate(
        template,
        selections,
        source,
        { create },
      );
      expect(create).toHaveBeenCalledTimes(1);
      expect(instruction).toHaveBeenCalledTimes(2);
      for (const [method, params] of instruction.mock.calls)
        expect([method, params]).toMatchObject([
          'core.workspace.cowork.templateInstall.apply',
          {
            workspaceId: 'cowork-launch',
            change: {
              kind: 'seed',
              origin: { kind: 'template', externalId: source.externalId },
            },
          },
        ]);
      expect(project).toMatchObject({
        id: 'cowork-launch',
        installedFromTemplateContentHash: source.contentHash,
      });
    });

    it('routes chat-project:template-build through buildDesktopWorkspaceTemplateDocument to core.workspace.templateShare.document.build', async () => {
      const builtPayload = {
        document: {
          version: 2 as const,
          name: 'Team Template',
          description: 'Shared workspace',
          color: '#3b82f6',
          instructions: 'Follow steps',
          plugins: [],
          customSkills: [
            {
              clientKey: 'custom:app/notes',
              name: 'notes',
              rawSkill: '# Notes',
            },
          ],
          starterPrompts: [],
        },
        omitted: {
          mcpServers: false,
          unresolvedRefs: [],
        },
      };
      query.mockResolvedValueOnce(builtPayload);

      const orgOwner = {
        type: 'organization' as const,
        organizationId: 'org-1',
      };
      const project = {
        id: 'cowork-1',
        name: 'Team Template',
        description: 'Shared workspace',
        color: '#3b82f6',
        createdAt: '2026-12-19T00:00:00.000Z',
        defaultPluginSelections: {
          collectionIds: ['11111111-1111-4111-8111-111111111111'],
          skillRefs: [
            { sourceId: 'custom:app', skillName: 'notes', owner: orgOwner },
          ],
          pluginRefs: [
            {
              marketplaceId: 'mkt-acme',
              pluginName: 'helper',
              owner: orgOwner,
            },
          ],
          mcpServerRefs: [
            {
              serverId: 'abcdef01',
              configId: 'aaaaaaaa',
              owner: orgOwner,
            },
          ],
          mcpHttpAuthPreferences: [
            {
              target: {
                kind: 'standalone' as const,
                serverId: 'abcdef01',
                configId: 'aaaaaaaa',
              },
              handler: 'canopy' as const,
            },
          ],
          unresolvedCapabilities: [
            {
              kind: 'skill' as const,
              sourceId: 'github:acme:skills',
              catalogId: 'deploy',
              name: 'deploy',
            },
          ],
        },
      };

      await expect(
        buildDesktopWorkspaceTemplateDocument(project, 'Follow steps'),
      ).resolves.toEqual(builtPayload);
      const sentParams = query.mock.calls.at(-1)?.[1];
      expect(() =>
        CoreTemplateShareDocumentBuildParamsSchema.parse(sentParams),
      ).not.toThrow();
      expect(query).toHaveBeenCalledWith(
        'core.workspace.templateShare.document.build',
        {
          name: 'Team Template',
          description: 'Shared workspace',
          color: '#3b82f6',
          instructions: 'Follow steps',
          defaultPluginSelections: {
            collectionIds: ['11111111-1111-4111-8111-111111111111'],
            skillRefs: [{ sourceId: 'custom:app', skillName: 'notes' }],
            pluginRefs: [{ marketplaceId: 'mkt-acme', pluginName: 'helper' }],
            mcpServerRefs: [{ serverId: 'abcdef01', configId: 'aaaaaaaa' }],
          },
        },
        expect.objectContaining({
          metadata: { expectedCloudAccountId: 'acct-1' },
        }),
      );

      // Works when signed out (no expectedCloudAccountId metadata required).
      jest
        .spyOn(accountStore, 'peekCanopyCloudAccountId')
        .mockReturnValue(undefined);
      jest
        .spyOn(accountStore, 'loadCanopyCloudAccountPublicState')
        .mockResolvedValue({
          hasApiKey: false,
          authMode: null,
          credentialSource: null,
          capabilities: [],
          storageAvailable: true,
        });
      query.mockResolvedValueOnce(builtPayload);
      await expect(
        buildWorkspaceTemplateDocumentInDaemon({
          name: 'Offline Template',
          instructions: 'Local only',
        }),
      ).resolves.toEqual(builtPayload);
      const offlineCall = query.mock.calls.at(-1);
      expect(offlineCall?.[0]).toBe(
        'core.workspace.templateShare.document.build',
      );
      expect(offlineCall?.[1]).toEqual({
        name: 'Offline Template',
        instructions: 'Local only',
      });
      expect(offlineCall?.[2]).not.toHaveProperty('metadata');

      // Cancels a signed-out build if an account signs in while the build is in flight.
      let accountChangeListener:
        | Parameters<typeof accountStore.subscribeCanopyCloudAccountChanges>[0]
        | undefined;
      jest
        .spyOn(accountStore, 'subscribeCanopyCloudAccountChanges')
        .mockImplementation((listener) => {
          accountChangeListener = listener;
          return (): void => undefined;
        });
      query.mockImplementationOnce((_op, _params, opts) => {
        const signal =
          opts && 'signal' in opts && opts.signal instanceof AbortSignal
            ? opts.signal
            : undefined;
        expect(signal?.aborted).toBe(false);
        accountChangeListener?.({
          apiKey: 'k',
          capabilities: [],
          account: {
            id: 'acct-signed-in',
            name: 'Signed In',
            email: 'signed-in@example.com',
            role: 'DEVELOPER',
          },
          createdAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z',
        });
        expect(signal?.aborted).toBe(true);
        return Promise.resolve(builtPayload);
      });
      await expect(
        buildWorkspaceTemplateDocumentInDaemon({
          name: 'Signed-out Then Signed-in',
          instructions: 'Local only',
        }),
      ).resolves.toEqual(builtPayload);

      // Fails closed when the cloud account store read fails (must not treat
      // an unreadable account store as signed out).
      const callsBeforeReadFail = query.mock.calls.length;
      jest
        .spyOn(accountStore, 'loadCanopyCloudAccountPublicState')
        .mockResolvedValueOnce({
          read: 'unavailable',
          hasApiKey: false,
          authMode: null,
          credentialSource: null,
          capabilities: [],
          storageAvailable: false,
        });
      await expect(
        buildWorkspaceTemplateDocumentInDaemon({
          name: 'Unreadable Account Store',
          instructions: '',
        }),
      ).rejects.toThrow('The cloud account store is temporarily unavailable.');
      expect(query).toHaveBeenCalledTimes(callsBeforeReadFail);

      // Fails closed when daemon cloud-account admission refuses or fails for a
      // signed-in build (never silently proceeds without admission).
      jest
        .spyOn(accountStore, 'peekCanopyCloudAccountId')
        .mockReturnValue('acct-1');
      jest.spyOn(daemonRuntimeClient, 'getDaemonDomainRoute').mockReturnValue({
        admissionIdentity: jest.fn().mockResolvedValue(undefined),
        admissionRefused: jest.fn().mockReturnValue(false),
      });
      const callsBeforeAdmissionFail = query.mock.calls.length;
      await expect(
        buildWorkspaceTemplateDocumentInDaemon({
          name: 'Unadmitted Signed-in Build',
          instructions: '',
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(query).toHaveBeenCalledTimes(callsBeforeAdmissionFail);

      // Restore admitted route for remaining checks.
      jest.spyOn(daemonRuntimeClient, 'getDaemonDomainRoute').mockReturnValue({
        admissionIdentity: jest
          .fn()
          .mockResolvedValue({ accountId: 'acct-1', credentialGeneration: 1 }),
        admissionRefused: jest.fn().mockReturnValue(false),
      });

      // Maps resource-context denial cleanly to Error with exact message.
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'permission_denied',
          code: 'core.workspace.templateShare.resourceContextDenied',
          message: 'Resource unavailable (context-mismatch)',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        buildWorkspaceTemplateDocumentInDaemon({
          name: 'Denied Template',
          instructions: '',
        }),
      ).rejects.toThrow('Resource unavailable (context-mismatch)');

      // Fails closed when daemon is latched (zero in-process fallback).
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
        isLatched: () => true,
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
      const callsBeforeLatch = query.mock.calls.length;
      await expect(
        buildDesktopWorkspaceTemplateDocument(project, 'Follow steps'),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(query).toHaveBeenCalledTimes(callsBeforeLatch);
    });
  });
}
