import { join } from 'node:path';
import {
  CORE_COWORK_CHAT_PROJECT_ERROR_CODES,
  CORE_COWORK_CHAT_PROJECT_GRANTS,
  CORE_COWORK_CHAT_PROJECT_INSTRUCTION_DEFINITIONS,
  CORE_COWORK_CHAT_PROJECT_QUERY_DEFINITIONS,
  CORE_WORKSPACE_ACTIVITY_SECTION_IDS,
  type CanopyRetryDirective,
  type CatalogPluginsCache,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
} from '../../storage';
import { validateId } from '../identifiers';
import { readDaemonPluginsCache } from '../catalog/plugin-read-storage';
import type { CloudAccountAuthorityRead } from '../cloud-account/authority';
import type { DaemonCloudEndpoint } from '../cloud-account/daemon';
import type { CloudAccountRequestPort } from '../cloud-account/request-port';
import {
  createW5CommitLogFileStore,
  type W5CommitLogHostPort,
} from '../w5/commit-log-file-store';
import { isJsonObject, readNodeW5File } from '../w5/file-store';
import { w5RecordPathFor } from '../w5/record-port/contract';
import { bindW5Storage, type W5StorageAdmission } from '../w5/storage-binding';
import type { W5StorageTarget } from '../w5/storage-target';
import { createWorkspaceIndexRepository } from '../w5/workspace-index-repository';
import { createWorkspaceManifestRepository } from '../w5/workspace-manifest-repository';
import {
  WORKSPACE_MANIFEST_KEYS,
  WORKSPACE_MANIFEST_REPOSITORY_KEYS,
} from '../w5/workspace-metadata/manifest-keys';
import {
  CoworkFolderMissingError,
  CoworkInstructionsChangedError,
  createCoworkInstructionsStore,
  UnsupportedInstructionLayoutError,
  type CoworkInstructionsRootResolution,
} from './cowork-instructions';
import {
  createCoworkTemplateShareCloudService,
  recordCoworkTemplateShareInW5,
  resolveReviewedTemplatePluginPins,
} from './cowork-template-share';
import {
  createDaemonOrgDefaultCoworkService,
  provisionCoworkWorkspaceInW5,
} from './cowork-provision';
import { applyCoworkTemplateInstallInW5 } from './cowork-template-install';
import {
  buildCoworkTemplateDocument,
  type CoworkTemplateBuildAccountMcpConnection,
  type CoworkTemplateBuildCollection,
  type CoworkTemplateBuildSkillRow,
} from './cowork-template-build';
import { ResourceContextRefusal } from './resource-context-guard';

export type {
  CoworkTemplateBuildAccountMcpConnection,
  CoworkTemplateBuildCollection,
  CoworkTemplateBuildSkillRow,
};

const NEVER = { kind: 'never' } as const;
const ACTIVITY_SECTION_IDS: readonly string[] =
  CORE_WORKSPACE_ACTIVITY_SECTION_IDS;
const COWORK_ERROR_CODES: ReadonlySet<string> = new Set(
  CORE_COWORK_CHAT_PROJECT_ERROR_CODES,
);

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function toQueryRetryDirective(
  retry: CanopyRetryDirective,
):
  | { readonly kind: 'never' }
  | { readonly kind: 'same_request'; readonly delayMs?: number } {
  if (retry.kind === 'same_request') {
    return retry.delayMs === undefined
      ? { kind: 'same_request' }
      : { kind: 'same_request', delayMs: retry.delayMs };
  }
  return NEVER;
}

