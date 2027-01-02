import { AsyncLocalStorage } from 'node:async_hooks';
import type { PipelineDefinitionImportParams } from '@canopy/protocol/canopy-core';
import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import type * as Dispatch from '../canopy-runtime/pipeline-definition-dispatch';
import type {
  PendingDefinitionOwnerSource,
  PipelineDefinitionWriteRoute,
} from '../canopy-runtime/pipeline-definition-dispatch';

const dispatch = (): Promise<typeof Dispatch> =>
  import('../canopy-runtime/pipeline-definition-dispatch');

export async function writeInstalledDefinition(
  ...args: Parameters<typeof Dispatch.writeInstalledDefinition>
): ReturnType<typeof Dispatch.writeInstalledDefinition> {
  return (await dispatch()).writeInstalledDefinition(...args);
}

export async function restoreInstalledDefinition(
  ...args: Parameters<typeof Dispatch.restoreInstalledPipelineDefinition>
): ReturnType<typeof Dispatch.restoreInstalledPipelineDefinition> {
  return (await dispatch()).restoreInstalledPipelineDefinition(...args);
}

export async function removeInstalledDefinition(
  ...args: Parameters<typeof Dispatch.removeInstalledPipelineDefinition>
): ReturnType<typeof Dispatch.removeInstalledPipelineDefinition> {
  return (await dispatch()).removeInstalledPipelineDefinition(...args);
}

export interface RoutedRemoteImport {
  readonly route: PipelineDefinitionWriteRoute;
  readonly params: PipelineDefinitionImportParams;
  readonly delivery?: Dispatch.DefinitionInstructionOptions;
  readonly owner?: PendingDefinitionOwnerSource;
  receiptStored?: boolean;
  remoteVersion?: string;
  installTarget?: string | null;
  packageManifest?: PipelinePackageManifestV1;
}

export const routedRemoteImports = new AsyncLocalStorage<RoutedRemoteImport>();

export function noteRoutedRemoteImportRead(
  read: Partial<
    Pick<
      RoutedRemoteImport,
      'remoteVersion' | 'installTarget' | 'packageManifest'
    >
  >,
): void {
  const routed = routedRemoteImports.getStore();
  if (routed) Object.assign(routed, read);
}
