import type * as ProjectRoute from '../main/lib/daemon-pipeline-project-route';
import type * as DaemonPipelineProjects from '../../../core-daemon/src/pipeline-projects';
import type * as Protocol from '@canopy/protocol/canopy-core';
import type * as CanopyPaths from '@canopy/execution-engine/canopy-paths';
import type * as Brand from '@canopy/brand/current';
import type { CanopyHandlerContext } from '@canopy/core-runtime';

// Project discovery and the project share-link catalog are the core daemon's
// (CAN-9910 S1). Main's tests have no daemon, so the route answers in process
// with the daemon's own handlers over the test's data root, every call and
// reply checked against the wire schemas. The daemon suite
// (apps/core-daemon/src/__tests__/pipelines.test.ts) covers the socket, the
// peer-only grants and the lease. A suite replaces a route function with
// jest.requireMock + spyOn to take the daemon away.
jest.mock('../main/lib/daemon-pipeline-project-route', () => {
  const actual = jest.requireActual<typeof ProjectRoute>(
    '../main/lib/daemon-pipeline-project-route',
  );
  const protocol = jest.requireActual<typeof Protocol>(
    '@canopy/protocol/canopy-core',
  );
  const handlers = (): ReturnType<
    typeof DaemonPipelineProjects.createDaemonPipelineProjectHandlers
  > =>
    jest
      .requireActual<
        typeof DaemonPipelineProjects
      >('../../../core-daemon/src/pipeline-projects')
      .createDaemonPipelineProjectHandlers({
        dataRoot: jest
          .requireActual<
            typeof CanopyPaths
          >('@canopy/execution-engine/canopy-paths')
          .getCanopyDataDir(),
        // As the daemon build passes them: the brand's own folder names.
        projectConfigDirNames: jest.requireActual<typeof Brand>(
          '@canopy/brand/current',
        ).BRAND.storage.projectConfigDirNames,
      });
  const context = (): CanopyHandlerContext => ({
    requestId: 'test-pipeline-projects',
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:pipeline-projects',
      authorityId: 'test-pipeline-projects',
      interfaceKind: 'desktop',
      grants: [
        protocol.PIPELINE_PROJECT_GRANTS.read,
        protocol.PIPELINE_PROJECT_GRANTS.write,
      ],
    },
    metadata: {},
    signal: new AbortController().signal,
  });
  const route: typeof ProjectRoute = {
    ...actual,
    discoverProjectPipelinesInDaemon: async (params) =>
      protocol.PipelineProjectDiscoverResultSchema.parse(
        await handlers()['core.pipeline.project.discover'](
          protocol.PipelineProjectDiscoverParamsSchema.parse(params),
          context(),
        ),
      ),
    getProjectPipelineShareLinkInDaemon: async (filePath, projectRootPath) =>
      protocol.PipelineProjectShareLinkGetResultSchema.parse(
        await handlers()['core.pipeline.project.shareLink.get'](
          protocol.PipelineProjectShareLinkGetParamsSchema.parse({
            filePath,
            projectRootPath,
          }),
          context(),
        ),
      ).remote ?? undefined,
    setProjectPipelineShareLinkInDaemon: async (filePath, remote) => {
      protocol.PipelineProjectShareLinkSetResultSchema.parse(
        await handlers()['core.pipeline.project.shareLink.set'](
          protocol.PipelineProjectShareLinkSetParamsSchema.parse({
            filePath,
            remote,
          }),
          context(),
        ),
      );
    },
    clearProjectPipelineShareLinksInDaemon: async (remoteId) =>
      protocol.PipelineProjectShareLinkClearByRemoteIdResultSchema.parse(
        await handlers()['core.pipeline.project.shareLink.clearByRemoteId'](
          protocol.PipelineProjectShareLinkClearByRemoteIdParamsSchema.parse({
            remoteId,
          }),
          context(),
        ),
      ).cleared,
  };
  return route;
});
