import type * as RecordImages from '@canopy/core-runtime/node/w5/record-image-repositories';
import type * as ManifestKeys from '@canopy/core-runtime/node/w5/workspace-metadata/manifest-keys';
import type * as CoworkProvision from '@canopy/core-runtime/node/workspace/cowork-provision';
import type * as Protocol from '@canopy/protocol/canopy-core';
import type * as CoworkRoute from '../main/lib/daemon-cowork-chat-project-route';
import type * as Paths from '../main/lib/paths';
import type * as CommitStore from '../main/lib/w5-commit-log-file-store';
import type * as Storage from '../main/lib/w5-storage';
import type * as IndexRepository from '../main/lib/workspace-index-repository';

jest.mock('../main/lib/daemon-cowork-chat-project-route', () => {
  const actual = jest.requireActual<typeof CoworkRoute>(
    '../main/lib/daemon-cowork-chat-project-route',
  );
  const route: typeof CoworkRoute = {
    ...actual,
    provisionCoworkWorkspaceInDaemon: async (params) => {
      const { CORE_COWORK_CHAT_PROJECT_INSTRUCTION_DEFINITIONS } =
        jest.requireActual<typeof Protocol>('@canopy/protocol/canopy-core');
      const { provisionCoworkWorkspaceInW5 } = jest.requireActual<
        typeof CoworkProvision
      >('@canopy/core-runtime/node/workspace/cowork-provision');
      const { createW5RecordImageRepositories } = jest.requireActual<
        typeof RecordImages
      >('@canopy/core-runtime/node/w5/record-image-repositories');
      const keys = jest.requireActual<typeof ManifestKeys>(
        '@canopy/core-runtime/node/w5/workspace-metadata/manifest-keys',
      );
      const { normalizeActivitySectionOrder } = jest.requireActual<
        typeof IndexRepository
      >('../main/lib/workspace-index-repository');
      const { getWorkspacesRootDir } =
        jest.requireActual<typeof Paths>('../main/lib/paths');
      const storage = jest.requireActual<typeof Storage>(
        '../main/lib/w5-storage',
      );
      const { desktopW5FileStore } = jest.requireActual<typeof CommitStore>(
        '../main/lib/w5-commit-log-file-store',
      );
      const definition =
        CORE_COWORK_CHAT_PROJECT_INSTRUCTION_DEFINITIONS[
          'core.workspace.cowork.provision'
        ];
      const images = createW5RecordImageRepositories({
        root: getWorkspacesRootDir,
        store: desktopW5FileStore,
      });
      const deps: CoworkProvision.W5CoworkProvisionDeps = {
        index: images.index<string>({
          writer: storage.WORKSPACE_INDEX_STORAGE.writer,
          normalizeActivitySectionOrder,
          onCommitted: () => undefined,
          onRefused: () => undefined,
        }),
        manifests: images.manifest({
          writer: storage.WORKSPACE_MANIFEST_STORAGE.writer,
          knownFields: new Set(keys.WORKSPACE_MANIFEST_KEYS),
          knownRepoFields: new Set(keys.WORKSPACE_MANIFEST_REPOSITORY_KEYS),
        }),
      };
      const { item, ...outcome } = definition.result.parse(
        await storage.withStorageAdmission(storage.PROJECT_W5_STORAGE, () =>
          provisionCoworkWorkspaceInW5(deps, definition.params.parse(params)),
        ),
      );
      return {
        ...outcome,
        item: item as unknown as CoworkRoute.DaemonCoworkProvisionOutcome['item'],
      };
    },
  };
  return route;
});
