import * as path from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  attachProjectPipelineShareLinks,
  clearProjectPipelineShareLinksByRemoteId,
  getProjectPipelineShareLink,
  listProjectPipelineShareLinks,
  setProjectPipelineShareLink,
  type ProjectPipelineShareLinksOptions,
} from '@canopy/core-runtime/node/pipeline/project/share-links-store';
import {
  discoverProjectPipelineFiles,
  type BoundedProjectPipelineDocument,
  type ProjectPipelineDiscoveryHost,
} from '@canopy/core-runtime/node/pipeline/project/discovery';
import {
  PIPELINE_PROJECT_GRANTS,
  PIPELINE_PROJECT_INSTRUCTION_DEFINITIONS,
  PIPELINE_PROJECT_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type PipelineProjectDiscoverParams,
  type PipelineProjectDiscoverResult,
  type PipelineProjectShareLinkClearByRemoteIdParams,
  type PipelineProjectShareLinkClearByRemoteIdResult,
  type PipelineProjectShareLinkGetParams,
  type PipelineProjectShareLinkGetResult,
  type PipelineProjectShareLinkListResult,
  type PipelineProjectShareLinkSetParams,
  type PipelineProjectShareLinkSetResult,
} from '@canopy/protocol/canopy-core';

/*
 * Project workflows on the daemon (CAN-9910 S1):
 * - `core.pipeline.project.discover`: discovery over a checkout, with the
 *   share-link reconcile (rename follow, identity refresh, stale prune).
 * - `core.pipeline.project.shareLink.{get,set,clearByRemoteId,list}`.
 * The daemon is the only writer of `<data>/pipelines/.project-share-links.json`
 * (row pipeline_project_share_links) on every platform. Only the launching
 * desktop's proven peer holds the grants; Electron main admits each path to
 * the caller's workspace context before it calls.
 */

export const CORE_PIPELINE_PROJECT_CALLER_GRANTS = [
  PIPELINE_PROJECT_GRANTS.read,
  PIPELINE_PROJECT_GRANTS.write,
] as const;

/** Every project operation, each bound to the caller's live lease. */
export const CORE_PIPELINE_PROJECT_OPERATIONS: readonly string[] = [
  ...Object.keys(PIPELINE_PROJECT_QUERY_DEFINITIONS),
  ...Object.keys(PIPELINE_PROJECT_INSTRUCTION_DEFINITIONS),
];

export const PIPELINE_PROJECT_CALLER_REFUSED_MESSAGE =
  'Project workflows are read and linked only by the desktop app on this machine.';

const NEVER = { kind: 'never' } as const;

function isAllowedDesktopCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    (caller.principalId === 'local-desktop-user' ||
      caller.principalId === 'local-user') &&
    caller.interfaceKind === 'desktop' &&
    !caller.clientInstanceId.startsWith('portal-session:')
  );
}

function admit(
  context: CanopyHandlerContext,
  grant: CanopyCallerDescriptor['grants'][number],
): void {
  if (
    isAllowedDesktopCaller(context.caller) &&
    context.caller.grants.includes(grant)
  ) {
    return;
  }
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: PIPELINE_PROJECT_CALLER_REFUSED_MESSAGE,
    retry: NEVER,
  });
}

/** The schema checks the shape; the host's own path rules decide. */
function requireAbsolute(...paths: string[]): void {
  for (const value of paths) {
    if (!path.isAbsolute(value)) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Project workflow paths must be absolute.',
        retry: NEVER,
      });
    }
  }
}

/** A refusal from the store or the filesystem, as the caller saw it before. */
function refused(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  throw new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message: error instanceof Error ? error.message : String(error),
      retry: NEVER,
    },
    error,
  );
}

export interface DaemonPipelineProjectsOptions {
  readonly dataRoot: string;
  /**
   * The build brand's project config folder names, in lookup order (a
   * checkout's `<name>/pipelines`); from daemon main, never a peer.
   */
  readonly projectConfigDirNames: readonly string[];
  readonly warn?: (message: string) => void;
}

