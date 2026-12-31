import { AsyncLocalStorage } from 'node:async_hooks';
import type { PipelineDefinitionImportParams } from '@canopy/protocol/canopy-core';
import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import type * as Dispatch from '../canopy-runtime/pipeline-definition-dispatch';
import type {
  PendingDefinitionOwnerSource,
  PipelineDefinitionWriteRoute,
} from '../canopy-runtime/pipeline-definition-dispatch';

/*
 * An install's definition writes (CAN-7524), for the install sites, which
 * sit in an import cycle with the dispatch and so load it on first use.
 * With no route each is the store's own call; where the daemon owns the
 * definitions, the write is the routed import the install runs under and
 * the removal the journal's effect-free removal at a revision.
 */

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

/**
 * A remote import main runs for a daemon that owns the definitions
 * (CAN-7524): main's own core reads the remote, prepares its package and
 * validates it, and the install's one definition write goes to the daemon
 * as this import, with what main read in `prepared`.
 */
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

/** What the remote of a routed import read, recorded as main reads it. */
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