function mapTemplateBuildError(
  error: unknown,
  signal: AbortSignal | undefined,
): never {
  if (
    signal?.aborted ||
    isAbortError(error) ||
    (error instanceof CanopyOperationError &&
      error.payload.kind === 'cancelled')
  ) {
    throw new CanopyOperationError(
      {
        kind: 'cancelled',
        message:
          error instanceof CanopyOperationError
            ? error.payload.message
            : 'Template build was cancelled.',
        retry: NEVER,
      },
      error,
    );
  }
  if (error instanceof CanopyOperationError) {
    const { code, kind, message, details, retry } = error.payload;
    const queryRetry = toQueryRetryDirective(retry);
    if (code === undefined || COWORK_ERROR_CODES.has(code)) {
      if (retry.kind === 'never' || retry.kind === 'same_request') {
        throw error;
      }
      throw new CanopyOperationError(
        {
          kind,
          ...(code !== undefined && { code }),
          message,
          retry: queryRetry,
          ...(details !== undefined && { details }),
        },
        error,
      );
    }
    if (
      kind === 'not_found' ||
      kind === 'permission_denied' ||
      code === 'core.catalog.collection.shared.notFound' ||
      code === 'core.catalog.collection.shared.accountMismatch'
    ) {
      throw new CanopyOperationError(
        {
          kind:
            kind === 'not_found' || kind === 'permission_denied'
              ? kind
              : 'failed_precondition',
          code: 'core.workspace.templateShare.resourceContextDenied',
          message,
          retry: NEVER,
          ...(details !== undefined && { details }),
        },
        error,
      );
    }
    if (kind === 'unauthenticated') {
      throw new CanopyOperationError(
        {
          kind: 'unauthenticated',
          code: 'core.workspace.templateShare.unauthenticated',
          message,
          retry: NEVER,
          ...(details !== undefined && { details }),
        },
        error,
      );
    }
    throw new CanopyOperationError(
      {
        kind,
        code: 'core.workspace.templateShare.unavailable',
        message,
        retry: queryRetry,
        ...(details !== undefined && { details }),
      },
      error,
    );
  }
  if (error instanceof ResourceContextRefusal) {
    throw new CanopyOperationError(
      {
        kind: error.policy ? 'permission_denied' : 'failed_precondition',
        code: 'core.workspace.templateShare.resourceContextDenied',
        message: error.message,
        retry: NEVER,
      },
      error,
    );
  }
  if (error instanceof Error) {
    throw new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.workspace.templateShare.unavailable',
        message: error.message,
        retry: NEVER,
      },
      error,
    );
  }
  throw error;
}

type ChatProjectGrant =
  (typeof CORE_COWORK_CHAT_PROJECT_GRANTS)[keyof typeof CORE_COWORK_CHAT_PROJECT_GRANTS];

function admitPeer(
  context: CanopyHandlerContext,
  grant: ChatProjectGrant,
): void {
  if (
    !isDesktopPeerCaller(context.caller) ||
    !context.caller.grants.includes(grant)
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.workspace.cowork.callerRefused',
      message: 'Only the launching desktop manages Cowork project operations.',
      retry: NEVER,
    });
  }
}

