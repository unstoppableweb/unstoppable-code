import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { StorageOwnershipRow } from '../../../storage';
import { createDurableAtomicInstall } from './atomic-install';
import type {
  PipelineLocalMetadataCodec,
  PipelineLocalMetadataEnvironment,
} from './local-metadata';

export const DAEMON_PIPELINE_LOCAL_METADATA_MODULE =
  'packages/core-runtime/src/node/pipeline/store/daemon-local-metadata.ts';

export function pipelineLocalMetadataPath(dataRoot: string): string {
  return join(dataRoot, 'pipeline-local-metadata.json');
}

export const DAEMON_PIPELINE_LOCAL_METADATA_CODEC: PipelineLocalMetadataCodec<
  Record<string, unknown>
> = {
  normalizeEntry: (value) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>) }
      : {},
  userPipelineKey: (pipelineId) => `stored:user:${pipelineId}`,
};

export interface DaemonPipelineLocalMetadataEnvironmentOptions {
  readonly dataRoot: string;
  readonly flushDirectorySync: (directory: string) => void;
  readonly ownership?: readonly StorageOwnershipRow[];
}

export function createDaemonPipelineLocalMetadataEnvironment(
  options: DaemonPipelineLocalMetadataEnvironmentOptions,
): PipelineLocalMetadataEnvironment {
  const filePath = (): string => pipelineLocalMetadataPath(options.dataRoot);
  const install = createDurableAtomicInstall(options.flushDirectorySync);
  return {
    location: filePath,
    stat: () => statSync(filePath()),
    readText: () => readFileSync(filePath(), 'utf8'),
    install: (data) => {
      mkdirSync(dirname(filePath()), { recursive: true });
      install(
        filePath(),
        data,
        {
          namespace: 'pipeline_local_metadata',
          writer: 'daemon',
          module: DAEMON_PIPELINE_LOCAL_METADATA_MODULE,
          ...(options.ownership && { ownership: options.ownership }),
        },
        0o600,
      );
    },
    warn: (message) => {
      process.stderr.write(`[pipeline-local-metadata] ${message}\n`);
    },
  };
}