export interface DaemonPipelineProjectHandlers {
  readonly 'core.pipeline.project.discover': (
    params: PipelineProjectDiscoverParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelineProjectDiscoverResult>;
  readonly 'core.pipeline.project.shareLink.get': (
    params: PipelineProjectShareLinkGetParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelineProjectShareLinkGetResult>;
  readonly 'core.pipeline.project.shareLink.set': (
    params: PipelineProjectShareLinkSetParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelineProjectShareLinkSetResult>;
  readonly 'core.pipeline.project.shareLink.clearByRemoteId': (
    params: PipelineProjectShareLinkClearByRemoteIdParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelineProjectShareLinkClearByRemoteIdResult>;
  readonly 'core.pipeline.project.shareLink.list': (
    params: unknown,
    context: CanopyHandlerContext,
  ) => Promise<PipelineProjectShareLinkListResult>;
}

/** The handlers alone, for the module below and in-process test hosts. */
export function createDaemonPipelineProjectHandlers(
  options: DaemonPipelineProjectsOptions,
): DaemonPipelineProjectHandlers {
  const projectPipelinesDirCandidates = (root: string): string[] =>
    options.projectConfigDirNames.map((name) =>
      path.join(root, name, 'pipelines'),
    );
  const platform = hostOperatingSystem();
  const discovery: ProjectPipelineDiscoveryHost = {
    projectPipelinesDirCandidates,
    defaultShell: () => (platform === 'win32' ? 'powershell' : 'bash'),
  };
  const store: ProjectPipelineShareLinksOptions = {
    dataRoot: options.dataRoot,
    projectPipelinesDirCandidates,
    flushDirectorySync,
    platform,
    ...(options.warn && {
      warn: (message: string, error: unknown): void =>
        options.warn?.(
          `${message} ${error instanceof Error ? error.message : String(error)}`,
        ),
    }),
  };
  return {
    'core.pipeline.project.discover': async (params, context) => {
      admit(context, PIPELINE_PROJECT_GRANTS.write);
      requireAbsolute(params.cwd);
      try {
        // A bounded scan may not have seen every file, so only the unbounded
        // one prunes links; with documents, keep each listed one as read.
        const documents =
          params.limits && params.withDocuments
            ? new Map<string, BoundedProjectPipelineDocument>()
            : undefined;
        const scanned = await discoverProjectPipelineFiles(
          discovery,
          params.cwd,
          params.limits,
          'full',
          documents
            ? (info, pipeline, serializedBytes): void => {
                if (info.filePath)
                  documents.set(info.filePath, { pipeline, serializedBytes });
              }
            : undefined,
        );
        const pipelines = attachProjectPipelineShareLinks(
          store,
          scanned.pipelines,
          params.cwd,
          params.limits === undefined,
          scanned.existingFilePaths,
        );
        return {
          pipelines: pipelines.map((pipeline) => ({
            ...pipeline,
            source: 'project' as const,
            readonly: true as const,
            filePath: pipeline.filePath ?? '',
          })),
          truncated: scanned.truncated,
          ...(documents && {
            documents: Array.from(documents, ([filePath, document]) => ({
              filePath,
              pipeline: document.pipeline as unknown as Record<string, unknown>,
              serializedBytes: document.serializedBytes,
            })),
          }),
        };
      } catch (error) {
        refused(error);
      }
    },
    'core.pipeline.project.shareLink.get': (params, context) => {
      admit(context, PIPELINE_PROJECT_GRANTS.read);
      requireAbsolute(params.filePath, params.projectRootPath);
      return Promise.resolve({
        remote:
          getProjectPipelineShareLink(
            store,
            params.filePath,
            params.projectRootPath,
          ) ?? null,
      });
    },
    'core.pipeline.project.shareLink.set': (params, context) => {
      admit(context, PIPELINE_PROJECT_GRANTS.write);
      requireAbsolute(params.filePath);
      try {
        setProjectPipelineShareLink(store, params.filePath, params.remote);
      } catch (error) {
        refused(error);
      }
      return Promise.resolve({ outcome: 'set' as const });
    },
    'core.pipeline.project.shareLink.clearByRemoteId': (params, context) => {
      admit(context, PIPELINE_PROJECT_GRANTS.write);
      try {
        return Promise.resolve({
          cleared: clearProjectPipelineShareLinksByRemoteId(
            store,
            params.remoteId,
          ),
        });
      } catch (error) {
        refused(error);
      }
    },
    'core.pipeline.project.shareLink.list': (_params, context) => {
      admit(context, PIPELINE_PROJECT_GRANTS.read);
      return Promise.resolve(listProjectPipelineShareLinks(store));
    },
  };
}

export function createDaemonPipelineProjectsModule(
  options: DaemonPipelineProjectsOptions,
): RuntimeModule {
  const handlers = createDaemonPipelineProjectHandlers(options);
  return defineRuntimeModule({
    name: 'core.pipeline.projects',
    plane: 'core',
    definitions: {
      queries: PIPELINE_PROJECT_QUERY_DEFINITIONS,
      instructions: PIPELINE_PROJECT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.pipeline.project.shareLink.get':
          handlers['core.pipeline.project.shareLink.get'],
        'core.pipeline.project.shareLink.list':
          handlers['core.pipeline.project.shareLink.list'],
      },
      instructions: {
        'core.pipeline.project.discover':
          handlers['core.pipeline.project.discover'],
        'core.pipeline.project.shareLink.set':
          handlers['core.pipeline.project.shareLink.set'],
        'core.pipeline.project.shareLink.clearByRemoteId':
          handlers['core.pipeline.project.shareLink.clearByRemoteId'],
      },
      streams: {},
    },
  });
}