function expectedAccountIdOf(
  context: CanopyHandlerContext,
): string | undefined {
  const raw: unknown = context.metadata?.expectedCloudAccountId;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function toStorageHostPlatform(
  platform: NodeJS.Platform | undefined,
): StorageHostPlatform | undefined {
  if (platform === undefined) return undefined;
  return platform === 'darwin' || platform === 'linux' || platform === 'win32'
    ? platform
    : null;
}

function createAdmitDaemonStorage(
  platform: StorageHostPlatform | undefined,
): W5StorageAdmission {
  return (targets, operation) => {
    for (const target of targets) {
      assertStorageWriteAllowed(
        target.namespace,
        target.writer,
        STORAGE_OWNERSHIP,
        platform,
      );
    }
    return operation();
  };
}

function createAdmitDaemonWrite(
  platform: StorageHostPlatform | undefined,
): <T>(target: W5StorageTarget, write: () => Promise<T>) => Promise<T> {
  return <T>(target: W5StorageTarget, write: () => Promise<T>): Promise<T> => {
    assertStorageWriteAllowed(
      target.namespace,
      target.writer,
      STORAGE_OWNERSHIP,
      platform,
    );
    return write();
  };
}

function normalizeActivitySectionOrder(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly unknown[] = value;
  const normalized = entries.filter(
    (entry): entry is string =>
      typeof entry === 'string' && ACTIVITY_SECTION_IDS.includes(entry),
  );
  return normalized.length > 0 ? normalized : undefined;
}

export interface CoreCoworkTemplateBuildPorts {
  readonly loadCollection?: (
    id: string,
    expectedCloudAccountId: string | undefined,
    signal?: AbortSignal,
  ) => Promise<CoworkTemplateBuildCollection | null>;
  readonly loadAccountConnections?: (
    expectedCloudAccountId: string | undefined,
    signal?: AbortSignal,
  ) => Promise<readonly CoworkTemplateBuildAccountMcpConnection[]>;
  readonly loadSkills?: () => Promise<readonly CoworkTemplateBuildSkillRow[]>;
  readonly filterStoredSkillContexts?: (
    rows: readonly CoworkTemplateBuildSkillRow[],
    expectedCloudAccountId: string | undefined,
    signal?: AbortSignal,
  ) => Promise<readonly CoworkTemplateBuildSkillRow[]>;
  readonly readRawCustomSkill?: (skillName: string) => Promise<string>;
}

export interface CoreCoworkChatProjectModuleOptions {
  readonly dataRoot: string;
  readonly w5Host: W5CommitLogHostPort;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly requests?: CloudAccountRequestPort;
  readonly organizationProjectsAvailable: () => boolean;
  readonly readAccount?: () => Promise<CloudAccountAuthorityRead>;
  readonly fetch?: typeof fetch;
  readonly platform?: NodeJS.Platform;
  readonly bundledSkillsDir?: string;
  readonly readPluginsCache?: (
    dataRoot: string,
  ) => Promise<CatalogPluginsCache['marketplaces']>;
  readonly templateBuild?: CoreCoworkTemplateBuildPorts;
}

/**
 * Composes core-daemon's Cowork (chat project) module for:
 * - `core.workspace.cowork.instructions.{load,save}`
 * - `core.workspace.templateShare.{snapshot.get,pins.resolve,document.build,desktop.{create,republish,revoke}}`
 * - `core.workspace.cowork.templateShare.record`
 * - `core.workspace.cowork.provision`
 * - `core.workspace.cowork.templateInstall.apply`
 * - `core.workspace.cowork.orgDefault.ensure`
 */
export function createCoreCoworkChatProjectModule(
  options: CoreCoworkChatProjectModuleOptions,
): RuntimeModule {
  const { root } = options.w5Host;
  const storagePlatform = toStorageHostPlatform(options.platform);
  const storage = bindW5Storage(
    'daemon',
    createAdmitDaemonStorage(storagePlatform),
  );
  const store = createW5CommitLogFileStore({
    getHost: () => options.w5Host,
    warn: (): void => undefined,
    readFile: readNodeW5File,
    admit: storage.admit,
    admitWrite: createAdmitDaemonWrite(storagePlatform),
  });
  const index = createWorkspaceIndexRepository<string>({
    store,
    filePath: () => w5RecordPathFor(root, { kind: 'index' }),
    storage: storage.workspaceIndex,
    normalizeActivitySectionOrder,
    onCommitted: (): void => undefined,
    onRefused: (): void => undefined,
  });
  const manifests = createWorkspaceManifestRepository({
    store,
    filePath: (workspaceId) =>
      w5RecordPathFor(root, { kind: 'manifest', workspaceId }),
    storage: storage.workspaceManifest,
    knownFields: new Set(WORKSPACE_MANIFEST_KEYS),
    knownRepoFields: new Set(WORKSPACE_MANIFEST_REPOSITORY_KEYS),
  });

  const instructionsStore = createCoworkInstructionsStore(options.platform);
  const templateShareCloud = createCoworkTemplateShareCloudService({
    cloud: options.cloud,
    ...(options.requests && { requests: options.requests }),
    ...(options.fetch && { fetch: options.fetch }),
  });
  const orgDefaultService = createDaemonOrgDefaultCoworkService({
    index,
    manifests,
    ...(options.requests && { requests: options.requests }),
    organizationProjectsAvailable: options.organizationProjectsAvailable,
    ...(options.readAccount && { readAccount: options.readAccount }),
  });

  const readMarketplaces = async (): Promise<
    CatalogPluginsCache['marketplaces']
  > => {
    if (options.readPluginsCache) {
      return options.readPluginsCache(options.dataRoot);
    }
    const read = await readDaemonPluginsCache(options.dataRoot).catch(
      () => null,
    );
    return read?.state === 'valid' ? read.cache.marketplaces : [];
  };

  async function resolveCoworkRoot(
    workspaceId: string,
  ): Promise<CoworkInstructionsRootResolution> {
    validateId(workspaceId, 'workspaceId');
    if (isBotProjectId(workspaceId)) {
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.workspace.cowork.notFound',
        message: 'Chat project not found',
        retry: NEVER,
      });
    }
    const indexRead = await index.read();
    const entry = indexRead.entries.find(({ id }) => id === workspaceId);
    if (!entry) {
      if (indexRead.authority === 'unreadable') {
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.workspace.cowork.unavailable',
          message: 'The workspace index is unavailable',
          retry: { kind: 'same_request' },
        });
      }
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.workspace.cowork.notFound',
        message: 'Chat project not found',
        retry: NEVER,
      });
    }
    if (entry.type !== 'cowork') {
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.workspace.cowork.notFound',
        message: 'Chat project not found',
        retry: NEVER,
      });
    }
    const manifestRead = await manifests.read(workspaceId);
    if (manifestRead.authority === 'unreadable') {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.workspace.cowork.unavailable',
        message:
          "This project's settings couldn't be read. Reload the project and try again.",
        retry: { kind: 'same_request' },
      });
    }
    const externalPath =
      manifestRead.authority === 'ok' &&
      isJsonObject(manifestRead.document) &&
      typeof manifestRead.document.externalPath === 'string' &&
      manifestRead.document.externalPath.length > 0
        ? manifestRead.document.externalPath
        : null;
    return {
      rootDir: externalPath ?? join(root, workspaceId, 'home'),
      externalRoot: externalPath,
    };
  }

  function mapInstructionsError(error: unknown): never {
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof CoworkFolderMissingError) {
      throw new CanopyOperationError(
        {
          kind: 'not_found',
          code: 'core.workspace.cowork.folderMissing',
          message: error.message,
          retry: NEVER,
          details: {
            code: error.code,
            workspaceId: error.workspaceId,
            folderName: error.folderName,
            message: error.message,
          },
        },
        error,
      );
    }
    if (error instanceof UnsupportedInstructionLayoutError) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.workspace.cowork.instructions.unsupportedLayout',
          message: error.message,
          retry: NEVER,
        },
        error,
      );
    }
    if (error instanceof CoworkInstructionsChangedError) {
      throw new CanopyOperationError(
        {
          kind: 'conflict',
          code: 'core.workspace.cowork.instructions.changed',
          message: error.message,
          retry: NEVER,
        },
        error,
      );
    }
    throw error;
  }

  return defineRuntimeModule({
    name: 'core.workspace.cowork.chatProject',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_COWORK_CHAT_PROJECT_QUERY_DEFINITIONS,
      instructions: CORE_COWORK_CHAT_PROJECT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.cowork.instructions.load': async (params, context) => {
          admitPeer(context, CORE_COWORK_CHAT_PROJECT_GRANTS.instructionsRead);
          try {
            const target = await resolveCoworkRoot(params.workspaceId);
            return await instructionsStore.load(params.workspaceId, target);
          } catch (error) {
            return mapInstructionsError(error);
          }
        },
        'core.workspace.templateShare.snapshot.get': async (
          params,
          context,
        ) => {
          admitPeer(context, CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead);
          return templateShareCloud.getSnapshot(
            params,
            expectedAccountIdOf(context),
          );
        },
        'core.workspace.templateShare.pins.resolve': async (
          params,
          context,
        ) => {
          admitPeer(context, CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead);
          const marketplaces = await readMarketplaces();
          return {
            refs: resolveReviewedTemplatePluginPins(params.refs, marketplaces),
          };
        },
        'core.workspace.templateShare.document.build': async (
          params,
          context,
        ) => {
          admitPeer(context, CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead);
          const expectedAccountId = expectedAccountIdOf(context);
          const templateBuild = options.templateBuild;
          const filterSkills = templateBuild?.filterStoredSkillContexts;
          try {
            return await buildCoworkTemplateDocument(
              params,
              {
                loadCollection: (id, signal) =>
                  templateBuild?.loadCollection
                    ? templateBuild.loadCollection(
                        id,
                        expectedAccountId,
                        signal,
                      )
                    : Promise.resolve(null),
                loadAccountConnections: (signal) =>
                  templateBuild?.loadAccountConnections
                    ? templateBuild.loadAccountConnections(
                        expectedAccountId,
                        signal,
                      )
                    : Promise.resolve([]),
                loadMarketplaces: readMarketplaces,
                ...(templateBuild?.loadSkills && {
                  loadSkills: templateBuild.loadSkills,
                }),
                ...(filterSkills && {
                  filterStoredSkillContexts: (rows, signal) =>
                    filterSkills(rows, expectedAccountId, signal),
                }),
                ...(templateBuild?.readRawCustomSkill && {
                  readRawCustomSkill: templateBuild.readRawCustomSkill,
                }),
              },
              {
                dataRoot: options.dataRoot,
                ...(options.bundledSkillsDir !== undefined && {
                  bundledSkillsDir: options.bundledSkillsDir,
                }),
                platform: options.platform ?? 'linux',
              },
              context.signal,
            );
          } catch (error) {
            return mapTemplateBuildError(error, context.signal);
          }
        },
      },
      instructions: {
        'core.workspace.cowork.instructions.save': async (params, context) => {
          admitPeer(context, CORE_COWORK_CHAT_PROJECT_GRANTS.instructionsWrite);
          try {
            const target = await resolveCoworkRoot(params.workspaceId);
            return await instructionsStore.save(params.workspaceId, target, {
              content: params.content,
              revision: params.revision,
            });
          } catch (error) {
            return mapInstructionsError(error);
          }
        },
        'core.workspace.templateShare.desktop.create': async (
          params,
          context,
        ) => {
          admitPeer(
            context,
            CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite,
          );
          return templateShareCloud.create(
            params,
            expectedAccountIdOf(context),
          );
        },
        'core.workspace.templateShare.desktop.republish': async (
          params,
          context,
        ) => {
          admitPeer(
            context,
            CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite,
          );
          return templateShareCloud.republish(
            params,
            expectedAccountIdOf(context),
          );
        },
        'core.workspace.templateShare.desktop.revoke': async (
          params,
          context,
        ) => {
          admitPeer(
            context,
            CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite,
          );
          return templateShareCloud.revoke(
            params.externalId,
            expectedAccountIdOf(context),
          );
        },
        'core.workspace.cowork.templateShare.record': async (
          params,
          context,
        ) => {
          admitPeer(
            context,
            CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite,
          );
          return recordCoworkTemplateShareInW5({ index, manifests }, params);
        },
        'core.workspace.cowork.provision': async (params, context) => {
          admitPeer(context, CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite);
          return provisionCoworkWorkspaceInW5({ index, manifests }, params);
        },
        'core.workspace.cowork.templateInstall.apply': async (
          params,
          context,
        ) => {
          admitPeer(context, CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite);
          if (params.change.kind === 'seed') {
            // Before the commit, as main wrote CLAUDE.md before the install
            // metadata: the template's instructions replace the scaffold's
            // pair, so a failed save leaves no completed install to skip on
            // retry; a retry rewrites them.
            const content = params.change.seed.instructions;
            try {
              const target = await resolveCoworkRoot(params.workspaceId);
              const loaded = await instructionsStore.load(
                params.workspaceId,
                target,
              );
              const saved = await instructionsStore.save(
                params.workspaceId,
                target,
                { content, revision: loaded.revision },
              );
              if (saved.status !== 'saved')
                throw new CanopyOperationError({
                  kind: 'conflict',
                  code: 'core.workspace.cowork.instructions.changed',
                  message: saved.message,
                  retry: NEVER,
                });
            } catch (error) {
              return mapInstructionsError(error);
            }
          }
          const { item } = await applyCoworkTemplateInstallInW5(
            { index, manifests },
            params,
          );
          return { workspaceId: params.workspaceId, item };
        },
        'core.workspace.cowork.orgDefault.ensure': async (params, context) => {
          admitPeer(context, CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite);
          return orgDefaultService.ensure(params, expectedAccountIdOf(context));
        },
      },
      streams: {},
    },
  });
}
